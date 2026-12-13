#!/usr/bin/env node
/**
 * Checks `chk worktree` on a real project (Lyra in CI), against running
 * services, on one or more volumes. The in-process tests
 * (src/tests/src/daemon/worktrees.test.ts) cover the logic with the native
 * addon faked; this covers what they cannot: real copy-on-write clones on
 * each OS's filesystem, the real addon, the real CLI, MCP, headless mode, and
 * a project with thousands of files.
 *
 * On each volume, in order:
 *   1. The project is in place and synced: the first volume submits it from
 *      the tarball, the others pull it.
 *   2. Three worktrees are created at once (two full, one `Source/**` only).
 *      Every file is compared by hash, and the disk space they took is
 *      measured: next to none on a volume that clones.
 *   3. Writes in place, submits to separate branches, and exclusive checkouts
 *      stay apart.
 *   4. The sparse worktree stays sparse through `chk switch`, and
 *      `chk worktree include` brings in exactly what was asked for.
 *   5. Removal refuses unsubmitted work, and submitted work still merges.
 *   6. The same through MCP, and with `chk --no-daemon`.
 *
 * Usage:
 *   node scripts/ci/worktree-check.mjs --chk <chk> --tarball <project.tar.gz>
 *     --daemon-id <id> --token <api token>
 *     --volume <clone|copy>:<label>:<folder> [--volume ...]
 *
 * `clone` volumes must share disk space between worktrees and `copy` volumes
 * must not, so a clone that silently turns into a full copy fails the run.
 * Each folder is created, and deleted at the end.
 */
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
);

const { values: args } = parseArgs({
  options: {
    chk: { type: "string" },
    tarball: { type: "string" },
    "daemon-id": { type: "string" },
    token: { type: "string" },
    volume: { type: "string", multiple: true },
    "app-url": { type: "string", default: "http://localhost:13000" },
  },
});
for (const name of ["chk", "tarball", "daemon-id", "token", "volume"]) {
  if (!args[name]) {
    console.error(`--${name} is required`);
    process.exit(2);
  }
}
const CHK = path.resolve(args.chk);
const WIN = process.platform === "win32";

/** "clone:ReFS:W:/check": the folder may hold a drive's colon. */
const volumes = args.volume.map((spec) => {
  const match = /^(clone|copy):([^:]+):(.+)$/.exec(spec);
  if (!match) {
    console.error(`--volume must be <clone|copy>:<label>:<folder>: ${spec}`);
    process.exit(2);
  }
  return {
    clones: match[1] === "clone",
    label: match[2],
    root: path.resolve(match[3]),
  };
});

// What the benchmark's profile says about the same tarball.
const profile = JSON.parse(
  await fs.readFile(path.join(repoRoot, "benchmark/config.lyra.json"), "utf8"),
);
/** A large binary asset, and the folder `include` brings in around it. */
const ASSET = profile.small_change_file_large;
const ASSET_FOLDER = ASSET.split("/").slice(0, 2).join("/");
/** A small text file, edited in the source workspace and never submitted. */
const TEXT = profile.small_change_file_small;

const IGNORED = ["Binaries", "Intermediate", "DerivedDataCache", "Saved"];

// ── Reporting ────────────────────────────────────────────────────────────

const report = [];
let failures = 0;
let group = "";

