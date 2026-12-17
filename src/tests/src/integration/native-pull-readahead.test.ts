/**
 * A pull downloads blocks ahead of Longtail_ChangeVersion on threads of its
 * own (see the addon's prefetch-block-store.h), within a byte budget, and the
 * gateway adapter reads each object with one GET (no HEAD first).
 *
 * Whatever the read-ahead does, a pull must write exactly the committed bytes:
 * with it on or off, with a budget smaller than one block, through the
 * whole-index pull and the selection pull, and over the local block cache. A
 * block that cannot be downloaded must fail the pull rather than hang it.
 *
 * The content is random, so blocks do not compress, and holds files that fit
 * in one block alongside one that spans several (Longtail asks for those
 * blocks from different jobs than the single-block files).
 */
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import {
  createContext,
  createWorkspace,
  enabled,
  nativePull,
  nativeSubmit,
  startFaultProxy,
  versionIndexOf,
  write,
  type FaultAction,
  type FaultProxy,
  type FaultRequest,
  type IntegrationContext,
  type LocalWorkspace,
  type PullOutcome,
} from "./harness.js";

const MiB = 1024 * 1024;

const isChunk = (r: FaultRequest) => r.path.includes("/chunks/");

/** The most requests matching `match` the proxy was answering at once. */
function peakConcurrent(
  requests: FaultRequest[],
  match: (r: FaultRequest) => boolean,
): number {
  const events: [number, number][] = [];
  for (const r of requests.filter(match)) {
    events.push([r.arrivedAt, 1]);
    events.push([r.answeredAt ?? r.arrivedAt, -1]);
  }
  // Ends sort before starts at the same instant, so touching intervals do not
  // count as overlapping.
  events.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let current = 0;
  let peak = 0;
  for (const [, delta] of events) {
    current += delta;
    peak = Math.max(peak, current);
  }
  return peak;
}

