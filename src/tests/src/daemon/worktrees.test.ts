/**
 * Worktrees: workspaces whose files are cloned from another workspace on the
 * same machine (src/core/daemon/src/util/worktree.ts). Each is a workspace of
 * its own, holds exactly the server's tree whatever state its source is in,
 * and leaves nothing behind when it fails or is removed.
 *
 * Driven through the daemon's own endpoints against the real app routers,
 * with only the native addon faked (src/harness/stack.ts). The files are
 * really cloned or copied, so running this with TEMP on a Dev Drive exercises
 * copy-on-write clones.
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

import { existsSync } from "node:fs";
import { mkdir, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { closeAllStateStores } from "../../../core/daemon/src/util/state-store.js";
import { createTestDb, type TestDb } from "../harness/db";
import {
  contentAtHead,
  daemonApi,
  detachSeat,
  exists,
  fileIn,
  holdOpen,
  makeScene,
  backupsContaining,
  overrides,
  pendingChanges,
  put,
  read,
  resetStack,
  seatIds,
  stageAndSubmit,
  switchBranch,
  syncLatest,
  tearDownScene,
  type Scene,
  type Seat,
} from "../harness/stack";

interface Created {
  workspaceId: string;
  branchName: string;
  changelistNumber: number;
  clonedFiles: number;
  pulledFiles: number;
}

describe("worktrees", { timeout: 120_000 }, () => {
  let testDb: TestDb;
  let scene: Scene;
  let opened: Seat[] = [];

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
    scene = await makeScene(testDb.client);
    const { alice } = scene;
    await put(alice, ".chkignore", "Build/\n");
    await put(alice, "Source/a.cpp", "a v1");
    await put(alice, "Source/b.cpp", "b v1");
    await put(alice, "Content/hero.uasset", Buffer.from([0, 1, 2, 3]));
    await stageAndSubmit(alice, [
      ".chkignore",
      "Source/a.cpp",
      "Source/b.cpp",
      "Content/hero.uasset",
    ]);
    await syncLatest(alice);
  });

  afterEach(async () => {
    for (const seat of opened) await detachSeat(seat);
    closeAllStateStores();
    for (const seat of opened) {
      await rm(seat.root, { recursive: true, force: true });
    }
    opened = [];
    await tearDownScene(scene);
  });

  /** Runs the create job to its end; throws its error when it fails. */
  async function create(
    source: Seat,
    suffix: string,
    options: {
      branch?: string;
      newBranch?: string;
      include?: string[];
      exclude?: string[];
    } = {},
  ): Promise<{ seat: Seat; result: Created }> {
    const daemon = await daemonApi();
    const root = `${source.root}-${suffix}`;
    const { jobId } = await daemon.workspaces.worktrees.create({
      ...seatIds(source),
      path: root,
      ...options,
    });
    for (;;) {
      const job = await daemon.jobs.getStatus({ jobId });
      if (job?.status === "failed") throw new Error(job.error ?? "failed");
      if (job?.status === "completed") {
        const result = job.result as Created;
        const { workspaces } = await daemon.workspaces.ops.list.local({
          daemonId: source.workspace.daemonId,
        });
        const workspace = workspaces.find((w) => w.id === result.workspaceId)!;
        const seat = {
          ...source,
          root,
          workspace: workspace as unknown as Seat["workspace"],
        };
        opened.push(seat);
        return { seat, result };
      }
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  /** Runs the include job to its end; throws its error when it fails. */
  async function include(
    seat: Seat,
    ...rules: string[]
  ): Promise<{
    clonedFiles: number;
    pulledFiles: number;
    stillLeftOut: number;
    setAside: { relativePath: string }[];
  }> {
    const daemon = await daemonApi();
    const { jobId } = await daemon.workspaces.worktrees.include({
      ...seatIds(seat),
      include: rules,
    });
    for (;;) {
      const job = await daemon.jobs.getStatus({ jobId });
      if (job?.status === "failed") throw new Error(job.error ?? "failed");
      if (job?.status === "completed") return job.result as never;
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  const remove = async (seat: Seat, force = false) =>
    (await daemonApi()).workspaces.worktrees.remove({
      ...seatIds(seat),
      force,
    });

  const workspaceRow = (id: string) =>
    testDb.client.workspace.findUniqueOrThrow({ where: { id } });

  it("clones every unmodified file, with nothing pending and nothing pulled", async () => {
    const { seat, result } = await create(scene.alice, "wt");

    expect(result).toMatchObject({
      branchName: "main",
      changelistNumber: 1,
      clonedFiles: 4,
      pulledFiles: 0,
    });
    expect(await read(seat, "Source/a.cpp")).toBe("a v1");
    expect(await pendingChanges(seat)).toEqual({});
    expect((await stat(fileIn(seat, "Source/a.cpp"))).mtimeMs).toBeCloseTo(
      (await stat(fileIn(scene.alice, "Source/a.cpp"))).mtimeMs,
      0,
    );
  });

  it("gives the server's version of files the source has edited, deleted, or not added", async () => {
    const { alice } = scene;
    await put(alice, "Source/a.cpp", "a EDITED");
    await rm(fileIn(alice, "Source/b.cpp"));
    await put(alice, "Source/new.cpp", "untracked");

    const { seat, result } = await create(alice, "wt");

    expect(result).toMatchObject({ clonedFiles: 2, pulledFiles: 2 });
    expect(await read(seat, "Source/a.cpp")).toBe("a v1");
    expect(await read(seat, "Source/b.cpp")).toBe("b v1");
    expect(exists(seat, "Source/new.cpp")).toBe(false);
    expect(await pendingChanges(seat)).toEqual({});
    // And the source keeps its work.
    expect(await read(alice, "Source/a.cpp")).toBe("a EDITED");
  });

  it("does not take a same-size edit for the server's version", async () => {
    const { alice } = scene;
    const file = fileIn(alice, "Source/a.cpp");
    const before = await stat(file);
    await writeFile(file, "a v9");
    await utimes(file, before.atime, before.mtime);

    const { seat } = await create(alice, "wt");

    expect(await read(seat, "Source/a.cpp")).toBe("a v1");
  });

  it("leaves out what the source submitted after the changelist it is synced to", async () => {
    const { alice, bob } = scene;
    await syncLatest(bob);
    await put(bob, "Source/b.cpp", "b v2");
    await stageAndSubmit(bob, ["Source/b.cpp"]);
    await put(alice, "Source/a.cpp", "a v3");
    await stageAndSubmit(alice, ["Source/a.cpp"]);

    const { seat, result } = await create(alice, "wt", { newBranch: "agent" });

    // The worktree is one consistent tree: the one at its changelist.
    for (const file of ["Source/a.cpp", "Source/b.cpp"]) {
      expect(await read(seat, file)).toBe(
        await contentAtHead(testDb.client, scene.repoId, "agent", file),
      );
    }
    expect(result.branchName).toBe("agent");
    expect(await pendingChanges(seat)).toEqual({});
  });

  it("keeps two worktrees' work apart, each submitting to its own branch", async () => {
    const { alice } = scene;
    const [one, two] = await Promise.all([
      create(alice, "wt1", { newBranch: "agent/one" }),
      create(alice, "wt2", { newBranch: "agent/two" }),
    ]);

    await put(one.seat, "Source/a.cpp", "one's a");
    await put(two.seat, "Source/a.cpp", "two's a");
    expect(await read(alice, "Source/a.cpp")).toBe("a v1");
    expect(Object.keys(await pendingChanges(one.seat))).toEqual([
      "Source/a.cpp",
    ]);

    await stageAndSubmit(one.seat, ["Source/a.cpp"], { branch: "agent/one" });
    await stageAndSubmit(two.seat, ["Source/a.cpp"], { branch: "agent/two" });

    const at = (branch: string) =>
      contentAtHead(testDb.client, scene.repoId, branch, "Source/a.cpp");
    expect(await at("agent/one")).toBe("one's a");
    expect(await at("agent/two")).toBe("two's a");
    expect(await at("main")).toBe("a v1");
  });

  it("is watched once its files are in place, after creating and after widening", async () => {
    const { DaemonManager } =
      await import("../../../core/daemon/src/daemon-manager.js");
    const manager = DaemonManager.Get();
    const { seat } = await create(scene.alice, "wt", {
      include: ["/Source/"],
    });
    expect(manager.isWatching(seat.workspace.id)).toBe(true);
    expect(await pendingChanges(seat)).toEqual({});

    await include(seat, "/Content/");

    expect(manager.isWatching(seat.workspace.id)).toBe(true);
    await put(seat, "Source/a.cpp", "edited");
    expect(Object.keys(await pendingChanges(seat))).toEqual(["Source/a.cpp"]);
  });

  it("goes to an existing branch's head", async () => {
    const { alice } = scene;
    const first = await create(alice, "wt1", { newBranch: "agent" });
    await put(first.seat, "Source/a.cpp", "branch a");
    await stageAndSubmit(first.seat, ["Source/a.cpp"], { branch: "agent" });

    const { seat, result } = await create(alice, "wt2", { branch: "agent" });

    expect(result.branchName).toBe("agent");
    expect(await read(seat, "Source/a.cpp")).toBe("branch a");
    expect(await read(seat, "Source/b.cpp")).toBe("b v1");
    expect(await pendingChanges(seat)).toEqual({});
  });

  it("takes only included files, and the ignore rules with them", async () => {
    const { alice, bob } = scene;
    const { seat, result } = await create(alice, "wt", {
      include: ["/Source/"],
    });

    expect(result.clonedFiles).toBe(3);
    expect((await readdir(seat.root)).sort()).toEqual([
      ".checkpoint",
      ".chkignore",
      "Source",
    ]);
    // Left-out files are not deletions, and build output is still ignored.
    await put(seat, "Build/out.obj", "x");
    expect(await pendingChanges(seat)).toEqual({});

    // Later syncs stay sparse.
    await syncLatest(bob);
    await put(bob, "Source/a.cpp", "a v2");
    await put(bob, "Content/hero.uasset", Buffer.from([0, 9]));
    await stageAndSubmit(bob, ["Source/a.cpp", "Content/hero.uasset"]);
    await syncLatest(seat);
    expect(await read(seat, "Source/a.cpp")).toBe("a v2");
    expect(exists(seat, "Content/hero.uasset")).toBe(false);
  });

  it("narrows to the include rules even when the repo has sync categories", async () => {
    overrides.teamSyncConfig = async () => ({
      config: {
        syncCategories: [
          {
            id: "content",
            name: "Content",
            paths: ["/Content/"],
            requires: [],
            enabledByDefault: true,
          },
        ],
      },
    });
    const { seat } = await create(scene.alice, "wt", {
      include: ["/Source/"],
    });
    expect(exists(seat, "Source/a.cpp")).toBe(true);
    expect(exists(seat, "Content/hero.uasset")).toBe(false);
  });

  it("takes everything but excluded files", async () => {
    const { seat } = await create(scene.alice, "wt", {
      exclude: ["/Content/"],
    });
    expect(exists(seat, "Source/a.cpp")).toBe(true);
    expect(exists(seat, "Content/hero.uasset")).toBe(false);
    expect(await pendingChanges(seat)).toEqual({});
  });

  it("refuses rules that match nothing, and folders that are taken", async () => {
    const { alice } = scene;
    await expect(create(alice, "wt", { include: ["/Sorce/"] })).rejects.toThrow(
      /No files match/,
    );
    expect(existsSync(`${alice.root}-wt`)).toBe(false);

    const daemon = await daemonApi();
    await expect(
      daemon.workspaces.worktrees.create({
        ...seatIds(alice),
        path: path.join(alice.root, "inside"),
      }),
    ).rejects.toThrow(/overlaps workspace/);

    const taken = `${alice.root}-taken`;
    await mkdir(taken);
    await writeFile(path.join(taken, "mine.txt"), "keep");
    try {
      await expect(create(alice, "taken")).rejects.toThrow(/not empty/);
      expect(await readdir(taken)).toEqual(["mine.txt"]);
    } finally {
      await rm(taken, { recursive: true, force: true });
    }
  });

  it("leaves nothing behind when it fails partway", async () => {
    const { alice } = scene;
    await put(alice, "Source/a.cpp", "edited, so the pull has work to do");
    overrides.selectionPullFailure = "disk on fire";

    await expect(create(alice, "wt", { newBranch: "agent" })).rejects.toThrow(
      /disk on fire/,
    );

    expect(existsSync(`${alice.root}-wt`)).toBe(false);
    expect(
      await testDb.client.branch.findFirst({ where: { name: "agent" } }),
    ).toBeNull();
    const { worktrees } = await (
      await daemonApi()
    ).workspaces.worktrees.list({ daemonId: alice.workspace.daemonId });
    expect(worktrees).toEqual([]);
    expect(
      await testDb.client.workspace.count({
        where: { userId: alice.user.id, deletedAt: null },
      }),
    ).toBe(1);
  });

  it("lets only one of two creations in the same folder through", async () => {
    const results = await Promise.allSettled([
      create(scene.alice, "wt"),
      create(scene.alice, "wt"),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([
      "fulfilled",
      "rejected",
    ]);
    expect(await read(opened[0]!, "Source/a.cpp")).toBe("a v1");
  });

  it("is listed under its source, and removed with its claims", async () => {
    const { alice, bob } = scene;
    const { seat } = await create(alice, "wt", { newBranch: "agent" });
    const daemon = await daemonApi();
    const list = () =>
      daemon.workspaces.worktrees.list({
        daemonId: alice.workspace.daemonId,
        sourceWorkspaceId: alice.workspace.id,
      });
    expect((await list()).worktrees).toMatchObject([
      { workspaceId: seat.workspace.id, branchName: "agent" },
    ]);

    const checkout = (who: Seat) =>
      daemon.workspaces.pending.checkout({
        ...seatIds(who),
        path: "Content/hero.uasset",
        locked: true,
      } as never);
    await checkout(seat);
    await syncLatest(bob);
    await expect(checkout(bob)).rejects.toThrow();

    expect(await remove(seat)).toEqual({ releasedClaims: 1 });
    expect(existsSync(seat.root)).toBe(false);
    expect((await list()).worktrees).toEqual([]);
    expect((await workspaceRow(seat.workspace.id)).deletedAt).not.toBeNull();
    await checkout(bob);
    expect(await read(alice, "Source/a.cpp")).toBe("a v1");
  });

  it("keeps locks on work it submitted to a branch that has not merged", async () => {
    const { alice } = scene;
    const { seat } = await create(alice, "wt", { newBranch: "agent" });
    await put(seat, "Content/hero.uasset", Buffer.from([0, 7]));
    await stageAndSubmit(seat, ["Content/hero.uasset"], { branch: "agent" });
    const active = () =>
      testDb.client.fileClaim.count({
        where: { workspaceId: seat.workspace.id, releasedAt: null },
      });
    const before = await active();

    await remove(seat);

    expect(before).toBeGreaterThan(0);
    expect(await active()).toBe(before);
  });

  it("is not removed with unsubmitted work unless forced", async () => {
    const { seat } = await create(scene.alice, "wt");
    await put(seat, "Source/new.cpp", "only here");

    await expect(remove(seat)).rejects.toThrow(/Source\/new\.cpp/);
    expect(await read(seat, "Source/new.cpp")).toBe("only here");

    await remove(seat, true);
    expect(existsSync(seat.root)).toBe(false);
  });

  it.runIf(process.platform === "win32")(
    "says so soon when a program has one of its files open",
    async () => {
      const { alice } = scene;
      const { seat } = await create(alice, "wt");
      await put(seat, "Source/deep/er/still/open.txt", "held");
      const release = await holdOpen(
        fileIn(seat, "Source/deep/er/still/open.txt"),
        "none",
      );
      try {
        const started = Date.now();
        const result = await remove(seat, true);
        expect(result.folderError).toMatch(/EBUSY|EPERM|ENOTEMPTY/);
        expect(Date.now() - started).toBeLessThan(15_000);
      } finally {
        await release();
      }
      const { worktrees } = await (
        await daemonApi()
      ).workspaces.worktrees.list({ daemonId: alice.workspace.daemonId });
      expect(worktrees).toEqual([]);
    },
  );

  it("never removes a workspace that is not a worktree", async () => {
    await expect(remove(scene.alice, true)).rejects.toThrow(/not a worktree/);
    expect(await read(scene.alice, "Source/a.cpp")).toBe("a v1");
  });

  describe("branch operations in a sparse worktree", () => {
    const HERO = "Content/hero.uasset";

    /** A branch, made in alice's full workspace, that changes both folders. */
    async function branchWithContent(name: string): Promise<void> {
      const { seat } = await create(scene.alice, `full-${name}`, {
        newBranch: name,
      });
      await put(seat, "Source/a.cpp", `a on ${name}`);
      await put(seat, "Content/new.txt", `new on ${name}`);
      await stageAndSubmit(seat, ["Source/a.cpp", "Content/new.txt"], {
        branch: name,
      });
    }

    const expectSparse = async (seat: Seat): Promise<void> => {
      expect(exists(seat, HERO)).toBe(false);
      expect(exists(seat, "Content/new.txt")).toBe(false);
      expect(await pendingChanges(seat)).toEqual({});
    };

    it("stays sparse when switching to a branch and back", async () => {
      await branchWithContent("feature");
      const { seat } = await create(scene.alice, "wt", {
        include: ["/Source/"],
      });

      await switchBranch(seat, "feature");
      expect(await read(seat, "Source/a.cpp")).toBe("a on feature");
      await expectSparse(seat);

      await switchBranch(seat, "main");
      expect(await read(seat, "Source/a.cpp")).toBe("a v1");
      await expectSparse(seat);
    });

    it("applies exclude rules when switching", async () => {
      await branchWithContent("feature");
      const { seat } = await create(scene.alice, "wt", {
        exclude: ["/Content/"],
      });
      await switchBranch(seat, "feature");
      expect(await read(seat, "Source/a.cpp")).toBe("a on feature");
      await expectSparse(seat);
    });

    it("stays sparse when a branch is deactivated", async () => {
      await branchWithContent("feature");
      const { seat } = await create(scene.alice, "wt", {
        branch: "feature",
        include: ["/Source/"],
      });
      await (
        await daemonApi()
      ).workspaces.branches.deactivate({
        ...seatIds(seat),
        branchName: "feature",
      });
      expect(await read(seat, "Source/a.cpp")).toBe("a v1");
      await expectSparse(seat);
    });

    it("stays sparse when updating from the parent branch", async () => {
      const { alice } = scene;
      const { seat } = await create(alice, "wt", {
        newBranch: "agent",
        include: ["/Source/"],
      });
      await put(alice, "Source/b.cpp", "b v2");
      await put(alice, "Content/new.txt", "new");
      await stageAndSubmit(alice, ["Source/b.cpp", "Content/new.txt"]);

      await (
        await daemonApi()
      ).workspaces.branches.updateFromParent({
        ...seatIds(seat),
        branchName: "agent",
      });
      expect(await read(seat, "Source/b.cpp")).toBe("b v2");
      await expectSparse(seat);
      // What the worktree leaves out is still on its branch.
      expect(
        await contentAtHead(testDb.client, scene.repoId, "agent", HERO),
      ).not.toBeNull();
    });

    it("stays sparse when merging a branch", async () => {
      await branchWithContent("feature");
      const { seat } = await create(scene.alice, "wt", {
        include: ["/Source/"],
      });
      await (
        await daemonApi()
      ).workspaces.branches.merge({
        ...seatIds(seat),
        incomingBranchName: "feature",
      });
      expect(await read(seat, "Source/a.cpp")).toBe("a on feature");
      await expectSparse(seat);
      // The merge itself is whole.
      expect(
        await contentAtHead(
          testDb.client,
          scene.repoId,
          "main",
          "Content/new.txt",
        ),
      ).toBe("new on feature");
    });
  });

  describe("including more", () => {
    const HERO = "Content/hero.uasset";

    it("clones the newly included files, and keeps to the wider set", async () => {
      const { alice, bob } = scene;
      await put(alice, "Docs/readme.txt", "docs");
      await stageAndSubmit(alice, ["Docs/readme.txt"]);
      const { seat } = await create(alice, "wt", { include: ["/Source/"] });
      await put(seat, "Source/a.cpp", "work in progress");

      expect(await include(seat, "/Content/")).toMatchObject({
        clonedFiles: 1,
        pulledFiles: 0,
        stillLeftOut: 0,
        setAside: [],
      });
      expect(exists(seat, HERO)).toBe(true);
      expect(exists(seat, "Docs/readme.txt")).toBe(false);
      expect(await read(seat, "Source/a.cpp")).toBe("work in progress");
      expect(Object.keys(await pendingChanges(seat))).toEqual(["Source/a.cpp"]);

      // Asking again changes nothing.
      expect(await include(seat, "/Content/")).toMatchObject({
        clonedFiles: 0,
        pulledFiles: 0,
      });

      await syncLatest(bob);
      await put(bob, "Content/new.txt", "new");
      await put(bob, "Docs/readme.txt", "docs v2");
      await stageAndSubmit(bob, ["Content/new.txt", "Docs/readme.txt"]);
      await syncLatest(seat);
      expect(await read(seat, "Content/new.txt")).toBe("new");
      expect(exists(seat, "Docs/readme.txt")).toBe(false);
    });

    it("stays at the worktree's changelist, pulling what the source has moved past", async () => {
      const { alice } = scene;
      await put(alice, "Content/map.txt", "map v1");
      await stageAndSubmit(alice, ["Content/map.txt"]);
      const { seat } = await create(alice, "wt", { include: ["/Source/"] });
      await put(alice, "Content/map.txt", "map v2");
      await put(alice, "Source/a.cpp", "a v2");
      await stageAndSubmit(alice, ["Content/map.txt", "Source/a.cpp"]);

      expect(await include(seat, "/Content/")).toMatchObject({
        clonedFiles: 1,
        pulledFiles: 1,
      });
      expect(await read(seat, "Content/map.txt")).toBe("map v1");
      expect(await read(seat, "Source/a.cpp")).toBe("a v1");
      expect(await pendingChanges(seat)).toEqual({});
    });

    it("does not bring back a file the worktree deleted and submitted", async () => {
      const { alice, bob } = scene;
      await syncLatest(bob);
      const { seat } = await create(alice, "wt", { include: ["/Source/"] });
      // Someone else submits first, so the worktree's own submit leaves it
      // synced behind its own change.
      await put(bob, "Source/b.cpp", "b v2");
      await stageAndSubmit(bob, ["Source/b.cpp"]);
      await rm(fileIn(seat, "Source/a.cpp"));
      await stageAndSubmit(seat, ["Source/a.cpp"]);

      await include(seat, "/Content/");

      expect(exists(seat, HERO)).toBe(true);
      expect(exists(seat, "Source/a.cpp")).toBe(false);
      expect(await pendingChanges(seat)).toEqual({});
    });

    it("never loses a local file that is in the way", async () => {
      const { alice } = scene;
      await put(alice, "Content/notes.txt", "theirs");
      await stageAndSubmit(alice, ["Content/notes.txt"]);
      const { seat } = await create(alice, "wt", { include: ["/Source/"] });
      await put(seat, "Content/notes.txt", "the agent's own");

      const result = await include(seat, "/Content/");

      expect(await read(seat, "Content/notes.txt")).toBe("theirs");
      expect(result.setAside.map((f) => f.relativePath)).toEqual([
        "Content/notes.txt",
      ]);
      expect(await backupsContaining(seat, "the agent's own")).toHaveLength(1);
    });

    it("pulls everything when the source workspace is gone", async () => {
      const { alice } = scene;
      const first = await create(alice, "wt1");
      const { seat } = await create(first.seat, "wt2", {
        include: ["/Source/"],
      });
      await remove(first.seat);

      expect(await include(seat, "/Content/")).toMatchObject({
        clonedFiles: 0,
        pulledFiles: 1,
      });
      expect(exists(seat, HERO)).toBe(true);
    });

    it("lifts an exclude rule given exactly, and says when one is in the way", async () => {
      const { seat } = await create(scene.alice, "wt", {
        exclude: ["/Content/"],
      });
      await expect(include(seat, "/Content/hero.uasset")).rejects.toThrow(
        /exclude rules leave out.*\/Content\//,
      );
      expect(exists(seat, HERO)).toBe(false);

      await include(seat, "/Content/");
      expect(exists(seat, HERO)).toBe(true);
      expect(await pendingChanges(seat)).toEqual({});
    });

    it("refuses rules that match nothing, full worktrees, and other workspaces", async () => {
      const { alice } = scene;
      const sparse = await create(alice, "wt1", { include: ["/Source/"] });
      await expect(include(sparse.seat, "/Contnt/")).rejects.toThrow(
        /No files match/,
      );
      const full = await create(alice, "wt2");
      await expect(include(full.seat, "/Source/")).rejects.toThrow(
        /already includes every file/,
      );
      await syncLatest(full.seat);
      expect(exists(full.seat, HERO)).toBe(true);
      await expect(include(alice, "/Source/")).rejects.toThrow(
        /not a worktree/,
      );
    });

    it("keeps both sets of rules when two are added at once", async () => {
      const { alice } = scene;
      await put(alice, "Docs/readme.txt", "docs");
      await stageAndSubmit(alice, ["Docs/readme.txt"]);
      const { seat } = await create(alice, "wt", { include: ["/Source/"] });

      await Promise.all([include(seat, "/Content/"), include(seat, "/Docs/")]);
      await syncLatest(seat);

      expect(exists(seat, HERO)).toBe(true);
      expect(exists(seat, "Docs/readme.txt")).toBe(true);
    });

    it("finishes on the next pull after failing partway", async () => {
      const { alice } = scene;
      const { seat } = await create(alice, "wt", { include: ["/Source/"] });
      await rm(fileIn(alice, HERO)); // Not clonable, so it must be pulled.
      overrides.selectionPullFailure = "disk on fire";
      await expect(include(seat, "/Content/")).rejects.toThrow(/disk on fire/);

      overrides.selectionPullFailure = undefined;
      await syncLatest(seat);
      expect(exists(seat, HERO)).toBe(true);
      expect(await pendingChanges(seat)).toEqual({});
    });
  });
});