function check(what, ok, detail = "") {
  if (!ok) failures++;
  report.push({ group, what, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${what}`);
  if (!ok && detail)
    console.log(`      ${detail.replaceAll("\n", "\n      ")}`);
  return ok;
}

/** For steps nothing after them can do without. */
function need(what, ok, detail = "") {
  if (!check(what, ok, detail)) throw new Error(`cannot go on: ${what}`);
}

const measurements = [];
function measured(what, value) {
  measurements.push({ group, what, value });
  console.log(`      ${what}: ${value}`);
}

const mb = (bytes) => `${(bytes / 1024 ** 2).toFixed(1)} MB`;
const seconds = (ms) => `${(ms / 1000).toFixed(1)} s`;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ── Helpers ──────────────────────────────────────────────────────────────

function chk(cwd, commandArgs, env = {}) {
  const started = performance.now();
  return new Promise((resolve) => {
    execFile(
      CHK,
      commandArgs,
      {
        cwd,
        env: { ...process.env, ...env },
        maxBuffer: 1024 ** 3,
        timeout: 30 * 60_000,
      },
      (error, stdout, stderr) => {
        const ms = performance.now() - started;
        const code = error ? (error.code ?? "killed") : 0;
        // eslint-disable-next-line no-control-regex
        const text = (stdout + stderr).replace(/\x1b\[[0-9;]*m/g, "").trim();
        console.log(
          `$ chk ${commandArgs.join(" ")}  [exit ${code}, ${seconds(ms)}]`,
        );
        // Enough to explain a failure; `chk add .` alone prints every file.
        const lines = text.split("\n");
        for (const line of lines.slice(-6)) console.log(`    ${line}`);
        resolve({ ok: code === 0, text, ms });
      },
    );
  });
}

async function trpc(base, procedure, input, headers = {}) {
  const response = await fetch(`${base}/${procedure}?batch=1`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ 0: { json: input } }),
  });
  const [body] = await response.json();
  if (body.error) {
    throw new Error(
      `${procedure}: ${JSON.stringify(body.error).slice(0, 500)}`,
    );
  }
  return body.result.data.json;
}

const app = (procedure, input) =>
  trpc(`${args["app-url"]}/api/trpc`, procedure, input, {
    authorization: `Bearer ${args.token}`,
  });

async function daemon(procedure, input) {
  // The daemon records the port it got, which may not be the default.
  const config = JSON.parse(
    await fs.readFile(
      path.join(os.homedir(), ".checkpoint", "daemon.json"),
      "utf8",
    ),
  );
  return trpc(`http://127.0.0.1:${config.daemonPort}`, procedure, input);
}

const hashFile = (file) =>
  new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    createReadStream(file)
      .on("error", reject)
      .on("data", (chunk) => hash.update(chunk))
      .on("end", () => resolve(hash.digest("hex")));
  });

/** Every file a workspace should be tracking: path -> hash. */
async function snapshot(root) {
  const files = [];
  const walk = async (relative) => {
    const entries = await fs.readdir(path.join(root, relative), {
      withFileTypes: true,
    });
    for (const entry of entries) {
      if (entry.name === ".checkpoint" || IGNORED.includes(entry.name)) {
        continue;
      }
      const child = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(child);
      else files.push(child);
    }
  };
  await walk("");
  const result = new Map();
  let next = 0;
  await Promise.all(
    Array.from({ length: 16 }, async () => {
      while (next < files.length) {
        const file = files[next++];
        result.set(file, await hashFile(path.join(root, file)));
      }
    }),
  );
  return result;
}

const only = (files, matches) =>
  new Map([...files].filter(([file]) => matches(file)));

/** How `actual` differs from `expected`, or "" when they are the same. */
function difference(expected, actual) {
  const problems = [];
  for (const [file, hash] of expected) {
    if (!actual.has(file)) problems.push(`missing ${file}`);
    else if (actual.get(file) !== hash) problems.push(`different ${file}`);
  }
  for (const file of actual.keys()) {
    if (!expected.has(file)) problems.push(`unexpected ${file}`);
  }
  if (problems.length === 0) return "";
  return [`${problems.length} file(s)`, ...problems.slice(0, 10)].join("\n");
}

async function checkTree(what, root, expected) {
  const wrong = difference(expected, await snapshot(root));
  check(`${what} (${expected.size} files, by hash)`, wrong === "", wrong);
}

async function checkClean(what, root) {
  const status = await chk(root, ["status"]);
  check(what, /No pending changes/.test(status.text), status.text);
}

