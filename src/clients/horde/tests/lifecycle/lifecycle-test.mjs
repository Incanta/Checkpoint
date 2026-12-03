#!/usr/bin/env node

// Full lifecycle test of Checkpoint + Horde + Team Sync, the way a studio's Unreal workflow uses
// them, with the engine simulated (repo/Engine/Build/BatchFiles/RunUAT.sh stands in for UAT):
//
//    1. A Checkpoint repo is set up (simulated Unreal project, teamsync.yaml with "binaries" and
//       "screenshots" artifact channels).
//    2. Horde is set up with the Checkpoint plugin and a stream on that repo (the workflow's job).
//    3. Clients A and B pull with Team Sync.
//    4. Client A submits a change.
//    5. Horde builds it: a real agent syncs the changelist through the Checkpoint JobDriver and runs
//       the "Compile Game" node.
//    6. Client B sees the new changelist, with the Compile badge started but not finished, and B and
//       C pull it mid-build.
//    7. Horde uploads the binaries to the changelist as the "binaries" artifact set, and keeps going
//       before finishing: while the badge is still STARTING, Client B's pull must not apply them.
//    8. Client B sees Compile succeed and pulls the changelist with its binaries.
//    9. Client B adds screenshots to the changelist by hand.
//   10. Client A pulls the changelist and gets binaries and screenshots.
//   11. Client A marks the changelist good, and Client B sees the vote.
//   12. Client C (a programmer who builds their own binaries) syncs throughout and never gets the
//       binaries, but does get the screenshots.
//
// Two phases, so the repo exists before Horde starts and reads its stream config:
//
//   node lifecycle-test.mjs seed --state <file> --workdir <dir>
//     Creates the repo and the three users, and submits the project from Client A's workspace.
//     Needs CHECKPOINT_API_TOKEN: the Horde service account's token, a member of horde-ci-org.
//
//   node lifecycle-test.mjs run --state <file> --gate-file <path> [--horde <url>]
//     Steps 3 to 12. The Horde agent must run with LIFECYCLE_GATE_FILE=<path>: the compile node
//     holds until this script creates that file (step 6 sees a build that has started), then again
//     after uploading until "<path>.finish" exists (step 7 sees binaries attached to an unfinished
//     build). The script orders the build by these files, not by sleeps.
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
const BRANCH = "main";
const TEMPLATE_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "repo");

const BINARIES = ["Game/Binaries/Linux/LifecycleGame", "Game/Binaries/Linux/libLifecycleGame.so"];
const SOURCE_FILE = "Game/Source/LifecycleGame/LifecycleGame.cpp";
const MAP_FILE = "Game/Content/Maps/Main.umap";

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

async function createWorkspace(client, name) {
  fs.mkdirSync(client.path, { recursive: true });
  const { workspace } = await daemon.mutate("workspaces.ops.create", {
    daemonId: client.daemonId,
    name,
    repoId: state.repoId,
    path: client.path,
    defaultBranchName: BRANCH,
  });
  if (!workspace?.id) throw new Error(`workspaces.ops.create for ${name} returned no id`);
  client.workspaceId = workspace.id;
}

async function setArtifactTypes(client, artifactTypes) {
  await daemon.mutate("workspaces.teamSync.updateSettings", {
    daemonId: client.daemonId,
    workspaceId: client.workspaceId,
    settings: { artifactTypes },
  });
}

/** A Team Sync pull (the same daemon call the desktop's Sync button makes). Null = latest. */
async function teamSyncPull(client, changelistId = null) {
  const { jobId } = await daemon.mutate("workspaces.sync.pull", {
    daemonId: client.daemonId,
    workspaceId: client.workspaceId,
    changelistId,
    filePaths: null,
    noProgress: true,
  });
  return waitForJob(jobId, `${client.name}'s pull`);
}

