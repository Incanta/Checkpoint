/**
 * A changelist must never exist unless its data is in storage.
 *
 * The addon uploads blocks and the version index itself, then asks the server
 * to create the changelist. Both halves of that used to trust the upload:
 *
 *   - The storage adapters upload from CloseFile, which returns void, so a PUT
 *     that failed was logged and forgotten. Longtail reported success and the
 *     submit went on to create a changelist with nothing behind it.
 *   - The server created the changelist from the names it was given without
 *     looking in storage, and merged the client's list of "new blocks" into
 *     the repo's store index unchecked. A block listed there but absent from
 *     the store poisons every later submit that shares its content: the
 *     client sees the block in the index, skips the upload, and commits
 *     another unreadable changelist.
 *
 * These tests put a proxy between the addon and the storage gateway and break
 * uploads in the ways a network does (errors, dropped connections) and in the
 * way only a broken or dishonest client can (reporting success for an upload
 * that never happened). The contract in every case: the submit fails, the
 * branch head does not move, and an honest retry afterwards works.
 *
 * Needs a gateway storage mode (local or s3), which is what CI runs. In r2
 * mode the client talks to the bucket directly and there is nothing to proxy.
 */
import { randomBytes } from "node:crypto";

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import type {
  Modification,
  SubmitAsyncOptions,
} from "@checkpointvcs/longtail-addon";

import {
  createContext,
  createWorkspace,
  directS3Options,
  enabled,
  headChangelistNumber,
  nativeSubmit,
  readCommitted,
  s3Settings,
  startFaultProxy,
  write,
  type FaultAction,
  type FaultProxy,
  type FaultRequest,
  type IntegrationContext,
  type LocalWorkspace,
  type S3Settings,
} from "./harness.js";

const add = (filePath: string): Modification => ({
  path: filePath,
  delete: false,
});

const isBlockPut = (r: FaultRequest) =>
  r.method === "PUT" && r.path.includes("/chunks/");
const isVersionIndexPut = (r: FaultRequest) =>
  r.method === "PUT" && r.path.includes("/versions/");

// Random bytes, so no block can already be in the store from another test. A
// block the store already has is never uploaded, and then there would be no
// upload to break.
const freshContent = (size = 64 * 1024) => randomBytes(size);

