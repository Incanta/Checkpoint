// Damaged blocks: who uploaded them, and keeping them out of the dedup index.
//
// Nothing checks a block's content when it is uploaded: the server only checks
// that each block a submit names exists. Clients check every block as they
// read it, so a block that does not match its hashes fails the pull that
// reads it, and the client reports it here. The server checks that one block
// itself and, if it really is damaged, quarantines it: the dedup index stops
// offering it, so whoever resubmits the content it should hold uploads that
// content again, and a submit whose block map still names it is refused.
//
// Storage layout, under a repo's base path (all written only by the server;
// clients cannot write under index/ in any storage mode):
//
//   index/uploads/<YYYYMMDD>/<segment name>.json   who uploaded a segment's blocks
//   index/quarantine/<block>.json                  a block found damaged
//
// Upload records outlive the segments they describe (segments are pruned once
// compacted), so a damaged block can be traced to its uploader long after.

import {
  checkBlockData,
  indexCacheQuarantine,
} from "@checkpointvcs/longtail-addon";
import type { StorageBackend } from "./backend.js";
import { Logger } from "../logging.js";

/** A block hash as block file names spell it: "0x" and 16 hex digits. */
export type BlockHashText = string;

const BLOCK_HASH = /^0x[0-9a-f]{16}$/;

export function isBlockHashText(value: unknown): value is BlockHashText {
  return typeof value === "string" && BLOCK_HASH.test(value);
}

/**
 * A block hash as readStoreIndexSummary gives it (the hash's 8 bytes as
 * stored, little-endian, in hex) spelled the way block file names spell it.
 */
export function blockHashFromSummary(littleEndianHex: string): BlockHashText {
  const bytes = Buffer.from(littleEndianHex, "hex");
  return `0x${Buffer.from(bytes).reverse().toString("hex")}`;
}

/** Where a block's file is, relative to the repo's base path. */
export function blockKey(basePath: string, block: BlockHashText): string {
  const digits = block.slice(2);
  return `${basePath}/chunks/${digits.slice(0, 4)}/0x${digits}.lrb`;
}

// ── upload records ────────────────────────────────────────────────

export interface UploadRecord {
  userId: string;
  versionIndex: string;
  uploadedAt: string;
  blocks: BlockHashText[];
}

/**
 * Records who uploaded a segment's blocks, beside nothing it could be
 * confused with. Write-once: a second submit of the same blocks keeps the
 * first uploader. Best effort; a submit does not fail over it.
 */
export async function writeUploadRecord(
  backend: StorageBackend,
  basePath: string,
  segmentKey: string,
  record: Omit<UploadRecord, "uploadedAt">,
): Promise<void> {
  const match = /\/index\/seg\/(\d{8})\/([^/]+)$/.exec(segmentKey);
  if (!match) return;
  const [, day, name] = match;
  const body: UploadRecord = {
    ...record,
    uploadedAt: new Date().toISOString(),
  };
  try {
    await backend.putIfAbsent(
      `${basePath}/index/uploads/${day}/${name}.json`,
      Buffer.from(JSON.stringify(body)),
    );
  } catch (e) {
    Logger.warn(
      `[block-reports] Could not record the uploader of ${segmentKey}: ${(e as Error).message}`,
    );
  }
}

/** How far back a report looks for a damaged block's uploader. */
const UPLOADER_SEARCH_DAYS = 120;

/**
 * Who uploaded `block`, from the upload records, newest first. A damaged
 * block is usually found soon after it was uploaded, so the search stops at
 * the first match and looks back at most UPLOADER_SEARCH_DAYS days of
 * records. Null when no record names it.
 */
export async function findUploader(
  backend: StorageBackend,
  basePath: string,
  block: BlockHashText,
): Promise<UploadRecord | null> {
  const keys = await backend.listKeys(`${basePath}/index/uploads`);
  const days = [...new Set(keys.map((k) => k.split("/")[0]!))]
    .filter((d) => /^\d{8}$/.test(d))
    .sort()
    .reverse()
    .slice(0, UPLOADER_SEARCH_DAYS);
  for (const day of days) {
    const names = keys
      .filter((k) => k.startsWith(`${day}/`))
      .sort()
      .reverse();
    for (const key of names) {
      const buffer = await backend.getBuffer(
        `${basePath}/index/uploads/${key}`,
      );
      if (!buffer) continue;
      try {
        const record = JSON.parse(buffer.toString("utf8")) as UploadRecord;
        if (Array.isArray(record.blocks) && record.blocks.includes(block))
          return record;
      } catch {
        // An unreadable record names nobody.
      }
    }
  }
  return null;
}

// ── quarantine ────────────────────────────────────────────────────

export interface QuarantineRecord {
  block: BlockHashText;
  problem: string;
  reportedBy: string;
  quarantinedAt: string;
  uploadedBy: string | null;
  versionIndex: string | null;
}

function quarantineKey(basePath: string, block: BlockHashText): string {
  return `${basePath}/index/quarantine/${block}.json`;
}

// The quarantine list per repo, re-read at most this often: a damaged block
// is rare, and the list is consulted on every submit.
const QUARANTINE_REFRESH_MS = 60_000;
const quarantineCache = new Map<
  string,
  { blocks: Set<BlockHashText>; readAt: number }
>();

