/**
 * Renaming a workspace (workspace.rename on the server, workspaces.ops.rename
 * in the daemon, which the Desktop dashboard and `chk rename` both call).
 *
 * The name lives in four places: the server row, the daemon manager's list,
 * daemon.json, and the workspace's own .checkpoint/workspace.json. These pin
 * that a rename reaches all four, that it changes nothing else in
 * workspace.json (Team Sync settings live there too), that only the owner can
 * rename, and that a refused rename leaves every local copy alone.
 *
 * Driven through the daemon's own endpoints against the real app routers,
 * with only the native addon faked (src/harness/stack.ts).
 */
import { readFile, writeFile } from "node:fs/promises";
import * as path from "node:path";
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
import {
  apiAs,
  daemonApi,
  fakeDaemonConfigModule,
  makeScene,
  overrides,
  resetStack,
  seatIds,
  tearDownScene,
  utilWorkspace,
  type Scene,
  type Seat,
} from "../harness/stack";

type ConfigEntry = { id: string; name: string };

const configWorkspaces = () =>
  fakeDaemonConfigModule.DaemonConfig.Ensure().vars.workspaces as ConfigEntry[];

const workspaceJsonPath = (seat: Seat) =>
  path.join(seat.root, ".checkpoint", "workspace.json");

async function readWorkspaceJson(seat: Seat): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(workspaceJsonPath(seat), "utf-8"));
}

/** Writes the seat's workspace.json and daemon.json entry, as creating it would. */
async function persistLocally(seat: Seat): Promise<void> {
  await writeFile(
    workspaceJsonPath(seat),
    JSON.stringify(
      {
        ...utilWorkspace(seat),
        teamSync: { enabled: true, filter: ["Content/Maps"] },
      },
      null,
      2,
    ),
  );
  configWorkspaces().push({ ...seat.workspace });
}

async function rename(seat: Seat, name: string) {
  const daemon = await daemonApi();
  return daemon.workspaces.ops.rename({ ...seatIds(seat), name });
}

async function serverName(testDb: TestDb, seat: Seat): Promise<string> {
  const row = await testDb.client.workspace.findUniqueOrThrow({
    where: { id: seat.workspace.id },
  });
  return row.name;
}

