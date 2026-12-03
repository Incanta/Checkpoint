#!/usr/bin/env node

// Full lifecycle test of Checkpoint + Horde + Team Sync, the way a studio's Unreal workflow uses
// them, with the engine simulated (engine/Engine/Build/BatchFiles/RunUAT.sh stands in for UAT). The
// project links three other repos (teamsync.yaml linkedRepos), each pinned per changelist: the
// engine, required, somewhere on disk each person chooses, as a studio's engine branch would be; a
// shared plugin, required, mounted inside the project like a submodule; and source art, also
// mounted inside, off unless a workspace turns it on.
//
// The clients: A, a content creator; B, QA; C, an engine programmer who always compiles their own
// binaries and, with no engine CI, uploads the engine's for everyone; D, a game programmer who saves
// time with the prebuilt engine and game binaries but builds them when they must.
//
//    1. Checkpoint repos are set up: the engine, the shared plugin, the source art, and the project
//       (teamsync.yaml with "binaries" and "screenshots" artifact channels, pinning the other three).
//    2. Horde is set up with the Checkpoint plugin and a stream on the project (the workflow's job).
//    3. Clients A to D pull with Team Sync. The required engine stops a pull until it is set up;
//       then each gets the engine at its pin along with the project, and the shared plugin in its
//       folder with nothing to set up. Only Client A turns on the source art. Client D takes the
//       engine's binaries, picked from the project's settings: D's rows are greyed until Client C
//       builds the engine and uploads them, and then D's pull brings them in.
//    4. Client A submits a change.
//    5. Horde builds it: a real agent syncs the changelist, its pinned engine, and the shared plugin
//       (but not the source art) through the Checkpoint JobDriver, and runs "Compile Game", then
//       "Run Tests".
//    6. Client B sees the new changelist with the Compile badge started but not finished, and B and
//       C pull it mid-build; B's row is greyed (no binaries yet).
//    7. Horde uploads the binaries, and keeps going before finishing: while the Compile badge is
//       still STARTING, Client B's pull must not apply them.
//    8. Client B sees Compile succeed (and Tests end with a warning) and pulls the changelist with
//       its binaries.
//    9. Client B adds screenshots to the changelist by hand.
//   10. Client A pulls the changelist and gets binaries and screenshots.
//   11. Client A marks the changelist good, and Client B sees the vote.
//   12. Client C (who builds their own binaries) syncs throughout and never gets the binaries, but
//       does get the screenshots.
//   13. A content-only changelist after a good build keeps that build's binaries.
//   14. A build that fails after uploading never hands out its binaries.
//   15. Client B investigates the failure, votes it bad, and comments; Client A sees all three.
//   16. "Sync latest good" lands on the last good build, not the broken head.
//   17. A fixed build adds a plugin binary; QA syncs back to an older build and loses it.
//   18. A cancelled build doesn't leave its badge stuck at STARTING.
//   19. Client C upgrades the engine (the pin moves): the project's rows grey out, every client's
//       engine moves, and the agent builds against the new engine. Client D's row stays greyed
//       after the game build until C uploads the new engine's binaries.
//   20. Team Sync shows who is synced where, and the linked repos are still where each client put
//       them.
//   21. Client D changes the game and builds it locally over the downloaded binaries; the next sync
//       puts the prebuilt ones back, and keeps D's code change.
//
// Two phases, so the repos exist before Horde starts and reads its stream config:
//
//   node lifecycle-test.mjs seed --state <file> --workdir <dir>
//     Creates the repos and the three users, and submits the linked repos and the project from
//     Client A's workspaces. Needs CHECKPOINT_API_TOKEN: the Horde service account's token, a member of
//     horde-ci-org.
//
//   node lifecycle-test.mjs run --state <file> --gate-file <path> [--horde <url>]
//     Steps 3 to 21. The Horde agent must run with LIFECYCLE_GATE_FILE=<path>. The fake RunUAT reads
//     files named "<path>.<CL>.<name>" that this script writes, to hold a changelist's build
//     ("hold", released by "go" and "finish") or fail it after uploading ("fail"). The script orders
//     the builds by these files, not by sleeps.
//
// Everything goes through the running app (:13000) and daemon (~/.checkpoint/daemon.json), the
// same HTTP APIs the desktop client uses. Each client is its own user (dev login) with its own
// daemon id, so votes and synced-user lists are per person.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const ORG_NAME = "horde-ci-org";
const REPO_NAME = "lifecycle-repo";
const ENGINE_REPO_NAME = "lifecycle-engine";
const SHARED_PLUGIN_REPO_NAME = "lifecycle-plugin";
const ART_REPO_NAME = "lifecycle-art";
const BRANCH = "main";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const TEMPLATE_DIR = path.join(HERE, "repo");
const ENGINE_TEMPLATE_DIR = path.join(HERE, "engine");
const SHARED_PLUGIN_TEMPLATE_DIR = path.join(HERE, "plugin");
const ART_TEMPLATE_DIR = path.join(HERE, "art");

const BINARIES = ["Game/Binaries/Linux/LifecycleGame", "Game/Binaries/Linux/libLifecycleGame.so"];
const PLUGIN_BINARY = "Game/Binaries/Linux/libNewPlugin.so";
const SHARED_PLUGIN_BINARY = "Game/Binaries/Linux/libSharedPlugin.so";
const SOURCE_FILE = "Game/Source/LifecycleGame/LifecycleGame.cpp";
const MAP_FILE = "Game/Content/Maps/Main.umap";
const ENGINE_VERSION_FILE = "Engine/Build/Build.version";
// The engine's binaries, built by Client C on their own machine and uploaded (no engine CI).
const ENGINE_BINARIES_TYPE = "engine-binaries";
const ENGINE_BINARY = "Engine/Binaries/Linux/UnrealEditor";
// Nested linked repos (teamsync.yaml `path`), as the project's workspace sees them.
const SHARED_PLUGIN_FILE = "Game/Plugins/SharedPlugin/Version.txt";
const ART_FILE = "Art/Characters/Hero.psd";
/** The pin placeholders in the template's teamsync.yaml, by linked repo. */
const PIN_PLACEHOLDERS = {
  [ENGINE_REPO_NAME]: "changelist: 0 # ENGINE_PIN",
  [SHARED_PLUGIN_REPO_NAME]: "changelist: 0 # PLUGIN_PIN",
  [ART_REPO_NAME]: "changelist: 0 # ART_PIN",
};

const { positionals, values: args } = parseArgs({
  allowPositionals: true,
  options: {
    state: { type: "string" },
    workdir: { type: "string" },
    "gate-file": { type: "string" },
    "app-url": { type: "string", default: "http://localhost:13000" },
    "daemon-url": { type: "string" },
    horde: { type: "string", default: "http://localhost:13340" },
    stream: { type: "string", default: "checkpoint-ci-lifecycle" },
    template: { type: "string", default: "lifecycle-build" },
    "build-timeout": { type: "string", default: "900" },
  },
});

const phase = positionals[0];
const APP_URL = args["app-url"].replace(/\/$/, "");
const HORDE_URL = args.horde.replace(/\/$/, "");
const DAEMON_URL = (args["daemon-url"] ?? defaultDaemonUrl()).replace(/\/$/, "");
const BUILD_TIMEOUT_MS = Number(args["build-timeout"]) * 1000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function defaultDaemonUrl() {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(os.homedir(), ".checkpoint", "daemon.json"), "utf-8"));
    if (typeof parsed.daemonPort === "number") return `http://localhost:${parsed.daemonPort}`;
  } catch {
    // fall through
  }
  return "http://localhost:13010";
}