describe.skipIf(!enabled)("native submit: uploads that fail", () => {
  let ctx: IntegrationContext;
  let ws: LocalWorkspace | undefined;
  let proxy: FaultProxy | undefined;

  beforeAll(async () => {
    ctx = await createContext("native-upload-faults");
  });

  afterEach(async () => {
    await proxy?.close();
    proxy = undefined;
    await ws?.cleanup();
    ws = undefined;
  });

  afterAll(async () => {
    await proxy?.close();
    await ws?.cleanup();
  });

  const submitThroughProxy = (modifications: Modification[]) =>
    nativeSubmit(ctx, ws!, modifications, "upload fault test", {
      gatewayUrl: proxy!.gatewayUrl,
    });

  it("commits normally through the proxy when nothing is broken", async () => {
    // The control. If this fails, the proxy is at fault and every other result
    // in this file means nothing.
    ws = await createWorkspace(ctx, "control");
    const content = freshContent();
    await write(ws, "Control.bin", content);
    proxy = await startFaultProxy(ctx, () => "pass");

    const outcome = await submitThroughProxy([add("Control.bin")]);

    expect(outcome.error, outcome.step).toBe(0);
    expect(proxy.requests.some(isBlockPut)).toBe(true);
    expect(proxy.requests.some(isVersionIndexPut)).toBe(true);
    const committed = await readCommitted(
      ctx,
      outcome.changelistNumber!,
      "Control.bin",
    );
    expect(committed.equals(content)).toBe(true);
  });

  it("fails the submit when a block upload keeps getting a server error", async () => {
    ws = await createWorkspace(ctx, "block-500");
    await write(ws, "Data.bin", freshContent());
    proxy = await startFaultProxy(ctx, (r) =>
      isBlockPut(r) ? { status: 500 } : "pass",
    );
    const before = await headChangelistNumber(ctx);

    const outcome = await submitThroughProxy([add("Data.bin")]);

    expect(
      outcome.error,
      "a block that never reached storage must fail the submit",
    ).not.toBe(0);
    expect(outcome.step).toContain("Upload failed");
    expect(outcome.step).toContain("/chunks/");
    expect(await headChangelistNumber(ctx)).toBe(before);
    // A server error is worth retrying, and it was retried before giving up.
    expect(proxy.requests.filter(isBlockPut).length).toBeGreaterThan(1);
    // Nothing after the failed block may run: no version index was written.
    expect(proxy.requests.some(isVersionIndexPut)).toBe(false);
  });

  it("fails the submit when the connection drops on every block upload", async () => {
    ws = await createWorkspace(ctx, "block-reset");
    await write(ws, "Data.bin", freshContent());
    proxy = await startFaultProxy(ctx, (r) =>
      isBlockPut(r) ? "reset" : "pass",
    );
    const before = await headChangelistNumber(ctx);

    const outcome = await submitThroughProxy([add("Data.bin")]);

    expect(outcome.error).not.toBe(0);
    expect(outcome.step).toContain("Upload failed");
    expect(await headChangelistNumber(ctx)).toBe(before);
  });

  it("fails without retrying when the store refuses a block outright", async () => {
    // A 403 means the request itself is wrong (bad token, wrong repo). Trying
    // again cannot fix it, and must not be mistaken for success either.
    ws = await createWorkspace(ctx, "block-403");
    await write(ws, "Data.bin", freshContent());
    proxy = await startFaultProxy(ctx, (r) =>
      isBlockPut(r) ? { status: 403 } : "pass",
    );
    const before = await headChangelistNumber(ctx);

    const outcome = await submitThroughProxy([add("Data.bin")]);

    expect(outcome.error).not.toBe(0);
    expect(outcome.step).toContain("HTTP 403");
    expect(await headChangelistNumber(ctx)).toBe(before);
    expect(proxy.requests.filter(isBlockPut).length).toBe(1);
  });

  it("fails the submit when only one block of several cannot be uploaded", async () => {
    // Large enough to split into several blocks, with a single one refused.
    // One missing block corrupts the file just as surely as all of them, and
    // it is the case a "did anything fail" shortcut is most likely to miss.
    ws = await createWorkspace(ctx, "one-of-many");
    await write(ws, "Large.bin", freshContent(20 * 1024 * 1024));
    let refused: string | undefined;
    proxy = await startFaultProxy(ctx, (r) => {
      if (!isBlockPut(r)) return "pass";
      refused ??= r.path;
      return r.path === refused ? { status: 403 } : "pass";
    });
    const before = await headChangelistNumber(ctx);

    const outcome = await submitThroughProxy([add("Large.bin")]);

    const blockPaths = new Set(
      proxy.requests.filter(isBlockPut).map((r) => r.path),
    );
    expect(
      blockPaths.size,
      "the file should span several blocks",
    ).toBeGreaterThan(1);
    expect(outcome.error).not.toBe(0);
    expect(await headChangelistNumber(ctx)).toBe(before);
  });

  it("survives the handle being freed the moment a failed submit completes, repeatedly", async () => {
    // A failed submit reports its outcome while other blocks are still in
    // flight and the storage APIs are still being torn down. The caller frees
    // the handle as soon as it sees "completed", so if that flag goes up
    // before the worker is done with the handle, the process dies in native
    // code (it did, intermittently: exit 0xC0000409). There is nothing to
    // assert on a crash except that this test, and the ones after it, ran.
    ws = await createWorkspace(ctx, "free-on-complete");
    let refused: string | undefined;
    proxy = await startFaultProxy(ctx, (r) => {
      if (!isBlockPut(r)) return "pass";
      refused ??= r.path;
      return r.path === refused ? { status: 403 } : "pass";
    });
    const before = await headChangelistNumber(ctx);

    for (let round = 0; round < 6; round++) {
      refused = undefined;
      await write(ws, "Large.bin", freshContent(18 * 1024 * 1024));
      const outcome = await submitThroughProxy([add("Large.bin")]);
      expect(outcome.error, `round ${round}`).not.toBe(0);
    }

    expect(await headChangelistNumber(ctx)).toBe(before);
  }, 240_000);

  it("recovers when a block upload fails twice and then goes through", async () => {
    // A blip must not fail the submit, and the retried upload must carry the
    // whole block: the bytes read back are compared, not just the outcome.
    ws = await createWorkspace(ctx, "transient");
    const content = freshContent();
    await write(ws, "Data.bin", content);
    proxy = await startFaultProxy(ctx, (r) => {
      if (!isBlockPut(r)) return "pass";
      if (r.attempt === 1) return "reset";
      if (r.attempt === 2) return { status: 503 };
      return "pass";
    });

    const outcome = await submitThroughProxy([add("Data.bin")]);

    expect(outcome.error, outcome.step).toBe(0);
    const committed = await readCommitted(
      ctx,
      outcome.changelistNumber!,
      "Data.bin",
    );
    expect(committed.equals(content)).toBe(true);
  });

  it("fails the submit when the version index cannot be uploaded", async () => {
    // The blocks are all there; the index naming them is not. Without the
    // index the changelist cannot be read at all.
    ws = await createWorkspace(ctx, "index-fails");
    await write(ws, "Data.bin", freshContent());
    proxy = await startFaultProxy(ctx, (r) =>
      isVersionIndexPut(r) ? "reset" : "pass",
    );
    const before = await headChangelistNumber(ctx);

    const outcome = await submitThroughProxy([add("Data.bin")]);

    expect(outcome.error).not.toBe(0);
    expect(outcome.step).toContain("Upload failed");
    expect(outcome.step).toContain("/versions/");
    expect(await headChangelistNumber(ctx)).toBe(before);
  });

  it("recovers when the version index upload fails once and then goes through", async () => {
    ws = await createWorkspace(ctx, "index-transient");
    const content = freshContent();
    await write(ws, "Data.bin", content);
    proxy = await startFaultProxy(ctx, (r) =>
      isVersionIndexPut(r) && r.attempt === 1 ? { status: 502 } : "pass",
    );

    const outcome = await submitThroughProxy([add("Data.bin")]);

    expect(outcome.error, outcome.step).toBe(0);
    const committed = await readCommitted(
      ctx,
      outcome.changelistNumber!,
      "Data.bin",
    );
    expect(committed.equals(content)).toBe(true);
  });

  it("leaves an honest retry working after a failed submit", async () => {
    // The failed attempt must leave nothing behind that makes the next one
    // skip its uploads. Same workspace, same bytes, proxy now healthy.
    ws = await createWorkspace(ctx, "retry-after-failure");
    const content = freshContent();
    await write(ws, "Data.bin", content);
    proxy = await startFaultProxy(ctx, (r) =>
      isBlockPut(r) ? { status: 403 } : "pass",
    );
    const failed = await submitThroughProxy([add("Data.bin")]);
    expect(failed.error).not.toBe(0);

    const retried = await nativeSubmit(ctx, ws, [add("Data.bin")]);

    expect(retried.error, retried.step).toBe(0);
    const committed = await readCommitted(
      ctx,
      retried.changelistNumber!,
      "Data.bin",
    );
    expect(committed.equals(content)).toBe(true);
  });
});

