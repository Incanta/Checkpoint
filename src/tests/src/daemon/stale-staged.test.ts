/**
 * A full refresh drops staged paths that no pending row carries.
 *
 * Submits before 43301154 left every path they sent in the staged set. With
 * no change on disk those entries had no row, so they were invisible, and
 * they surfaced as "already staged" the next time the file changed (a rename
 * showed the old paths as staged deletes nobody staged). They also protected
 * whole folders from Team Sync's clean. These pin what is dropped, what is
 * kept (real staged changes, collapsed untracked folders and the files staged
 * from inside them, partially staged content), and that nothing is dropped
 * while a VCS operation runs.
 *
 * Driven through the daemon's own endpoints against the real app routers,
 * with only the native addon faked (src/harness/stack.ts). Only a full
 * refresh prunes (daemon start, after a pull, an ignore rescan), so these
 * refresh through the ignore rescan, which forces one.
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

import { rm } from "fs/promises";
import { createTestDb, type TestDb } from "../harness/db";
import { closeAllStateStores } from "../../../core/daemon/src/util/state-store.js";
import { assignToPendingChangelist } from "../../../core/daemon/src/util/pending-changelists.js";
import {
  fileIn,
  makeScene,
  put,
  resetStack,
  stageAndSubmit,
  tearDownScene,
  type Scene,
  type Seat,
} from "../harness/stack";

const ids = (seat: Seat) => ({
  daemonId: seat.workspace.daemonId,
  workspaceId: seat.workspace.id,
});

async function manager() {
  const { DaemonManager } =
    await import("../../../core/daemon/src/daemon-manager.js");
  return DaemonManager.Get();
}

async function daemon() {
  const { createCaller } =
    await import("../../../core/daemon/src/api/index.js");
  return createCaller({ manager: await manager() });
}

/** The raw staged set, which is what a submit filters on. */
async function stagedSet(seat: Seat): Promise<string[]> {
  return [...(await manager()).getStaged(seat.workspace.id)].sort();
}

/**
 * Puts paths in the staged set the way a pre-fix submit left them: straight
 * into the state, with no claim and no check that they have a change.
 */
async function leaveStaged(seat: Seat, paths: string[]): Promise<void> {
  await (await manager()).stage(seat.workspace, paths);
}

/**
 * A full refresh (the endpoint forces one), with each pending path and
 * whether the daemon reports it staged.
 */
async function refresh(
  seat: Seat,
  opts: { duringVcs?: boolean } = {},
): Promise<Record<string, boolean>> {
  // A submit job reports done before its VCS operation's grace period ends,
  // and nothing is pruned while one is running.
  if (!opts.duringVcs) {
    expect(await (await manager()).waitForVcsIdle(10_000)).toBe(true);
  }
  const result = await (
    await daemon()
  ).workspaces.pending.rescanIgnoreFiles(ids(seat));
  return Object.fromEntries(
    Object.entries(result?.files ?? {}).map(([p, f]) => [p, f.staged]),
  );
}

