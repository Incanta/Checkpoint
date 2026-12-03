import type { PrismaClient } from "@prisma/client";

import { walkChangelistAncestry } from "~/server/changelist-walk";

/**
 * How well the binaries Team Sync would apply match a changelist, per artifact
 * type (only the types a workspace takes matter to it):
 *
 * - `exact`: the changelist has its own usable set.
 * - `compatible`: an older usable set, and only content changed since, so its
 *   binaries still match the code.
 * - `outdated`: a usable set exists, but code changed after it (in this
 *   changelist or one between), so the binaries would not match the code.
 *   This includes a content changelist that follows an unbuilt code one.
 * - `none`: no usable set at or before the changelist (within the scan).
 *
 * A set is usable when every required badge for its type is SUCCESS on its
 * changelist, the same rule `artifact.findLatestSet` applies when syncing, so
 * `changelistNumber` is the set a sync to that changelist would apply.
 */
export type BinariesStatus = "exact" | "compatible" | "outdated" | "none";

export interface BinariesStatusEntry {
  status: BinariesStatus;
  /** The changelist whose set a sync would apply, or null for `none`. */
  changelistNumber: number | null;
}

/** One changelist of an ancestry chain, oldest first. */
export interface AncestryEntry {
  number: number;
  hasCodeChanges: boolean;
}

/**
 * Pure core: walk an ancestry chain oldest to newest and give each changelist
 * its status for one type. `usableSets` holds the changelists with a usable
 * set of that type.
 */
export function computeBinariesStatus(
  ancestryOldestFirst: AncestryEntry[],
  usableSets: ReadonlySet<number>,
): Map<number, BinariesStatusEntry> {
  const result = new Map<number, BinariesStatusEntry>();
  let lastUsable: number | null = null;
  let codeSinceUsable = false;

  for (const entry of ancestryOldestFirst) {
    if (usableSets.has(entry.number)) {
      lastUsable = entry.number;
      codeSinceUsable = false;
      result.set(entry.number, { status: "exact", changelistNumber: entry.number });
      continue;
    }
    if (entry.hasCodeChanges) {
      codeSinceUsable = true;
    }
    if (lastUsable === null) {
      result.set(entry.number, { status: "none", changelistNumber: null });
    } else {
      result.set(entry.number, {
        status: codeSinceUsable ? "outdated" : "compatible",
        changelistNumber: lastUsable,
      });
    }
  }

  return result;
}

/** How far back to look for a usable set; matches findLatestSet's default. */
export const BINARIES_STATUS_MAX_SCAN = 200;

/**
 * Statuses for a page of changelists and the given artifact types. Each
 * requested changelist's ancestry is walked (pages share most of it, so the
 * walk starts from the newest not yet covered), classified, and matched
 * against the usable sets in it.
 */
export async function loadBinariesStatus(
  db: PrismaClient,
  repoId: string,
  numbers: number[],
  types: string[],
  requiredBadgesByType: ReadonlyMap<string, string[]>,
  classify: (
    numbers: number[],
  ) => Promise<Map<number, { hasCodeChanges: boolean }>>,
): Promise<Map<number, Record<string, BinariesStatusEntry>>> {
  const result = new Map<number, Record<string, BinariesStatusEntry>>();
  if (types.length === 0 || numbers.length === 0) return result;

  // Each chain is newest-first from the walk; a page's changelists usually
  // sit on one chain, so most need no walk of their own.
  const chains: number[][] = [];
  const covered = new Set<number>();
  for (const start of [...numbers].sort((a, b) => b - a)) {
    if (covered.has(start)) continue;
    const { numbers: chain } = await walkChangelistAncestry(
      db,
      repoId,
      start,
      BINARIES_STATUS_MAX_SCAN + numbers.length,
    );
    chains.push(chain);
    for (const n of chain) covered.add(n);
  }

  const allNumbers = [...covered];
  const classification = await classify(allNumbers);

  const sets = await db.artifactSet.findMany({
    where: { repoId, type: { in: types }, changelistNumber: { in: allNumbers } },
    select: { changelistNumber: true, type: true },
  });
  const requiredNames = [...new Set([...requiredBadgesByType.values()].flat())];
  const successes =
    requiredNames.length === 0
      ? []
      : await db.buildBadge.findMany({
          where: {
            repoId,
            changelistNumber: { in: sets.map((s) => s.changelistNumber) },
            name: { in: requiredNames },
            state: "SUCCESS",
          },
          select: { changelistNumber: true, name: true },
        });

  const usableByType = new Map<string, Set<number>>();
  for (const type of types) usableByType.set(type, new Set());
  for (const set of sets) {
    const required = requiredBadgesByType.get(set.type) ?? [];
    const usable = required.every((name) =>
      successes.some(
        (badge) =>
          badge.changelistNumber === set.changelistNumber && badge.name === name,
      ),
    );
    if (usable) usableByType.get(set.type)?.add(set.changelistNumber);
  }

  const wanted = new Set(numbers);
  for (const chain of chains) {
    const oldestFirst = [...chain].reverse().map((number) => ({
      number,
      hasCodeChanges: classification.get(number)?.hasCodeChanges ?? false,
    }));
    for (const type of types) {
      const statuses = computeBinariesStatus(
        oldestFirst,
        usableByType.get(type) ?? new Set(),
      );
      for (const [number, entry] of statuses) {
        if (!wanted.has(number)) continue;
        const record = result.get(number) ?? {};
        record[type] ??= entry;
        result.set(number, record);
      }
    }
  }

  return result;
}