// ─── Reporting ───────────────────────────────────────────────────────

let currentStep = "";
function step(title) {
  currentStep = title;
  console.log(`\n━━ ${title}`);
}
function ok(message) {
  console.log(`  ✓ ${message}`);
}
function info(message) {
  console.log(`    ${message}`);
}
function assert(condition, message, detail) {
  if (!condition) {
    const error = new Error(`${message}${detail === undefined ? "" : `\n${typeof detail === "string" ? detail : JSON.stringify(detail, null, 2)}`}`);
    error.assertion = true;
    throw error;
  }
  ok(message);
}

async function waitFor(description, probe, { timeoutMs = 120_000, intervalMs = 2_000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await probe();
    if (last?.done) return last.value;
    await sleep(intervalMs);
  }
  throw new Error(`Timed out after ${Math.round(timeoutMs / 1000)}s waiting for ${description}${last?.detail ? `\nLast seen: ${typeof last.detail === "string" ? last.detail : JSON.stringify(last.detail, null, 2)}` : ""}`);
}

// ─── HTTP ────────────────────────────────────────────────────────────

// tRPC over HTTP with superjson: request `{ "0": { json } }`, response `[ { result: { data: { json } } } ]`.
async function trpc(base, procedure, input, { method = "GET", headers = {} } = {}) {
  const envelope = JSON.stringify({ 0: { json: input } });
  const url = method === "GET" ? `${base}/${procedure}?batch=1&input=${encodeURIComponent(envelope)}` : `${base}/${procedure}?batch=1`;
  const res = await fetch(url, {
    method,
    headers: { "Content-Type": "application/json", ...headers },
    body: method === "GET" ? undefined : envelope,
  });
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    throw new Error(`${procedure}: HTTP ${res.status}, non-JSON body: ${text.slice(0, 500)}`);
  }
  const item = Array.isArray(body) ? body[0] : body;
  if (!res.ok || item?.error) {
    const message = item?.error?.json?.message ?? item?.error?.message ?? text.slice(0, 500);
    throw new Error(`${procedure}: ${message}`);
  }
  return item?.result?.data?.json;
}

function appAs(token) {
  const headers = { Authorization: `Bearer ${token}` };
  return {
    query: (proc, input) => trpc(`${APP_URL}/api/trpc`, proc, input, { headers }),
    mutate: (proc, input) => trpc(`${APP_URL}/api/trpc`, proc, input, { method: "POST", headers }),
  };
}

const daemon = {
  query: (proc, input) => trpc(DAEMON_URL, proc, input),
  mutate: (proc, input) => trpc(DAEMON_URL, proc, input, { method: "POST" }),
};