/**
 * Block PUTs go through a pool of upload threads (wrapper/src/util/
 * upload-queue.h), so the Longtail workers keep building blocks while earlier
 * ones are on the wire. That moves the upload off the thread that knows the
 * block is done, so these tests pin down what must not change: every block
 * upload has finished before the version index is written and before the
 * submit returns, a failure anywhere in the queue still fails the submit, and
 * the queue's limits (threads, bytes in flight) hold.
 *
 * The gateway and S3 adapters each have their own copy of the hand-off to the
 * queue, so the suite runs once per adapter: through the core server's gateway
 * always, and straight to the S3 store (as an R2-direct client does) whenever
 * the server is using one, which is the `s3` leg of CI.
 */
interface Transport {
  name: string;
  available: boolean;
  proxyOptions: { s3?: S3Settings };
  /** Submit options that send the addon's storage traffic through `proxy`. */
  through(proxy: FaultProxy): Partial<SubmitAsyncOptions>;
}

const TRANSPORTS: Transport[] = [
  {
    name: "gateway",
    available: true,
    proxyOptions: {},
    through: (proxy) => ({ gatewayUrl: proxy.gatewayUrl }),
  },
  {
    name: "s3",
    available: s3Settings !== null,
    proxyOptions: s3Settings ? { s3: s3Settings } : {},
    through: (proxy) => directS3Options(s3Settings!, proxy.gatewayUrl),
  },
];

