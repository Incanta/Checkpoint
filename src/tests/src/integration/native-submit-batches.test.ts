/**
 * A large submit is indexed and written in batches of about
 * CHECKPOINT_SUBMIT_BATCH_MIB bytes, with the next batch indexed while the
 * current one's blocks are built (see IndexAndWriteContent in the addon's
 * submit.cpp). That keeps the second read of every file in the page cache.
 *
 * The changelist must hold exactly the files and bytes a single pass commits,
 * a chunk two batches share must be uploaded once, a failed upload must fail
 * the whole submit, and the cases that cannot be batched safely must take the
 * single pass.
 *
 * The tests shrink the batch to 1 MiB and use ~900 KiB files, so every file is
 * a batch of its own. Each batch builds its own blocks, so the number of block
 * PUTs the proxy sees tells the batched path from the single pass (where all
 * of these files fit in one 8 MB block).
 */
import { randomBytes } from "node:crypto";

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import type { Modification } from "@checkpointvcs/longtail-addon";

import {
  createContext,
  createWorkspace,
  enabled,
  headChangelistNumber,
  nativeSubmit,
  readCommitted,
  startFaultProxy,
  write,
  type FaultAction,
  type FaultProxy,
  type FaultRequest,
  type IntegrationContext,
  type LocalWorkspace,
} from "./harness.js";

const add = (filePath: string): Modification => ({
  path: filePath,
  delete: false,
});

const isBlockPut = (r: FaultRequest) =>
  r.method === "PUT" && r.path.includes("/chunks/");
const isVersionIndexPut = (r: FaultRequest) =>
  r.method === "PUT" && r.path.includes("/versions/");

// Under the 1 MiB batch, and two of them never fit in one.
const FILE_SIZE = 900 * 1024;
const fresh = (size = FILE_SIZE) => randomBytes(size);

