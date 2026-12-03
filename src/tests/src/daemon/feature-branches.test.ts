/**
 * Feature branches overlaid on a workspace. Every pull and pre-submit check
 * targets the active branch's head (syncTargetBranch), every submit tells the
 * server what each file was based on, and a file staged to a branch is
 * submitted there. Moved here from the data-loss red team (DL-10, DL-11,
 * DL-12, and the gate).
 *
 * Driven through the daemon's own endpoints against the real app routers,
 * with only the native addon faked (src/harness/stack.ts).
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

import { createTestDb, type TestDb } from "../harness/db";
import { closeAllStateStores } from "../../../core/daemon/src/util/state-store.js";
import { rm } from "node:fs/promises";
import {
  apiAs,
  contentAtHead,
  daemonApi,
  exists,
  fileIn,
  seatIds,
  lastSubmit,
  makeScene,
  put,
  read,
  resetStack,
  stageAndSubmit,
  storeVersion,
  switchBranch,
  syncLatest,
  tearDownScene,
  type Scene,
  pendingChanges,
} from "../harness/stack";

const FIVE_LINES = "one\ntwo\nthree\nfour\nfive\n";

// Each test runs two daemons' worth of submits and pulls (and the Windows
// lock tests start a PowerShell), which hosted runners can take well past the
// suite's default timeout on.
describe("feature branches", { timeout: 120_000 }, () => {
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

    // main has notes.txt; "feature" is cut from it.
    const { alice } = scene;
    await put(alice, "notes.txt", FIVE_LINES);
    await stageAndSubmit(alice, ["notes.txt"]);
    await apiAs(alice).branch.createBranch({
      repoId: scene.repoId,
      name: "feature",
      type: "FEATURE",
      parentBranchName: "main",
    });
  });

  afterEach(async () => {
    closeAllStateStores();
    await tearDownScene(scene);
    scene = undefined;
  });

  const featureHas = (relativePath: string) =>
    contentAtHead(testDb.client, scene!.repoId, "feature", relativePath);

  it("keeps the branch's changes in the workspace when you pull with the branch active", async () => {
    // Live today. Bob activates "feature" and gets its version of notes.txt.
    // Then he presses Pull. The pull targets main's head, so the diff takes
    // feature's change back out of his workspace, and the state now says
    // notes.txt is main's version.
    // (Alice's feature work goes straight to the API: see the gate test.)
    const { alice, bob } = scene!;
    const featureNotes = FIVE_LINES.replace("one", "one (feature)");
    await apiAs(alice).changelist.createChangelist({
      message: "feature work",
      repoId: scene!.repoId,
      versionIndex: storeVersion({ "notes.txt": featureNotes }),
      branchName: "feature",
      modifications: [{ path: "notes.txt", delete: false, baseChangelist: 1 }],
      keepCheckedOut: false,
      workspaceId: alice.workspace.id,
    });

    await syncLatest(bob);
    await switchBranch(bob, "feature");
    expect(bob.workspace.activeBranches).toEqual(["feature"]);
    expect(await read(bob, "notes.txt")).toBe(featureNotes);

    await syncLatest(bob);

    expect(await read(bob, "notes.txt")).toBe(featureNotes);
  });

  it("submits a modified file staged to an active feature branch", async () => {
    // Not data loss, but the reason the two tests after it are latent rather
    // than live. Changed files in the daemon's pending list never carry their
    // claims, and the submit endpoint (like the desktop's bucket view) puts a
    // file in a branch's bucket only by its claim, so every changed file is
    // "destined" for the domain root and a feature-branch submit finds
    // nothing: "Nothing staged for feature".
    const { alice } = scene!;
    await switchBranch(alice, "feature");
    await put(alice, "notes.txt", FIVE_LINES.replace("one", "one (feature)"));

    await stageAndSubmit(alice, ["notes.txt"], { branch: "feature" });

    expect(await featureHas("notes.txt")).toBe(
      FIVE_LINES.replace("one", "one (feature)"),
    );
  });

  it("a second edit on a feature branch does not revert the first", async () => {
    // One person, no concurrency. The pre-submit merge compares the
    // workspace with main's head, so main's older notes.txt looks like an
    // upstream change. It merges cleanly (different lines) and the first
    // feature edit is taken back out, on disk and in the changelist.
    const { alice } = scene!;
    await switchBranch(alice, "feature");

    const first = FIVE_LINES.replace("one", "one (first feature edit)");
    await put(alice, "notes.txt", first);
    await stageAndSubmit(alice, ["notes.txt"], { branch: "feature" });
    expect(await featureHas("notes.txt")).toBe(first);

    await put(
      alice,
      "notes.txt",
      first.replace("five", "five (second feature edit)"),
    );
    await stageAndSubmit(alice, ["notes.txt"], { branch: "feature" });

    expect(await featureHas("notes.txt")).toBe(
      "one (first feature edit)\ntwo\nthree\nfour\nfive (second feature edit)\n",
    );
    expect(await read(alice, "notes.txt")).toContain(
      "one (first feature edit)",
    );
  });

  it("a stale submit to a feature branch does not silently replace a teammate's change", async () => {
    // Alice and Bob both have "feature" active. Alice submits an edit; Bob,
    // who has not pulled it, submits his. With no base on either submit the
    // server cannot tell Bob's copy is stale, and both checks the daemon runs
    // first look at main, where nothing changed. Text files take advisory
    // claims, so nothing else stands in the way.
    const { alice, bob } = scene!;
    await syncLatest(bob);
    await switchBranch(alice, "feature");
    await switchBranch(bob, "feature");

    await put(alice, "notes.txt", FIVE_LINES.replace("one", "one (alice)"));
    await stageAndSubmit(alice, ["notes.txt"], { branch: "feature" });

    await put(bob, "notes.txt", FIVE_LINES.replace("five", "five (bob)"));
    // Refusing Bob's submit is a safe outcome; so is merging Alice's line in.
    await stageAndSubmit(bob, ["notes.txt"], { branch: "feature" }).catch(
      () => undefined,
    );

    expect(await featureHas("notes.txt")).toContain("one (alice)");
  });

  it("a submit to a feature branch tells the server what each file was based on", async () => {
    // The cause of the test above, checked directly. Alice's notes.txt is
    // recorded at changelist 1, which is exactly what "feature" holds, so the
    // base is comparable. It is dropped because the state entry has no
    // `branch`, so the file is taken to have come from main.
    const { alice } = scene!;
    await switchBranch(alice, "feature");
    await put(alice, "notes.txt", FIVE_LINES.replace("one", "one (feature)"));

    await stageAndSubmit(alice, ["notes.txt"], { branch: "feature" });

    expect(lastSubmit.modifications?.[0]).toHaveProperty("baseChangelist", 1);
  });

  it("keeps a stacked branch's changes, and its parent's, when you pull with it active", async () => {
    const { alice, bob } = scene!;
    await apiAs(alice).branch.createBranch({
      repoId: scene!.repoId,
      name: "upper",
      type: "FEATURE",
      parentBranchName: "feature",
    });
    await switchBranch(alice, "feature");
    const lower = FIVE_LINES.replace("one", "one (feature)");
    await put(alice, "notes.txt", lower);
    await stageAndSubmit(alice, ["notes.txt"], { branch: "feature" });
    await switchBranch(alice, "upper");
    const upper = lower.replace("five", "five (upper)");
    await put(alice, "notes.txt", upper);
    await stageAndSubmit(alice, ["notes.txt"], { branch: "upper" });

    await syncLatest(bob);
    await switchBranch(bob, "upper");
    expect(bob.workspace.activeBranches).toEqual(["feature", "upper"]);
    await syncLatest(bob);

    expect(await read(bob, "notes.txt")).toBe(upper);
  });

  it("goes back to the domain root's version when the branch is deactivated", async () => {
    const { alice, bob } = scene!;
    await switchBranch(alice, "feature");
    await put(alice, "notes.txt", FIVE_LINES.replace("one", "one (feature)"));
    await stageAndSubmit(alice, ["notes.txt"], { branch: "feature" });

    await syncLatest(bob);
    await switchBranch(bob, "feature");
    await switchBranch(bob, "main");
    await syncLatest(bob);

    expect(await read(bob, "notes.txt")).toBe(FIVE_LINES);
    expect(await pendingChanges(bob)).toEqual({});
  });

  describe("bringing branches together", () => {
    const merge = async (seat: Scene["alice"], incomingBranchName: string) =>
      (await daemonApi()).workspaces.branches.merge({
        ...seatIds(seat),
        incomingBranchName,
      });
    const updateFromParent = async (
      seat: Scene["alice"],
      branchName: string,
      extra: { resolvedInLatest?: boolean } = {},
    ) =>
      (await daemonApi()).workspaces.branches.updateFromParent({
        ...seatIds(seat),
        branchName,
        ...extra,
      });

    it("merges a branch, and a teammate on main pulls the branch's files and keeps main's", async () => {
      const { alice, bob } = scene!;
      await syncLatest(bob);
      await switchBranch(alice, "feature");
      const featureNotes = FIVE_LINES.replace("one", "one (feature)");
      await put(alice, "notes.txt", featureNotes);
      await put(alice, "feature-only.txt", "added on the branch\n");
      await stageAndSubmit(alice, ["notes.txt", "feature-only.txt"], {
        branch: "feature",
      });

      // main moves on after the branch was cut.
      await put(bob, "main-only.txt", "added on main\n");
      await stageAndSubmit(bob, ["main-only.txt"]);

      await switchBranch(alice, "main");
      await merge(alice, "feature");

      // The merger's own workspace has the merged state, with nothing pending.
      expect(await read(alice, "notes.txt")).toBe(featureNotes);
      expect(await read(alice, "feature-only.txt")).toBe(
        "added on the branch\n",
      );
      expect(await read(alice, "main-only.txt")).toBe("added on main\n");
      expect(await pendingChanges(alice)).toEqual({});

      // And a teammate who was on main all along gets the branch's work.
      await syncLatest(bob);
      expect(await read(bob, "notes.txt")).toBe(featureNotes);
      expect(await read(bob, "feature-only.txt")).toBe("added on the branch\n");
      expect(await read(bob, "main-only.txt")).toBe("added on main\n");
      expect(await pendingChanges(bob)).toEqual({});
    });

    it("merges a branch that is still active in the merging workspace, and pulls afterwards still work", async () => {
      // The merge deletes the branch. A workspace that had it active must
      // not be left pointing at a branch that no longer exists.
      const { alice } = scene!;
      await switchBranch(alice, "feature");
      const featureNotes = FIVE_LINES.replace("two", "two (feature)");
      await put(alice, "notes.txt", featureNotes);
      await stageAndSubmit(alice, ["notes.txt"], { branch: "feature" });

      await merge(alice, "feature");
      await syncLatest(alice);

      expect(await read(alice, "notes.txt")).toBe(featureNotes);
      expect(await pendingChanges(alice)).toEqual({});
      expect(
        await contentAtHead(testDb.client, scene!.repoId, "main", "notes.txt"),
      ).toBe(featureNotes);
    });

    it("merges the lower branch of an active stack, and the workspace keeps the upper one active", async () => {
      const { alice, bob } = scene!;
      await switchBranch(alice, "feature");
      const lower = FIVE_LINES.replace("one", "one (feature)");
      await put(alice, "notes.txt", lower);
      await stageAndSubmit(alice, ["notes.txt"], { branch: "feature" });
      // Cut after feature's change, so upper has it.
      await apiAs(alice).branch.createBranch({
        repoId: scene!.repoId,
        name: "upper",
        type: "FEATURE",
        parentBranchName: "feature",
      });
      await switchBranch(alice, "upper");
      await put(alice, "upper.txt", "only on upper\n");
      await stageAndSubmit(alice, ["upper.txt"], { branch: "upper" });
      expect(alice.workspace.activeBranches).toEqual(["feature", "upper"]);

      await merge(alice, "feature");

      expect(alice.workspace.activeBranches).toEqual(["upper"]);
      await syncLatest(alice);
      expect(await read(alice, "notes.txt")).toBe(lower);
      expect(await read(alice, "upper.txt")).toBe("only on upper\n");
      // upper.txt stays claimed until upper merges; nothing reads as changed.
      expect(await pendingChanges(alice)).toEqual({
        "upper.txt": "NotChangedCheckedOut",
      });

      // main has the lower branch's work and not the upper one's.
      await syncLatest(bob);
      expect(await read(bob, "notes.txt")).toBe(lower);
      expect(exists(bob, "upper.txt")).toBe(false);
    });

    it("merges a branch that deleted a file, and the pull removes it", async () => {
      const { alice, bob } = scene!;
      await put(alice, "doomed.txt", "about to go\n");
      await stageAndSubmit(alice, ["doomed.txt"]);
      await syncLatest(bob);
      expect(await read(bob, "doomed.txt")).toBe("about to go\n");

      await apiAs(alice).branch.createBranch({
        repoId: scene!.repoId,
        name: "cleanup",
        type: "FEATURE",
        parentBranchName: "main",
      });
      await switchBranch(alice, "cleanup");
      await rm(fileIn(alice, "doomed.txt"));
      await stageAndSubmit(alice, ["doomed.txt"], { branch: "cleanup" });
      await switchBranch(alice, "main");
      await merge(alice, "cleanup");

      await syncLatest(bob);
      expect(exists(bob, "doomed.txt")).toBe(false);
      expect(await read(bob, "notes.txt")).toBe(FIVE_LINES);
      expect(await pendingChanges(bob)).toEqual({});
    });

    describe("a teammate's active branch goes away", () => {
      const syncStatus = async (seat: Scene["alice"]) =>
        (await daemonApi()).workspaces.sync.getSyncStatus({
          ...seatIds(seat),
          forceRefresh: true,
        });

      it("says the branch was merged and where to switch, in sync status and on pull", async () => {
        const { alice, bob } = scene!;
        await switchBranch(alice, "feature");
        const featureNotes = FIVE_LINES.replace("one", "one (feature)");
        await put(alice, "notes.txt", featureNotes);
        await stageAndSubmit(alice, ["notes.txt"], { branch: "feature" });

        await syncLatest(bob);
        await switchBranch(bob, "feature");
        await put(bob, "local.txt", "bob's unsubmitted work\n");

        await switchBranch(alice, "main");
        await merge(alice, "feature");

        const status = await syncStatus(bob);
        expect(status.missingBranch).toEqual({
          name: "feature",
          reason: "merged",
          mergedInto: "main",
          switchTo: "main",
          message:
            'The branch "feature" this workspace is on was merged into "main" and no longer exists. Switch this workspace to "main" to keep syncing.',
        });
        expect(status.changelistsBehind).toBe(0);

        await expect(syncLatest(bob)).rejects.toThrow(
          'The branch "feature" this workspace is on was merged into "main"',
        );
        // The failed pull changed nothing.
        expect(await read(bob, "notes.txt")).toBe(featureNotes);
        expect(await read(bob, "local.txt")).toBe("bob's unsubmitted work\n");

        // Following the advice works, and keeps the local work.
        await switchBranch(bob, "main");
        expect(bob.workspace.activeBranches).toEqual([]);
        await syncLatest(bob);
        expect(await read(bob, "notes.txt")).toBe(featureNotes);
        expect(await read(bob, "local.txt")).toBe("bob's unsubmitted work\n");
        expect((await syncStatus(bob)).missingBranch).toBeUndefined();
      });

      it("says the branch was deleted, and that it can be restored", async () => {
        const { alice, bob } = scene!;
        await switchBranch(alice, "feature");
        await put(
          alice,
          "notes.txt",
          FIVE_LINES.replace("one", "one (feature)"),
        );
        await stageAndSubmit(alice, ["notes.txt"], { branch: "feature" });
        await syncLatest(bob);
        await switchBranch(bob, "feature");

        await switchBranch(alice, "main");
        await apiAs(alice).branch.deleteBranch({
          repoId: scene!.repoId,
          branchName: "feature",
          discardUnmerged: true,
        });

        expect((await syncStatus(bob)).missingBranch).toMatchObject({
          name: "feature",
          reason: "deleted",
          mergedInto: null,
          switchTo: "main",
          message:
            'The branch "feature" this workspace is on was deleted. Switch this workspace to "main" to keep syncing, or restore the branch to keep working on it.',
        });
        await expect(syncLatest(bob)).rejects.toThrow(/was deleted/);
      });

      it("points a stacked workspace at the branch below the one that went away", async () => {
        const { alice, bob } = scene!;
        await apiAs(alice).branch.createBranch({
          repoId: scene!.repoId,
          name: "upper",
          type: "FEATURE",
          parentBranchName: "feature",
        });
        await syncLatest(bob);
        await switchBranch(bob, "upper");
        expect(bob.workspace.activeBranches).toEqual(["feature", "upper"]);

        await apiAs(alice).branch.deleteBranch({
          repoId: scene!.repoId,
          branchName: "upper",
          discardUnmerged: true,
        });

        expect((await syncStatus(bob)).missingBranch).toMatchObject({
          name: "upper",
          switchTo: "feature",
        });
        await switchBranch(bob, "feature");
        await syncLatest(bob);
        expect((await syncStatus(bob)).missingBranch).toBeUndefined();
      });

      it("reports how far behind a workspace on a feature branch is against the branch, not main", async () => {
        const { alice, bob } = scene!;
        await syncLatest(bob);
        await switchBranch(bob, "feature");
        await switchBranch(alice, "feature");
        await put(
          alice,
          "notes.txt",
          FIVE_LINES.replace("one", "one (feature)"),
        );
        await stageAndSubmit(alice, ["notes.txt"], { branch: "feature" });

        const status = await syncStatus(bob);
        expect(status.missingBranch).toBeUndefined();
        expect(status.changelistsBehind).toBe(1);
        expect(status.remoteHeadNumber).toBe(
          (
            await testDb.client.branch.findFirstOrThrow({
              where: { repoId: scene!.repoId, name: "feature" },
            })
          ).headNumber,
        );
      });
    });

    it("updates an active branch from its parent, keeping the branch's work and local edits", async () => {
      const { alice, bob } = scene!;
      await put(alice, "other.txt", "shared\n");
      await stageAndSubmit(alice, ["other.txt"]);
      await syncLatest(bob);

      await switchBranch(alice, "feature");
      const featureNotes = FIVE_LINES.replace("one", "one (feature)");
      await put(alice, "notes.txt", featureNotes);
      await stageAndSubmit(alice, ["notes.txt"], { branch: "feature" });

      // main moves: a new file, and an edit to a file the branch never touched.
      await put(bob, "readme.txt", "from main\n");
      await put(bob, "other.txt", "shared, edited on main\n");
      await stageAndSubmit(bob, ["readme.txt", "other.txt"]);

      // Alice has an unsubmitted edit to a file neither side changed.
      await put(alice, "scratch.txt", "untracked\n");
      const notesEdit = featureNotes.replace("five", "five (unsubmitted)");
      await put(alice, "notes.txt", notesEdit);

      const result = await updateFromParent(alice, "feature");
      expect(result).toMatchObject({ status: "updated" });

      expect(await read(alice, "readme.txt")).toBe("from main\n");
      expect(await read(alice, "other.txt")).toBe("shared, edited on main\n");
      // The local edit on top of the branch's version survives.
      expect(await read(alice, "notes.txt")).toBe(notesEdit);
      expect(await read(alice, "scratch.txt")).toBe("untracked\n");
      const pending = await pendingChanges(alice);
      expect(Object.keys(pending).sort()).toEqual(["notes.txt", "scratch.txt"]);

      // The branch itself now has main's changes and its own.
      expect(
        await contentAtHead(
          testDb.client,
          scene!.repoId,
          "feature",
          "readme.txt",
        ),
      ).toBe("from main\n");
      expect(
        await contentAtHead(
          testDb.client,
          scene!.repoId,
          "feature",
          "notes.txt",
        ),
      ).toBe(featureNotes);
    });

    it("updates from the parent, resolves a conflict on the branch, then merges cleanly", async () => {
      const { alice, bob } = scene!;
      await syncLatest(bob);
      await switchBranch(alice, "feature");
      await put(alice, "notes.txt", FIVE_LINES.replace("one", "one (feature)"));
      await stageAndSubmit(alice, ["notes.txt"], { branch: "feature" });

      await put(bob, "notes.txt", FIVE_LINES.replace("one", "one (main)"));
      await stageAndSubmit(bob, ["notes.txt"]);

      // Merging now conflicts, and so does the update, naming the file.
      await switchBranch(alice, "main");
      await expect(merge(alice, "feature")).rejects.toThrow(/notes\.txt/);
      await switchBranch(alice, "feature");
      await expect(updateFromParent(alice, "feature")).rejects.toThrow(
        /notes\.txt/,
      );

      // Resolve on the branch: submit the combined file there, then say so.
      const resolved = FIVE_LINES.replace("one", "one (main + feature)");
      await put(alice, "notes.txt", resolved);
      await stageAndSubmit(alice, ["notes.txt"], { branch: "feature" });
      expect(
        await updateFromParent(alice, "feature", { resolvedInLatest: true }),
      ).toMatchObject({ status: "updated" });

      await switchBranch(alice, "main");
      await merge(alice, "feature");

      await syncLatest(bob);
      expect(await read(bob, "notes.txt")).toBe(resolved);
      expect(await read(alice, "notes.txt")).toBe(resolved);
      expect(await pendingChanges(bob)).toEqual({});
    });
  });

  it("still submits to the domain root with the base checked", async () => {
    const { alice, bob } = scene!;
    await syncLatest(bob);
    await put(alice, "notes.txt", FIVE_LINES.replace("one", "one (alice)"));
    await stageAndSubmit(alice, ["notes.txt"]);

    // Bob has not pulled Alice's change; his stale copy must not replace it.
    await put(bob, "notes.txt", FIVE_LINES.replace("five", "five (bob)"));
    await stageAndSubmit(bob, ["notes.txt"]).catch(() => undefined);

    expect(
      await contentAtHead(testDb.client, scene!.repoId, "main", "notes.txt"),
    ).toContain("one (alice)");
  });
});