for (const transport of TRANSPORTS)
  describe.skipIf(!enabled || !transport.available)(
    `native submit: parallel block uploads (${transport.name} adapter)`,
    () => {
      let ctx: IntegrationContext;
      let ws: LocalWorkspace | undefined;
      let proxy: FaultProxy | undefined;
      const savedEnv: Record<string, string | undefined> = {};

      beforeAll(async () => {
        ctx = await createContext(`native-upload-queue-${transport.name}`);
      });

      const startProxy = (decide: (request: FaultRequest) => FaultAction) =>
        startFaultProxy(ctx, decide, transport.proxyOptions);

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

      /** Sets an addon tuning variable for one test; afterEach restores it. */
      const setEnv = (name: string, value: string) => {
        if (!(name in savedEnv)) savedEnv[name] = process.env[name];
        process.env[name] = value;
      };

      const submitThroughProxy = (modifications: Modification[]) =>
        nativeSubmit(
          ctx,
          ws!,
          modifications,
          "upload queue test",
          transport.through(proxy!),
        );

      /** Every block PUT was answered before the version index PUT arrived. */
      const expectBlocksDoneBeforeIndex = (requests: FaultRequest[]) => {
        const index = requests.find(isVersionIndexPut);
        expect(
          index,
          "the version index should have been uploaded",
        ).toBeDefined();
        for (const block of requests.filter(isBlockPut)) {
          expect(
            block.answeredAt,
            `block ${block.path} was still in flight when the index was sent`,
          ).toBeDefined();
          expect(block.answeredAt!).toBeLessThanOrEqual(index!.arrivedAt);
        }
      };

      // ~40 MB of random data: five or more 8 MB blocks, none already stored.
      const MANY_BLOCKS = 40 * 1024 * 1024;

      it("sends block uploads in parallel and commits every block", async () => {
        ws = await createWorkspace(ctx, "parallel");
        const content = freshContent(MANY_BLOCKS);
        await write(ws, "Large.bin", content);
        // A slow link, so uploads that are sent in parallel overlap at the proxy.
        proxy = await startProxy((r) =>
          isBlockPut(r) ? { delayMs: 400 } : "pass",
        );

        const outcome = await submitThroughProxy([add("Large.bin")]);

        expect(outcome.error, outcome.step).toBe(0);
        expect(
          new Set(proxy.requests.filter(isBlockPut).map((r) => r.path)).size,
          "the file should span several blocks",
        ).toBeGreaterThan(2);
        expect(proxy.peakBlockPutsInFlight).toBeGreaterThan(1);
        expectBlocksDoneBeforeIndex(proxy.requests);
        const committed = await readCommitted(
          ctx,
          outcome.changelistNumber!,
          "Large.bin",
        );
        expect(committed.equals(content)).toBe(true);
      }, 120_000);

      it("sends one upload at a time with a single upload thread, and still commits", async () => {
        setEnv("CHECKPOINT_UPLOAD_THREADS", "1");
        ws = await createWorkspace(ctx, "one-thread");
        const content = freshContent(MANY_BLOCKS);
        await write(ws, "Large.bin", content);
        proxy = await startProxy((r) =>
          isBlockPut(r) ? { delayMs: 150 } : "pass",
        );

        const outcome = await submitThroughProxy([add("Large.bin")]);

        expect(outcome.error, outcome.step).toBe(0);
        expect(proxy.peakBlockPutsInFlight).toBe(1);
        expectBlocksDoneBeforeIndex(proxy.requests);
        const committed = await readCommitted(
          ctx,
          outcome.changelistNumber!,
          "Large.bin",
        );
        expect(committed.equals(content)).toBe(true);
      }, 120_000);

      it("holds block building back when the bytes in flight reach the ceiling, and still commits", async () => {
        // An 8 MiB ceiling with 8 MB blocks of incompressible data: a second full
        // block never fits beside one already queued, so however many threads
        // there are, at most one full block is out at a time (plus, at most, the
        // small trailing block, which can fit beside one). A queue that counted
        // requests instead of bytes lets many through: the addon before the queue
        // had five in flight here.
        setEnv("CHECKPOINT_UPLOAD_THREADS", "16");
        setEnv("CHECKPOINT_UPLOAD_MAX_MIB", "8");
        ws = await createWorkspace(ctx, "byte-ceiling");
        const content = freshContent(MANY_BLOCKS);
        await write(ws, "Large.bin", content);
        proxy = await startProxy((r) =>
          isBlockPut(r) ? { delayMs: 150 } : "pass",
        );

        const outcome = await submitThroughProxy([add("Large.bin")]);

        expect(outcome.error, outcome.step).toBe(0);
        expect(proxy.peakBlockPutsInFlight).toBeLessThanOrEqual(2);
        const committed = await readCommitted(
          ctx,
          outcome.changelistNumber!,
          "Large.bin",
        );
        expect(committed.equals(content)).toBe(true);
      }, 120_000);

      it("fails the submit when a block in the middle of the queue fails", async () => {
        // Blocks before and after it go through; the third one seen never does.
        // The failure is recorded on an upload thread, long after the worker that
        // built the block moved on, and must still reach the submit's check.
        ws = await createWorkspace(ctx, "middle-fails");
        await write(ws, "Large.bin", freshContent(MANY_BLOCKS));
        let seen = 0;
        let refused: string | undefined;
        proxy = await startProxy((r) => {
          if (!isBlockPut(r)) return "pass";
          if (r.attempt === 1 && ++seen === 3) refused = r.path;
          return r.path === refused ? { status: 403 } : { delayMs: 200 };
        });
        const before = await headChangelistNumber(ctx);

        const outcome = await submitThroughProxy([add("Large.bin")]);

        expect(
          refused,
          "a third block should have been uploaded",
        ).toBeDefined();
        expect(outcome.error).not.toBe(0);
        expect(outcome.step).toContain("Upload failed");
        expect(proxy.requests.some(isVersionIndexPut)).toBe(false);
        expect(await headChangelistNumber(ctx)).toBe(before);
      }, 120_000);

      it("leaves no upload running after the submit returns", async () => {
        // The queued uploads hold a pointer to the storage adapter, which the
        // submit disposes before it reports back. Every one must be finished by
        // then: one still running would touch freed memory.
        ws = await createWorkspace(ctx, "drained");
        await write(ws, "Large.bin", freshContent(MANY_BLOCKS));
        let refused: string | undefined;
        proxy = await startProxy((r) => {
          if (!isBlockPut(r)) return "pass";
          refused ??= r.path;
          return r.path === refused ? { status: 403 } : { delayMs: 500 };
        });

        const outcome = await submitThroughProxy([add("Large.bin")]);
        const returnedAt = Date.now();

        expect(outcome.error).not.toBe(0);
        for (const block of proxy.requests.filter(isBlockPut)) {
          expect(
            block.answeredAt,
            `block ${block.path} was still being uploaded when the submit returned`,
          ).toBeDefined();
          expect(block.answeredAt!).toBeLessThanOrEqual(returnedAt);
        }
        // And nothing arrives later from an upload nobody waited for.
        const seenAtReturn = proxy.requests.length;
        await new Promise((resolve) => setTimeout(resolve, 1500));
        expect(proxy.requests.length).toBe(seenAtReturn);
      }, 120_000);
    },
  );