describe.skipIf(!enabled)("native submit: batched indexing and writing", () => {
  let ctx: IntegrationContext;
  let ws: LocalWorkspace | undefined;
  let proxy: FaultProxy | undefined;
  const savedEnv: Record<string, string | undefined> = {};

  beforeAll(async () => {
    ctx = await createContext("native-submit-batches");
  });

  afterEach(async () => {
    for (const [name, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
      delete savedEnv[name];
    }
    await proxy?.close();
    proxy = undefined;
    await ws?.cleanup();
    ws = undefined;
  });

  afterAll(async () => {
    await proxy?.close();
    await ws?.cleanup();
  });

  const setEnv = (name: string, value: string) => {
    if (!(name in savedEnv)) savedEnv[name] = process.env[name];
    process.env[name] = value;
  };

  const startProxy = (decide: (r: FaultRequest) => FaultAction = () => "pass") =>
    startFaultProxy(ctx, decide);

  const submitThroughProxy = (modifications: Modification[]) =>
    nativeSubmit(ctx, ws!, modifications, "batched submit test", {
      gatewayUrl: proxy!.gatewayUrl,
    });

  const blockPuts = () =>
    new Set(proxy!.requests.filter(isBlockPut).map((r) => r.path)).size;

  const expectCommitted = async (
    changelist: number,
    files: Record<string, Buffer>,
  ) => {
    for (const [filePath, content] of Object.entries(files)) {
      const committed = await readCommitted(ctx, changelist, filePath);
      expect(committed.length, `${filePath}: size`).toBe(content.length);
      expect(committed.equals(content), `${filePath}: bytes differ`).toBe(true);
    }
  };

  it("commits every file of a change split across many batches", async () => {
    setEnv("CHECKPOINT_SUBMIT_BATCH_MIB", "1");
    ws = await createWorkspace(ctx, "many-batches");
    // Files in several directories (each scanned separately), small files that
    // share a batch, an empty file, and one larger than a whole batch.
    const files: Record<string, Buffer> = {
      "Root.bin": fresh(),
      "Content/A.bin": fresh(),
      "Content/B.bin": fresh(),
      "Content/Maps/C.bin": fresh(),
      "Source/Small1.txt": Buffer.from("small one\n"),
      "Source/Small2.txt": Buffer.from("small two\n"),
      "Source/Empty.txt": Buffer.alloc(0),
      "Big/Larger.bin": fresh(3 * 1024 * 1024),
    };
    for (const [filePath, content] of Object.entries(files)) {
      await write(ws, filePath, content);
    }
    proxy = await startProxy();

    const outcome = await submitThroughProxy(Object.keys(files).map(add));

    expect(outcome.error, outcome.step).toBe(0);
    expect(
      blockPuts(),
      "each batch builds its own blocks, so a batched submit writes several",
    ).toBeGreaterThan(3);
    // Every block was answered before the version index went out.
    const index = proxy.requests.find(isVersionIndexPut);
    expect(index).toBeDefined();
    for (const block of proxy.requests.filter(isBlockPut)) {
      expect(block.answeredAt).toBeDefined();
      expect(block.answeredAt!).toBeLessThanOrEqual(index!.arrivedAt);
    }
    await expectCommitted(outcome.changelistNumber!, files);
  }, 120_000);

  it("uploads content two batches share only once", async () => {
    // First.bin and Third.bin hold the same bytes, with Second.bin between
    // them so they land in different batches. The third batch must find the
    // first batch's block and upload nothing of its own.
    setEnv("CHECKPOINT_SUBMIT_BATCH_MIB", "1");
    ws = await createWorkspace(ctx, "shared");
    const shared = fresh();
    const files: Record<string, Buffer> = {
      "First.bin": shared,
      "Second.bin": fresh(),
      "Third.bin": shared,
    };
    for (const [filePath, content] of Object.entries(files)) {
      await write(ws, filePath, content);
    }
    proxy = await startProxy();

    const outcome = await submitThroughProxy(Object.keys(files).map(add));

    expect(outcome.error, outcome.step).toBe(0);
    expect(blockPuts(), "one block per distinct content").toBe(2);
    await expectCommitted(outcome.changelistNumber!, files);
  }, 120_000);

  it("reuses blocks an earlier changelist stored, batch by batch", async () => {
    // The second submit changes one file of three. Only its batch has
    // anything to upload; the others find their blocks already stored.
    setEnv("CHECKPOINT_SUBMIT_BATCH_MIB", "1");
    ws = await createWorkspace(ctx, "resubmit");
    const files: Record<string, Buffer> = {
      "One.bin": fresh(),
      "Two.bin": fresh(),
      "Three.bin": fresh(),
    };
    for (const [filePath, content] of Object.entries(files)) {
      await write(ws, filePath, content);
    }
    proxy = await startProxy();
    const first = await submitThroughProxy(Object.keys(files).map(add));
    expect(first.error, first.step).toBe(0);
    await proxy.close();

    files["Two.bin"] = fresh();
    await write(ws, "Two.bin", files["Two.bin"]);
    proxy = await startProxy();
    const second = await submitThroughProxy(Object.keys(files).map(add));

    expect(second.error, second.step).toBe(0);
    expect(blockPuts(), "only the changed file's block is new").toBe(1);
    await expectCommitted(second.changelistNumber!, files);
  }, 120_000);

  it("stops before the later batches when an early block upload fails", async () => {
    // A refused block dooms the submit. The batches after it must not spend
    // the time to read and upload the rest of the change, and nothing may be
    // committed.
    setEnv("CHECKPOINT_SUBMIT_BATCH_MIB", "1");
    ws = await createWorkspace(ctx, "early-failure");
    const names = Array.from({ length: 8 }, (_, i) => `File${i}.bin`);
    for (const name of names) {
      await write(ws, name, fresh());
    }
    let refused: string | undefined;
    proxy = await startProxy((r) => {
      if (!isBlockPut(r)) return "pass";
      refused ??= r.path;
      return r.path === refused ? { status: 403 } : "pass";
    });
    const before = await headChangelistNumber(ctx);

    const outcome = await submitThroughProxy(names.map(add));

    expect(outcome.error).not.toBe(0);
    expect(outcome.step).toContain("Upload failed");
    expect(proxy.requests.some(isVersionIndexPut)).toBe(false);
    expect(await headChangelistNumber(ctx)).toBe(before);
    expect(
      blockPuts(),
      "the batches after the failure should not have been written",
    ).toBeLessThan(names.length);
  }, 120_000);

  it("takes the single pass when a path is listed twice", async () => {
    // Batches are merged by path, so the two entries would collapse if they
    // landed in different batches. The single pass keeps both, and every
    // entry carries the real bytes.
    setEnv("CHECKPOINT_SUBMIT_BATCH_MIB", "1");
    ws = await createWorkspace(ctx, "duplicate-path");
    const files: Record<string, Buffer> = {
      "Twice.bin": fresh(),
      "Other.bin": fresh(),
    };
    for (const [filePath, content] of Object.entries(files)) {
      await write(ws, filePath, content);
    }
    proxy = await startProxy();

    const outcome = await submitThroughProxy([
      add("Twice.bin"),
      add("Other.bin"),
      add("Twice.bin"),
    ]);

    expect(outcome.error, outcome.step).toBe(0);
    expect(blockPuts(), "one pass puts both files in one block").toBe(1);
    await expectCommitted(outcome.changelistNumber!, files);
  }, 120_000);

  it("takes the single pass when batching is turned off", async () => {
    setEnv("CHECKPOINT_SUBMIT_BATCH_MIB", "0");
    ws = await createWorkspace(ctx, "batching-off");
    const files: Record<string, Buffer> = {
      "A.bin": fresh(),
      "B.bin": fresh(),
      "C.bin": fresh(),
    };
    for (const [filePath, content] of Object.entries(files)) {
      await write(ws, filePath, content);
    }
    proxy = await startProxy();

    const outcome = await submitThroughProxy(Object.keys(files).map(add));

    expect(outcome.error, outcome.step).toBe(0);
    expect(blockPuts()).toBe(1);
    await expectCommitted(outcome.changelistNumber!, files);
  }, 120_000);
});
