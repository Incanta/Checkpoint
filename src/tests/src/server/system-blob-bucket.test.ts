/**
 * The core server's system blob routes (/system/blob, /system/version-exists)
 * take a signed system token that names one repo object path. In r2 mode each
 * repo lives in its own bucket, `checkpoint-{repoId}`. The bucket must follow
 * the signed path: a request header naming another repo's bucket must not
 * redirect a token minted for repo A into repo B's bucket.
 *
 * Runs the real router in-process with the storage backend factory replaced
 * by an in-memory store that records which bucket each call asked for.
 */
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

import express from "express";
import njwt from "njwt";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { routeBlocks } from "../../../core/server/src/routes/blocks.js";
import { storageSigningKey } from "../../../core/server/src/utils/signing-key.js";

vi.mock("../../../core/server/src/logging.js", () => ({
  Logger: {
    debug: vi.fn(),
    info: vi.fn(),
    log: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
  },
}));

const store = vi.hoisted(() => ({
  objects: new Map<string, Buffer>(),
  buckets: [] as (string | undefined)[],
}));

vi.mock("../../../core/server/src/storage/backend.js", () => ({
  getStorageBackend: async (opts?: { bucket?: string }) => {
    store.buckets.push(opts?.bucket);
    const key = (k: string) => `${opts?.bucket ?? ""}:${k}`;
    return {
      put: async (k: string, body: Buffer) => {
        store.objects.set(key(k), body);
      },
      getBuffer: async (k: string) => store.objects.get(key(k)) ?? null,
      head: async (k: string) => store.objects.get(key(k))?.length ?? null,
    };
  },
}));

const ORG = "orgA";
const REPO_A = "repoA";
const REPO_B = "repoB";
const HASH = "a".repeat(64);
const BLOCK = `/${ORG}/${REPO_A}/tree/${HASH}`;
const VERSION = `/${ORG}/${REPO_A}/versions/${HASH}.lvi`;

function systemToken(action: string, path: string): string {
  const jwt = njwt.create(
    { iss: "checkpoint-api", system: true, action, path },
    storageSigningKey(),
  );
  jwt.setExpiration(Date.now() + 60_000);
  return jwt.compact();
}

describe("system blob bucket", () => {
  let server: Server;
  let url: string;

  beforeAll(async () => {
    const app = express();
    app.use(routeBlocks());
    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => resolve());
    });
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(() => {
    store.objects.clear();
    store.buckets.length = 0;
  });

  const putBlob = (bucketHeader?: string) =>
    fetch(`${url}/system/blob`, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${systemToken("blob-put", BLOCK)}`,
        "x-checkpoint-path": BLOCK,
        "Content-Type": "application/octet-stream",
        ...(bucketHeader !== undefined
          ? { "x-checkpoint-bucket": bucketHeader }
          : {}),
      },
      body: Buffer.from("block-bytes"),
    });

  const getBlob = (bucketHeader?: string) =>
    fetch(`${url}/system/blob`, {
      headers: {
        Authorization: `Bearer ${systemToken("blob-get", BLOCK)}`,
        "x-checkpoint-path": BLOCK,
        ...(bucketHeader !== undefined
          ? { "x-checkpoint-bucket": bucketHeader }
          : {}),
      },
    });

  const versionExists = (bucketHeader?: string) =>
    fetch(`${url}/system/version-exists`, {
      headers: {
        Authorization: `Bearer ${systemToken("version-head", VERSION)}`,
        "x-checkpoint-path": VERSION,
        ...(bucketHeader !== undefined
          ? { "x-checkpoint-bucket": bucketHeader }
          : {}),
      },
    });

  it("a put naming another repo's bucket is refused and writes nothing", async () => {
    const res = await putBlob(`checkpoint-${REPO_B}`);
    expect(res.status).toBe(403);
    expect(store.objects.size).toBe(0);
    expect(store.buckets).toEqual([]);
  });

  it("a get naming another repo's bucket is refused", async () => {
    store.objects.set(`checkpoint-${REPO_B}:${BLOCK}`, Buffer.from("other"));
    const res = await getBlob(`checkpoint-${REPO_B}`);
    expect(res.status).toBe(403);
    expect(store.buckets).toEqual([]);
  });

  it("a version check naming another repo's bucket is refused", async () => {
    store.objects.set(`checkpoint-${REPO_B}:${VERSION}`, Buffer.from("v"));
    const res = await versionExists(`checkpoint-${REPO_B}`);
    expect(res.status).toBe(403);
    expect(store.buckets).toEqual([]);
  });

  it("an empty bucket header is refused rather than treated as absent", async () => {
    expect((await putBlob("")).status).toBe(403);
    expect(store.objects.size).toBe(0);
  });

  it("without a header the bucket comes from the token's repo", async () => {
    expect((await putBlob()).status).toBe(201);
    expect(store.buckets).toEqual([`checkpoint-${REPO_A}`]);

    const res = await getBlob();
    expect(res.status).toBe(200);
    expect(Buffer.from(await res.arrayBuffer()).toString()).toBe("block-bytes");

    expect(store.buckets).toEqual([
      `checkpoint-${REPO_A}`,
      `checkpoint-${REPO_A}`,
    ]);
  });

  it("control: the header the app sends (the token repo's own bucket) is accepted", async () => {
    expect((await putBlob(`checkpoint-${REPO_A}`)).status).toBe(201);
    const res = await getBlob(`checkpoint-${REPO_A}`);
    expect(res.status).toBe(200);

    store.objects.set(`checkpoint-${REPO_A}:${VERSION}`, Buffer.from("v"));
    const version = await versionExists(`checkpoint-${REPO_A}`);
    expect(version.status).toBe(200);
    expect(await version.json()).toEqual({ exists: true });
  });
});
