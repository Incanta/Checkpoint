/**
 * The server's records for damaged blocks (see core/server/src/storage/
 * block-reports.ts): who uploaded a segment's blocks, found newest first; the
 * quarantine list, cached for a minute; and a report for a block that is
 * missing or already quarantined. Checking a real block's bytes is covered by
 * the integration tests, which have real blocks.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { setConfig } from "../harness/config";
import { getStorageBackend, type StorageBackend } from "../../../core/server/src/storage/backend.js";
import {
  blockHashFromSummary,
  blockKey,
  checkReportedBlock,
  clearQuarantineCache,
  clearSoundBlocks,
  findUploader,
  isBlockHashText,
  quarantinedBlocks,
  writeUploadRecord,
} from "../../../core/server/src/storage/block-reports.js";

// The shared setup stubs the addon for the app's routers; this checks real
// block bytes, so it needs the real one.
vi.unmock("@checkpointvcs/longtail-addon");

vi.mock("../../../core/server/src/logging.js", () => ({
  Logger: { debug: vi.fn(), info: vi.fn(), log: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}));

const base = "/orgA/repoA";

describe("block reports", () => {
  let root: string;
  let backend: StorageBackend;

  beforeAll(async () => {
    root = await mkdtemp(path.join(tmpdir(), "chk-block-reports-"));
  });

  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  beforeEach(async () => {
    await rm(root, { recursive: true, force: true });
    setConfig("storage.mode", "local");
    setConfig("storage.local.path", root);
    backend = await getStorageBackend();
    clearQuarantineCache();
    clearSoundBlocks();
  });

  describe("names", () => {
    it("spells a summary's little-endian hash the way block files are named", () => {
      expect(blockHashFromSummary("efcdab8967452301")).toBe("0x0123456789abcdef");
      expect(blockHashFromSummary("0000000000000000")).toBe("0x0000000000000000");
    });

    it("accepts only 0x and 16 lowercase hex digits", () => {
      expect(isBlockHashText("0x0123456789abcdef")).toBe(true);
      for (const bad of ["0x0123456789ABCDEF", "0x123", "0x0123456789abcdef0", "../0x01", 7, null]) {
        expect(isBlockHashText(bad), String(bad)).toBe(false);
      }
    });

    it("finds a block where the block store keeps it", () => {
      expect(blockKey(base, "0x0123456789abcdef")).toBe(`${base}/chunks/0123/0x0123456789abcdef.lrb`);
    });
  });

  describe("upload records", () => {
    const record = (userId: string, blocks: string[]) => ({ userId, versionIndex: `${userId}.lvi`, blocks });

    it("finds the uploader of a block, newest record first", async () => {
      await writeUploadRecord(backend, base, `${base}/index/seg/20261201/aaa-1.lsi`, record("old", ["0x01"]));
      await writeUploadRecord(backend, base, `${base}/index/seg/20261215/bbb-2.lsi`, record("new", ["0x01"]));
      await writeUploadRecord(backend, base, `${base}/index/seg/20261210/ccc-3.lsi`, record("mid", ["0x02"]));

      expect((await findUploader(backend, base, "0x01"))?.userId).toBe("new");
      expect((await findUploader(backend, base, "0x02"))?.userId).toBe("mid");
      expect(await findUploader(backend, base, "0x03")).toBeNull();
    });

    it("keeps the first uploader of identical blocks", async () => {
      const key = `${base}/index/seg/20261215/same-1.lsi`;
      await writeUploadRecord(backend, base, key, record("first", ["0x01"]));
      await writeUploadRecord(backend, base, key, record("second", ["0x01"]));
      expect((await findUploader(backend, base, "0x01"))?.userId).toBe("first");
    });

    it("skips an unreadable record", async () => {
      await backend.put(`${base}/index/uploads/20261215/bad.lsi.json`, Buffer.from("{nope"), 5);
      await writeUploadRecord(backend, base, `${base}/index/seg/20261214/ok-1.lsi`, record("ok", ["0x01"]));
      expect((await findUploader(backend, base, "0x01"))?.userId).toBe("ok");
    });

    it("ignores a key that is not a segment", async () => {
      await writeUploadRecord(backend, base, `${base}/index/base/x.lsi`, record("nobody", ["0x01"]));
      expect(await backend.listKeys(`${base}/index/uploads`)).toEqual([]);
    });

    it("does not look into another repo's records", async () => {
      await writeUploadRecord(backend, "/orgA/repoA2", "/orgA/repoA2/index/seg/20261215/x-1.lsi", record("other", ["0x01"]));
      expect(await findUploader(backend, base, "0x01")).toBeNull();
    });
  });

  describe("quarantine", () => {
    const quarantine = (block: string) => {
      const body = Buffer.from(JSON.stringify({ block, problem: "p" }));
      return backend.put(`${base}/index/quarantine/${block}.json`, body, body.length);
    };

    it("lists quarantined blocks and ignores other names", async () => {
      await quarantine("0x0123456789abcdef");
      await backend.put(`${base}/index/quarantine/notes.txt`, Buffer.from("x"), 1);
      expect([...(await quarantinedBlocks(backend, base))]).toEqual(["0x0123456789abcdef"]);
    });

    it("reads the list again only after a minute, or when asked for fresh", async () => {
      expect((await quarantinedBlocks(backend, base)).size).toBe(0);
      await quarantine("0x0123456789abcdef");
      expect((await quarantinedBlocks(backend, base)).size).toBe(0);
      expect((await quarantinedBlocks(backend, base, { fresh: true })).size).toBe(1);
    });

    it("answers a report for a quarantined block from its record", async () => {
      await quarantine("0x0123456789abcdef");
      const outcome = await checkReportedBlock(backend, base, "0x0123456789abcdef", 0, "user");
      expect(outcome).toMatchObject({ status: "damaged", alreadyQuarantined: true });
    });

    it("answers a report for a block that is not stored as missing", async () => {
      expect(await checkReportedBlock(backend, base, "0x0123456789abcdef", 0, "user")).toEqual({ status: "missing" });
    });

    it("quarantines a stored block that is not a block at all, naming its uploader", async () => {
      const block = "0x0123456789abcdef";
      await backend.put(blockKey(base, block), Buffer.from("garbage"), 7);
      await writeUploadRecord(backend, base, `${base}/index/seg/20261215/s-1.lsi`, {
        userId: "uploader",
        versionIndex: "v.lvi",
        blocks: [block],
      });
      const outcome = await checkReportedBlock(backend, base, block, 0, "reporter");
      expect(outcome).toMatchObject({
        status: "damaged",
        alreadyQuarantined: false,
        record: { block, reportedBy: "reporter", uploadedBy: "uploader", versionIndex: "v.lvi" },
      });
      expect([...(await quarantinedBlocks(backend, base))]).toEqual([block]);
    });
  });
});
