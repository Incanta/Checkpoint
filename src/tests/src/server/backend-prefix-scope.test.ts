/**
 * Prefix operations on the storage backend (deletePrefix, sizeUnder,
 * listKeys) act on a repo's "/{org}/{repo}" prefix. They must match whole path
 * segments only: deleting "/orgA/repoA" must not reach a sibling repo whose
 * name merely starts with "repoA", such as "/orgA/repoA2".
 *
 * The local backend runs against a temp directory. The S3 backend runs
 * against an in-memory object store behind S3Client.send that implements
 * ListObjectsV2 with plain string-prefix matching, as real S3 does.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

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
import {
  S3Client,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
} from "@aws-sdk/client-s3";

import { setConfig } from "../harness/config";
import {
  getStorageBackend,
  type StorageBackend,
} from "../../../core/server/src/storage/backend.js";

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

/** A tiny S3: keys to bytes, with ListObjectsV2 doing raw prefix matching. */
function installFakeS3(): Map<string, Buffer> {
  const objects = new Map<string, Buffer>();
  const notFound = () =>
    Object.assign(new Error("NoSuchKey"), {
      name: "NoSuchKey",
      $metadata: { httpStatusCode: 404 },
    });
  vi.spyOn(S3Client.prototype, "send").mockImplementation((async (
    command: unknown,
  ) => {
    if (command instanceof PutObjectCommand) {
      const body = command.input.Body;
      objects.set(
        command.input.Key!,
        Buffer.isBuffer(body) ? body : Buffer.from(String(body)),
      );
      return {};
    }
    if (command instanceof HeadObjectCommand) {
      const obj = objects.get(command.input.Key!);
      if (!obj) throw notFound();
      return { ContentLength: obj.length };
    }
    if (command instanceof GetObjectCommand) {
      const obj = objects.get(command.input.Key!);
      if (!obj) throw notFound();
      return { Body: { transformToByteArray: async () => new Uint8Array(obj) } };
    }
    if (command instanceof DeleteObjectCommand) {
      objects.delete(command.input.Key!);
      return {};
    }
    if (command instanceof ListObjectsV2Command) {
      const prefix = command.input.Prefix ?? "";
      const Contents = [...objects.entries()]
        .filter(([key]) => key.startsWith(prefix))
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([Key, value]) => ({ Key, Size: value.length }));
      return { Contents, IsTruncated: false };
    }
    throw new Error(`fake S3 does not handle ${String(command)}`);
  }) as never);
  return objects;
}

const cases: { mode: "local" | "s3" }[] = [{ mode: "local" }, { mode: "s3" }];

describe.each(cases)("storage backend prefix scope ($mode)", ({ mode }) => {
  let root: string;
  let backend: StorageBackend;

  beforeAll(async () => {
    root = await mkdtemp(path.join(tmpdir(), "chk-prefix-scope-"));
  });

  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  beforeEach(async () => {
    await rm(root, { recursive: true, force: true });
    setConfig("storage.mode", mode);
    if (mode === "local") {
      setConfig("storage.local.path", root);
    } else {
      installFakeS3();
      setConfig("storage.s3.endpoint", "http://fake-s3.invalid");
      setConfig("storage.s3.region", "us-east-1");
      setConfig("storage.s3.force-path-style", true);
      setConfig("storage.s3.access-key-id", "test");
      setConfig("storage.s3.secret-access-key", "test");
      setConfig("storage.s3.bucket", "checkpoint-test");
    }
    backend = await getStorageBackend();

    await backend.put("/orgA/repoA/a.lsb", Buffer.from("aaaa"), 4);
    await backend.put("/orgA/repoA/sub/b.lsb", Buffer.from("bb"), 2);
    // Siblings whose names extend "repoA": a repo and a stray object.
    await backend.put("/orgA/repoA2/c.lsb", Buffer.from("cccccc"), 6);
    await backend.put("/orgA/repoAx", Buffer.from("x"), 1);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("deletePrefix leaves a sibling whose name extends the prefix", async () => {
    await backend.deletePrefix("/orgA/repoA");

    expect(await backend.head("/orgA/repoA/a.lsb")).toBeNull();
    expect(await backend.head("/orgA/repoA/sub/b.lsb")).toBeNull();
    expect(await backend.head("/orgA/repoA2/c.lsb")).toBe(6);
    expect(await backend.head("/orgA/repoAx")).toBe(1);
  });

  it("sizeUnder counts only the prefix's own objects", async () => {
    expect(await backend.sizeUnder("/orgA/repoA")).toBe(6);
    expect(await backend.sizeUnder("/orgA/repoA2")).toBe(6);
  });

  it("listKeys returns only the prefix's own objects", async () => {
    expect((await backend.listKeys("/orgA/repoA")).sort()).toEqual([
      "a.lsb",
      "sub/b.lsb",
    ]);
  });
});
