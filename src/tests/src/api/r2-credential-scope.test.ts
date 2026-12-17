/**
 * In R2 mode clients talk to the repo's bucket directly, so their credentials
 * decide what they can touch. They are scoped to the repo's content prefixes
 * (blocks and versions), never the whole bucket: the server's dedup index,
 * state-tree blocks, and leases stay out of a client's reach.
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { createTestDb, type TestDb } from "../harness/db";
import { makeOrg, makeRepo, makeUser, type TestUser } from "../harness/fixtures";
import { makeAppCaller } from "../harness/caller";
import * as r2Service from "~/server/r2-service";
import {
  clientR2Prefixes,
  lockedR2Prefixes,
  r2LockConfiguration,
} from "~/server/r2-scope";
import { buildAddonStorageOptions } from "~/server/storage-options";

describe("clientR2Prefixes", () => {
  it("covers only the repo's blocks and versions", () => {
    expect(clientR2Prefixes({ id: "repo1", orgId: "org1" })).toEqual([
      "org1/repo1/chunks/",
      "org1/repo1/versions/",
    ]);
  });

  it("never covers the server's objects or another repo's", () => {
    const prefixes = clientR2Prefixes({ id: "repo1", orgId: "org1" });
    const covered = (key: string) => prefixes.some((p) => key.startsWith(p));
    expect(covered("org1/repo1/chunks/00ab/0x00ab.lrb")).toBe(true);
    expect(covered("org1/repo1/versions/abc.lvi")).toBe(true);
    for (const key of [
      "org1/repo1/index/base.json",
      "org1/repo1/index/seg/20261217/x.lsi",
      "org1/repo1/index/compact.lease",
      "org1/repo1/tree/" + "a".repeat(64),
      "org1/repo1/store.lsi",
      "org1/repo10/chunks/00ab/0x00ab.lrb",
      "org1/repo1/chunksx/a",
      "org1/repo1/versionsx/a",
    ]) {
      expect(covered(key)).toBe(false);
    }
  });
});

describe("bucket lock rules", () => {
  it("lock exactly the prefixes clients can write", () => {
    const repo = { id: "repo1", orgId: "org1" };
    expect(lockedR2Prefixes(repo)).toEqual(clientR2Prefixes(repo));
  });

  it("are one indefinite rule per prefix, with distinct ids", () => {
    const config = r2LockConfiguration(
      lockedR2Prefixes({ id: "repo1", orgId: "org1" }),
    );
    expect(config).toEqual({
      rules: [
        {
          id: "checkpoint-chunks",
          enabled: true,
          prefix: "org1/repo1/chunks/",
          condition: { type: "Indefinite" },
        },
        {
          id: "checkpoint-versions",
          enabled: true,
          prefix: "org1/repo1/versions/",
          condition: { type: "Indefinite" },
        },
      ],
    });
  });

  it("are empty when lifted", () => {
    expect(r2LockConfiguration([])).toEqual({ rules: [] });
  });
});

describe("R2 credentials handed out", () => {
  let testDb: TestDb;
  let db: TestDb["client"];
  let owner: TestUser;
  let orgId: string;

  beforeAll(async () => {
    testDb = await createTestDb();
    db = testDb.client;
    globalThis.__checkpointTestDb = db;
  }, 120_000);

  afterAll(async () => {
    await testDb.teardown();
    delete globalThis.__checkpointTestDb;
    vi.mocked(r2Service.isR2Enabled).mockReturnValue(false);
  });

  beforeEach(async () => {
    await testDb.reset();
    vi.mocked(r2Service.isR2Enabled).mockReturnValue(true);
    vi.mocked(r2Service.createR2TempCredentials).mockClear();
    owner = await makeUser(db);
    orgId = (await makeOrg(db, { ownerId: owner.id, ownerRole: "ADMIN" })).id;
  });

  async function r2Repo() {
    const repo = await makeRepo(db, orgId, owner.id);
    return db.repo.update({
      where: { id: repo.id },
      data: { r2BucketName: `checkpoint-${repo.id}` },
    });
  }

  for (const write of [false, true]) {
    it(`storage.getToken scopes ${write ? "write" : "read"} credentials to the repo's content prefixes`, async () => {
      const repo = await r2Repo();
      const caller = await makeAppCaller({ asUser: owner });
      const token = await caller.storage.getToken({
        repoId: repo.id,
        write,
        clientProtocol: 3,
      });
      expect(token.kind).toBe("r2");
      expect(r2Service.createR2TempCredentials).toHaveBeenCalledWith(
        `checkpoint-${repo.id}`,
        write ? "object-read-write" : "object-read-only",
        expect.any(Number),
        [`${orgId}/${repo.id}/chunks/`, `${orgId}/${repo.id}/versions/`],
      );
    });
  }

  it("the app's own addon reads and writes use the same scope", async () => {
    const repo = await r2Repo();
    for (const write of [false, true]) {
      await buildAddonStorageOptions(owner.id, repo, write);
    }
    const calls = vi.mocked(r2Service.createR2TempCredentials).mock.calls;
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call[3]).toEqual(clientR2Prefixes(repo));
    }
  });
});