async function freeSpace(root) {
  // Filesystems settle their accounting a little after the writes.
  await sleep(5000);
  const stats = await fs.statfs(root);
  return stats.bavail * stats.bsize;
}

async function sizeOf(root, files) {
  let total = 0;
  for (const file of files)
    total += (await fs.stat(path.join(root, file))).size;
  return total;
}

/** Overwrites a few bytes in the middle of a file, without replacing it. */
async function writeInPlace(file, text) {
  const { size } = await fs.stat(file);
  const handle = await fs.open(file, "r+");
  try {
    await handle.write(Buffer.from(text), 0, text.length, size >> 1);
  } finally {
    await handle.close();
  }
}

/** Deletes a volume's folder, once nothing has files in it open. */
async function cleanUp(root) {
  const state = path.join(root, "main", ".checkpoint");
  const read = async (name) =>
    JSON.parse(await fs.readFile(path.join(state, name), "utf8"));
  // The headless daemon would otherwise stay until it has idled a while.
  await read("ephemeral.json")
    .then(({ pid }) => process.kill(pid))
    .catch(() => undefined);
  await read("workspace.json")
    .then(({ id, daemonId }) =>
      daemon("workspaces.ops.remove", { daemonId, workspaceId: id }),
    )
    .catch((error) => console.log(`Could not unlink main: ${error.message}`));

  // Not fs.rm's own retries, which multiply with each level of folders.
  const deadline = Date.now() + 30_000;
  for (;;) {
    try {
      await fs.rm(root, { recursive: true, force: true });
      return;
    } catch (error) {
      if (Date.now() >= deadline) {
        console.log(`Could not delete ${root}: ${error.message}`);
        return;
      }
      await sleep(1000);
    }
  }
}

const quiet = "--no-progress";

// ── MCP ──────────────────────────────────────────────────────────────────

/** A caller for the daemon's MCP tools, over the same HTTP an agent uses. */
async function startMcp() {
  const { url, lastError } = await daemon("mcp.setEnabled", { enabled: true });
  if (!url) throw new Error(`MCP did not start: ${lastError}`);
  let id = 0;
  return async (name, toolArgs) => {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: ++id,
        method: "tools/call",
        params: { name, arguments: toolArgs },
      }),
    });
    const { result, error } = await response.json();
    const text = result?.content?.[0]?.text ?? "";
    if (error || result.isError) {
      throw new Error(`${name}: ${error?.message ?? text}`);
    }
    return JSON.parse(text);
  };
}

async function checkMcp(source, folder, expected) {
  const call = await startMcp();
  const workspaceId = JSON.parse(
    await fs.readFile(path.join(source, ".checkpoint/workspace.json"), "utf8"),
  ).id;
  const daemonId = args["daemon-id"];
  const finish = async ({ jobId }) => {
    const deadline = Date.now() + 10 * 60_000;
    while (Date.now() < deadline) {
      const job = await call("jobs_getStatus", { jobId });
      if (job.status === "completed") return job.result;
      if (job.status === "failed") throw new Error(job.error);
      await sleep(500);
    }
    throw new Error("the job did not finish");
  };

  const created = await finish(
    await call("workspaces_worktrees_create", {
      daemonId,
      workspaceId,
      path: folder,
      include: ["/Config/"],
    }),
  );
  const { worktrees } = await call("workspaces_worktrees_list", { daemonId });
  check(
    "MCP creates and lists a worktree",
    worktrees.some((w) => w.workspaceId === created.workspaceId),
  );
  const target = { daemonId, workspaceId: created.workspaceId };
  await finish(
    await call("workspaces_worktrees_include", {
      ...target,
      include: ["/Source/"],
    }),
  );
  await checkTree(
    "MCP widens it",
    folder,
    only(expected, (f) => /^(Config|Source)\/|^\.chkignore$/.test(f)),
  );
  await call("workspaces_worktrees_remove", target);
  check("MCP removes it", !existsSync(folder));
}

// ── Headless ─────────────────────────────────────────────────────────────