async function submit(client, paths, message) {
  await daemon.query("workspaces.pending.refresh", { daemonId: client.daemonId, workspaceId: client.workspaceId });
  await daemon.mutate("workspaces.pending.stage", { daemonId: client.daemonId, workspaceId: client.workspaceId, paths });
  const { jobId } = await daemon.mutate("workspaces.pending.submit", {
    daemonId: client.daemonId,
    workspaceId: client.workspaceId,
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
 * Team Sync's per-changelist metadata (badges, votes, artifact types) as the client's daemon
 * serves it. The daemon turns any app error into "no metadata", so when it comes back empty this
 * asks the app directly to surface the real error.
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

async function headNumber(client) {
  const changelists = await appAs(tokenFor(client.daemonId)).query("changelist.getChangelists", {
    repoId: state.repoId,
    branchName: BRANCH,
    start: { number: null, timestamp: null },
    count: 5,
  });
  return Math.max(...changelists.map((cl) => cl.number));
}

// ─── Files ───────────────────────────────────────────────────────────

const exists = (client, rel) => fs.existsSync(path.join(client.path, rel));
const read = (client, rel) => fs.readFileSync(path.join(client.path, rel), "utf8");

function listFiles(root, base = root) {
  const files = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) files.push(...listFiles(full, base));
    else files.push(path.relative(base, full).split(path.sep).join("/"));
  }
  return files.sort();
}

function writeFile(client, rel, content) {
  const full = path.join(client.path, rel);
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

  step("1. Set up the Checkpoint repo");

  // The org the integration tests' seed made, so the Horde service account can read the repo.
  const orgs = await service.query("org.myOrgs", undefined);
  let org = orgs.find((o) => o.name === ORG_NAME);
  if (!org) org = await service.mutate("org.createOrg", { name: ORG_NAME });
  const repo = await service.mutate("repo.createRepo", { name: REPO_NAME, orgId: org.id });
  if (!repo?.id) throw new Error("repo.createRepo returned no id");
  ok(`created ${ORG_NAME}/${REPO_NAME} (${repo.id})`);

  const stamp = Date.now();
  state = { repoId: repo.id, repoName: `${ORG_NAME}/${REPO_NAME}`, base, clients: {} };
  for (const [key, label] of [
    ["a", "Client A (content creator)"],
    ["b", "Client B (QA)"],
    ["c", "Client C (programmer)"],
  ]) {
    const email = `lifecycle-${key}@checkpoint.dev`;
    const daemonId = `lifecycle-${key}-${stamp}`;
    await devLogin(email, daemonId);
    await service.mutate("org.addUserToOrg", { orgId: org.id, userEmail: email, role: "MEMBER" }).catch((error) => {
      // A rerun against the same database finds them already there.
      if (!/already/i.test(error.message)) throw error;
    });
    state.clients[key] = { name: label, email, daemonId, path: path.join(base, `client-${key}`) };
  }
  ok("logged in Clients A, B, and C as their own users, members of the org");

  const a = state.clients.a;
  await createWorkspace(a, "lifecycle-client-a");
  fs.cpSync(TEMPLATE_DIR, a.path, { recursive: true });
  const files = listFiles(TEMPLATE_DIR);
  await submit(a, files, "Lifecycle: initial project");
  state.initialChangelist = await headNumber(a);
  ok(`Client A submitted the project (${files.length} files) as changelist ${state.initialChangelist}`);

  saveState();
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `LIFECYCLE_REPO_ID=${repo.id}\nLIFECYCLE_REPO=${state.repoName}\n`);
  }
}

// ─── Phase: run (steps 3 to 12) ──────────────────────────────────────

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