/** The repo's quarantined blocks, as of at most a minute ago (or now, if `fresh`). */
export async function quarantinedBlocks(
  backend: StorageBackend,
  basePath: string,
  options: { fresh?: boolean } = {},
): Promise<Set<BlockHashText>> {
  const cached = quarantineCache.get(basePath);
  if (
    cached &&
    !options.fresh &&
    Date.now() - cached.readAt < QUARANTINE_REFRESH_MS
  ) {
    return cached.blocks;
  }
  const blocks = new Set<BlockHashText>();
  for (const name of await backend.listKeys(`${basePath}/index/quarantine`)) {
    const block = name.replace(/\.json$/, "");
    if (isBlockHashText(block)) blocks.add(block);
  }
  quarantineCache.set(basePath, { blocks, readAt: Date.now() });
  return blocks;
}

/** Forget cached quarantine lists (tests). */
export function clearQuarantineCache(): void {
  quarantineCache.clear();
}

/** Applies a repo's quarantine list to an in-memory dedup index. */
export function applyQuarantine(
  cache: Parameters<typeof indexCacheQuarantine>[0],
  blocks: Iterable<BlockHashText>,
): void {
  for (const block of blocks) indexCacheQuarantine(cache, block);
}

async function writeQuarantine(
  backend: StorageBackend,
  basePath: string,
  record: QuarantineRecord,
): Promise<void> {
  await backend.putIfAbsent(
    quarantineKey(basePath, record.block),
    Buffer.from(JSON.stringify(record, null, 2)),
  );
  const cached = quarantineCache.get(basePath);
  if (cached) cached.blocks.add(record.block);
}

async function readQuarantine(
  backend: StorageBackend,
  basePath: string,
  block: BlockHashText,
): Promise<QuarantineRecord | null> {
  const buffer = await backend.getBuffer(quarantineKey(basePath, block));
  if (!buffer) return null;
  try {
    return JSON.parse(buffer.toString("utf8")) as QuarantineRecord;
  } catch {
    return null;
  }
}

/**
 * For a submit whose block map names a quarantined block: the client packed
 * a block under the same name, and (where the store lets a block be
 * overwritten) uploaded its own copy over the damaged one. Checks the block as
 * it is stored now and, if it is sound, lifts the quarantine and returns true.
 * Under an R2 bucket lock the damaged copy cannot be replaced, so it stays
 * quarantined and this returns false.
 *
 * A dedup index already holding the quarantine keeps skipping the block until
 * its server restarts, which only costs re-uploads of its chunks.
 */
export async function liftQuarantineIfRepaired(
  backend: StorageBackend,
  basePath: string,
  block: BlockHashText,
  hashIdentifier: number,
): Promise<boolean> {
  const data = await backend.getBuffer(blockKey(basePath, block));
  if (!data || checkBlockData(block, data, hashIdentifier) !== null)
    return false;
  await backend.delete(quarantineKey(basePath, block));
  quarantineCache.get(basePath)?.blocks.delete(block);
  recentlySound.set(`${basePath}:${block}`, Date.now());
  Logger.warn(
    `[block-reports] Lifted the quarantine of ${block} in ${basePath}: a submit replaced it with a sound copy`,
  );
  return true;
}

// ── reports ───────────────────────────────────────────────────────

export type ReportOutcome =
  | { status: "damaged"; record: QuarantineRecord; alreadyQuarantined: boolean }
  | { status: "sound" }
  | { status: "missing" };

// A block found sound is not read again for this long, however often it is
// reported: a report costs a block download, and a client reporting a sound
// block (a flaky network, a bad disk on its own side) should not cost more.
const SOUND_TTL_MS = 10 * 60_000;
const recentlySound = new Map<string, number>();

/** Forget remembered sound blocks (tests). */
export function clearSoundBlocks(): void {
  recentlySound.clear();
}

/**
 * Checks a block a client reported damaged and quarantines it if it is.
 * `hashIdentifier` is the repo's hash type (0 when unknown).
 */
export async function checkReportedBlock(
  backend: StorageBackend,
  basePath: string,
  block: BlockHashText,
  hashIdentifier: number,
  reportedBy: string,
): Promise<ReportOutcome> {
  const existing = await readQuarantine(backend, basePath, block);
  if (existing)
    return { status: "damaged", record: existing, alreadyQuarantined: true };

  const soundKey = `${basePath}:${block}`;
  const soundAt = recentlySound.get(soundKey);
  if (soundAt !== undefined && Date.now() - soundAt < SOUND_TTL_MS)
    return { status: "sound" };

  const data = await backend.getBuffer(blockKey(basePath, block));
  if (!data) return { status: "missing" };

  const problem = checkBlockData(block, data, hashIdentifier);
  if (problem === null) {
    recentlySound.set(soundKey, Date.now());
    return { status: "sound" };
  }

  const uploader = await findUploader(backend, basePath, block).catch(
    (e: Error) => {
      Logger.warn(
        `[block-reports] Could not search upload records for ${block}: ${e.message}`,
      );
      return null;
    },
  );
  const record: QuarantineRecord = {
    block,
    problem,
    reportedBy,
    quarantinedAt: new Date().toISOString(),
    uploadedBy: uploader?.userId ?? null,
    versionIndex: uploader?.versionIndex ?? null,
  };
  await writeQuarantine(backend, basePath, record);
  Logger.warn(
    `[block-reports] Quarantined damaged block ${block} in ${basePath}: ${problem} (uploaded by ${record.uploadedBy ?? "unknown"} with version ${record.versionIndex ?? "unknown"}, reported by ${reportedBy})`,
  );
  return { status: "damaged", record, alreadyQuarantined: false };
}