/**
 * A folder laid out as the CLI expects its bundled daemon, which runs the
 * daemon built from this checkout instead.
 */
async function headlessDaemon(folder) {
  await fs.mkdir(folder, { recursive: true });
  const name = WIN ? "checkpoint-daemon.exe" : "checkpoint-daemon";
  if (WIN) await fs.copyFile(process.execPath, path.join(folder, name));
  else await fs.symlink(process.execPath, path.join(folder, name));
  const entry = path.join(repoRoot, "src/core/daemon/lib/bin.js");
  await fs.writeFile(
    path.join(folder, "daemon-bundle.cjs"),
    `import(require("node:url").pathToFileURL(${JSON.stringify(entry)}).href);\n`,
  );
  return folder;
}

async function checkHeadless(source, folder, expected, tools) {
  const env = { CHECKPOINT_DAEMON_BIN: await headlessDaemon(tools) };
  const run = (...commandArgs) =>
    chk(source, ["--no-daemon", ...commandArgs], env);

  const added = await run(
    "worktree",
    "add",
    folder,
    "--include",
    "/Config/",
    quiet,
  );
  if (!check("headless: creates a worktree", added.ok, added.text)) return;
  // Proof that the ephemeral daemon did it, not the resident one.
  check(
    "headless: through its own daemon",
    existsSync(path.join(source, ".checkpoint", "ephemeral.json")),
  );
  await checkTree(
    "headless: its files",
    folder,
    only(expected, (f) => /^Config\/|^\.chkignore$/.test(f)),
  );
  const removed = await run("worktree", "remove", folder);
  check(
    "headless: removes it",
    removed.ok && !existsSync(folder),
    removed.text,
  );
}

// ── One volume ───────────────────────────────────────────────────────────

/**
 * @param {Map<string, string> | null} expected What main holds, from the
 *   volume before; null on the first, which submits the project.
 * @returns What main holds afterwards.
 */
