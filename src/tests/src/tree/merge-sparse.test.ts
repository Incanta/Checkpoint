// The sparse three-way merge reads only the paths the incoming side changed.
// It must agree exactly with mergeTrees, which compares the full maps, and
// the tree it produces must be the one a full build of the merged map gives.

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createTestDb, type TestDb } from "../harness/db";
import { makeOrg, makeRepo, makeUser } from "../harness/fixtures";
import {
  applyStateTreeChanges,
  buildStateTreeBlocks,
} from "~/server/state-tree";
import { mergeStateTreesSparse, mergeTrees } from "~/server/branch-merge";

function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const PATHS = Array.from(
  { length: 120 },
  (_, i) => `dir${i % 6}/sub${i % 4}/file${i}.txt`,
);

/** A variation of `from`: some paths changed, some removed, some added. */
function vary(from: Map<string, number>, rand: () => number, cl: number) {
  const next = new Map(from);
  for (const p of PATHS) {
    const r = rand();
    if (r < 0.08) next.delete(p);
    else if (r < 0.2) next.set(p, cl + Math.floor(rand() * 3));
  }
  return next;
}

describe("mergeStateTreesSparse", () => {
  let testDb: TestDb;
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
    const owner = await makeUser(testDb.client);
    const org = await makeOrg(testDb.client, {
      ownerId: owner.id,
      ownerRole: "ADMIN",
    });
    repoId = (await makeRepo(testDb.client, org.id, owner.id)).id;
  });

  it.each([1, 2, 3, 4, 5, 6, 7, 8])(
    "agrees with mergeTrees (seed %i)",
    async (seed) => {
      const rand = rng(seed);
      const db = testDb.client;
      const base = new Map(
        PATHS.filter(() => rand() < 0.7).map((p) => [p, 1] as [string, number]),
      );
      const target = vary(base, rand, 10);
      // Sometimes the target has not moved at all.
      const targetMap = seed % 4 === 0 ? base : target;
      const incoming = vary(base, rand, 20);

      const [baseRoot, targetRoot, incomingRoot] = await Promise.all([
        buildStateTreeBlocks(db, repoId, base.entries()),
        buildStateTreeBlocks(db, repoId, targetMap.entries()),
        buildStateTreeBlocks(db, repoId, incoming.entries()),
      ]);

      const full = mergeTrees(base, targetMap, incoming);
      const sparse = await mergeStateTreesSparse(
        db,
        repoId,
        baseRoot,
        targetRoot,
        incomingRoot,
      );

      expect(sparse.applied).toEqual(full.applied);
      expect(sparse.conflicts).toEqual(full.conflicts);

      if (full.conflicts.length === 0) {
        const merged = await applyStateTreeChanges(
          db,
          repoId,
          targetRoot,
          sparse.applied.map((c) =>
            c.incoming === null
              ? { path: c.path, delete: true as const }
              : { path: c.path, cl: c.incoming },
          ),
        );
        expect(merged).toBe(
          await buildStateTreeBlocks(db, repoId, full.merged.entries()),
        );
        if (targetRoot === baseRoot) expect(merged).toBe(incomingRoot);
      }
    },
  );

  // The cases above fit in one block, so there is no subtree for the sparse
  // diff to skip. These trees span many blocks: a directory too large for one
  // (split into an index node), and nested directories stored as their own
  // blocks. Each shape puts the changes somewhere different.
  describe("on trees that span many blocks", () => {
    const FLAT = Array.from(
      { length: 12_000 },
      (_, i) => `flat/asset_${String(i).padStart(6, "0")}.uasset`,
    );
    const NESTED = Array.from(
      { length: 6_000 },
      (_, i) =>
        `Content/area${i % 5}/zone${i % 7}/kind${i % 3}/item_${String(i).padStart(5, "0")}.txt`,
    );
    const ALL = [...FLAT, ...NESTED];

    type Shape = {
      name: string;
      /** Which paths each side may touch. */
      incoming: (p: string) => boolean;
      target: (p: string) => boolean;
      /** Chance a touched path changes; the rest of the time it is removed. */
      rate: number;
      /** New paths each side adds, inside its own area. */
      adds?: { incoming: string[]; target: string[] };
    };

    const SHAPES: Shape[] = [
      {
        name: "a few scattered changes on both sides",
        incoming: () => true,
        target: () => true,
        rate: 0.002,
      },
      {
        name: "incoming confined to one deep subtree, target elsewhere",
        incoming: (p) => p.startsWith("Content/area2/zone3/"),
        target: (p) => p.startsWith("flat/"),
        rate: 0.3,
      },
      {
        name: "incoming confined to one stretch of the split directory",
        incoming: (p) => p >= "flat/asset_004000" && p < "flat/asset_004200",
        target: (p) => p.startsWith("Content/"),
        rate: 0.5,
      },
      {
        name: "incoming removes a whole subtree while the target adds beside it",
        incoming: (p) => p.startsWith("Content/area1/"),
        target: () => false,
        rate: 0,
        adds: {
          incoming: [],
          target: ["Content/area1/zone0/kind0/new_on_target.txt"],
        },
      },
      {
        name: "both sides add new directories",
        incoming: () => false,
        target: () => false,
        rate: 0,
        adds: {
          incoming: Array.from(
            { length: 300 },
            (_, i) => `Content/fresh/in_${i}.txt`,
          ),
          target: Array.from(
            { length: 300 },
            (_, i) => `Content/other/t_${i}.txt`,
          ),
        },
      },
      {
        name: "both sides touch the same subtree, so some paths conflict",
        incoming: (p) => p.startsWith("Content/area4/"),
        target: (p) => p.startsWith("Content/area4/"),
        rate: 0.1,
      },
    ];

    function sideOf(
      from: Map<string, number>,
      rand: () => number,
      cl: number,
      touches: (p: string) => boolean,
      rate: number,
      adds: string[],
    ) {
      const next = new Map(from);
      for (const p of ALL) {
        if (!touches(p)) continue;
        // rate 0 with a touching predicate means "remove everything in it".
        if (rate === 0) next.delete(p);
        else if (rand() < rate) {
          if (rand() < 0.2) next.delete(p);
          else next.set(p, cl);
        }
      }
      for (const p of adds) next.set(p, cl);
      return next;
    }

    it.each(SHAPES.map((s, i) => [s.name, i] as const))(
      "agrees with mergeTrees: %s",
      async (_name, index) => {
        const shape = SHAPES[index]!;
        const rand = rng(1000 + index);
        const db = testDb.client;
        const base = new Map(ALL.map((p) => [p, 1] as [string, number]));
        const target = sideOf(
          base,
          rand,
          10,
          shape.target,
          shape.rate,
          shape.adds?.target ?? [],
        );
        const incoming = sideOf(
          base,
          rand,
          20,
          shape.incoming,
          shape.rate,
          shape.adds?.incoming ?? [],
        );

        const baseRoot = await buildStateTreeBlocks(db, repoId, base.entries());
        // The premise of the test: the base alone is many blocks.
        expect(await db.treeBlock.count({ where: { repoId } })).toBeGreaterThan(
          5,
        );
        const [targetRoot, incomingRoot] = await Promise.all([
          buildStateTreeBlocks(db, repoId, target.entries()),
          buildStateTreeBlocks(db, repoId, incoming.entries()),
        ]);

        const full = mergeTrees(base, target, incoming);
        const sparse = await mergeStateTreesSparse(
          db,
          repoId,
          baseRoot,
          targetRoot,
          incomingRoot,
        );

        // Something must happen, or the shape tests nothing.
        expect(full.applied.length + full.conflicts.length).toBeGreaterThan(0);
        expect(sparse.applied).toEqual(full.applied);
        expect(sparse.conflicts).toEqual(full.conflicts);

        if (full.conflicts.length === 0) {
          const merged = await applyStateTreeChanges(
            db,
            repoId,
            targetRoot,
            sparse.applied.map((c) =>
              c.incoming === null
                ? { path: c.path, delete: true as const }
                : { path: c.path, cl: c.incoming },
            ),
          );
          expect(merged).toBe(
            await buildStateTreeBlocks(db, repoId, full.merged.entries()),
          );
        }
      },
      120_000,
    );
  });
});
