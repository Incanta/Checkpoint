/**
 * A linked repo's binaries (an engine's, uploaded by an engine programmer
 * rather than CI) in the parent project's Team Sync: the project's rows are
 * graded by the engine binaries at each changelist's engine pin, as the
 * linked workspace takes them (`linkedBinaries`, src/app/src/server/api/
 * routers/team-sync.ts), and the project's artifact picker reads and sets the
 * linked workspace's types (`getLinkedArtifacts`).
 *
 * Driven through the daemon's endpoints against the real app routers, with
 * only the native addon faked (src/harness/stack.ts). Both repos' configs are
 * committed teamsync.yaml files.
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
import { DaemonManager } from "../../../core/daemon/src/daemon-manager.js";
import {
  apiAs,
  daemonApi,
  detachSeat,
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
  type Seat,
} from "../harness/stack";

const ENGINE_TYPE = "engine-binaries";
const ENGINE_CONFIG = `version: 1
artifacts:
  - type: ${ENGINE_TYPE}
    name: Engine binaries
    include: ["Engine/Binaries/"]
`;
const gameConfig = (enginePin: number) => `version: 1
linkedRepos:
  - repo: Engine
    branch: main
    changelist: ${enginePin}
    required: true
`;

describe(
  "a linked repo's binaries in the project",
  { timeout: 120_000 },
  () => {
    let testDb: TestDb;
    /** The engine programmer: builds and uploads the engine's binaries. */
    let engineDev: Seat;
    /** Commits the game. */
    let gameDev: Seat;
    /** The game programmer's game workspace, and the engine workspace it links. */
    let artistGame: Seat;
    let artistEngine: Seat;
    let engineRepoId: string;
    let gameRepoId: string;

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
      engineRepoId = (await makeRepo(db, org.id, alice.id, { name: "Engine" }))
        .id;
      gameRepoId = (await makeRepo(db, org.id, alice.id, { name: "Game" })).id;
      const seat = (name: string, user: typeof alice, repoId: string) =>
        makeSeat(db, { name, user, repoId, orgId: org.id });
      engineDev = await seat("engine-dev", alice, engineRepoId);
      gameDev = await seat("game-dev", alice, gameRepoId);
      artistGame = await seat("artist-game", bob, gameRepoId);
      artistEngine = await seat("artist-engine", bob, engineRepoId);

      overrides.teamSyncConfig = (input) =>
        apiAs(engineDev).teamSync.getConfig(
          input as { repoId: string; changelistNumber?: number },
        );

      await put(engineDev, "teamsync.yaml", ENGINE_CONFIG);
      await stageAndSubmit(engineDev, ["teamsync.yaml"]);

      await setTeamSync(artistGame, {
        linkedWorkspaces: {
          Engine: {
            mode: "follow-pin",
            workspaceId: artistEngine.workspace.id,
          },
        },
      });
      await setTeamSync(artistEngine, { artifactTypes: [ENGINE_TYPE] });
    });

    afterEach(async () => {
      const manager = DaemonManager.Get();
      for (const list of [...manager.workspaces.values()]) {
        for (const w of [...list]) manager.unlinkWorkspace(w.id, w.daemonId);
      }
      closeAllStateStores();
      for (const s of [engineDev, gameDev, artistGame, artistEngine]) {
        await detachSeat(s).catch(() => undefined);
        await rm(s.root, { recursive: true, force: true });
      }
    });

    /** An engine code change; returns its changelist. */
    const engineChange = async (revision: number) => {
      await put(engineDev, "Engine/Source/Core.cpp", `revision ${revision}\n`);
      await stageAndSubmit(engineDev, ["Engine/Source/Core.cpp"]);
      return headOf(testDb.client, engineRepoId, "main");
    };

    /** The engine programmer builds the engine locally and uploads it (no CI). */
    const uploadEngine = async (cl: number) => {
      await put(
        engineDev,
        "Engine/Binaries/UnrealEditor",
        `engine built from ${cl}`,
      );
      await uploadArtifacts(engineDev, {
        changelistNumber: cl,
        type: ENGINE_TYPE,
      });
    };

    /** Points the game at an engine changelist; returns the game changelist. */
    const pinEngine = async (enginePin: number) => {
      await put(gameDev, "teamsync.yaml", gameConfig(enginePin));
      await stageAndSubmit(gameDev, ["teamsync.yaml"]);
      return headOf(testDb.client, gameRepoId, "main");
    };

    const engineStatusAt = async (...gameCls: number[]) => {
      const daemon = await daemonApi();
      const meta = await daemon.workspaces.teamSync.getChangelistMeta({
        ...seatIds(artistGame),
        changelistNumbers: gameCls,
      });
      return Object.fromEntries(
        gameCls.map((n) => [
          n,
          meta[String(n)]?.linkedBinaries?.["Engine"]?.[ENGINE_TYPE],
        ]),
      );
    };

    it("grades each project changelist by the engine binaries at its engine pin", async () => {
      const e1 = await engineChange(1);
      const g1 = await pinEngine(e1);
      expect((await engineStatusAt(g1))[g1]).toEqual({
        status: "none",
        changelistNumber: null,
      });

      // The engine programmer uploads their own build: no CI, no required badges.
      await uploadEngine(e1);
      expect((await engineStatusAt(g1))[g1]).toEqual({
        status: "exact",
        changelistNumber: e1,
      });

      // The engine moves on and the game takes the new pin before anyone uploads for it.
      const e2 = await engineChange(2);
      const g2 = await pinEngine(e2);
      expect(await engineStatusAt(g1, g2)).toEqual({
        [g1]: { status: "exact", changelistNumber: e1 },
        [g2]: { status: "outdated", changelistNumber: e1 },
      });

      await uploadEngine(e2);
      expect((await engineStatusAt(g2))[g2]).toEqual({
        status: "exact",
        changelistNumber: e2,
      });
    });

    it("grades nothing for an engine workspace that takes no binaries", async () => {
      const e1 = await engineChange(1);
      const g1 = await pinEngine(e1);
      await setTeamSync(artistEngine, {});
      expect((await engineStatusAt(g1))[g1]).toBeUndefined();
    });

    it("applies the engine binaries the engine programmer uploaded when the project syncs", async () => {
      const e1 = await engineChange(1);
      await uploadEngine(e1);
      await pinEngine(e1);
      await syncLatest(artistGame);
      expect(await read(artistEngine, "Engine/Binaries/UnrealEditor")).toBe(
        `engine built from ${e1}`,
      );
    });

    it("applies engine binaries uploaded after the engine workspace reached its pin", async () => {
      const e1 = await engineChange(1);
      await pinEngine(e1);
      await syncLatest(artistGame);
      // The engine is at its pin already, with nothing to apply yet.
      await new Promise((resolve) => setTimeout(resolve, 700));
      await expect(
        read(artistEngine, "Engine/Binaries/UnrealEditor"),
      ).rejects.toThrow();

      // The engine programmer uploads later; the next project sync has no engine
      // changelist to move to, but still brings the binaries in.
      await uploadEngine(e1);
      await syncLatest(artistGame);
      expect(await read(artistEngine, "Engine/Binaries/UnrealEditor")).toBe(
        `engine built from ${e1}`,
      );
    });

    it("lists the linked repo's artifact types for the project's picker, and saves them on the linked workspace", async () => {
      const daemon = await daemonApi();
      await pinEngine(await engineChange(1));
      expect(
        await daemon.workspaces.teamSync.getLinkedArtifacts({
          ...seatIds(artistGame),
        }),
      ).toEqual([
        expect.objectContaining({
          repo: "Engine",
          workspaceId: artistEngine.workspace.id,
          channels: [expect.objectContaining({ type: ENGINE_TYPE })],
          selected: [ENGINE_TYPE],
        }),
      ]);

      await daemon.workspaces.teamSync.updateSettings({
        ...seatIds(artistEngine),
        settings: { artifactTypes: [] },
      });
      expect(
        (
          await daemon.workspaces.teamSync.getLinkedArtifacts({
            ...seatIds(artistGame),
          })
        )[0]?.selected,
      ).toEqual([]);
    });
  },
);