describe.skipIf(!enabled)("native pull: download read-ahead", () => {
  let ctx: IntegrationContext;
  let source: LocalWorkspace;
  let versionIndex = "";
  const files = new Map<string, Buffer>();
  const targets: string[] = [];
  let proxy: FaultProxy | undefined;
  const savedEnv: Record<string, string | undefined> = {};

  const setEnv = (name: string, value: string) => {
    if (!(name in savedEnv)) savedEnv[name] = process.env[name];
    process.env[name] = value;
  };

  const selection = () => ({
    selection: {
      sources: [versionIndex],
      paths: [...files.keys()],
      pathSources: [...files.keys()].map(() => 0),
    },
  });

  const freshTarget = async (): Promise<string> => {
    const dir = await mkdtemp(path.join(tmpdir(), "chk-pull-readahead-"));
    targets.push(dir);
    return dir.replace(/\\/g, "/");
  };

  const expectAllFiles = async (root: string) => {
    for (const [name, bytes] of files) {
      const pulled = await readFile(path.join(root, name));
      expect(
        pulled.equals(bytes),
        `${name} differs from what was committed`,
      ).toBe(true);
    }
  };

  const expectSucceeded = (outcome: PullOutcome) => {
    expect(outcome.error, outcome.step).toBe(0);
    expect(outcome.result).not.toBeNull();
  };

  beforeAll(async () => {
    ctx = await createContext("pull-readahead");
    source = await createWorkspace(ctx, "pull-readahead");
    for (let i = 0; i < 10; i++) {
      files.set(`one-block/file-${i}.bin`, randomBytes(3 * MiB));
    }
    files.set("spans-blocks/big.bin", randomBytes(20 * MiB));
    for (let i = 0; i < 5; i++) {
      files.set(
        `small/note-${i}.txt`,
        Buffer.from(`note ${i} ${randomBytes(8).toString("hex")}\n`),
      );
    }
    for (const [name, bytes] of files) await write(source, name, bytes);

    const outcome = await nativeSubmit(
      ctx,
      source,
      [...files.keys()].map((p) => ({ path: p, delete: false })),
      "read-ahead fixture",
    );
    expect(outcome.error, outcome.step).toBe(0);
    versionIndex = await versionIndexOf(ctx, outcome.changelistNumber!);
    expect(versionIndex).not.toBe("");
  }, 240_000);

  afterEach(async () => {
    await proxy?.close();
    proxy = undefined;
    for (const [name, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
      delete savedEnv[name];
    }
  });

  afterAll(async () => {
    await source?.cleanup();
    for (const dir of targets) await rm(dir, { recursive: true, force: true });
  });

  it("writes every file and reads each block with one GET, no HEAD", async () => {
    // Fewer job threads than download threads, as on the benchmark machine;
    // with one job thread per CPU here, jobs can ask for every block before
    // the read-ahead starts.
    setEnv("CHECKPOINT_PULL_JOB_THREADS", "2");
    proxy = await startFaultProxy(ctx, () => "pass");
    const root = await freshTarget();
    const outcome = await nativePull(ctx, root, selection(), {
      gatewayUrl: proxy.gatewayUrl,
    });
    expectSucceeded(outcome);
    await expectAllFiles(root);

    const result = outcome.result!;
    const blocks = Number(result["blocks"]);
    expect(blocks).toBeGreaterThan(3);
    expect(Number(result["prefetched"])).toBeGreaterThan(0);
    expect(Number(result["prefetchUnused"])).toBe(0);
    expect(
      Number(result["prefetchHits"]) + Number(result["prefetchDirect"]),
    ).toBeGreaterThanOrEqual(blocks);

    const chunkRequests = proxy.requests.filter(isChunk);
    expect(chunkRequests.filter((r) => r.method === "HEAD")).toEqual([]);
    const fetched = new Set(
      chunkRequests.filter((r) => r.method === "GET").map((r) => r.path),
    );
    expect(fetched.size).toBe(blocks);
  }, 120_000);

  it("writes every file with the read-ahead turned off", async () => {
    setEnv("CHECKPOINT_PULL_PREFETCH_MIB", "0");
    const root = await freshTarget();
    const outcome = await nativePull(ctx, root, selection());
    expectSucceeded(outcome);
    await expectAllFiles(root);
    expect(Number(outcome.result!["prefetchThreads"])).toBe(0);
    expect(Number(outcome.result!["prefetched"])).toBe(0);
  }, 120_000);

  it("finishes with a budget smaller than one block and one thread", async () => {
    setEnv("CHECKPOINT_PULL_PREFETCH_MIB", "1");
    setEnv("CHECKPOINT_PULL_PREFETCH_THREADS", "1");
    // Each job thread waiting for a block another one is fetching keeps that
    // block in memory, so the peak below depends on how many there are.
    setEnv("CHECKPOINT_PULL_JOB_THREADS", "2");
    const root = await freshTarget();
    const outcome = await nativePull(ctx, root, selection());
    expectSucceeded(outcome);
    await expectAllFiles(root);
    expect(Number(outcome.result!["prefetchThreads"])).toBe(1);
    // Three blocks at most (up to 8 MiB each here): the one held, which fills
    // the budget; one a request fetched while the other job thread waited for
    // it, kept until that request takes it; and one waiting to be written to
    // the spill directory (16 MiB of those at most).
    expect(Number(outcome.result!["prefetchPeakMiB"])).toBeLessThan(32);
  }, 120_000);

  it("downloads blocks in parallel on a slow link", async () => {
    setEnv("CHECKPOINT_PULL_PREFETCH_THREADS", "8");
    proxy = await startFaultProxy(ctx, (r) =>
      isChunk(r) && r.method === "GET" ? { delayMs: 300 } : "pass",
    );
    const root = await freshTarget();
    const outcome = await nativePull(ctx, root, selection(), {
      gatewayUrl: proxy.gatewayUrl,
    });
    expectSucceeded(outcome);
    await expectAllFiles(root);
    expect(
      peakConcurrent(proxy.requests, (r) => isChunk(r) && r.method === "GET"),
    ).toBeGreaterThanOrEqual(3);
  }, 120_000);

  it("fails, and does not hang, when a block cannot be downloaded", async () => {
    let missing: string | undefined;
    proxy = await startFaultProxy(ctx, (r): FaultAction => {
      if (!isChunk(r) || r.method !== "GET") return "pass";
      missing ??= r.path;
      return r.path === missing ? { status: 404 } : "pass";
    });
    const root = await freshTarget();
    const outcome = await nativePull(ctx, root, selection(), {
      gatewayUrl: proxy.gatewayUrl,
    });
    expect(missing).toBeDefined();
    expect(outcome.error).not.toBe(0);
  }, 120_000);

  it("writes every file through the whole-index pull", async () => {
    const root = await freshTarget();
    const outcome = await nativePull(ctx, root, { versionIndex });
    expect(outcome.error, outcome.step).toBe(0);
    await expectAllFiles(root);
  }, 120_000);

  it("fills the block cache, then pulls from it without downloading", async () => {
    const cachePath = (await freshTarget()) + "/cache";

    proxy = await startFaultProxy(ctx, () => "pass");
    const first = await freshTarget();
    expectSucceeded(
      await nativePull(ctx, first, selection(), {
        gatewayUrl: proxy.gatewayUrl,
        cachePath,
      }),
    );
    await expectAllFiles(first);
    expect(
      proxy.requests.filter((r) => isChunk(r) && r.method === "GET").length,
    ).toBeGreaterThan(0);
    await proxy.close();

    proxy = await startFaultProxy(ctx, () => "pass");
    const second = await freshTarget();
    expectSucceeded(
      await nativePull(ctx, second, selection(), {
        gatewayUrl: proxy.gatewayUrl,
        cachePath,
      }),
    );
    await expectAllFiles(second);
    expect(
      proxy.requests.filter((r) => isChunk(r) && r.method === "GET"),
    ).toEqual([]);
  }, 180_000);
});

/**
 * Blocks that several files share. Small blocks (256 KiB) make a file of a few
 * hundred KiB span blocks, and each such file sits between files that fit in
 * one block, so its first and last blocks also hold those files: Longtail
 * reads those blocks once for the single-block files and again for the file
 * that spans them. There are more blocks than Longtail's own cache of recent
 * blocks holds (32), so a block read again much later reaches the store again.
 * With a budget of a few blocks, some must leave memory before their last
 * read: they are spilled to the target's .checkpoint directory and read back.
 */
describe.skipIf(!enabled)("native pull: blocks shared between files", () => {
  let ctx: IntegrationContext;
  let source: LocalWorkspace;
  let versionIndex = "";
  const files = new Map<string, Buffer>();
  const targets: string[] = [];
  let proxy: FaultProxy | undefined;
  const savedEnv: Record<string, string | undefined> = {};

  const setEnv = (name: string, value: string) => {
    if (!(name in savedEnv)) savedEnv[name] = process.env[name];
    process.env[name] = value;
  };

  const selection = () => ({
    selection: {
      sources: [versionIndex],
      paths: [...files.keys()],
      pathSources: [...files.keys()].map(() => 0),
    },
  });

  const freshTarget = async (): Promise<string> => {
    const dir = await mkdtemp(path.join(tmpdir(), "chk-pull-shared-"));
    targets.push(dir);
    return dir.replace(/\\/g, "/");
  };

  const expectAllFiles = async (root: string) => {
    for (const [name, bytes] of files) {
      const pulled = await readFile(path.join(root, name));
      expect(
        pulled.equals(bytes),
        `${name} differs from what was committed`,
      ).toBe(true);
    }
  };

  /** GETs per block object. */
  const getsPerBlock = (requests: FaultRequest[]): Map<string, number> => {
    const counts = new Map<string, number>();
    for (const r of requests) {
      if (isChunk(r) && r.method === "GET")
        counts.set(r.path, (counts.get(r.path) ?? 0) + 1);
    }
    return counts;
  };

  beforeAll(async () => {
    ctx = await createContext("pull-shared-blocks");
    source = await createWorkspace(ctx, "pull-shared-blocks");
    for (let g = 0; g < 12; g++) {
      const group = `group-${String(g).padStart(2, "0")}`;
      for (let i = 0; i < 3; i++)
        files.set(`${group}/a-${i}.bin`, randomBytes(40 * 1024));
      files.set(`${group}/b-spans.bin`, randomBytes(1536 * 1024));
      for (let i = 0; i < 3; i++)
        files.set(`${group}/c-${i}.bin`, randomBytes(40 * 1024));
    }
    for (const [name, bytes] of files) await write(source, name, bytes);

    const outcome = await nativeSubmit(
      ctx,
      source,
      [...files.keys()].map((p) => ({ path: p, delete: false })),
      "shared blocks fixture",
      { targetBlockSize: 256 * 1024, maxChunksPerBlock: 64 },
    );
    expect(outcome.error, outcome.step).toBe(0);
    versionIndex = await versionIndexOf(ctx, outcome.changelistNumber!);
    expect(versionIndex).not.toBe("");
  }, 240_000);

  afterEach(async () => {
    await proxy?.close();
    proxy = undefined;
    for (const [name, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
      delete savedEnv[name];
    }
  });

  afterAll(async () => {
    await source?.cleanup();
    for (const dir of targets) await rm(dir, { recursive: true, force: true });
  });

  it("downloads each block once although files share blocks", async () => {
    setEnv("CHECKPOINT_PULL_JOB_THREADS", "2");
    proxy = await startFaultProxy(ctx, (r) =>
      isChunk(r) && r.method === "GET" ? { delayMs: 20 } : "pass",
    );
    const root = await freshTarget();
    const outcome = await nativePull(ctx, root, selection(), {
      gatewayUrl: proxy.gatewayUrl,
    });
    expect(outcome.error, outcome.step).toBe(0);
    await expectAllFiles(root);

    const result = outcome.result!;
    const blocks = Number(result["blocks"]);
    const planned = Number(result["prefetchPlanned"]);
    expect(blocks).toBeGreaterThan(40);
    // The fixture works as intended: some blocks are planned for more than one read.
    expect(planned).toBeGreaterThan(blocks);
    // Every planned read reached the read-ahead, held or fetched.
    expect(
      Number(result["prefetchHits"]) + Number(result["prefetchDirect"]),
    ).toBe(planned);

    const gets = getsPerBlock(proxy.requests);
    expect(gets.size).toBe(blocks);
    expect([...gets.values()].filter((n) => n > 1)).toEqual([]);
    expect(Number(result["prefetchRefetched"])).toBe(0);
    expect(Number(result["prefetchUnused"])).toBe(0);
    // With more download threads than job threads, the read-ahead gets to most
    // blocks before they are asked for: it follows the order the reads come in.
    expect(Number(result["prefetched"])).toBeGreaterThanOrEqual(blocks * 0.75);
  }, 120_000);

  /**
   * A pull with a small budget: by default 1 MiB (4 blocks of 256 KiB), or
   * `budgetKiB`.
   */
  const tightPull = async (root: string, budgetKiB?: number) => {
    setEnv("CHECKPOINT_PULL_JOB_THREADS", "2");
    if (budgetKiB === undefined) setEnv("CHECKPOINT_PULL_PREFETCH_MIB", "1");
    else setEnv("CHECKPOINT_PULL_PREFETCH_KIB", String(budgetKiB));
    setEnv("CHECKPOINT_PULL_PREFETCH_THREADS", "4");
    await proxy?.close();
    proxy = await startFaultProxy(ctx, (r) =>
      isChunk(r) && r.method === "GET" ? { delayMs: 40 } : "pass",
    );
    const outcome = await nativePull(ctx, root, selection(), {
      gatewayUrl: proxy.gatewayUrl,
    });
    expect(outcome.error, outcome.step).toBe(0);
    await expectAllFiles(root);
    const result = outcome.result!;
    const gets = getsPerBlock(proxy.requests);
    return {
      result,
      blocks: Number(result["blocks"]),
      gets,
      totalGets: [...gets.values()].reduce((a, b) => a + b, 0),
    };
  };

  // Room for one block and its index but not two, so a second block with a
  // read left must leave memory: a shared block waits for the end of the
  // spanning file's chain while the chain's own blocks come in.
  const ONE_BLOCK_KIB = 320;

  const spillRoot = (root: string) => path.join(root, ".checkpoint", "pull-spill");

  it("spills blocks it cannot keep, and downloads each block once", async () => {
    // A pull can spill a block whose last reads are then served from memory
    // before the write ends, so pull again (rarely needed) until a block is
    // read back.
    let readBack = false;
    for (let attempt = 0; attempt < 3 && !readBack; attempt++) {
      const root = await freshTarget();
      const { result, blocks, gets } = await tightPull(root, ONE_BLOCK_KIB);

      // The budget, the read-ahead's first downloads (4 threads), which start
      // before it knows how big a block is, and blocks waiting to be written.
      // Those may take up to 16 MiB, but a 256 KiB write is quick, so only a
      // few wait at once.
      expect(Number(result["prefetchPeakMiB"])).toBeLessThanOrEqual(4);
      expect(Number(result["prefetchSpilled"])).toBeGreaterThan(0);
      expect(Number(result["prefetchSpillFailed"])).toBe(0);
      // A block taken out of memory is written at most once (one already on
      // disk, or whose reads ended before its turn, is not written).
      expect(Number(result["prefetchSpilled"])).toBeLessThanOrEqual(
        Number(result["prefetchEvicted"]),
      );
      // Read back from disk, never downloaded again.
      expect(gets.size).toBe(blocks);
      expect([...gets.values()].filter((n) => n > 1)).toEqual([]);
      expect(Number(result["prefetchRefetched"])).toBe(0);
      // Its files are deleted once the pull is done.
      expect(existsSync(spillRoot(root))).toBe(false);
      readBack = Number(result["prefetchSpillLoads"]) > 0;
    }
    expect(readBack, "no spilled block was read back").toBe(true);
  }, 300_000);

  it("downloads a block again when spilling is turned off", async () => {
    setEnv("CHECKPOINT_PULL_PREFETCH_SPILL", "0");
    const root = await freshTarget();
    const { result, blocks, totalGets } = await tightPull(root);

    expect(Number(result["prefetchPeakMiB"])).toBeLessThanOrEqual(2);
    expect(Number(result["prefetchSpilled"])).toBe(0);
    // Blocks freed early come back, but only a few: the ones freed are those
    // read last.
    expect(totalGets).toBeLessThan(blocks * 1.5);
    expect(totalGets).toBe(blocks + Number(result["prefetchRefetched"]));
    expect(existsSync(spillRoot(root))).toBe(false);
  }, 180_000);

  it("downloads a block again when the spill directory cannot be made", async () => {
    // The spill thread skips a block whose reads ended while it waited in the
    // queue, so a pull can drop blocks without ever trying to write one. Pull
    // again (rarely needed) until a write is tried.
    let failedOnce = false;
    for (let attempt = 0; attempt < 3 && !failedOnce; attempt++) {
      const root = await freshTarget();
      // A file where the spill directory would go.
      await mkdir(path.join(root, ".checkpoint"), { recursive: true });
      await writeFile(spillRoot(root), "not a directory");
      const { result, blocks, totalGets } = await tightPull(root, ONE_BLOCK_KIB);

      // The first failed write turns spilling off for the rest of the pull.
      expect(Number(result["prefetchSpillFailed"])).toBeLessThanOrEqual(1);
      expect(Number(result["prefetchSpilled"])).toBe(0);
      expect(totalGets).toBe(blocks + Number(result["prefetchRefetched"]));
      expect(await readFile(spillRoot(root), "utf8")).toBe("not a directory");
      failedOnce = Number(result["prefetchSpillFailed"]) === 1;
      if (failedOnce) {
        expect(Number(result["prefetchRefetched"])).toBeGreaterThan(0);
      }
    }
    expect(failedOnce, "no pull tried to write a spilled block").toBe(true);
  }, 300_000);

  it("writes every file with the read-ahead turned off", async () => {
    setEnv("CHECKPOINT_PULL_PREFETCH_MIB", "0");
    proxy = await startFaultProxy(ctx, () => "pass");
    const root = await freshTarget();
    const outcome = await nativePull(ctx, root, selection(), {
      gatewayUrl: proxy.gatewayUrl,
    });
    expect(outcome.error, outcome.step).toBe(0);
    await expectAllFiles(root);
    expect(Number(outcome.result!["prefetchPlanned"])).toBe(0);
  }, 120_000);
});