async function checkVolume({ label, clones, root }, slug, expected) {
  const main = path.join(root, "main");
  const one = path.join(root, "agent1");
  const two = path.join(root, "agent2");
  const sparse = path.join(root, "sparse");
  const branch = (name) => `${name}-${label.toLowerCase()}`;
  await fs.mkdir(main, { recursive: true });

  // ── 1. The source workspace ─────────────────────────────────────────
  if (expected === null) {
    // Windows' own tar: Git Bash's reads "C:" as a remote host.
    const tar = WIN
      ? path.join(process.env.SystemRoot, "System32", "tar.exe")
      : "tar";
    execFileSync(tar, ["-xf", path.resolve(args.tarball), "-C", main]);
    await fs.writeFile(
      path.join(main, ".chkignore"),
      IGNORED.map((name) => `${name}\n`).join(""),
    );
    const init = await chk(main, ["init", slug]);
    need("chk init", init.ok, init.text);
    await sleep(5000);
    const add = await chk(main, ["add", "."]);
    need("chk add", add.ok, add.text.slice(-2000));
    const submit = await chk(main, ["submit", "-m", "the project", quiet]);
    need("chk submit", submit.ok, submit.text.slice(-2000));
    measured("submit", seconds(submit.ms));
    const pull = await chk(main, ["pull", quiet]);
    need("chk pull", pull.ok, pull.text);
    expected = await snapshot(main);
  } else {
    const init = await chk(main, ["init", slug]);
    need("chk init", init.ok, init.text);
    const pull = await chk(main, ["pull", quiet]);
    need("chk pull", pull.ok, pull.text.slice(-2000));
    measured("pull of the whole project", seconds(pull.ms));
    await checkTree("the pulled workspace", main, expected);
  }
  await checkClean("the source workspace has nothing pending", main);
  for (const file of [ASSET, TEXT]) {
    need(`the project has ${file}`, expected.has(file));
  }
  const code = [...expected.keys()].find((f) => /^Source\/.*\.cpp$/.test(f));
  need("the project has C++ source", code !== undefined);
  const treeBytes = await sizeOf(main, expected.keys());
  measured("project", `${expected.size} files, ${mb(treeBytes)}`);

  // ── 2. Three worktrees at once ──────────────────────────────────────
  const textEdit = "edited in the source workspace, never submitted\n";
  await fs.writeFile(path.join(main, TEXT), textEdit);

  const before = await freeSpace(root);
  const [first, second, third] = await Promise.all([
    chk(main, ["worktree", "add", one, "-b", branch("agent1"), quiet]),
    chk(main, ["worktree", "add", two, "-b", branch("agent2"), quiet]),
    chk(main, ["worktree", "add", sparse, "--include", "Source/**", quiet]),
  ]);
  const used = before - (await freeSpace(root));
  need("creates a full worktree", first.ok, first.text);
  need("creates a second at the same time", second.ok, second.text);
  need("creates a sparse one at the same time", third.ok, third.text);
  measured(
    "creating all three",
    seconds(Math.max(first.ms, second.ms, third.ms)),
  );
  measured("disk used by all three", mb(used));

  const says = /sharing disk space/.test(first.text);
  if (clones) {
    check(
      "they share the source's disk space",
      says && used < treeBytes * 0.25,
      `${mb(used)} used for a ${mb(treeBytes)} project\n${first.text}`,
    );
  } else {
    check("it does not claim to share disk space", !says, first.text);
  }

  const isSource = (f) => /^Source\/|^\.chkignore$/.test(f);
  await checkTree("the full worktree", one, expected);
  await checkTree("the sparse worktree", sparse, only(expected, isSource));
  // Build output, which the project's ignore file covers from the start.
  for (const folder of [one, two, sparse]) {
    await fs.mkdir(path.join(folder, "Binaries"), { recursive: true });
    await fs.writeFile(path.join(folder, "Binaries", "built.bin"), "built");
  }
  for (const [name, folder] of [
    ["full", one],
    ["second", two],
    ["sparse", sparse],
  ]) {
    await checkClean(`the ${name} worktree has nothing pending`, folder);
  }

  // ── 3. Work stays apart ─────────────────────────────────────────────
  const out = await chk(one, ["checkout", ASSET]);
  check("checks out a binary asset", out.ok, out.text);
  const refused = await chk(two, ["checkout", ASSET]);
  check("the same asset is refused elsewhere", !refused.ok, refused.text);

  await writeInPlace(path.join(one, ASSET), `CHANGED ON ${label}`);
  const assetHash = await hashFile(path.join(one, ASSET));
  check("the write changed the file", assetHash !== expected.get(ASSET));
  for (const [name, folder] of [
    ["the source workspace", main],
    ["the other worktree", two],
  ]) {
    check(
      `writing in place did not change ${name}`,
      (await hashFile(path.join(folder, ASSET))) === expected.get(ASSET),
    );
  }

  await fs.appendFile(path.join(two, code), "// changed by agent 2\n");
  for (const [name, folder, file] of [
    ["agent1", one, ASSET],
    ["agent2", two, code],
  ]) {
    const added = await chk(folder, ["add", "-b", branch(name), file]);
    const submitted = await chk(folder, [
      ...["submit", "-b", branch(name), "-m", `work by ${name}`],
      quiet,
    ]);
    need(
      `${name} submits to its own branch`,
      added.ok && submitted.ok,
      `${added.text}\n${submitted.text}`,
    );
  }

  // ── 4. Sparse stays sparse, and can be widened ──────────────────────
  const switched = await chk(sparse, ["switch", branch("agent1")]);
  check("switches the sparse worktree", switched.ok, switched.text);
  await checkTree(
    "it is as sparse as before",
    sparse,
    only(expected, isSource),
  );

  const beforeInclude = await freeSpace(root);
  const include = await chk(sparse, [
    ...["worktree", "include", `${ASSET_FOLDER}/**`],
    quiet,
  ]);
  check("chk worktree include", include.ok, include.text);
  measured("include", seconds(include.ms));
  measured("disk used by include", mb(beforeInclude - (await freeSpace(root))));
  const onBranch = new Map(expected).set(ASSET, assetHash);
  await checkTree(
    `it adds ${ASSET_FOLDER}, at the branch's version, and nothing else`,
    sparse,
    only(onBranch, (f) => isSource(f) || f.startsWith(`${ASSET_FOLDER}/`)),
  );
  await checkClean("nothing is pending after it", sparse);

  // ── 5. Removal and merging ──────────────────────────────────────────
  await fs.writeFile(path.join(two, "Source", "unsaved.cpp"), "// only here\n");
  const guarded = await chk(main, ["worktree", "remove", two]);
  check(
    "refuses to remove unsubmitted work",
    !guarded.ok && existsSync(path.join(two, "Source", "unsaved.cpp")),
    guarded.text,
  );
  for (const [name, folder, ...flags] of [
    ["removes it when forced", two, "--force"],
    ["removes a worktree with everything submitted", one],
    ["removes the sparse worktree", sparse],
  ]) {
    const removed = await chk(main, ["worktree", "remove", folder, ...flags]);
    check(name, removed.ok && !existsSync(folder), removed.text);
  }

  const merge = await chk(main, ["merge", branch("agent1")]);
  check("merges the removed worktree's branch", merge.ok, merge.text);
  expected = onBranch;
  check(
    "the merge brought its work in",
    (await hashFile(path.join(main, ASSET))) === assetHash,
  );
  check(
    "the source workspace kept its own edit throughout",
    (await fs.readFile(path.join(main, TEXT), "utf8")) === textEdit,
  );

  // ── 6. MCP and headless ─────────────────────────────────────────────
  await checkMcp(main, path.join(root, "mcp"), expected);
  await checkHeadless(
    main,
    path.join(root, "headless"),
    expected,
    path.join(root, "headless-daemon"),
  );
  return expected;
}

