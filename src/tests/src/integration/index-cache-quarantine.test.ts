/**
 * A block found damaged is quarantined in the server's dedup index: no query
 * offers it, whatever segments list it (added before or after the quarantine),
 * and compaction leaves it out of the base. Blocks that hold the same chunks
 * are still offered.
 *
 * Runs the real native addon; needs no services.
 */
import { describe, expect, it } from "vitest";

import {
  checkBlockData,
  indexCacheAdd,
  indexCacheCreate,
  indexCacheQuarantine,
  indexCacheQuery,
  indexCacheSerialize,
} from "@checkpointvcs/longtail-addon";

import { hashesBuffer, readStoreIndex, writeStoreIndex } from "./store-index-format.js";

const HASH_ID = 0x626c3300;
const text = (hash: bigint) => `0x${hash.toString(16).padStart(16, "0")}`;

const damaged = 0x1111_2222_3333_4444n;
const other = 0x5555_6666_7777_8888n;
const shared = 0xaaaan;

function segment(block: bigint, chunks: bigint[]) {
  return writeStoreIndex({
    hashIdentifier: HASH_ID,
    blocks: [{ hash: block, tag: 0, chunks: chunks.map((hash) => ({ hash, size: 1000 })) }],
  });
}

const offered = (cache: ReturnType<typeof indexCacheCreate>, chunks: bigint[]) =>
  readStoreIndex(indexCacheQuery(cache, hashesBuffer(chunks), 0)).blocks.map((b) => b.hash);

describe("index cache quarantine", () => {
  it("offers a block until it is quarantined, then never again", () => {
    const cache = indexCacheCreate();
    indexCacheAdd(cache, segment(damaged, [shared, 0x1n]));
    expect(offered(cache, [shared])).toEqual([damaged]);

    indexCacheQuarantine(cache, text(damaged));
    expect(offered(cache, [shared])).toEqual([]);
    expect(offered(cache, [0x1n])).toEqual([]);
  });

  it("keeps skipping it when a later segment lists it again", () => {
    const cache = indexCacheCreate();
    indexCacheQuarantine(cache, text(damaged));
    indexCacheAdd(cache, segment(damaged, [shared]));
    expect(offered(cache, [shared])).toEqual([]);
  });

  it("still offers other blocks that hold the same chunks", () => {
    const cache = indexCacheCreate();
    indexCacheAdd(cache, segment(damaged, [shared]));
    indexCacheAdd(cache, segment(other, [shared]));
    indexCacheQuarantine(cache, text(damaged));
    expect(offered(cache, [shared])).toEqual([other]);
  });

  it("leaves it out of a compacted base", () => {
    const cache = indexCacheCreate();
    indexCacheAdd(cache, segment(damaged, [shared]));
    indexCacheAdd(cache, segment(other, [0x2n]));
    indexCacheQuarantine(cache, text(damaged));
    expect(readStoreIndex(indexCacheSerialize(cache)).blocks.map((b) => b.hash)).toEqual([other]);
  });

  it("refuses a malformed block hash", () => {
    const cache = indexCacheCreate();
    for (const bad of ["", "0x", "1234", "0x12345678901234567", "0xzz"]) {
      expect(() => indexCacheQuarantine(cache, bad), bad).toThrow(/block hash/);
    }
  });
});

describe("checkBlockData", () => {
  it("calls a file too small or malformed to be a block damaged, without reading past it", () => {
    for (const bytes of [Buffer.alloc(0), Buffer.from([1, 2, 3]), Buffer.alloc(19), Buffer.alloc(64, 0xff)]) {
      expect(checkBlockData(text(damaged), bytes, 0), `${bytes.length} bytes`).toMatch(
        /not a readable block|no block header|names block|lists no chunks/,
      );
    }
  });

  it("refuses a malformed block hash", () => {
    expect(() => checkBlockData("nope", Buffer.alloc(32), 0)).toThrow(/block hash/);
  });
});