describe("renaming a workspace", { timeout: 120_000 }, () => {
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
    configWorkspaces().length = 0;
    scene = await makeScene(testDb.client);
  });

  afterEach(async () => {
    delete overrides.procedures;
    configWorkspaces().length = 0;
    closeAllStateStores();
    await tearDownScene(scene);
    scene = undefined;
  });

  describe("through the daemon", () => {
    it("renames on the server and in every local copy", async () => {
      const { alice } = scene!;
      await persistLocally(alice);
      const before = await readWorkspaceJson(alice);

      const result = await rename(alice, "Alice's Laptop");

      expect(result.workspace.name).toBe("Alice's Laptop");
      expect(await serverName(testDb, alice)).toBe("Alice's Laptop");

      // The manager's own object, which every other endpoint reads.
      const listed = await (
        await daemonApi()
      ).workspaces.ops.list.local({ daemonId: alice.workspace.daemonId });
      expect(
        listed.workspaces.find((w) => w.id === alice.workspace.id)?.name,
      ).toBe("Alice's Laptop");

      expect(
        configWorkspaces().find((w) => w.id === alice.workspace.id)?.name,
      ).toBe("Alice's Laptop");

      // Only the name changes in workspace.json; Team Sync settings and the
      // branch state survive.
      expect(await readWorkspaceJson(alice)).toEqual({
        ...before,
        workspaceName: "Alice's Laptop",
      });
    });

    it("trims surrounding whitespace", async () => {
      const { alice } = scene!;
      await persistLocally(alice);

      await rename(alice, "  Render Box \n");

      expect(await serverName(testDb, alice)).toBe("Render Box");
      expect(alice.workspace.name).toBe("Render Box");
      expect((await readWorkspaceJson(alice)).workspaceName).toBe("Render Box");
    });

    it("accepts a name of exactly 100 characters", async () => {
      const { alice } = scene!;
      await persistLocally(alice);
      const name = "n".repeat(100);

      await rename(alice, name);

      expect(await serverName(testDb, alice)).toBe(name);
    });

    it.each([
      ["empty", ""],
      ["whitespace only", "   \t "],
      ["101 characters", "n".repeat(101)],
    ])(
      "refuses a name that is %s and changes nothing",
      async (_label, name) => {
        const { alice } = scene!;
        await persistLocally(alice);
        const original = alice.workspace.name;
        const before = await readWorkspaceJson(alice);

        await expect(rename(alice, name)).rejects.toMatchObject({
          code: "BAD_REQUEST",
        });

        expect(await serverName(testDb, alice)).toBe(original);
        expect(alice.workspace.name).toBe(original);
        expect(
          configWorkspaces().find((w) => w.id === alice.workspace.id)?.name,
        ).toBe(original);
        expect(await readWorkspaceJson(alice)).toEqual(before);
      },
    );

    it("leaves local copies alone when the server refuses", async () => {
      const { alice } = scene!;
      await persistLocally(alice);
      const original = alice.workspace.name;
      const before = await readWorkspaceJson(alice);
      overrides.procedures = {
        workspace: {
          rename: () => {
            throw new Error("server unreachable");
          },
        },
      };

      await expect(rename(alice, "Never Applied")).rejects.toThrow(
        "server unreachable",
      );

      expect(alice.workspace.name).toBe(original);
      expect(
        configWorkspaces().find((w) => w.id === alice.workspace.id)?.name,
      ).toBe(original);
      expect(await readWorkspaceJson(alice)).toEqual(before);
    });

    it("refuses a workspace this daemon does not hold", async () => {
      const { alice, bob } = scene!;
      const bobOriginal = await serverName(testDb, bob);

      // Bob's workspace id under Alice's daemon: not in her list.
      const daemon = await daemonApi();
      await expect(
        daemon.workspaces.ops.rename({
          daemonId: alice.workspace.daemonId,
          workspaceId: bob.workspace.id,
          name: "Hijacked",
        }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });

      expect(await serverName(testDb, bob)).toBe(bobOriginal);
    });

    it("renames without a workspace.json or daemon.json entry, creating neither", async () => {
      const { alice } = scene!;

      await rename(alice, "Server Only");

      expect(await serverName(testDb, alice)).toBe("Server Only");
      expect(alice.workspace.name).toBe("Server Only");
      expect(configWorkspaces()).toEqual([]);
      await expect(readFile(workspaceJsonPath(alice))).rejects.toMatchObject({
        code: "ENOENT",
      });
    });

    it("renames only the workspace asked for", async () => {
      const { alice, bob } = scene!;
      await persistLocally(alice);
      await persistLocally(bob);
      const bobOriginal = bob.workspace.name;
      const bobJson = await readWorkspaceJson(bob);

      await rename(alice, "Only Alice");

      expect(await serverName(testDb, bob)).toBe(bobOriginal);
      expect(bob.workspace.name).toBe(bobOriginal);
      expect(
        configWorkspaces().find((w) => w.id === bob.workspace.id)?.name,
      ).toBe(bobOriginal);
      expect(await readWorkspaceJson(bob)).toEqual(bobJson);
    });

    it("can rename the same workspace twice", async () => {
      const { alice } = scene!;
      await persistLocally(alice);

      await rename(alice, "First");
      await rename(alice, "Second");

      expect(await serverName(testDb, alice)).toBe("Second");
      expect((await readWorkspaceJson(alice)).workspaceName).toBe("Second");
    });
  });

  describe("on the server", () => {
    it("lets only the owner rename", async () => {
      const { alice, bob } = scene!;
      const original = await serverName(testDb, alice);

      // Bob can write to the repo, but the workspace is Alice's.
      await expect(
        apiAs(bob).workspace.rename({
          workspaceId: alice.workspace.id,
          name: "Bob Was Here",
        }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });

      expect(await serverName(testDb, alice)).toBe(original);
    });

    it("reports a workspace that does not exist as not found", async () => {
      const { alice } = scene!;
      await expect(
        apiAs(alice).workspace.rename({
          workspaceId: "no-such-workspace",
          name: "Ghost",
        }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
    });

    it("allows two workspaces to share a name", async () => {
      const { alice } = scene!;
      const second = await testDb.client.workspace.create({
        data: {
          name: "Other",
          userId: alice.user.id,
          repoId: alice.workspace.repoId,
          orgId: alice.orgId,
          domainBranchName: "main",
        },
      });

      await apiAs(alice).workspace.rename({
        workspaceId: second.id,
        name: alice.workspace.name,
      });

      expect(
        (
          await testDb.client.workspace.findUniqueOrThrow({
            where: { id: second.id },
          })
        ).name,
      ).toBe(alice.workspace.name);
    });
  });
});
