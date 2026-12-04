/**
 * Binaries freshness: whether the binaries a Team Sync sync to a changelist
 * would apply match its code (src/app/src/server/team-sync/binaries-status.ts),
 * which the changelist browser greys rows out by, and what a sync reports
 * about the binaries it applied (src/core/daemon/src/api/routers/workspace/
 * sync.ts).
 *
 * The pure rules first, then end to end: builds are uploads plus Compile
 * badges, driven through the daemon's endpoints against the real app routers
 * with only the native addon faked (src/harness/stack.ts). The repo config is
 * a committed teamsync.yaml.
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { rm } from "node:fs/promises";

vi.mock("~/server/repo-path", async (importOriginal) =>
  (await import("../harness/repo-path-switch")).repoPathModule(importOriginal),
);
vi.mock(
  "@checkpointvcs/longtail-addon",
  async () => (await import("../harness/stack")).fakeAddon,
);
vi.mock("@checkpointvcs/common", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const stack = await import("../harness/stack");
  return {
    ...actual,
    CreateApiClientAuth: stack.createApiClientAuth,
    GetAuthConfigUser: stack.getAuthConfigUser,
  };
});
vi.mock(
  "../../../core/daemon/src/daemon-config.js",
  async () => (await import("../harness/stack")).fakeDaemonConfigModule,
);
vi.mock(
  "../../../core/daemon/src/logging.js",
  async () => (await import("../harness/stack")).fakeLoggingModule,
);

import { computeBinariesStatus } from "~/server/team-sync/binaries-status";
import { createTestDb, type TestDb } from "../harness/db";
import { makeOrg, makeRepo, makeUser } from "../harness/fixtures";
import { closeAllStateStores } from "../../../core/daemon/src/util/state-store.js";
import { getWorkspaceState } from "../../../core/daemon/src/util/util.js";
import { DaemonManager } from "../../../core/daemon/src/daemon-manager.js";
import {
  apiAs,
  daemonApi,
  detachSeat,
  exists,
  headOf,
  makeSeat,
  overrides,
  put,
  read,
  resetStack,
  seatIds,
  setTeamSync,
  stageAndSubmit,
  syncLatest,
  uploadArtifacts,
  utilWorkspace,
  type Seat,
} from "../harness/stack";

describe("computeBinariesStatus", () => {
  const chain = (...entries: [number, "code" | "content"][]) =>
    entries.map(([number, kind]) => ({
      number,
      hasCodeChanges: kind === "code",
    }));

  it("is exact on a changelist with its own usable set", () => {
    const status = computeBinariesStatus(chain([1, "code"]), new Set([1]));
    expect(status.get(1)).toEqual({ status: "exact", changelistNumber: 1 });
  });

  it("is compatible after content-only changes, and names the older set", () => {
    const status = computeBinariesStatus(
      chain([1, "code"], [2, "content"], [3, "content"]),
      new Set([1]),
    );
    expect(status.get(2)).toEqual({
      status: "compatible",
      changelistNumber: 1,
    });
    expect(status.get(3)).toEqual({
      status: "compatible",
      changelistNumber: 1,
    });
  });

  it("is outdated on an unbuilt code changelist and on every one after it", () => {
    const status = computeBinariesStatus(
      chain([1, "code"], [2, "code"], [3, "content"]),
      new Set([1]),
    );
    expect(status.get(2)).toEqual({ status: "outdated", changelistNumber: 1 });
    // Content after an unbuilt code change still gets binaries without it.
    expect(status.get(3)).toEqual({ status: "outdated", changelistNumber: 1 });
  });

  it("becomes exact again at the next usable set, and compatible after it", () => {
    const status = computeBinariesStatus(
      chain([1, "code"], [2, "code"], [3, "code"], [4, "content"]),
      new Set([1, 3]),
    );
    expect(status.get(2)?.status).toBe("outdated");
    expect(status.get(3)).toEqual({ status: "exact", changelistNumber: 3 });
    expect(status.get(4)).toEqual({
      status: "compatible",
      changelistNumber: 3,
    });
  });

  it("is none before the first usable set, code or content", () => {
    const status = computeBinariesStatus(
      chain([1, "content"], [2, "code"], [3, "code"]),
      new Set([3]),
    );
    expect(status.get(1)).toEqual({ status: "none", changelistNumber: null });
    expect(status.get(2)).toEqual({ status: "none", changelistNumber: null });
    expect(status.get(3)?.status).toBe("exact");
  });

  it("treats a changelist whose set is unusable (failed or unfinished) like one with none", () => {
    // CL 2 has a set, but its required badge never went green.
    const status = computeBinariesStatus(
      chain([1, "code"], [2, "code"], [3, "content"]),
      new Set([1]),
    );
    expect(status.get(2)).toEqual({ status: "outdated", changelistNumber: 1 });
    expect(status.get(3)).toEqual({ status: "outdated", changelistNumber: 1 });
  });
});

const TYPE = "binaries";
const CONFIG_YAML = `version: 1
artifacts:
  - type: ${TYPE}
    requiredBadges: [Compile]
    include: ["Binaries/"]
`;

describe("binaries freshness end to end", { timeout: 120_000 }, () => {
  let testDb: TestDb;
  let builder: Seat;
  let artist: Seat;
  let repoId: string;

  beforeAll(async () => {
    testDb = await createTestDb();
    globalThis.__checkpointTestDb = testDb.client;
  }, 120_000);

  afterAll(async () => {
    await testDb.teardown();
    delete globalThis.__checkpointTestDb;
  });

  beforeEach(async () => {
    await testDb.reset();
    resetStack();

    const db = testDb.client;
    const alice = await makeUser(db, { name: "alice" });
    const bob = await makeUser(db, { name: "bob" });
    const org = await makeOrg(db, {
      ownerId: alice.id,
      ownerRole: "ADMIN",
      defaultRepoAccess: "WRITE",
    });
    await db.orgUser.create({
      data: { orgId: org.id, userId: bob.id, role: "MEMBER" },
    });
    const game = await makeRepo(db, org.id, alice.id, { name: "Game" });
    repoId = game.id;

    builder = await makeSeat(db, {
      name: "builder",
      user: alice,
      repoId,
      orgId: org.id,
    });
    artist = await makeSeat(db, {
      name: "artist",
      user: bob,
      repoId,
      orgId: org.id,
    });
    await setTeamSync(artist, { artifactTypes: [TYPE] });

    // A committed config, so the app server (which grades the rows) and the
    // daemon (which applies the binaries) read the same required badges: the
    // daemon's reads go to the real app route rather than the harness default.
    overrides.teamSyncConfig = (input) =>
      apiAs(builder).teamSync.getConfig(
        input as { repoId: string; changelistNumber?: number },
      );
    await put(builder, "teamsync.yaml", CONFIG_YAML);
    await stageAndSubmit(builder, ["teamsync.yaml"]);
  });

  afterEach(async () => {
    const manager = DaemonManager.Get();
    for (const list of [...manager.workspaces.values()]) {
      for (const w of [...list]) manager.unlinkWorkspace(w.id, w.daemonId);
    }
    closeAllStateStores();
    for (const seat of [builder, artist]) {
      await detachSeat(seat).catch(() => undefined);
      await rm(seat.root, { recursive: true, force: true });
    }
  });

  /** Submits a code (.cpp) or content (.umap) change; returns its number. */
  const submit = async (kind: "code" | "content", revision: number) => {
    const file = kind === "code" ? "Source/Game.cpp" : "Content/Main.umap";
    await put(builder, file, `revision ${revision}\n`);
    await stageAndSubmit(builder, [file]);
    return headOf(testDb.client, repoId, "main");
  };

  /** What CI does for a changelist: build, upload, and post the badge. */
  const build = async (
    cl: number,
    badge: "STARTING" | "SUCCESS" | "FAILURE" | null = "SUCCESS",
  ) => {
    await put(builder, "Binaries/Game.exe", `built from ${cl}`);
    await uploadArtifacts(builder, { changelistNumber: cl, type: TYPE });
    if (badge) await postBadge(cl, badge);
  };

  const postBadge = (cl: number, state: "STARTING" | "SUCCESS" | "FAILURE") =>
    apiAs(builder).buildBadge.post({
      repoId,
      changelistNumber: cl,
      name: "Compile",
      state,
    });

  /** The artist's view of each changelist's binaries, as the browser gets it. */
  const statusOf = async (...numbers: number[]) => {
    const daemon = await daemonApi();
    const meta = await daemon.workspaces.teamSync.getChangelistMeta({
      ...seatIds(artist),
      changelistNumbers: numbers,
    });
    return Object.fromEntries(
      numbers.map((n) => [n, meta[String(n)]?.binaries?.[TYPE]]),
    );
  };

  it("grades a history of builds, content, and unbuilt code", async () => {
    const built = await submit("code", 1);
    await build(built);
    const content = await submit("content", 2);
    const unbuilt = await submit("code", 3);
    const contentAfter = await submit("content", 4);

    expect(await statusOf(built, content, unbuilt, contentAfter)).toEqual({
      [built]: { status: "exact", changelistNumber: built },
      [content]: { status: "compatible", changelistNumber: built },
      [unbuilt]: { status: "outdated", changelistNumber: built },
      [contentAfter]: { status: "outdated", changelistNumber: built },
    });
  });

  it("does not count binaries attached to a build that has not succeeded", async () => {
    const first = await submit("code", 1);
    await build(first);
    const building = await submit("code", 2);
    await build(building, "STARTING");
    expect((await statusOf(building))[building]).toEqual({
      status: "outdated",
      changelistNumber: first,
    });

    await postBadge(building, "FAILURE");
    expect((await statusOf(building))[building]?.status).toBe("outdated");

    await postBadge(building, "SUCCESS");
    expect((await statusOf(building))[building]).toEqual({
      status: "exact",
      changelistNumber: building,
    });
  });

  it("counts moving a required link's pin as a code change, and an optional one's as content", async () => {
    const withLinks = (enginePin: number, artPin: number) =>
      `${CONFIG_YAML}linkedRepos:\n  - repo: UE5\n    branch: main\n    changelist: ${enginePin}\n    required: true\n  - repo: ArtSource\n    branch: main\n    changelist: ${artPin}\n    path: Art\n    enabledByDefault: false\n`;
    const commitConfig = async (yaml: string) => {
      await put(builder, "teamsync.yaml", yaml);
      await stageAndSubmit(builder, ["teamsync.yaml"]);
      return headOf(testDb.client, repoId, "main");
    };

    const linked = await commitConfig(withLinks(1, 1));
    await build(linked);
    const artMoved = await commitConfig(withLinks(1, 2));
    const engineMoved = await commitConfig(withLinks(2, 2));

    expect(await statusOf(artMoved, engineMoved)).toEqual({
      [artMoved]: { status: "compatible", changelistNumber: linked },
      [engineMoved]: { status: "outdated", changelistNumber: linked },
    });
  });

  it("is none until the first good build", async () => {
    const cl = await submit("code", 1);
    expect((await statusOf(cl))[cl]).toEqual({
      status: "none",
      changelistNumber: null,
    });
  });

  it("never grades a type that isn't a build output, like screenshots", async () => {
    await put(
      builder,
      "teamsync.yaml",
      `${CONFIG_YAML}  - type: screenshots\n    buildOutput: false\n    include: ["Screenshots/"]\n`,
    );
    await stageAndSubmit(builder, ["teamsync.yaml"]);
    await setTeamSync(artist, { artifactTypes: [TYPE, "screenshots"] });
    const cl = await submit("code", 1);
    await build(cl);

    const daemon = await daemonApi();
    const meta = await daemon.workspaces.teamSync.getChangelistMeta({
      ...seatIds(artist),
      changelistNumbers: [cl],
    });
    // No screenshots exist anywhere, and that greys nothing.
    expect(meta[String(cl)]?.binaries).toEqual({
      [TYPE]: { status: "exact", changelistNumber: cl },
    });
  });

  it("omits binaries for a workspace that takes none", async () => {
    await setTeamSync(artist, {});
    const cl = await submit("code", 1);
    await build(cl);
    expect((await statusOf(cl))[cl]).toBeUndefined();
  });

  it("reports the older binaries a sync applied, and the synced changelist", async () => {
    const built = await submit("code", 1);
    await build(built);
    const unbuilt = await submit("code", 2);

    const result = (await syncLatest(artist)) as {
      syncedChangelistNumber?: number;
      artifacts?: {
        applied: { type: string; changelistNumber: number }[];
        missing: string[];
      };
    };
    expect(result.syncedChangelistNumber).toBe(unbuilt);
    expect(result.artifacts?.applied).toEqual([
      expect.objectContaining({ type: TYPE, changelistNumber: built }),
    ]);
    expect(result.artifacts?.missing).toEqual([]);
    expect(await read(artist, "Binaries/Game.exe")).toBe(`built from ${built}`);
  });

  it("reports a type with no good binaries as missing", async () => {
    await submit("code", 1);
    const result = (await syncLatest(artist)) as {
      artifacts?: { applied: unknown[]; missing: string[] };
    };
    expect(result.artifacts?.applied).toEqual([]);
    expect(result.artifacts?.missing).toEqual([TYPE]);
    expect(exists(artist, "Binaries/Game.exe")).toBe(false);
  });

  describe("a local build over downloaded binaries (build when you must)", () => {
    /** A Team Sync build of the artist's workspace; resolves when it ends. */
    const localBuild = async () => {
      const daemon = await daemonApi();
      const { jobId } = await daemon.workspaces.teamSync.build({
        ...seatIds(artist),
      });
      for (const deadline = Date.now() + 60_000; ; ) {
        const job = await daemon.jobs.getStatus({ jobId });
        if (job.status === "completed" || job.status === "failed") return job;
        if (Date.now() > deadline) throw new Error("the build did not finish");
        await new Promise((r) => setTimeout(r, 50));
      }
    };

    /** Commits a build step that writes `file`, so a Team Sync build replaces it. */
    const commitBuildStep = async (file: string) => {
      await put(
        builder,
        "teamsync.yaml",
        `${CONFIG_YAML}buildSteps:\n  - id: compile\n    name: Compile\n    type: command\n    command: node\n    arguments: -e "require('fs').writeFileSync('${file}', 'built locally')"\n    normalSync: true\n`,
      );
      await stageAndSubmit(builder, ["teamsync.yaml"]);
    };

    const invalidated = async () =>
      (await getWorkspaceState(artist.root, "sqlite")).teamSync
        ?.appliedArtifacts?.[TYPE]?.invalidatedByLocalBuild ?? false;

    it("keeps the local build until the next sync, which puts the downloaded set back", async () => {
      await commitBuildStep("Binaries/Game.exe");
      const cl = await submit("code", 1);
      await build(cl);
      await syncLatest(artist);
      expect(await read(artist, "Binaries/Game.exe")).toBe(`built from ${cl}`);

      const job = await localBuild();
      expect(job.status).toBe("completed");
      expect(await read(artist, "Binaries/Game.exe")).toBe("built locally");
      expect(await invalidated()).toBe(true);

      // Even at the same changelist, the next sync replaces the local build.
      await syncLatest(artist);
      expect(await read(artist, "Binaries/Game.exe")).toBe(`built from ${cl}`);
      expect(await invalidated()).toBe(false);
    });

    it("leaves the downloaded set alone when the build didn't touch it", async () => {
      await commitBuildStep("build-output.log");
      const cl = await submit("code", 1);
      await build(cl);
      await syncLatest(artist);

      expect((await localBuild()).status).toBe("completed");
      expect(await invalidated()).toBe(false);
      expect(await read(artist, "Binaries/Game.exe")).toBe(`built from ${cl}`);
    });

    it("counts a build that failed after overwriting the binaries", async () => {
      await put(
        builder,
        "teamsync.yaml",
        `${CONFIG_YAML}buildSteps:\n  - id: compile\n    name: Compile\n    type: command\n    command: node\n    arguments: -e "require('fs').writeFileSync('Binaries/Game.exe', 'half built'); process.exit(3)"\n    normalSync: true\n`,
      );
      await stageAndSubmit(builder, ["teamsync.yaml"]);
      const cl = await submit("code", 1);
      await build(cl);
      await syncLatest(artist);

      expect((await localBuild()).status).not.toBe("completed");
      expect(await invalidated()).toBe(true);
      await syncLatest(artist);
      expect(await read(artist, "Binaries/Game.exe")).toBe(`built from ${cl}`);
    });
  });
});
