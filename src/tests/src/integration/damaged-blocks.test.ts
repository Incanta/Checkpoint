/**
 * A block in storage that does not hold what its hashes say must never be
 * written into a file.
 *
 * Nothing checks a block's content when it is uploaded, and readers used to
 * take each chunk's place from the block's own header and copy its bytes out.
 * A member with write access could therefore upload a block whose header
 * claims chunks its data does not hold, get it into the dedup index, and have
 * later submits of the same content by other members reuse it: their content
 * would never be stored, and every pull of it would quietly write garbage.
 *
 * The addon now checks every block as it reads it (header, chunk list, every
 * chunk after decompression), fails the read on a damaged one and names it,
 * and drops it from the local block cache. The client reports it to the core
 * server, which checks the stored block itself and, if it is damaged,
 * quarantines it: the dedup index stops offering it, so a resubmit uploads the
 * content again. Where a block can be overwritten (the gateway modes), that
 * upload repairs it and lifts the quarantine.
 *
 * Needs a gateway storage mode (local or s3) for the proxy and for writing a
 * damaged block into storage.
 */
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { zstdCompressSync, zstdDecompressSync } from "node:zlib";

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { ReadFileError } from "@checkpointvcs/longtail-addon";

import {
  createContext,
  createWorkspace,
  enabled,
  gatewayRequest,
  nativePull,
  nativeSubmit,
  readCommitted,
  startFaultProxy,
  storageToken,
  versionIndexOf,
  write,
  type FaultProxy,
  type FaultRequest,
  type IntegrationContext,
  type LocalWorkspace,
} from "./harness.js";
import { readStoreIndex } from "./store-index-format.js";

// ── block files ───────────────────────────────────────────────────

/** A block file as stored: its header, and its chunk data (decompressed). */
interface BlockFile {
  blockHash: Buffer; // 8 bytes, as stored
  hashIdentifier: number;
  tag: number;
  chunkHashes: Buffer[]; // 8 bytes each
  chunkSizes: number[];
  data: Buffer; // the chunks, decompressed
}

const headerSize = (chunks: number) => 20 + 12 * chunks;

function parseBlock(file: Buffer): BlockFile {
  const chunkCount = file.readUInt32LE(12);
  const tag = file.readUInt32LE(16);
  const chunkHashes: Buffer[] = [];
  const chunkSizes: number[] = [];
  for (let i = 0; i < chunkCount; i++) {
    chunkHashes.push(file.subarray(20 + 8 * i, 28 + 8 * i));
    chunkSizes.push(file.readUInt32LE(20 + 8 * chunkCount + 4 * i));
  }
  const body = file.subarray(headerSize(chunkCount));
  let data: Buffer;
  if (tag === 0) {
    data = Buffer.from(body);
  } else {
    // Longtail's compressed layout: u32 uncompressed size, u32 compressed size,
    // then one zstd frame.
    const compressedSize = body.readUInt32LE(4);
    data = zstdDecompressSync(body.subarray(8, 8 + compressedSize));
  }
  return {
    blockHash: file.subarray(0, 8),
    hashIdentifier: file.readUInt32LE(8),
    tag,
    chunkHashes,
    chunkSizes,
    data,
  };
}

function serializeBlock(block: BlockFile): Buffer {
  const n = block.chunkHashes.length;
  const header = Buffer.alloc(headerSize(n));
  block.blockHash.copy(header, 0);
  header.writeUInt32LE(block.hashIdentifier, 8);
  header.writeUInt32LE(n, 12);
  header.writeUInt32LE(block.tag, 16);
  block.chunkHashes.forEach((h, i) => h.copy(header, 20 + 8 * i));
  block.chunkSizes.forEach((s, i) => header.writeUInt32LE(s, 20 + 8 * n + 4 * i));
  if (block.tag === 0) return Buffer.concat([header, block.data]);
  const compressed = zstdCompressSync(block.data);
  const sizes = Buffer.alloc(8);
  sizes.writeUInt32LE(block.data.length, 0);
  sizes.writeUInt32LE(compressed.length, 4);
  return Buffer.concat([header, sizes, compressed]);
}

/** A block hash as stored (8 little-endian bytes) spelled like a block file name. */
const hashText = (stored: Buffer) => `0x${Buffer.from(stored).reverse().toString("hex")}`;

const blockKey = (text: string) => `chunks/${text.slice(2, 6)}/${text}.lrb`;

// ── tests ─────────────────────────────────────────────────────────