describe(
  "a full refresh drops stale staged paths",
  { timeout: 120_000 },
  () => {
    let testDb: TestDb;
    let scene: Scene | undefined;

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
    });

    afterEach(async () => {
      closeAllStateStores();
      await tearDownScene(scene);
      scene = undefined;
    });

    it("a submitted file left staged is dropped, and its next change starts unstaged", async () => {
      const { alice } = scene!;
      await put(alice, "Script/Puzzle/Conductor.as", "v1\n");
      await stageAndSubmit(alice, ["Script/Puzzle/Conductor.as"]);
      await leaveStaged(alice, ["Script/Puzzle/Conductor.as"]);

      await refresh(alice);
      expect(await stagedSet(alice)).toEqual([]);

      // The reported scenario: renaming it away shows the old path deleted.
      await rm(fileIn(alice, "Script/Puzzle/Conductor.as"));
      await put(alice, "Script/Puzzle/MageConductor.as", "v1\n");
      expect(await refresh(alice)).toEqual({
        "Script/Puzzle/Conductor.as": false,
        "Script/Puzzle/MageConductor.as": false,
      });
    });

    it("a tracked folder and a submitted untracked-folder row left staged are dropped", async () => {
      const { alice } = scene!;
      await put(alice, "Content/Study/a.uasset", "a\n");
      await put(alice, "Content/Study/b.uasset", "b\n");
      await stageAndSubmit(alice, ["Content/Study/a.uasset"]);
      await leaveStaged(alice, ["Content", "Content/Study"]);

      await refresh(alice);
      expect(await stagedSet(alice)).toEqual([]);
    });

    it("a path that never existed is dropped", async () => {
      const { alice } = scene!;
      await leaveStaged(alice, ["nowhere/ghost.txt"]);

      await refresh(alice);
      expect(await stagedSet(alice)).toEqual([]);
    });

    it("a dropped path also leaves its numbered changelist", async () => {
      const { alice } = scene!;
      const d = await daemon();
      await put(alice, "kept.txt", "kept\n");
      await put(alice, "gone.txt", "gone\n");
      await stageAndSubmit(alice, ["gone.txt"]);

      const cl = await d.workspaces.pending.createChangelist({
        ...ids(alice),
        description: "numbered",
      });
      await d.workspaces.pending.stage({
        ...ids(alice),
        paths: ["kept.txt"],
        changelistId: cl.id,
      });
      await leaveStaged(alice, ["gone.txt"]);
      await assignToPendingChangelist(alice.root, ["gone.txt"], cl.id);

      await refresh(alice);
      expect(await stagedSet(alice)).toEqual(["kept.txt"]);
      const state = await d.workspaces.pending.listChangelists(ids(alice));
      expect(state.assignments).toEqual({ "kept.txt": cl.id });
    });

    it("staged edits, new files, and deletes are kept", async () => {
      const { alice } = scene!;
      const d = await daemon();
      await put(alice, "edited.txt", "v1\n");
      await put(alice, "deleted.txt", "v1\n");
      await stageAndSubmit(alice, ["edited.txt", "deleted.txt"]);

      await put(alice, "edited.txt", "v2\n");
      await rm(fileIn(alice, "deleted.txt"));
      await put(alice, "new.txt", "new\n");
      await d.workspaces.pending.stage({
        ...ids(alice),
        paths: ["edited.txt", "deleted.txt", "new.txt"],
      });

      expect(await refresh(alice)).toEqual({
        "edited.txt": true,
        "deleted.txt": true,
        "new.txt": true,
      });
      expect(await stagedSet(alice)).toEqual([
        "deleted.txt",
        "edited.txt",
        "new.txt",
      ]);
    });

    it("a collapsed untracked folder and a file staged from inside it are kept", async () => {
      const { alice } = scene!;
      const d = await daemon();
      await put(alice, "folder/a.txt", "a\n");
      await put(alice, "other/inner.txt", "inner\n");
      await put(alice, "other/rest.txt", "rest\n");
      await d.workspaces.pending.stage({
        ...ids(alice),
        paths: ["folder", "other/inner.txt"],
      });

      const flags = await refresh(alice);
      expect(flags["folder"]).toBe(true);
      expect(flags["other/inner.txt"]).toBe(true);
      expect(await stagedSet(alice)).toEqual(["folder", "other/inner.txt"]);
    });

    it("a file staged from inside a collapsed folder is dropped once deleted, and the rest kept", async () => {
      const { alice } = scene!;
      const d = await daemon();
      await put(alice, "other/inner.txt", "inner\n");
      await put(alice, "other/rest.txt", "rest\n");
      await d.workspaces.pending.stage({
        ...ids(alice),
        paths: ["other/inner.txt", "other/rest.txt"],
      });
      await rm(fileIn(alice, "other/inner.txt"));

      await refresh(alice);
      expect(await stagedSet(alice)).toEqual(["other/rest.txt"]);
    });

    it("partially staged content is kept", async () => {
      const { alice } = scene!;
      const d = await daemon();
      await put(alice, "partial.txt", "one\ntwo\n");
      await stageAndSubmit(alice, ["partial.txt"]);
      await put(alice, "partial.txt", "ONE\nTWO\n");
      const staged = await d.workspaces.pending.stageContent({
        ...ids(alice),
        path: "partial.txt",
        content: "ONE\ntwo\n",
      });
      expect(staged.partial).toBe(true);

      await refresh(alice);
      expect(await stagedSet(alice)).toEqual(["partial.txt"]);
    });

    it("nothing is dropped while a VCS operation runs, and it is dropped after", async () => {
      const { alice } = scene!;
      await put(alice, "done.txt", "v1\n");
      await stageAndSubmit(alice, ["done.txt"]);
      await leaveStaged(alice, ["done.txt"]);

      const m = await manager();
      m.beginVcsOperation(alice.workspace.id);
      try {
        await refresh(alice, { duringVcs: true });
        expect(await stagedSet(alice)).toEqual(["done.txt"]);
      } finally {
        await m.endVcsOperation(alice.workspace.id);
      }

      await refresh(alice);
      expect(await stagedSet(alice)).toEqual([]);
    });
  },
);