async function horde(method, route, body) {
  const res = await fetch(`${HORDE_URL}${route}`, {
    method,
    headers: body ? { "Content-Type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    // leave null
  }
  return { status: res.status, json, text };
}

// ─── Users ───────────────────────────────────────────────────────────

const AUTH_PATH = path.join(os.homedir(), ".checkpoint", "auth.json");

function readAuth() {
  try {
    const auth = JSON.parse(fs.readFileSync(AUTH_PATH, "utf8"));
    auth.users ??= {};
    return auth;
  } catch {
    return { users: {} };
  }
}

function tokenFor(daemonId) {
  const token = readAuth().users[daemonId]?.apiToken;
  if (!token) throw new Error(`No token in ${AUTH_PATH} for daemon id ${daemonId}`);
  return token;
}

// Dev login as `email`, registered under `daemonId` in ~/.checkpoint/auth.json, which is where the
// daemon looks up the credentials for that daemon id.
async function devLogin(email, daemonId) {
  const result = await trpc(`${APP_URL}/api/trpc`, "auth.devLogin", { email, deviceCode: daemonId, tokenName: `lifecycle-${daemonId}` }, { method: "POST" });
  if (!result?.apiToken) throw new Error(`dev login for ${email} returned no token`);
  const auth = readAuth();
  auth.users[daemonId] = { endpoint: APP_URL, apiToken: result.apiToken };
  fs.mkdirSync(path.dirname(AUTH_PATH), { recursive: true });
  fs.writeFileSync(AUTH_PATH, JSON.stringify(auth, null, 2));
  return result.apiToken;
}

// ─── Daemon operations ───────────────────────────────────────────────

async function waitForJob(jobId, what, timeoutMs = 5 * 60_000) {
  return waitFor(
    what,
    async () => {
      const job = await daemon.query("jobs.getStatus", { jobId });
      if (job.status === "completed") return { done: true, value: job };
      if (job.status === "failed" || job.status === "cancelled") {
        throw new Error(`${what} ${job.status}: ${job.error ?? "(no error text)"}`);
      }
      return { done: false, detail: job.step ?? job.status };
    },
    { timeoutMs, intervalMs: 500 },
  );
}

/** Creates a workspace of `repoId` for `client` at `where` (an object with path, gets workspaceId). */
async function createWorkspace(client, name, where = client, repoId = state.repoId) {
  fs.mkdirSync(where.path, { recursive: true });
  const { workspace } = await daemon.mutate("workspaces.ops.create", {
    daemonId: client.daemonId,
    name,
    repoId,
    path: where.path,
    defaultBranchName: BRANCH,
  });
  if (!workspace?.id) throw new Error(`workspaces.ops.create for ${name} returned no id`);
  where.workspaceId = workspace.id;
}

/**
 * What the desktop's Linked Repos settings do for a link that lives outside the project: create an
 * empty workspace of the engine at a folder the user picks, and link it. The next pull fills it.
 */
async function setUpEngine(client) {
  client.engine = { path: `${client.path}-engine` };
  const { workspace } = await daemon.mutate("workspaces.teamSync.createLinkedWorkspace", {
    daemonId: client.daemonId,
    workspaceId: client.workspaceId,
    repo: ENGINE_REPO_NAME,
    path: client.engine.path,
    name: `${client.key}-engine`,
  });
  client.engine.workspaceId = workspace.id;
}

async function setArtifactTypes(client, artifactTypes) {
  await daemon.mutate("workspaces.teamSync.updateSettings", {
    daemonId: client.daemonId,
    workspaceId: client.workspaceId,
    settings: { artifactTypes },
  });
}

/**
 * A Team Sync pull (the same daemon call the desktop's Sync button makes). Null = latest. Returns
 * the job's result: what it applied, including `artifacts` ({ applied, missing }).
 */
async function teamSyncPull(client, changelistId = null) {
  const { jobId } = await daemon.mutate("workspaces.sync.pull", {
    daemonId: client.daemonId,
    workspaceId: client.workspaceId,
    changelistId,
    filePaths: null,
    noProgress: true,
  });
  return (await waitForJob(jobId, `${client.name}'s pull`)).result ?? {};
}

async function submit(client, paths, message, where = client) {
  await daemon.query("workspaces.pending.refresh", { daemonId: client.daemonId, workspaceId: where.workspaceId });
  await daemon.mutate("workspaces.pending.stage", { daemonId: client.daemonId, workspaceId: where.workspaceId, paths });
  const { jobId } = await daemon.mutate("workspaces.pending.submit", {
    daemonId: client.daemonId,
    workspaceId: where.workspaceId,
    message,
    noProgress: true,
  });
  await waitForJob(jobId, `${client.name}'s submit "${message}"`);
}

async function syncStatus(client) {
  return daemon.query("workspaces.sync.getSyncStatus", {
    daemonId: client.daemonId,
    workspaceId: client.workspaceId,
    forceRefresh: true,
  });
}

/**
 * Team Sync's per-changelist metadata (badges, votes, artifact types, and how well the client's
 * binaries would match) as the client's daemon serves it. The daemon turns any app error into "no
 * metadata", so when it comes back empty this asks the app directly to surface the real error.
 */
async function changelistMeta(client, number) {
  const result = await daemon.query("workspaces.teamSync.getChangelistMeta", {
    daemonId: client.daemonId,
    workspaceId: client.workspaceId,
    changelistNumbers: [number],
  });
  const meta = result?.[String(number)];
  if (meta) return meta;
  const direct = await appAs(tokenFor(client.daemonId)).query("teamSync.getChangelistMeta", {
    repoId: state.repoId,
    changelistNumbers: [number],
  });
  return direct?.[String(number)] ?? null;
}

const badgeState = (meta, name) => meta?.badges?.find((b) => b.name === name)?.state ?? null;
/** The client's binaries status for a changelist: what greys its row out in the browser. */
const binariesOf = (meta) => meta?.binaries?.binaries ?? null;
/** The client's engine-binaries status at this changelist's engine pin (part of what greys a row). */
const engineBinariesOf = (meta) => meta?.linkedBinaries?.[ENGINE_REPO_NAME]?.[ENGINE_BINARIES_TYPE] ?? null;
/** Whether the client's browser greys this row: any binaries it takes would be stale. */
const isGreyed = (meta) =>
  [...Object.values(meta?.binaries ?? {}), ...Object.values(meta?.linkedBinaries ?? {}).flatMap((t) => Object.values(t))].some(
    (entry) => entry.status === "outdated" || entry.status === "none",
  );

/**
 * Client C, the engine programmer, builds the engine on their own machine and uploads its
 * binaries to the engine changelist they're at: the same daemon call `checkpoint artifact upload`
 * makes (and the Horde agent's build makes for the game), collecting what the engine's
 * teamsync.yaml selects for the type.
 */
async function uploadEngineBinaries(client, engineCl) {
  writeFile(client.engine, ENGINE_BINARY, `engine built by ${client.name} from engine changelist ${engineCl}\n`);
  const { jobId } = await daemon.mutate("workspaces.artifacts.upload", {
    daemonId: client.daemonId,
    workspaceId: client.engine.workspaceId,
    changelistNumber: engineCl,
    type: ENGINE_BINARIES_TYPE,
    modifications: [],
    message: `Engine binaries of engine changelist ${engineCl}`,
  });
  await waitForJob(jobId, `${client.name}'s engine binaries upload`);
}

/**
 * What the project's Sync Artifacts picker does for a linked repo's types: list each linked
 * repo's channels, and save the chosen ones on that linked workspace.
 */
async function pickLinkedArtifactTypes(client, repo, artifactTypes) {
  const linked = await daemon.query("workspaces.teamSync.getLinkedArtifacts", {
    daemonId: client.daemonId,
    workspaceId: client.workspaceId,
  });
  const link = linked.find((l) => l.repo === repo);
  if (!link) throw new Error(`${client.name}'s project picker lists no linked repo ${repo}: ${JSON.stringify(linked)}`);
  for (const type of artifactTypes) {
    if (!link.channels.some((c) => c.type === type)) throw new Error(`${repo}'s teamsync.yaml has no artifact type ${type}`);
  }
  await daemon.mutate("workspaces.teamSync.updateSettings", {
    daemonId: client.daemonId,
    workspaceId: link.workspaceId,
    settings: { artifactTypes },
  });
}

/** The changelist a pull's "binaries" came from, or null if it applied none. */
const appliedBinariesCl = (result) =>
  result?.artifacts?.applied?.find((a) => a.type === "binaries")?.changelistNumber ?? null;

async function headNumber(client, repoId = state.repoId) {
  const changelists = await appAs(tokenFor(client.daemonId)).query("changelist.getChangelists", {
    repoId,
    branchName: BRANCH,
    start: { number: null, timestamp: null },
    count: 5,
  });
  return Math.max(...changelists.map((cl) => cl.number));
}

// ─── Files ───────────────────────────────────────────────────────────

const exists = (where, rel) => fs.existsSync(path.join(where.path, rel));
const read = (where, rel) => fs.readFileSync(path.join(where.path, rel), "utf8");

function listFiles(root, base = root) {
  const files = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) files.push(...listFiles(full, base));
    else files.push(path.relative(base, full).split(path.sep).join("/"));
  }
  return files.sort();
}