// ── Run ──────────────────────────────────────────────────────────────────

const stamp = Date.now().toString(36);
const org = await app("org.createOrg", { name: `worktrees-${stamp}` });
await app("repo.createRepo", { name: "project", orgId: org.id });

let expected = null;
for (const volume of volumes) {
  group = volume.label;
  console.log(`\n${"═".repeat(70)}\n  ${volume.label}: ${volume.root}\n`);
  if (existsSync(volume.root)) {
    throw new Error(`${volume.root} already exists`);
  }
  await fs.mkdir(volume.root, { recursive: true });
  try {
    expected = await checkVolume(
      volume,
      `worktrees-${stamp}/project`,
      expected,
    );
  } catch (error) {
    check("ran to the end", false, error.stack ?? String(error));
  }
  // The next volume may need the space.
  await cleanUp(volume.root);
  // Without a whole project submitted there is nothing for the rest to pull.
  if (expected === null) break;
}

const summary = [
  `## Worktrees on ${process.platform}: ${failures === 0 ? "all checks passed" : `${failures} check(s) failed`}`,
  "",
  "| Volume | Measured | |",
  "| --- | --- | --- |",
  ...measurements.map((m) => `| ${m.group} | ${m.what} | ${m.value} |`),
  "",
  "| Volume | Check | Result |",
  "| --- | --- | --- |",
  ...report.map(
    (r) => `| ${r.group} | ${r.what} | ${r.ok ? "passed" : "**FAILED**"} |`,
  ),
  "",
].join("\n");
if (process.env.GITHUB_STEP_SUMMARY) {
  await fs.appendFile(process.env.GITHUB_STEP_SUMMARY, summary);
}
console.log(
  `\n${report.length - failures} passed, ${failures} failed, on ${volumes.map((v) => v.label).join(", ")}`,
);
for (const r of report)
  if (!r.ok) console.log(`  FAILED  ${r.group}: ${r.what}`);
process.exit(failures === 0 ? 0 : 1);