describe.skipIf(!enabled)("damaged blocks", () => {
  let ctx: IntegrationContext;
  let gateway = true;
  const workspaces: LocalWorkspace[] = [];
  const dirs: string[] = [];
  let proxy: FaultProxy | undefined;
  const savedEnv: Record<string, string | undefined> = {};

  const setEnv = (name: string, value: string) => {
    if (!(name in savedEnv)) savedEnv[name] = process.env[name];
    process.env[name] = value;
  };

  beforeAll(async () => {
    ctx = await createContext("damaged-blocks");
    const token = await ctx.client.storage.getToken.query({
      clientProtocol: 3,
      repoId: ctx.repoId,
      write: false,
    });
    gateway = token.kind === "gateway";
  });

  afterEach(async () => {
    for (const [name, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
      delete savedEnv[name];
    }
    await proxy?.close();
    proxy = undefined;
  });

  afterAll(async () => {
    await proxy?.close();
    for (const ws of workspaces) await ws.cleanup();
    for (const dir of dirs) await rm(dir, { recursive: true, force: true });
  });

  async function workspace(name: string): Promise<LocalWorkspace> {
    const ws = await createWorkspace(ctx, name);
    workspaces.push(ws);
    return ws;
  }

  async function scratchDir(name: string): Promise<string> {
    const dir = (await mkdtemp(path.join(tmpdir(), `chk-damaged-${name}-`))).replace(/\\/g, "/");
    dirs.push(dir);
    return dir;
  }

  /**
   * Compressible content (so its block is stored compressed), unique to this
   * test so no block is shared with another.
   */
  const content = (label: string) =>
    Buffer.from(`${label} ${randomBytes(8).toString("hex")}\n`.repeat(4000));

  /** Submits one file and returns its changelist, version, and block. */
  async function committed(label: string) {
    const ws = await workspace(label);
    const bytes = content(label);
    await write(ws, "Data.txt", bytes);
    const outcome = await nativeSubmit(ctx, ws, [{ path: "Data.txt", delete: false }]);
    expect(outcome.error, outcome.step).toBe(0);
    const changelist = outcome.changelistNumber!;
    const versionIndex = await versionIndexOf(ctx, changelist);
    const map = await gatewayRequest(ctx, "GET", `versions/${versionIndex.replace(/\.lvi$/, ".lsi")}`);
    expect(map.status).toBe(200);
    const blocks = readStoreIndex(map.body).blocks;
    expect(blocks.length).toBe(1);
    const block = `0x${blocks[0]!.hash.toString(16).padStart(16, "0")}`;
    const stored = await gatewayRequest(ctx, "GET", blockKey(block));
    expect(stored.status).toBe(200);
    return { ws, bytes, changelist, versionIndex, block, stored: stored.body };
  }

  const isBlockGet = (block: string) => (r: FaultRequest) =>
    r.method === "GET" && r.path.endsWith(`/${block}.lrb`);

  /** Reads Data.txt of `changelist` through a proxy serving `bytes` for `block`. */
  async function readThrough(changelist: number, block: string, bytes: Buffer) {
    proxy = await startFaultProxy(ctx, (r) => (isBlockGet(block)(r) ? { respond: bytes } : "pass"));
    return readCommitted(ctx, changelist, "Data.txt", 20, { gatewayUrl: proxy.gatewayUrl }).then(
      () => null,
      (e: unknown) => e,
    );
  }

  async function report(
    block: unknown,
    options: { write?: boolean; bearer?: string; context?: IntegrationContext } = {},
  ) {
    const { serverUrl, token } = await storageToken(options.context ?? ctx, options.write ?? false);
    const response = await fetch(`${serverUrl.replace(/\/$/, "")}/report-damaged-block`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${options.bearer ?? token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ block }),
    });
    const text = await response.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      // not JSON
    }
    return { status: response.status, text, json };
  }

  // ── the read paths refuse a damaged block ──────────────────────

  describe("reading", () => {
    it.skipIf(!gateway)("reads a sound block normally (the control)", async () => {
      const c = await committed("control");
      expect((await readCommitted(ctx, c.changelist, "Data.txt")).equals(c.bytes)).toBe(true);
      const error = await readThrough(c.changelist, c.block, c.stored);
      expect(error).toBeNull();
    });

    const damages: [string, (c: Awaited<ReturnType<typeof committed>>, other: Buffer) => Buffer, RegExp][] = [
      [
        "a chunk whose bytes changed (validly compressed)",
        (c) => {
          const b = parseBlock(c.stored);
          b.data[100] ^= 0xff;
          return serializeBlock(b);
        },
        /chunk \d+ does not match its hash/,
      ],
      [
        "compressed data that does not decompress",
        (c) => {
          const bytes = Buffer.from(c.stored);
          const n = bytes.readUInt32LE(12);
          for (let i = headerSize(n) + 12; i < headerSize(n) + 40; i++) bytes[i] ^= 0x5a;
          return bytes;
        },
        /not a readable block|does not match its hash/,
      ],
      ["a truncated block", (c) => c.stored.subarray(0, Math.floor(c.stored.length / 2)), /not a readable block|does not match/],
      ["only a few bytes", () => Buffer.from([1, 2, 3]), /not a readable block/],
      ["another block's file served under this name", (_c, other) => other, /its header names block 0x[0-9a-f]{16}/],
      [
        "another block's chunks under this block's name in the header",
        (c, other) => {
          const b = parseBlock(other);
          b.blockHash = parseBlock(c.stored).blockHash;
          return serializeBlock(b);
        },
        /its chunk list does not hash to its name/,
      ],
      [
        "chunk sizes that do not add up to the data",
        (c) => {
          const b = parseBlock(c.stored);
          b.chunkSizes[0] = b.chunkSizes[0]! - 1;
          return serializeBlock(b);
        },
        /chunk sizes do not add up|does not match its hash/,
      ],
      [
        "a header naming another hash type",
        (c) => {
          const b = parseBlock(c.stored);
          b.hashIdentifier = b.hashIdentifier ^ 1;
          return serializeBlock(b);
        },
        /different hash type than the repo uses/,
      ],
    ];

    for (const [name, damage, expected] of damages) {
      it.skipIf(!gateway)(`refuses ${name}, naming the block`, async () => {
        const c = await committed("read");
        const other = await committed("other");
        const error = await readThrough(c.changelist, c.block, damage(c, other.stored));
        expect(error).toBeInstanceOf(ReadFileError);
        expect((error as ReadFileError).damagedBlock).toBe(c.block);
        expect((error as Error).message).toMatch(new RegExp(`Damaged block ${c.block} in storage`));
        expect((error as Error).message).toMatch(expected);
      }, 120_000);
    }

    for (const [label, env] of [
      ["with the read-ahead", { CHECKPOINT_PULL_PREFETCH_MIB: "64" }],
      ["without the read-ahead", { CHECKPOINT_PULL_PREFETCH_MIB: "0" }],
    ] as const) {
      it.skipIf(!gateway)(`fails a whole-index pull and a selection pull ${label}`, async () => {
        for (const [k, v] of Object.entries(env)) setEnv(k, v);
        const c = await committed("pull");
        const damaged = (() => {
          const b = parseBlock(c.stored);
          b.data[0] ^= 1;
          return serializeBlock(b);
        })();
        proxy = await startFaultProxy(ctx, (r) => (isBlockGet(c.block)(r) ? { respond: damaged } : "pass"));
        for (const target of [
          { versionIndex: c.versionIndex },
          { selection: { sources: [c.versionIndex], paths: ["Data.txt"], pathSources: [0] } },
        ]) {
          const root = await scratchDir("pull");
          const outcome = await nativePull(ctx, root, target, { gatewayUrl: proxy.gatewayUrl });
          expect(outcome.error).not.toBe(0);
          expect(outcome.damagedBlock).toBe(c.block);
          expect(outcome.step).toMatch(new RegExp(`Damaged block ${c.block} in storage`));
          // Nothing of the damaged content may have been written as the file.
          const written = await readFile(path.join(root, "Data.txt")).catch(() => null);
          if (written) expect(written.equals(c.bytes)).toBe(false);
        }
      }, 180_000);
    }

    it.skipIf(!gateway)("drops a damaged block from the local block cache, so the next pull fetches it again", async () => {
      const c = await committed("cache");
      const cachePath = (await scratchDir("cache")) + "/blocks";
      const damaged = (() => {
        const b = parseBlock(c.stored);
        b.data[0] ^= 1;
        return serializeBlock(b);
      })();
      proxy = await startFaultProxy(ctx, (r) => (isBlockGet(c.block)(r) ? { respond: damaged } : "pass"));
      const first = await nativePull(ctx, await scratchDir("cache-a"), { versionIndex: c.versionIndex }, {
        gatewayUrl: proxy.gatewayUrl,
        cachePath,
      });
      expect(first.damagedBlock).toBe(c.block);
      await proxy.close();
      proxy = undefined;

      const root = await scratchDir("cache-b");
      const second = await nativePull(ctx, root, { versionIndex: c.versionIndex }, { cachePath });
      expect(second.error, second.step).toBe(0);
      expect((await readFile(path.join(root, "Data.txt"))).equals(c.bytes)).toBe(true);
    }, 180_000);
  });

  // ── reporting ─────────────────────────────────────────────────

  describe("reporting", () => {
    it.skipIf(!gateway)("answers that a block damaged only in transit is sound, and quarantines nothing", async () => {
      const c = await committed("transit");
      const damaged = Buffer.from(c.stored);
      damaged[damaged.length - 1] ^= 0xff;
      const error = await readThrough(c.changelist, c.block, damaged);
      expect((error as ReadFileError).damagedBlock).toBe(c.block);

      const answer = await report(c.block);
      expect(answer.status, answer.text).toBe(200);
      expect(answer.json).toEqual({ damaged: false });
      expect((await gatewayRequest(ctx, "GET", `index/quarantine/${c.block}.json`)).status).not.toBe(200);
      expect((await readCommitted(ctx, c.changelist, "Data.txt")).equals(c.bytes)).toBe(true);
    }, 120_000);

    it.skipIf(!gateway)("refuses malformed, unknown, and unauthenticated reports", async () => {
      for (const block of ["", "0x123", "0X0123456789ABCDEF", "0x0123456789abcdeg", 42, null, "../../x"]) {
        expect((await report(block)).status, String(block)).toBe(400);
      }
      expect((await report("0x0123456789abcdef")).status).toBe(404);
      expect((await report("0x0123456789abcdef", { bearer: "not-a-token" })).status).toBe(401);
    });

    it.skipIf(!gateway)("limits how often one user reports, per repo", async () => {
      // A repo of its own: the limit counts every report in a repo.
      const context = await createContext("damaged-limit");
      const block = "0x0123456789abcdef";
      const statuses: number[] = [];
      for (let i = 0; i < 31; i++) statuses.push((await report(block, { context })).status);
      // Unknown block: 404 each time, until the limit.
      expect(statuses.slice(0, 30).every((s) => s === 404)).toBe(true);
      expect(statuses[30]).toBe(429);
      // Other repos are not affected.
      expect((await report(block)).status).toBe(404);
    }, 120_000);
  });

  // ── a damaged block in storage, end to end ─────────────────────

  it.skipIf(!gateway)(
    "quarantines a block damaged in storage, names its uploader, and lets a resubmit repair it",
    async () => {
      const c = await committed("stored");
      const damaged = (() => {
        const b = parseBlock(c.stored);
        b.data[42] ^= 0x20;
        return serializeBlock(b);
      })();
      // The gateway lets a writer replace a block, which is what an attacker
      // with write access (or a bad disk) leaves behind.
      expect((await gatewayRequest(ctx, "PUT", blockKey(c.block), damaged)).status).toBe(201);

      const error = await readCommitted(ctx, c.changelist, "Data.txt").then(
        () => null,
        (e: unknown) => e,
      );
      expect((error as ReadFileError).damagedBlock).toBe(c.block);

      const answer = await report(c.block);
      expect(answer.status, answer.text).toBe(200);
      expect(answer.json).toMatchObject({
        damaged: true,
        problem: expect.stringMatching(/does not match its hash/),
        uploadedBy: expect.any(String),
        versionIndex: c.versionIndex,
      });
      // Reporting it again finds it already quarantined.
      expect((await report(c.block)).json).toMatchObject({ damaged: true, versionIndex: c.versionIndex });

      // The same content, submitted again from another workspace: the server
      // no longer offers the damaged block, so the client uploads it again,
      // which replaces the damaged copy and lifts the quarantine.
      const ws = await workspace("resubmit");
      await write(ws, "Data.txt", c.bytes);
      proxy = await startFaultProxy(ctx, () => "pass");
      const resubmit = await nativeSubmit(ctx, ws, [{ path: "Data.txt", delete: false }], "resubmit", {
        gatewayUrl: proxy.gatewayUrl,
      });
      expect(resubmit.error, resubmit.step).toBe(0);
      expect(
        proxy.requests.some((r) => r.method === "PUT" && r.path.endsWith(`/${c.block}.lrb`)),
        "the resubmit should upload the damaged block's content again",
      ).toBe(true);

      expect((await readCommitted(ctx, resubmit.changelistNumber!, "Data.txt")).equals(c.bytes)).toBe(true);
      // The repair also brings back the changelist that was damaged.
      expect((await readCommitted(ctx, c.changelist, "Data.txt")).equals(c.bytes)).toBe(true);
      expect((await gatewayRequest(ctx, "GET", `index/quarantine/${c.block}.json`)).status).not.toBe(200);
    },
    180_000,
  );

  it.skipIf(!gateway)("records who uploaded each submit's new blocks", async () => {
    const c = await committed("uploads");
    // index/ is the server's: the gateway does not serve it to clients, so the
    // record is checked through the report it feeds (see above). Here, only
    // that a client cannot write one.
    const forged = await gatewayRequest(
      ctx,
      "PUT",
      `index/uploads/20000101/${createHash("sha256").update(c.block).digest("hex")}.json`,
      Buffer.from("{}"),
    );
    expect(forged.status).toBe(403);
    const quarantine = await gatewayRequest(ctx, "PUT", `index/quarantine/${c.block}.json`, Buffer.from("{}"));
    expect(quarantine.status).toBe(403);
  });
});