function writeFile(where, rel, content) {
  const full = path.join(where.path, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

// ─── State shared between the phases ────────────────────────────────

let state;

function saveState() {
  fs.mkdirSync(path.dirname(args.state), { recursive: true });
  fs.writeFileSync(args.state, JSON.stringify(state, null, 2));
}

// ─── Phase: seed (step 1) ────────────────────────────────────────────

async function seed() {
  const serviceToken = process.env.CHECKPOINT_API_TOKEN;
  if (!serviceToken) throw new Error("CHECKPOINT_API_TOKEN (the Horde service account's token) is required for seed");
  if (!args.workdir) throw new Error("--workdir is required for seed");
  const service = appAs(serviceToken);
  const base = fs.mkdtempSync(path.join(args.workdir, "lifecycle-"));

  step("1. Set up the Checkpoint repos");

  // The org the integration tests' seed made, so the Horde service account can read the repos.
  const orgs = await service.query("org.myOrgs", undefined);
  let org = orgs.find((o) => o.name === ORG_NAME);
  if (!org) org = await service.mutate("org.createOrg", { name: ORG_NAME });
  const repo = await service.mutate("repo.createRepo", { name: REPO_NAME, orgId: org.id });
  const engineRepo = await service.mutate("repo.createRepo", { name: ENGINE_REPO_NAME, orgId: org.id });
  const sharedPluginRepo = await service.mutate("repo.createRepo", { name: SHARED_PLUGIN_REPO_NAME, orgId: org.id });
  const artRepo = await service.mutate("repo.createRepo", { name: ART_REPO_NAME, orgId: org.id });
  if (!repo?.id || !engineRepo?.id || !sharedPluginRepo?.id || !artRepo?.id) throw new Error("repo.createRepo returned no id");
  ok(`created ${ORG_NAME}/${REPO_NAME} and its linked repos ${ENGINE_REPO_NAME}, ${SHARED_PLUGIN_REPO_NAME}, and ${ART_REPO_NAME}`);

  const stamp = Date.now();
  state = { repoId: repo.id, engineRepoId: engineRepo.id, repoName: `${ORG_NAME}/${REPO_NAME}`, base, clients: {} };
  for (const [key, label] of [
    ["a", "Client A (content creator)"],
    ["b", "Client B (QA)"],
    ["c", "Client C (engine programmer)"],
    ["d", "Client D (game programmer)"],
  ]) {
    const email = `lifecycle-${key}@checkpoint.dev`;
    const daemonId = `lifecycle-${key}-${stamp}`;
    await devLogin(email, daemonId);
    await service.mutate("org.addUserToOrg", { orgId: org.id, userEmail: email, role: "MEMBER" }).catch((error) => {
      // A rerun against the same database finds them already there.
      if (!/already/i.test(error.message)) throw error;
    });
    state.clients[key] = { key, name: label, email, daemonId, path: path.join(base, `client-${key}`) };
  }
  ok("logged in Clients A to D as their own users, members of the org");

  // The engine, from Client A's engine workspace.
  const a = state.clients.a;
  a.engine = { path: `${a.path}-engine` };
  await createWorkspace(a, "a-engine", a.engine, engineRepo.id);
  fs.cpSync(ENGINE_TEMPLATE_DIR, a.engine.path, { recursive: true });
  const engineFiles = listFiles(ENGINE_TEMPLATE_DIR);
  await submit(a, engineFiles, "Lifecycle engine 5.0", a.engine);
  state.enginePin = await headNumber(a, engineRepo.id);
  ok(`Client A submitted the engine (${engineFiles.length} files) as changelist ${state.enginePin} of ${ENGINE_REPO_NAME}`);

  // The shared plugin and the source art, each submitted from a scratch workspace of A's. The
  // project mounts both inside itself, so its own workspaces get them through Team Sync.
  const pins = { [ENGINE_REPO_NAME]: state.enginePin };
  for (const [name, repoId, template] of [
    [SHARED_PLUGIN_REPO_NAME, sharedPluginRepo.id, SHARED_PLUGIN_TEMPLATE_DIR],
    [ART_REPO_NAME, artRepo.id, ART_TEMPLATE_DIR],
  ]) {
    const scratch = { path: path.join(base, `seed-${name}`) };
    await createWorkspace(a, `seed-${name}`, scratch, repoId);
    fs.cpSync(template, scratch.path, { recursive: true });
    await submit(a, listFiles(template), `${name}: initial`, scratch);
    pins[name] = await headNumber(a, repoId);
    ok(`Client A submitted ${name} as changelist ${pins[name]}`);
  }

  // The project, pinning all three, from Client A's project workspace, linked to A's engine.
  await createWorkspace(a, "lifecycle-client-a");
  fs.cpSync(TEMPLATE_DIR, a.path, { recursive: true });
  const configPath = path.join(a.path, "teamsync.yaml");
  let config = fs.readFileSync(configPath, "utf8");
  for (const [name, placeholder] of Object.entries(PIN_PLACEHOLDERS)) {
    if (!config.includes(placeholder)) throw new Error(`teamsync.yaml has no "${placeholder}" to replace`);
    config = config.replace(placeholder, `changelist: ${pins[name]}`);
  }
  fs.writeFileSync(configPath, config);
  await daemon.mutate("workspaces.teamSync.setLinkedWorkspace", {
    daemonId: a.daemonId,
    workspaceId: a.workspaceId,
    repo: ENGINE_REPO_NAME,
    mode: "follow-pin",
    linkedWorkspaceId: a.engine.workspaceId,
  });
  const files = listFiles(TEMPLATE_DIR);
  await submit(a, files, "Lifecycle: initial project");
  state.initialChangelist = await headNumber(a);
  ok(`Client A submitted the project (${files.length} files) as changelist ${state.initialChangelist}, pinning the engine at ${state.enginePin}`);

  saveState();
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `LIFECYCLE_REPO_ID=${repo.id}\nLIFECYCLE_REPO=${state.repoName}\n`);
  }
}

// ─── Horde ───────────────────────────────────────────────────────────

async function hordeJob(jobId) {
  const { status, json, text } = await horde("GET", `/api/v1/jobs/${jobId}`);
  if (status !== 200) throw new Error(`GET /api/v1/jobs/${jobId}: HTTP ${status} ${text.slice(0, 500)}`);
  return json;
}

function describeJob(job) {
  const steps = (job.batches ?? []).flatMap((batch) =>
    (batch.steps ?? []).map((s) => `${s.name}: ${s.state}/${s.outcome}${batch.error && batch.error !== "None" ? ` (batch error ${batch.error})` : ""}`),
  );
  return `job ${job.id} ${job.state}; ${steps.length ? steps.join(", ") : `batches: ${JSON.stringify(job.batches ?? [])}`}`;
}

const jobStep = (job, name) => (job.batches ?? []).flatMap((batch) => batch.steps ?? []).find((s) => s.name === name);

let controlPrefix;
/** The files the fake RunUAT reads to steer one changelist's build (see its header). */
const control = (change, name) => `${controlPrefix}.${change}.${name}`;
const touch = (file) => fs.writeFileSync(file, `written by the lifecycle test at ${new Date().toISOString()}\n`);

/** Starts a Horde build of `change` once Horde has ingested it. `hold` makes RunUAT wait for go/finish. */
async function startBuild(change, { hold = false } = {}) {
  await waitFor(
    `Horde to ingest changelist ${change}`,
    async () => {
      const res = await horde("GET", `/api/v1/streams/${args.stream}/changes/${change}`);
      return { done: res.status === 200, detail: `HTTP ${res.status}` };
    },
    { timeoutMs: 120_000 },
  );
  if (hold) touch(control(change, "hold"));
  const created = await horde("POST", "/api/v1/jobs", {
    streamId: args.stream,
    templateId: args.template,
    commitId: String(change),
    name: `Lifecycle build of changelist ${change}`,
  });
  assert(created.status === 200 && created.json?.id, `created a Horde job for changelist ${change}`, created.text.slice(0, 1000));
  info(`${HORDE_URL}/job/${created.json.id}`);
  return created.json.id;
}

async function waitForJobComplete(jobId) {
  return waitFor(
    `Horde job ${jobId} to complete`,
    async () => {
      const job = await hordeJob(jobId);
      return { done: job.state === "Complete", value: job, detail: describeJob(job) };
    },
    { timeoutMs: BUILD_TIMEOUT_MS, intervalMs: 3_000 },
  );
}

/** Waits until a client sees the Compile badge in `predicate`'s state, failing early if the job ends first. */
async function waitForBadge(client, change, jobId, name, predicate, what, timeoutMs = BUILD_TIMEOUT_MS) {
  return waitFor(
    what,
    async () => {
      const job = jobId ? await hordeJob(jobId) : null;
      const meta = await changelistMeta(client, change);
      if (predicate(badgeState(meta, name))) return { done: true, value: meta };
      if (job?.state === "Complete") throw new Error(`Horde job finished before ${what}: ${describeJob(job)}; badges ${JSON.stringify(meta?.badges ?? [])}`);
      return { done: false, detail: `${job ? describeJob(job) : ""}; badges ${JSON.stringify(meta?.badges ?? [])}` };
    },
    { timeoutMs, intervalMs: 3_000 },
  );
}

/** Waits until the build has attached binaries to `change`, with the job still running. */
async function waitForUpload(client, change, jobId) {
  return waitFor(
    `binaries attached to changelist ${change}`,
    async () => {
      const job = await hordeJob(jobId);
      if (job.state === "Complete") throw new Error(`Horde job finished before the binaries were seen: ${describeJob(job)}`);
      const meta = await changelistMeta(client, change);
      return { done: meta.artifactTypes.includes("binaries"), value: meta, detail: { badges: meta?.badges, artifactTypes: meta?.artifactTypes } };
    },
    { timeoutMs: 120_000 },
  );
}