async function run() {
  state = JSON.parse(fs.readFileSync(args.state, "utf8"));
  const gateFile = args["gate-file"];
  if (!gateFile) throw new Error("--gate-file is required for run (and the agent needs LIFECYCLE_GATE_FILE set to it)");
  // RunUAT holds the compile twice: before compiling until gateFile exists, and after uploading the
  // binaries until finishGateFile exists.
  const finishGateFile = `${gateFile}.finish`;
  fs.rmSync(gateFile, { force: true });
  fs.rmSync(finishGateFile, { force: true });

  const { a, b, c } = state.clients;

  // ── 3 ──
  step("3. Clients A, B, and C pull with Team Sync");
  await createWorkspace(b, "lifecycle-client-b");
  await createWorkspace(c, "lifecycle-client-c");
  // A and B take both artifact channels. C builds their own binaries, so only takes screenshots.
  await setArtifactTypes(a, ["binaries", "screenshots"]);
  await setArtifactTypes(b, ["binaries", "screenshots"]);
  await setArtifactTypes(c, ["screenshots"]);
  for (const client of [a, b, c]) await teamSyncPull(client);
  for (const client of [b, c]) {
    assert(exists(client, MAP_FILE) && exists(client, SOURCE_FILE) && exists(client, "teamsync.yaml"), `${client.name} has the project at changelist ${state.initialChangelist}`);
  }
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
  await waitFor(
    `Horde to ingest changelist ${change}`,
    async () => {
      const res = await horde("GET", `/api/v1/streams/${args.stream}/changes/${change}`);
      return { done: res.status === 200, detail: `HTTP ${res.status}` };
    },
    { timeoutMs: 120_000 },
  );
  ok(`Horde sees changelist ${change} in stream ${args.stream}`);

  const created = await horde("POST", "/api/v1/jobs", {
    streamId: args.stream,
    templateId: args.template,
    commitId: String(change),
    name: `Lifecycle build of changelist ${change}`,
  });
  assert(created.status === 200 && created.json?.id, `created Horde job for changelist ${change}`, created.text.slice(0, 1000));
  const jobId = created.json.id;
  state.jobId = jobId;
  saveState();
  info(`${HORDE_URL}/job/${jobId}`);

  // The plugin posts Compile=STARTING when the Compile Game node starts. That takes the agent's
  // lease, its Checkpoint sync, and the graph export first.
  const startedMeta = await waitFor(
    `the Compile badge on changelist ${change} to start (the agent has to pick up the job, sync, and export the graph)`,
    async () => {
      const job = await hordeJob(jobId);
      if (job.state === "Complete") throw new Error(`Horde job finished before the compile started: ${describeJob(job)}`);
      const meta = await changelistMeta(b, change);
      return { done: badgeState(meta, "Compile") === "STARTING", value: meta, detail: `${describeJob(job)}; badges ${JSON.stringify(meta?.badges ?? [])}` };
    },
    { timeoutMs: BUILD_TIMEOUT_MS, intervalMs: 3_000 },
  );

  // ── 6 ──
  step("6. Client B sees the change, and a build that has started but not finished");
  const statusB = await syncStatus(b);
  assert(statusB.remoteHeadNumber === change && statusB.changelistsToPull.includes(change), `Client B's Team Sync shows changelist ${change} to pull`, statusB);
  assert(badgeState(startedMeta, "Compile") === "STARTING", "Client B sees the Compile badge as STARTING");
  assert(!startedMeta.artifactTypes.includes("binaries"), "Client B sees no binaries on the changelist yet", startedMeta.artifactTypes);
  const runningJob = await hordeJob(jobId);
  assert(runningJob.state !== "Complete", "the Horde job is still running", describeJob(runningJob));

  // B and C sync mid-build: both get the new source and content, and neither gets binaries (there
  // are none yet).
  for (const client of [b, c]) {
    await teamSyncPull(client);
    assert(read(client, MAP_FILE).includes("revision 2"), `${client.name} pulled changelist ${change} mid-build`);
    assert(BINARIES.every((rel) => !exists(client, rel)), `${client.name} has no binaries`);
  }

  // ── 7 ──
  step("7. Horde uploads the binaries to the changelist, then finishes the build");
  fs.mkdirSync(path.dirname(gateFile), { recursive: true });
  fs.writeFileSync(gateFile, `released by the lifecycle test at ${new Date().toISOString()}\n`);

  // RunUAT now compiles, uploads, and holds before finishing: the binaries are on the changelist but
  // the Compile badge is still STARTING, as in a real build whose later nodes are still running.
  const uploadedMeta = await waitFor(
    `the binaries to be attached to changelist ${change}`,
    async () => {
      const job = await hordeJob(jobId);
      if (job.state === "Complete") throw new Error(`Horde job finished before the binaries were seen: ${describeJob(job)}`);
      const meta = await changelistMeta(b, change);
      return { done: meta.artifactTypes.includes("binaries"), value: meta, detail: { badges: meta?.badges, artifactTypes: meta?.artifactTypes } };
    },
    { timeoutMs: 120_000 },
  );
  ok("the build attached binaries to the changelist");
  assert(badgeState(uploadedMeta, "Compile") === "STARTING", "the Compile badge is still STARTING after the upload", uploadedMeta.badges);
  const uploadingJob = await hordeJob(jobId);
  assert(uploadingJob.state !== "Complete", "the Horde job is still running after the upload", describeJob(uploadingJob));

  // The binaries channel requires a successful Compile badge, so Team Sync must not apply binaries
  // that are attached but not yet good.
  await teamSyncPull(b);
  assert(BINARIES.every((rel) => !exists(b, rel)), "Client B gets no binaries while the Compile badge is STARTING");

  fs.writeFileSync(finishGateFile, `released by the lifecycle test at ${new Date().toISOString()}\n`);
  const finishedJob = await waitFor(
    `Horde job ${jobId} to complete`,
    async () => {
      const job = await hordeJob(jobId);
      return { done: job.state === "Complete", value: job, detail: describeJob(job) };
    },
    { timeoutMs: BUILD_TIMEOUT_MS, intervalMs: 3_000 },
  );
  const steps = (finishedJob.batches ?? []).flatMap((batch) => batch.steps ?? []);
  const compileStep = steps.find((s) => s.name === "Compile Game");
  assert(compileStep?.outcome === "Success", "the Compile Game step succeeded", describeJob(finishedJob));

  // ── 8 ──
  step("8. Client B sees the finished build and pulls the changelist with its binaries");
  const finishedMeta = await waitFor(
    `the Compile badge on changelist ${change} to succeed and the binaries to be attached`,
    async () => {
      const meta = await changelistMeta(b, change);
      return {
        done: badgeState(meta, "Compile") === "SUCCESS" && meta.artifactTypes.includes("binaries"),
        value: meta,
        detail: { badges: meta?.badges, artifactTypes: meta?.artifactTypes },
      };
    },
    { timeoutMs: 60_000 },
  );
  assert(badgeState(finishedMeta, "Compile") === "SUCCESS", "Client B sees the Compile badge as SUCCESS");
  assert(finishedMeta.artifactTypes.includes("binaries"), "Client B sees binaries on the changelist");

  await teamSyncPull(b);
  assert(read(b, MAP_FILE).includes("revision 2"), `Client B pulled changelist ${change}`);
  for (const rel of BINARIES) {
    assert(exists(b, rel) && read(b, rel).includes(`changelist ${change}`), `Client B has ${rel} built from changelist ${change}`);
  }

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

  console.log(`\n✓ Lifecycle test passed (changelist ${change}, Horde job ${jobId})`);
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