/**
 * The S3 adapter as an R2-direct client uses it: the addon writes blocks and
 * the version index straight into the store, and only the /submit POST goes to
 * the server, which then has to find them there. Runs only when the server is
 * using an S3 store (the `s3` leg of CI), since that store is the target.
 */
describe.skipIf(!enabled || s3Settings === null)(
  "native submit: direct S3 uploads that fail",
  () => {
    let ctx: IntegrationContext;
    let ws: LocalWorkspace | undefined;
    let proxy: FaultProxy | undefined;

    beforeAll(async () => {
      ctx = await createContext("native-s3-direct");
    });

    afterEach(async () => {
      await proxy?.close();
      proxy = undefined;
      await ws?.cleanup();
      ws = undefined;
    });

    afterAll(async () => {
      await proxy?.close();
      await ws?.cleanup();
    });

    const startProxy = (decide: (request: FaultRequest) => FaultAction) =>
      startFaultProxy(ctx, decide, { s3: s3Settings! });

    const submitThroughProxy = (modifications: Modification[]) =>
      nativeSubmit(
        ctx,
        ws!,
        modifications,
        "direct S3 test",
        directS3Options(s3Settings!, proxy!.gatewayUrl),
      );

    it("commits through the S3 adapter, and the server finds what it wrote", async () => {
      // The control, with no proxy at all. The server checks the version index
      // and every block in its own store before it records the changelist, so
      // this also proves the adapter writes the keys the server reads.
      ws = await createWorkspace(ctx, "control");
      const content = freshContent(12 * 1024 * 1024);
      await write(ws, "Control.bin", content);

      const outcome = await nativeSubmit(
        ctx,
        ws,
        [add("Control.bin")],
        "direct S3 control",
        directS3Options(s3Settings!),
      );

      expect(outcome.error, outcome.step).toBe(0);
      const committed = await readCommitted(
        ctx,
        outcome.changelistNumber!,
        "Control.bin",
      );
      expect(committed.equals(content)).toBe(true);
    }, 120_000);

    it("recovers when a block upload fails twice and then goes through", async () => {
      ws = await createWorkspace(ctx, "transient");
      const content = freshContent();
      await write(ws, "Data.bin", content);
      proxy = await startProxy((r) => {
        if (!isBlockPut(r)) return "pass";
        if (r.attempt === 1) return "reset";
        if (r.attempt === 2) return { status: 503 };
        return "pass";
      });

      const outcome = await submitThroughProxy([add("Data.bin")]);

      expect(outcome.error, outcome.step).toBe(0);
      const committed = await readCommitted(
        ctx,
        outcome.changelistNumber!,
        "Data.bin",
      );
      expect(committed.equals(content)).toBe(true);
    }, 120_000);

    it("fails the submit when a block upload keeps getting a server error", async () => {
      ws = await createWorkspace(ctx, "block-500");
      await write(ws, "Data.bin", freshContent());
      proxy = await startProxy((r) =>
        isBlockPut(r) ? { status: 500 } : "pass",
      );
      const before = await headChangelistNumber(ctx);

      const outcome = await submitThroughProxy([add("Data.bin")]);

      expect(outcome.error).not.toBe(0);
      expect(outcome.step).toContain("Upload failed");
      expect(proxy.requests.some(isVersionIndexPut)).toBe(false);
      expect(await headChangelistNumber(ctx)).toBe(before);
    }, 120_000);

    it("fails the submit when the version index cannot be uploaded", async () => {
      // Written after the queue is detached, so this is the adapter's
      // synchronous path.
      ws = await createWorkspace(ctx, "index-fails");
      await write(ws, "Data.bin", freshContent());
      proxy = await startProxy((r) =>
        isVersionIndexPut(r) ? "reset" : "pass",
      );
      const before = await headChangelistNumber(ctx);

      const outcome = await submitThroughProxy([add("Data.bin")]);

      expect(outcome.error).not.toBe(0);
      expect(outcome.step).toContain("Upload failed");
      expect(outcome.step).toContain("/versions/");
      expect(await headChangelistNumber(ctx)).toBe(before);
    }, 120_000);

    // R2 refuses to overwrite an object a bucket lock protects. Blocks and
    // version indexes are named after their content, so that refusal means
    // the upload is already done. These stand in for the lock: the proxy lets
    // the write through, so the object is really stored, then answers the way
    // R2 does.
    const lockedBody = (code = "ObjectLockedByBucketPolicy") =>
      `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code><Message>refused</Message></Error>`;
    const locked = (code?: string): FaultAction => ({
      status: 409,
      body: lockedBody(code),
      afterForwarding: true,
    });

    async function expectCommitted(
      outcome: Awaited<ReturnType<typeof submitThroughProxy>>,
      content: Buffer,
      file = "Data.bin",
    ) {
      expect(outcome.error, outcome.step).toBe(0);
      const committed = await readCommitted(
        ctx,
        outcome.changelistNumber!,
        file,
      );
      expect(committed.equals(content)).toBe(true);
    }

    it("treats a block a bucket lock already holds as uploaded", async () => {
      ws = await createWorkspace(ctx, "block-locked");
      const content = freshContent();
      await write(ws, "Data.bin", content);
      proxy = await startProxy((r) => (isBlockPut(r) ? locked() : "pass"));

      const outcome = await submitThroughProxy([add("Data.bin")]);

      await expectCommitted(outcome, content);
      // Not retried: the answer is final.
      const puts = proxy.requests.filter(isBlockPut);
      expect(new Set(puts.map((r) => r.path)).size).toBe(puts.length);
    }, 120_000);

    it("treats every block of a large file being locked as uploaded", async () => {
      ws = await createWorkspace(ctx, "all-blocks-locked");
      const content = freshContent(20 * 1024 * 1024);
      await write(ws, "Large.bin", content);
      proxy = await startProxy((r) => (isBlockPut(r) ? locked() : "pass"));

      const outcome = await submitThroughProxy([add("Large.bin")]);

      expect(
        new Set(proxy.requests.filter(isBlockPut).map((r) => r.path)).size,
        "the file should span several blocks",
      ).toBeGreaterThan(1);
      await expectCommitted(outcome, content, "Large.bin");
    }, 120_000);

    it("treats a version index a bucket lock already holds as uploaded", async () => {
      ws = await createWorkspace(ctx, "index-locked");
      const content = freshContent();
      await write(ws, "Data.bin", content);
      proxy = await startProxy((r) =>
        isVersionIndexPut(r) ? locked() : "pass",
      );

      await expectCommitted(await submitThroughProxy([add("Data.bin")]), content);
    }, 120_000);

    it("accepts the lock's answer to a retry whose first attempt was stored", async () => {
      // The first PUT lands but its answer is a server error; the retry then
      // finds the object locked. That is the upload succeeding, not failing.
      ws = await createWorkspace(ctx, "retry-finds-locked");
      const content = freshContent();
      await write(ws, "Data.bin", content);
      proxy = await startProxy((r) => {
        if (!isBlockPut(r)) return "pass";
        return r.attempt === 1
          ? { status: 503, afterForwarding: true }
          : locked();
      });

      const outcome = await submitThroughProxy([add("Data.bin")]);

      await expectCommitted(outcome, content);
      expect(proxy.requests.filter(isBlockPut).length).toBeGreaterThan(1);
    }, 120_000);

    it("fails on any other 409 without retrying", async () => {
      ws = await createWorkspace(ctx, "other-conflict");
      await write(ws, "Data.bin", freshContent());
      proxy = await startProxy((r) =>
        isBlockPut(r)
          ? { status: 409, body: lockedBody("OperationAborted") }
          : "pass",
      );
      const before = await headChangelistNumber(ctx);

      const outcome = await submitThroughProxy([add("Data.bin")]);

      expect(outcome.error).not.toBe(0);
      expect(outcome.step).toContain("HTTP 409");
      expect(proxy.requests.filter(isBlockPut).length).toBe(1);
      expect(proxy.requests.some(isVersionIndexPut)).toBe(false);
      expect(await headChangelistNumber(ctx)).toBe(before);
    }, 120_000);

    it("fails on a bare 409 with no error body", async () => {
      ws = await createWorkspace(ctx, "bare-conflict");
      await write(ws, "Data.bin", freshContent());
      proxy = await startProxy((r) =>
        isBlockPut(r) ? { status: 409, body: "" } : "pass",
      );
      const before = await headChangelistNumber(ctx);

      const outcome = await submitThroughProxy([add("Data.bin")]);

      expect(outcome.error).not.toBe(0);
      expect(await headChangelistNumber(ctx)).toBe(before);
    }, 120_000);

    it("still refuses the changelist when a store claims a lock on a block it does not have", async () => {
      // The addon takes the lock's word, so the server's own check that every
      // block is in storage is what keeps a lying or misconfigured store from
      // producing a changelist with nothing behind it.
      ws = await createWorkspace(ctx, "locked-but-missing");
      await write(ws, "Data.bin", freshContent());
      proxy = await startProxy((r) =>
        isBlockPut(r) ? { status: 409, body: lockedBody() } : "pass",
      );
      const before = await headChangelistNumber(ctx);

      const outcome = await submitThroughProxy([add("Data.bin")]);

      expect(outcome.error).not.toBe(0);
      expect(outcome.step).toContain("not in storage");
      expect(await headChangelistNumber(ctx)).toBe(before);
    }, 120_000);

    it("leaves an honest retry working after a failed submit", async () => {
      ws = await createWorkspace(ctx, "retry-after-failure");
      const content = freshContent();
      await write(ws, "Data.bin", content);
      proxy = await startProxy((r) =>
        isBlockPut(r) ? { status: 403 } : "pass",
      );
      const failed = await submitThroughProxy([add("Data.bin")]);
      expect(failed.error).not.toBe(0);

      const retried = await nativeSubmit(
        ctx,
        ws,
        [add("Data.bin")],
        "direct S3 retry",
        directS3Options(s3Settings!),
      );

      expect(retried.error, retried.step).toBe(0);
      const committed = await readCommitted(
        ctx,
        retried.changelistNumber!,
        "Data.bin",
      );
      expect(committed.equals(content)).toBe(true);
    }, 120_000);
  },
);