// ─── Phase: run (steps 3 to 20) ──────────────────────────────────────

async function run() {
  state = JSON.parse(fs.readFileSync(args.state, "utf8"));
  controlPrefix = args["gate-file"];
  if (!controlPrefix) throw new Error("--gate-file is required for run (and the agent needs LIFECYCLE_GATE_FILE set to it)");
  fs.mkdirSync(path.dirname(controlPrefix), { recursive: true });

  const { a, b, c, d } = state.clients;

  // ── 3 ──
  step("3. Clients A to D pull with Team Sync");
  await createWorkspace(b, "lifecycle-client-b");
  await createWorkspace(c, "lifecycle-client-c");
  await createWorkspace(d, "lifecycle-client-d");
  // A, B, and D take both of the project's artifact channels. C builds their own binaries, so only
  // takes screenshots.
  await setArtifactTypes(a, ["binaries", "screenshots"]);
  await setArtifactTypes(b, ["binaries", "screenshots"]);
  await setArtifactTypes(c, ["screenshots"]);
  await setArtifactTypes(d, ["binaries", "screenshots"]);

  // The engine is required: a pull stops, moving nothing, until it is set up.
  const blocked = await teamSyncPull(c).then(
    () => null,
    (error) => error,
  );
  assert(
    blocked && /required linked repos are not ready[\s\S]*lifecycle-engine/.test(blocked.message),
    "Client C's first pull stops until the required engine is set up",
    blocked?.message ?? "the pull succeeded",
  );
  assert(!exists(c, SOURCE_FILE), "and nothing was synced");

  for (const client of [b, c, d]) await setUpEngine(client);
  ok("Clients B, C, and D set up their engine workspaces from Team Sync");
  for (const client of [a, b, c, d]) await teamSyncPull(client);
  for (const client of [b, c, d]) {
    assert(exists(client, MAP_FILE) && exists(client, SOURCE_FILE) && exists(client, "teamsync.yaml"), `${client.name} has the project at changelist ${state.initialChangelist}`);
    assert(read(client.engine, ENGINE_VERSION_FILE).includes("5.0"), `${client.name} has the engine at its pin (${state.enginePin})`);
  }
  // The shared plugin is a required nested link: every workspace gets it in its folder, with
  // nothing to set up. The source art is off by default: nobody has it yet.
  for (const client of [a, b, c, d]) {
    assert(exists(client, SHARED_PLUGIN_FILE) && read(client, SHARED_PLUGIN_FILE).includes("1.0"), `${client.name} has the shared plugin, mounted at Game/Plugins/SharedPlugin`);
    assert(!exists(client, ART_FILE), `${client.name} has no source art (off by default)`);
  }

  // Client A, a content creator, turns the source art on; the next pull creates it in its folder.
  await daemon.mutate("workspaces.teamSync.setLinkedWorkspace", {
    daemonId: a.daemonId,
    workspaceId: a.workspaceId,
    repo: ART_REPO_NAME,
    mode: "follow-pin",
    linkedWorkspaceId: null,
  });
  await teamSyncPull(a);
  assert(exists(a, ART_FILE), "Client A turned the source art on, and the pull brought it in at Art/");
  for (const client of [b, c, d]) await teamSyncPull(client);
  assert([b, c, d].every((client) => !exists(client, ART_FILE)), "Clients B, C, and D still have no source art");

  // Client D also takes the engine's binaries, picked in the project's Sync Artifacts dialog (saved
  // on D's engine workspace). Nobody has built the engine yet, so D's rows are greyed.
  await pickLinkedArtifactTypes(d, ENGINE_REPO_NAME, [ENGINE_BINARIES_TYPE]);
  const noEngineMeta = await changelistMeta(d, state.initialChangelist);
  assert(engineBinariesOf(noEngineMeta)?.status === "none" && isGreyed(noEngineMeta), "Client D's row is greyed: no engine binaries exist yet", noEngineMeta.linkedBinaries);

  // Client C, the engine programmer, builds the engine and uploads its binaries: no CI involved.
  await uploadEngineBinaries(c, state.enginePin);
  ok(`Client C built the engine and uploaded its binaries to engine changelist ${state.enginePin}`);
  const engineMeta = await changelistMeta(d, state.initialChangelist);
  assert(engineBinariesOf(engineMeta)?.status === "exact", "Client D's engine binaries are now its pin's own", engineBinariesOf(engineMeta));
  await teamSyncPull(d);
  assert(read(d.engine, ENGINE_BINARY).includes(`engine changelist ${state.enginePin}`), "Client D's pull brought Client C's engine binaries into D's engine workspace");
  assert([a, b].every((client) => !exists(client.engine, ENGINE_BINARY)), "Clients A and B, who didn't pick them, have no engine binaries");
  saveState();

  // ── 4 ──
  step("4. Client A submits a change");
  writeFile(a, SOURCE_FILE, `${read(a, SOURCE_FILE)}\nint LifecycleGameFeature() { return 2; }\n`);
  writeFile(a, MAP_FILE, "simulated map asset, revision 2\n");
  await submit(a, [SOURCE_FILE, MAP_FILE], "Lifecycle: new gameplay feature and map tweak");
  const change = await headNumber(a);
  assert(change > state.initialChangelist, `Client A submitted changelist ${change}`);
  state.change = change;
  saveState();

  // ── 5 ──
  step(`5. Horde builds changelist ${change}`);
  const jobId = await startBuild(change, { hold: true });
  state.jobId = jobId;
  saveState();
  // The plugin posts Compile=STARTING once the graph is known. That takes the agent's lease, its
  // Checkpoint sync (project and engine), and the graph export first.
  const startedMeta = await waitForBadge(b, change, jobId, "Compile", (s) => s === "STARTING", `the Compile badge on changelist ${change} to start`);

  // ── 6 ──
  step("6. Client B sees the change, and a build that has started but not finished");
  const statusB = await syncStatus(b);
  assert(statusB.remoteHeadNumber === change && statusB.changelistsToPull.includes(change), `Client B's Team Sync shows changelist ${change} to pull`, statusB);
  assert(badgeState(startedMeta, "Compile") === "STARTING", "Client B sees the Compile badge as STARTING");
  assert(!startedMeta.artifactTypes.includes("binaries"), "Client B sees no binaries on the changelist yet", startedMeta.artifactTypes);
  assert(binariesOf(startedMeta)?.status === "none", "Client B's row is greyed: there are no binaries to sync", binariesOf(startedMeta));
  assert((await hordeJob(jobId)).state !== "Complete", "the Horde job is still running");

  // B and C sync mid-build: both get the new source and content, and neither gets binaries.
  for (const client of [b, c]) {
    await teamSyncPull(client);
    assert(read(client, MAP_FILE).includes("revision 2"), `${client.name} pulled changelist ${change} mid-build`);
    assert(BINARIES.every((rel) => !exists(client, rel)), `${client.name} has no binaries`);
  }

  // ── 7 ──
  step("7. Horde uploads the binaries to the changelist, then finishes the build");
  touch(control(change, "go"));
  // RunUAT compiles, uploads, and holds before finishing: the binaries are on the changelist but
  // the Compile badge is still STARTING, as in a real build whose later nodes are still running.
  const uploadedMeta = await waitForUpload(b, change, jobId);
  ok("the build attached binaries to the changelist");
  assert(badgeState(uploadedMeta, "Compile") === "STARTING", "the Compile badge is still STARTING after the upload", uploadedMeta.badges);
  assert(binariesOf(uploadedMeta)?.status === "none", "Client B's row stays greyed: the attached binaries aren't good yet", binariesOf(uploadedMeta));
  // The binaries channel requires a successful Compile badge, so Team Sync must not apply binaries
  // that are attached but not yet good.
  await teamSyncPull(b);
  assert(BINARIES.every((rel) => !exists(b, rel)), "Client B gets no binaries while the Compile badge is STARTING");

  touch(control(change, "finish"));
  const finishedJob = await waitForJobComplete(jobId);
  assert(jobStep(finishedJob, "Compile Game")?.outcome === "Success", "the Compile Game step succeeded", describeJob(finishedJob));
  assert(jobStep(finishedJob, "Run Tests")?.outcome === "Warnings", "the Run Tests step finished with warnings", describeJob(finishedJob));

  // ── 8 ──
  step("8. Client B sees the finished build and pulls the changelist with its binaries");
  const finishedMeta = await waitFor(
    `the Compile badge on changelist ${change} to succeed, and Tests to finish`,
    async () => {
      const meta = await changelistMeta(b, change);
      return {
        done: badgeState(meta, "Compile") === "SUCCESS" && badgeState(meta, "Tests") !== "STARTING" && badgeState(meta, "Tests") !== null,
        value: meta,
        detail: { badges: meta?.badges, artifactTypes: meta?.artifactTypes },
      };
    },
    { timeoutMs: 60_000 },
  );
  assert(badgeState(finishedMeta, "Compile") === "SUCCESS", "Client B sees the Compile badge as SUCCESS");
  assert(badgeState(finishedMeta, "Tests") === "WARNING", "Client B sees the Tests badge as WARNING", finishedMeta.badges);
  assert(binariesOf(finishedMeta)?.status === "exact", "Client B's row is no longer greyed: the binaries are its own", binariesOf(finishedMeta));

  const pulledB = await teamSyncPull(b);
  assert(appliedBinariesCl(pulledB) === change, `Client B's pull applied the binaries of changelist ${change}`, pulledB.artifacts);
  for (const rel of BINARIES) {
    assert(exists(b, rel) && read(b, rel).includes(`changelist ${change}`), `Client B has ${rel} built from changelist ${change}`);
  }
  // What the agent synced shows in what it built: the required shared plugin (created in its
  // folder on the agent too), and no source art (off by default there as well).
  assert(exists(b, SHARED_PLUGIN_BINARY) && read(b, SHARED_PLUGIN_BINARY).includes("SharedPlugin 1.0"), "the agent built the shared plugin it synced as a nested link");
  assert(read(b, BINARIES[0]).includes("source art absent"), "the agent never synced the source art", read(b, BINARIES[0]));

  // Client D's row is fully green now (game binaries its own, engine binaries at the pin), and D
  // gets both kinds of prebuilt binaries.
  const finishedMetaD = await changelistMeta(d, change);
  assert(!isGreyed(finishedMetaD), "Client D's row isn't greyed: game and engine binaries both match", { binaries: finishedMetaD.binaries, linkedBinaries: finishedMetaD.linkedBinaries });
  await teamSyncPull(d);
  assert(read(d, BINARIES[0]).includes(`changelist ${change}`), `Client D has the game binaries of changelist ${change}`);
  assert(exists(d.engine, ENGINE_BINARY), "and still has the engine binaries");
  await teamSyncPull(c);
  assert(BINARIES.every((rel) => !exists(c, rel)), "Client C still has no binaries after the build");

  // ── 9 ──
  step("9. Client B adds screenshots to the changelist");
  const screenshot = `Game/Saved/Screenshots/changelist-${change}.png`;
  writeFile(b, screenshot, Buffer.from(`fake screenshot of changelist ${change}`));
  const { jobId: uploadJob } = await daemon.mutate("workspaces.artifacts.upload", {
    daemonId: b.daemonId,
    workspaceId: b.workspaceId,
    changelistNumber: change,
    type: "screenshots",
    modifications: [{ delete: false, path: screenshot }],
    message: `Screenshots of changelist ${change}`,
  });
  await waitForJob(uploadJob, "Client B's screenshot upload");
  const afterScreenshots = await changelistMeta(b, change);
  assert(afterScreenshots.artifactTypes.includes("screenshots"), "the changelist has a screenshots set", afterScreenshots.artifactTypes);

  // ── 10 ──
  step("10. Client A pulls the changelist with all its artifacts");
  await teamSyncPull(a);
  for (const rel of BINARIES) assert(exists(a, rel), `Client A has ${rel}`);
  assert(exists(a, screenshot), `Client A has ${screenshot}`);

  // ── 11 ──
  step("11. Client A marks the changelist good, and Client B sees it");
  await daemon.mutate("workspaces.teamSync.setVote", {
    daemonId: a.daemonId,
    workspaceId: a.workspaceId,
    changelistNumber: change,
    vote: "GOOD",
  });
  const votedMeta = await waitFor(
    "Client B to see Client A's vote",
    async () => {
      const meta = await changelistMeta(b, change);
      return { done: meta?.reviews?.goodVotes >= 1, value: meta, detail: meta?.reviews };
    },
    { timeoutMs: 30_000, intervalMs: 1_000 },
  );
  assert(votedMeta.reviews.goodVotes === 1 && votedMeta.reviews.badVotes === 0, "Client B sees one good vote and no bad ones", votedMeta.reviews);
  assert(votedMeta.reviews.verdict === "good", "Client B sees the changelist's verdict as good", votedMeta.reviews);

  // ── 12 ──
  step("12. Client C gets the screenshots but never the binaries");
  await teamSyncPull(c);
  assert(exists(c, screenshot), `Client C has ${screenshot}`);
  assert(BINARIES.every((rel) => !exists(c, rel)), "Client C has no binaries");

  // ── 13 ──
  step("13. A content-only changelist keeps the last build's binaries");
  writeFile(a, MAP_FILE, "simulated map asset, revision 3\n");
  await submit(a, [MAP_FILE], "Lifecycle: map tweak");
  const contentCl = await headNumber(a);
  const contentMeta = await changelistMeta(b, contentCl);
  assert(
    binariesOf(contentMeta)?.status === "compatible" && binariesOf(contentMeta)?.changelistNumber === change,
    `Client B's row for changelist ${contentCl} is not greyed: only content changed since the build of ${change}`,
    binariesOf(contentMeta),
  );
  const pulledContent = await teamSyncPull(b);
  assert(read(b, MAP_FILE).includes("revision 3"), `Client B pulled changelist ${contentCl}`);
  assert(appliedBinariesCl(pulledContent) === change, `and kept the binaries of changelist ${change}`, pulledContent.artifacts);

  // ── 14 ──
  step("14. A build that fails after uploading never hands out its binaries");
  writeFile(a, SOURCE_FILE, `${read(a, SOURCE_FILE)}\nint LifecycleGameBroken() { return; }\n`);
  await submit(a, [SOURCE_FILE], "Lifecycle: a change that breaks the build");
  const brokenCl = await headNumber(a);
  const brokenJob = await startBuild(brokenCl, { hold: true });
  await waitForBadge(b, brokenCl, brokenJob, "Compile", (s) => s === "STARTING", `the Compile badge on changelist ${brokenCl} to start`);
  touch(control(brokenCl, "go"));
  await waitForUpload(b, brokenCl, brokenJob);
  ok(`the failing build attached binaries to changelist ${brokenCl} before failing`);
  touch(control(brokenCl, "fail"));
  touch(control(brokenCl, "finish"));
  const brokenDone = await waitForJobComplete(brokenJob);
  assert(jobStep(brokenDone, "Compile Game")?.outcome === "Failure", "the Compile Game step failed", describeJob(brokenDone));
  const brokenMeta = await waitForBadge(b, brokenCl, null, "Compile", (s) => s === "FAILURE", `the Compile badge on changelist ${brokenCl} to fail`);
  assert(
    binariesOf(brokenMeta)?.status === "outdated" && binariesOf(brokenMeta)?.changelistNumber === change,
    `Client B's row for changelist ${brokenCl} is greyed: its binaries would be the build of ${change}`,
    binariesOf(brokenMeta),
  );
  const pulledBroken = await teamSyncPull(b);
  assert(appliedBinariesCl(pulledBroken) === change, `Client B's pull of changelist ${brokenCl} kept the binaries of ${change}, not the failed build's`, pulledBroken.artifacts);
  assert(read(b, BINARIES[0]).includes(`changelist ${change}`), `Client B's ${BINARIES[0]} is still the build of ${change}`);

  // ── 15 ──
  step("15. Client B investigates the failure, votes it bad, and comments; Client A sees it");
  const reviewB = { daemonId: b.daemonId, workspaceId: b.workspaceId, changelistNumber: brokenCl };
  await daemon.mutate("workspaces.teamSync.setInvestigating", { ...reviewB, investigating: true });
  await daemon.mutate("workspaces.teamSync.setVote", { ...reviewB, vote: "BAD" });
  await daemon.mutate("workspaces.teamSync.addComment", { ...reviewB, body: "Compile error in LifecycleGameBroken; looking into it." });
  const reviewedMeta = await waitFor(
    "Client A to see Client B's review",
    async () => {
      const meta = await changelistMeta(a, brokenCl);
      return { done: meta?.reviews?.badVotes >= 1 && meta?.reviews?.commentCount >= 1, value: meta, detail: meta?.reviews };
    },
    { timeoutMs: 30_000, intervalMs: 1_000 },
  );
  assert(reviewedMeta.reviews.verdict === "bad", "Client A sees the changelist's verdict as bad", reviewedMeta.reviews);
  assert(reviewedMeta.reviews.investigators.length === 1, "Client A sees one person investigating", reviewedMeta.reviews.investigators);
  assert(reviewedMeta.reviews.lastComment?.body.includes("LifecycleGameBroken"), "Client A sees Client B's comment", reviewedMeta.reviews.lastComment);

  // ── 16 ──
  step('16. "Sync latest good" lands on the last good build');
  const latestGood = await daemon.query("workspaces.teamSync.findLatestGood", { daemonId: a.daemonId, workspaceId: a.workspaceId });
  assert(latestGood?.changelistNumber === change, `the latest good changelist is ${change}, not the broken head ${brokenCl}`, latestGood);

  // ── 17 ──
  step("17. A fixed build adds a plugin binary, and QA syncs back to an older build");
  writeFile(a, SOURCE_FILE, read(a, SOURCE_FILE).replace("int LifecycleGameBroken() { return; }", "int LifecycleGameBroken() { return 0; }"));
  writeFile(a, "Game/Plugins/NewPlugin/NewPlugin.uplugin", '{ "FriendlyName": "New Plugin" }\n');
  await submit(a, [SOURCE_FILE, "Game/Plugins/NewPlugin/NewPlugin.uplugin"], "Lifecycle: fix the build, add NewPlugin");
  const fixedCl = await headNumber(a);
  const fixedJob = await startBuild(fixedCl);
  const fixedDone = await waitForJobComplete(fixedJob);
  assert(jobStep(fixedDone, "Compile Game")?.outcome === "Success", `the build of changelist ${fixedCl} succeeded`, describeJob(fixedDone));
  await waitForBadge(b, fixedCl, null, "Compile", (s) => s === "SUCCESS", `the Compile badge on changelist ${fixedCl} to succeed`);
  await teamSyncPull(b);
  assert(exists(b, PLUGIN_BINARY) && read(b, PLUGIN_BINARY).includes(`changelist ${fixedCl}`), `Client B has ${PLUGIN_BINARY} from changelist ${fixedCl}`);

  const pulledBack = await teamSyncPull(b, change);
  assert(read(b, MAP_FILE).includes("revision 2"), `Client B synced back to changelist ${change}`);
  assert(appliedBinariesCl(pulledBack) === change, `with the binaries of changelist ${change}`, pulledBack.artifacts);
  assert(!exists(b, PLUGIN_BINARY), `and ${PLUGIN_BINARY}, which that build didn't make, is gone`);
  assert(read(b, BINARIES[0]).includes(`changelist ${change}`), `Client B's ${BINARIES[0]} is the build of ${change} again`);

  // ── 18 ──
  step("18. A cancelled build doesn't leave its badge stuck at STARTING");
  writeFile(a, SOURCE_FILE, `${read(a, SOURCE_FILE)}\nint LifecycleGameSlow() { return 3; }\n`);
  await submit(a, [SOURCE_FILE], "Lifecycle: a change whose build gets cancelled");
  const cancelledCl = await headNumber(a);
  const cancelledJob = await startBuild(cancelledCl, { hold: true });
  await waitForBadge(b, cancelledCl, cancelledJob, "Compile", (s) => s === "STARTING", `the Compile badge on changelist ${cancelledCl} to start`);
  const aborted = await horde("PUT", `/api/v1/jobs/${cancelledJob}`, { aborted: true });
  assert(aborted.status === 200, `cancelled Horde job ${cancelledJob}`, aborted.text.slice(0, 500));
  await waitForJobComplete(cancelledJob);
  const cancelledMeta = await waitForBadge(
    b,
    cancelledCl,
    null,
    "Compile",
    (s) => s !== null && s !== "STARTING",
    `the Compile badge on changelist ${cancelledCl} to leave STARTING`,
    120_000,
  );
  assert(["SKIPPED", "FAILURE"].includes(badgeState(cancelledMeta, "Compile")), `the Compile badge ended as ${badgeState(cancelledMeta, "Compile")}`, cancelledMeta.badges);
  assert(binariesOf(cancelledMeta)?.status === "outdated", `Client B's row for changelist ${cancelledCl} is greyed`, binariesOf(cancelledMeta));
  touch(control(cancelledCl, "go"));
  touch(control(cancelledCl, "finish"));

  // ── 19 ──
  step("19. Client C upgrades the engine: every client's engine moves, and the agent builds against it");
  // C, the engine programmer, changes the engine, then moves the project's pin to it.
  // An engine code change (the .cpp), so binaries built from the old engine no longer match; a
  // change to Build.version alone is content, and would leave them usable.
  await teamSyncPull(c);
  const ENGINE_SOURCE_FILE = "Engine/Source/Runtime/Core/Core.cpp";
  writeFile(c.engine, ENGINE_VERSION_FILE, "Lifecycle Engine 5.1\n");
  writeFile(c.engine, ENGINE_SOURCE_FILE, "// Simulated engine source.\nint EngineCoreVersion() { return 51; }\n");
  await submit(c, [ENGINE_VERSION_FILE, ENGINE_SOURCE_FILE], "Lifecycle engine 5.1", c.engine);
  const engineV2 = await headNumber(c, state.engineRepoId);
  // Only the engine's pin; the other links may well share its number.
  const enginePinLine = new RegExp(`(repo: ${ENGINE_REPO_NAME}\\s+branch: \\S+\\s+changelist: )\\d+`);
  const configBefore = read(c, "teamsync.yaml");
  if (!enginePinLine.test(configBefore)) throw new Error(`teamsync.yaml has no pin for ${ENGINE_REPO_NAME}`);
  writeFile(c, "teamsync.yaml", configBefore.replace(enginePinLine, `$1${engineV2}`));
  await submit(c, ["teamsync.yaml"], `Lifecycle: upgrade the engine to ${engineV2}`);
  const upgradeCl = await headNumber(c);
  const upgradeMeta = await changelistMeta(b, upgradeCl);
  assert((upgradeMeta.pinChanges ?? []).some((p) => p.repo === ENGINE_REPO_NAME), `changelist ${upgradeCl} shows the engine pin moving`, upgradeMeta.pinChanges);
  assert(binariesOf(upgradeMeta)?.status === "outdated", `Client B's row for changelist ${upgradeCl} is greyed: the engine changed since the last build`, binariesOf(upgradeMeta));

  for (const client of [a, b, d]) {
    await teamSyncPull(client);
    assert(read(client.engine, ENGINE_VERSION_FILE).includes("5.1"), `${client.name}'s engine moved to ${engineV2} with the pull`);
  }
  const upgradeJob = await startBuild(upgradeCl);
  const upgradeDone = await waitForJobComplete(upgradeJob);
  assert(jobStep(upgradeDone, "Compile Game")?.outcome === "Success", `the build of changelist ${upgradeCl} succeeded`, describeJob(upgradeDone));
  await waitForBadge(b, upgradeCl, null, "Compile", (s) => s === "SUCCESS", `the Compile badge on changelist ${upgradeCl} to succeed`);
  await teamSyncPull(b);
  assert(read(b, BINARIES[0]).includes("Lifecycle Engine 5.1"), "the agent built against the upgraded engine", read(b, BINARIES[0]));

  // The game build is in, but the engine binaries D takes are still Client C's build of the old
  // engine: D's row stays greyed until C uploads the new engine's.
  const upgradeMetaD = await changelistMeta(d, upgradeCl);
  assert(binariesOf(upgradeMetaD)?.status === "exact", `Client D's game binaries for changelist ${upgradeCl} are its own`, binariesOf(upgradeMetaD));
  assert(
    engineBinariesOf(upgradeMetaD)?.status === "outdated" && engineBinariesOf(upgradeMetaD)?.changelistNumber === state.enginePin,
    `but Client D's row is greyed: its engine binaries would be the old engine's (${state.enginePin})`,
    engineBinariesOf(upgradeMetaD),
  );
  await uploadEngineBinaries(c, engineV2);
  ok(`Client C built the new engine and uploaded its binaries to engine changelist ${engineV2}`);
  const upgradedMetaD = await changelistMeta(d, upgradeCl);
  assert(!isGreyed(upgradedMetaD), `Client D's row for changelist ${upgradeCl} isn't greyed any more`, upgradedMetaD.linkedBinaries);
  await teamSyncPull(d);
  assert(read(d.engine, ENGINE_BINARY).includes(`engine changelist ${engineV2}`), "Client D's pull brought the new engine binaries");
  assert(read(d, BINARIES[0]).includes("Lifecycle Engine 5.1"), "and the game binaries built against the new engine");

  // ── 20 ──
  step("20. Team Sync shows who is synced where");
  await teamSyncPull(a);
  await teamSyncPull(c);
  const clientWorkspaces = ["lifecycle-client-a", "lifecycle-client-b", "lifecycle-client-c", "lifecycle-client-d"];
  const presence = await waitFor(
    `all four clients to show as synced to changelist ${upgradeCl}`,
    async () => {
      const meta = await changelistMeta(b, upgradeCl);
      const names = (meta?.syncedUsers ?? []).map((u) => u.workspaceName).sort();
      return { done: clientWorkspaces.every((name) => names.includes(name)), value: names, detail: names };
    },
    { timeoutMs: 30_000, intervalMs: 1_000 },
  );
  assert(clientWorkspaces.every((name) => presence.includes(name)), `Clients A to D show as synced to changelist ${upgradeCl}`, presence);
  assert(BINARIES.every((rel) => !exists(c, rel)), "Client C still never got game binaries");
  assert(read(c.engine, ENGINE_BINARY).includes(c.name), "Client C's engine binaries are their own build");
  assert(exists(a, ART_FILE) && [b, c, d].every((client) => !exists(client, ART_FILE)), "only Client A, who turned it on, has the source art");
  assert([a, b, c, d].every((client) => exists(client, SHARED_PLUGIN_FILE)), "everyone still has the shared plugin");

  // ── 21 ──
  step("21. Client D changes the game and builds it locally; the next sync restores the prebuilt binaries");
  writeFile(d, SOURCE_FILE, `${read(d, SOURCE_FILE)}\nint LifecycleGameExperiment() { return 21; }\n`);
  const { jobId: buildJob } = await daemon.mutate("workspaces.teamSync.build", {
    daemonId: d.daemonId,
    workspaceId: d.workspaceId,
  });
  const localBuild = await waitForJob(buildJob, "Client D's local build");
  assert(localBuild.status === "completed", "Client D's Team Sync build ran the project's Compile Game step");
  assert(read(d, BINARIES[0]).includes("built locally"), "Client D's game binary is now their own build", read(d, BINARIES[0]));

  const restored = await teamSyncPull(d);
  assert(appliedBinariesCl(restored) === upgradeCl, `Client D's next sync re-applied the prebuilt binaries of changelist ${upgradeCl}`, restored.artifacts);
  assert(read(d, BINARIES[0]).includes("Lifecycle Engine 5.1") && !read(d, BINARIES[0]).includes("built locally"), "Client D's game binary is the prebuilt one again", read(d, BINARIES[0]));
  assert(read(d, SOURCE_FILE).includes("LifecycleGameExperiment"), "and D's code change is still there to build again");
  assert(read(d.engine, ENGINE_BINARY).includes(`engine changelist ${engineV2}`), "D's engine binaries were never touched");

  console.log(`\n✓ Lifecycle test passed (changelists ${state.initialChangelist} to ${upgradeCl}, first Horde job ${jobId})`);
}

// ─── Main ────────────────────────────────────────────────────────────

if (!args.state || (phase !== "seed" && phase !== "run")) {
  console.error("Usage: lifecycle-test.mjs seed --state <file> --workdir <dir>\n       lifecycle-test.mjs run --state <file> --gate-file <path> [--horde <url>]");
  process.exit(2);
}

console.log(`App: ${APP_URL}\nDaemon: ${DAEMON_URL}${phase === "run" ? `\nHorde: ${HORDE_URL}` : ""}`);

(phase === "seed" ? seed() : run()).catch((error) => {
  console.error(`\n✗ ${currentStep ? `[${currentStep}] ` : ""}${error.assertion ? error.message : (error.stack ?? error)}`);
  process.exit(1);
});
