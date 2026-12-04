/**
 * Scheduled Team Sync's "latest good" target (src/core/daemon/src/util/
 * team-sync/scheduler.ts): it syncs the newest changelist whose required
 * badges are all green, and when none is, it skips that day's slot rather
 * than falling back to the head, which may be the broken build it exists to
 * avoid.
 *
 * Driven against the real app routers with only the native addon faked
 * (src/harness/stack.ts); the repo config is a committed teamsync.yaml. The
 * clock is pinned to noon so the slot is due.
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

import { createTestDb, type TestDb } from "../harness/db";
import { makeOrg, makeRepo, makeUser } from "../harness/fixtures";
import { closeAllStateStores } from "../../../core/daemon/src/util/state-store.js";
import { TeamSyncScheduler } from "../../../core/daemon/src/util/team-sync/scheduler.js";
import { DaemonManager } from "../../../core/daemon/src/daemon-manager.js";
import {
  apiAs,
  detachSeat,
  headOf,
  makeSeat,
  overrides,
  put,
  resetStack,
  setTeamSync,
  stageAndSubmit,
  utilWorkspace,
  type Seat,
} from "../harness/stack";

const NOON = new Date(2026, 0, 15, 12, 0, 0);

describe("scheduled sync to latest good", { timeout: 120_000 }, () => {
  let testDb: TestDb;
  let seat: Seat;
  let repoId: string;
  let orgId: string;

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
    const org = await makeOrg(db, { ownerId: alice.id, ownerRole: "ADMIN" });
    orgId = org.id;
    repoId = (await makeRepo(db, org.id, alice.id, { name: "Game" })).id;
    seat = await makeSeat(db, { name: "qa", user: alice, repoId, orgId });
    overrides.teamSyncConfig = (input) =>
      apiAs(seat).teamSync.getConfig(
        input as { repoId: string; changelistNumber?: number },
      );
    await setTeamSync(seat, {
      scheduledSync: {
        enabled: true,
        timeOfDay: "11:30",
        target: "latest-good",
      },
    });
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOON);
  });

  afterEach(async () => {
    vi.useRealTimers();
    const manager = DaemonManager.Get();
    for (const list of [...manager.workspaces.values()]) {
      for (const w of [...list]) manager.unlinkWorkspace(w.id, w.daemonId);
    }
    closeAllStateStores();
    await detachSeat(seat).catch(() => undefined);
    await rm(seat.root, { recursive: true, force: true });
  });

  const commit = async (file: string, body: string) => {
    await put(seat, file, body);
    await stageAndSubmit(seat, [file]);
    return headOf(testDb.client, repoId, "main");
  };

  const requireCompile = () =>
    commit(
      "teamsync.yaml",
      'version: 1\nartifacts:\n  - type: binaries\n    requiredBadges: [Compile]\n    include: ["Binaries/"]\n',
    );

  /** One scheduler tick; returns the targets it synced to. */
  const tick = async () => {
    const runs: (number | null)[] = [];
    const scheduler = new TeamSyncScheduler({
      listScheduled: async () => [{ workspace: utilWorkspace(seat), orgId }],
      isBusy: () => false,
      runScheduledSync: async (_item, target) => {
        runs.push(target);
      },
    });
    await (scheduler as unknown as { tick(): Promise<void> }).tick();
    return runs;
  };

  it("syncs the newest changelist whose required badges are green", async () => {
    await requireCompile();
    const good = await commit("Source/a.cpp", "1");
    await apiAs(seat).buildBadge.post({
      repoId,
      changelistNumber: good,
      name: "Compile",
      state: "SUCCESS",
    });
    const broken = await commit("Source/a.cpp", "2");
    await apiAs(seat).buildBadge.post({
      repoId,
      changelistNumber: broken,
      name: "Compile",
      state: "FAILURE",
    });

    expect(await tick()).toEqual([good]);
  });

  it("skips the slot, rather than syncing the head, when no changelist is good", async () => {
    await requireCompile();
    const head = await commit("Source/a.cpp", "1");
    await apiAs(seat).buildBadge.post({
      repoId,
      changelistNumber: head,
      name: "Compile",
      state: "STARTING",
    });

    expect(await tick()).toEqual([]);
  });

  it("syncs the head when the repo requires no badges, since every changelist counts as good", async () => {
    await commit("Source/a.cpp", "1");
    expect(await tick()).toEqual([null]);
  });

  it("tries again later, without using the slot, when the server cannot be asked", async () => {
    await requireCompile();
    overrides.teamSyncConfig = async () => {
      throw new Error("API unreachable");
    };
    expect(await tick()).toEqual([]);

    // Reachable again within the window: the slot still fires (here, a skip
    // because nothing is good, which proves it was evaluated, not deduped).
    overrides.teamSyncConfig = (input) =>
      apiAs(seat).teamSync.getConfig(
        input as { repoId: string; changelistNumber?: number },
      );
    const good = await commit("Source/a.cpp", "1");
    await apiAs(seat).buildBadge.post({
      repoId,
      changelistNumber: good,
      name: "Compile",
      state: "SUCCESS",
    });
    expect(await tick()).toEqual([good]);
  });
});