describe.skipIf(!enabled)(
  "submit endpoint: uploads the client only claims to have made",
  () => {
    let ctx: IntegrationContext;
    let ws: LocalWorkspace | undefined;
    let proxy: FaultProxy | undefined;

    beforeAll(async () => {
      ctx = await createContext("submit-unverified");
    });

    afterEach(async () => {
      await proxy?.close();
      proxy = undefined;
      await ws?.cleanup();
      ws = undefined;
    });

    afterAll(async () => {
      await proxy?.close();
      await ws?.cleanup();
    });

    const submitThroughProxy = (modifications: Modification[]) =>
      nativeSubmit(ctx, ws!, modifications, "unverified upload test", {
        gatewayUrl: proxy!.gatewayUrl,
      });

    it("refuses a changelist whose block is not in storage", async () => {
      ws = await createWorkspace(ctx, "block-missing");
      await write(ws, "Data.bin", freshContent());
      proxy = await startFaultProxy(ctx, (r) =>
        isBlockPut(r) ? "swallow" : "pass",
      );
      const before = await headChangelistNumber(ctx);

      const outcome = await submitThroughProxy([add("Data.bin")]);

      expect(
        outcome.error,
        "the server must not create a changelist for a block it cannot find",
      ).not.toBe(0);
      expect(outcome.step).toContain("not in storage");
      expect(await headChangelistNumber(ctx)).toBe(before);
    });

    it("does not record a missing block in the store index", async () => {
      // The poisoning case. If the refused submit's block list had been merged
      // into the store index anyway, this honest resubmit of the same bytes
      // would find the block "already stored", upload nothing, and commit a
      // changelist that cannot be read.
      ws = await createWorkspace(ctx, "no-poison");
      const content = freshContent();
      await write(ws, "Data.bin", content);
      proxy = await startFaultProxy(ctx, (r) =>
        isBlockPut(r) ? "swallow" : "pass",
      );
      const refused = await submitThroughProxy([add("Data.bin")]);
      expect(refused.error).not.toBe(0);
      await proxy.close();

      proxy = await startFaultProxy(ctx, () => "pass");
      const honest = await submitThroughProxy([add("Data.bin")]);

      expect(honest.error, honest.step).toBe(0);
      expect(
        proxy.requests.some(isBlockPut),
        "the resubmit must upload the block the store never received",
      ).toBe(true);
      const committed = await readCommitted(
        ctx,
        honest.changelistNumber!,
        "Data.bin",
      );
      expect(committed.equals(content)).toBe(true);
    });

    it("refuses a changelist when one block of several is not in storage", async () => {
      ws = await createWorkspace(ctx, "one-block-missing");
      await write(ws, "Large.bin", freshContent(20 * 1024 * 1024));
      let dropped: string | undefined;
      proxy = await startFaultProxy(ctx, (r) => {
        if (!isBlockPut(r)) return "pass";
        dropped ??= r.path;
        return r.path === dropped ? "swallow" : "pass";
      });
      const before = await headChangelistNumber(ctx);

      const outcome = await submitThroughProxy([add("Large.bin")]);

      expect(outcome.error).not.toBe(0);
      expect(outcome.step).toContain("not in storage");
      expect(await headChangelistNumber(ctx)).toBe(before);
    });

    it("refuses a changelist whose version index is not in storage", async () => {
      ws = await createWorkspace(ctx, "index-missing");
      await write(ws, "Data.bin", freshContent());
      proxy = await startFaultProxy(ctx, (r) =>
        isVersionIndexPut(r) ? "swallow" : "pass",
      );
      const before = await headChangelistNumber(ctx);

      const outcome = await submitThroughProxy([add("Data.bin")]);

      expect(outcome.error).not.toBe(0);
      expect(outcome.step).toContain("not in storage");
      expect(await headChangelistNumber(ctx)).toBe(before);
    });
  },
);
