// Tests for the deleted-repo review queue: deleting a repo keeps its stored
// content, an instance admin can restore it until the content is purged, and
// purging is a manual admin step allowed only after the retention period.

import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  beforeEach,
  vi,
} from "vitest";
import { createTestDb, type TestDb } from "../harness/db";
import { makeUser, makeOrg, makeRepo } from "../harness/fixtures";
import { makeAppCaller } from "../harness/caller";
import { setConfig } from "../harness/config";
import * as storageService from "~/server/storage-service";
import * as r2Service from "~/server/r2-service";

const DAY_MS = 24 * 60 * 60 * 1000;

describe("deleted repo retention", () => {
  let testDb: TestDb;

  beforeAll(async () => {
    testDb = await createTestDb();
    globalThis.__checkpointTestDb = testDb.client;
  }, 120_000);

  afterAll(async () => {
    await testDb.teardown();
    delete globalThis.__checkpointTestDb;
  });

  beforeEach(async () => {
    await testDb.reset();
  });

  /**
   * An org with one repo, deleted through the normal deleteRepo route, then
   * backdated so its deletion is `daysAgo` days old.
   */
  async function deletedRepo(
    opts: { daysAgo?: number; name?: string; r2Bucket?: string } = {},
  ) {
    const instanceAdmin = await makeUser(testDb.client, {
      checkpointAdmin: true,
    });
    const owner = await makeUser(testDb.client);
    const org = await makeOrg(testDb.client, {
      ownerId: owner.id,
      ownerRole: "ADMIN",
    });
    const repo = await makeRepo(testDb.client, org.id, owner.id, {
      name: opts.name ?? "ledger",
    });
    if (opts.r2Bucket) {
      await testDb.client.repo.update({
        where: { id: repo.id },
        data: { r2BucketName: opts.r2Bucket },
      });
    }

    const ownerCaller = await makeAppCaller({ asUser: owner });
    await ownerCaller.repo.deleteRepo({ id: repo.id });
    await testDb.client.repo.update({
      where: { id: repo.id },
      data: { deletedAt: new Date(Date.now() - (opts.daysAgo ?? 0) * DAY_MS) },
    });

    const admin = await makeAppCaller({ asUser: instanceAdmin });
    return { org, repo, owner, instanceAdmin, admin, ownerCaller };
  }

  async function row(id: string) {
    return testDb.client.repo.findUniqueOrThrow({ where: { id } });
  }

  describe("deleteRepo", () => {
    it("removes no stored content in gateway or R2 mode", async () => {
      await deletedRepo();
      await deletedRepo({ name: "bucketed", r2Bucket: "checkpoint-bucketed" });

      expect(vi.mocked(storageService.deleteRepoDirectory)).not.toHaveBeenCalled();
      expect(vi.mocked(r2Service.deleteR2Bucket)).not.toHaveBeenCalled();
    });
  });

  describe("listDeletedRepos", () => {
    it("lists only deleted repos, under their original names", async () => {
      const { org, owner, admin, repo } = await deletedRepo({ daysAgo: 31 });
      await makeRepo(testDb.client, org.id, owner.id, { name: "alive" });

      const { retentionDays, repos } = await admin.admin.listDeletedRepos();

      expect(retentionDays).toBe(30);
      expect(repos.map((r) => r.id)).toEqual([repo.id]);
      expect(repos[0]!.name).toBe("ledger");
      expect(repos[0]!.purgeable).toBe(true);
    });

    it("marks a repo inside the retention period as not purgeable", async () => {
      const { admin } = await deletedRepo({ daysAgo: 29 });
      const { repos } = await admin.admin.listDeletedRepos();
      expect(repos[0]!.purgeable).toBe(false);
    });

    it("is refused for users who are not instance admins", async () => {
      const { ownerCaller } = await deletedRepo();
      await expect(
        ownerCaller.admin.listDeletedRepos(),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    });
  });

  describe("purgeDeletedRepoStorage", () => {
    it("purges a gateway repo's prefix after the retention period", async () => {
      const { admin, repo, org, instanceAdmin } = await deletedRepo({
        daysAgo: 31,
      });

      await admin.admin.purgeDeletedRepoStorage({
        repoId: repo.id,
        confirmName: "ledger",
      });

      expect(vi.mocked(storageService.deleteRepoDirectory)).toHaveBeenCalledWith(
        org.id,
        repo.id,
      );
      const after = await row(repo.id);
      expect(after.storagePurgedAt).not.toBeNull();
      expect(after.storagePurgedBy).toBe(instanceAdmin.id);
      // The database record stays.
      expect(after.deletedAt).not.toBeNull();
    });

    it("deletes an R2 repo's bucket and forgets the bucket name", async () => {
      const { admin, repo } = await deletedRepo({
        daysAgo: 31,
        r2Bucket: "checkpoint-ledger",
      });

      await admin.admin.purgeDeletedRepoStorage({
        repoId: repo.id,
        confirmName: "ledger",
      });

      expect(vi.mocked(r2Service.deleteR2Bucket)).toHaveBeenCalledWith(
        "checkpoint-ledger",
      );
      expect(vi.mocked(storageService.deleteRepoDirectory)).not.toHaveBeenCalled();
      const after = await row(repo.id);
      expect(after.r2BucketName).toBeNull();
      expect(after.storagePurgedAt).not.toBeNull();
    });

    it("refuses inside the retention period and touches no storage", async () => {
      const { admin, repo } = await deletedRepo({ daysAgo: 29 });

      await expect(
        admin.admin.purgeDeletedRepoStorage({
          repoId: repo.id,
          confirmName: "ledger",
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });

      expect(vi.mocked(storageService.deleteRepoDirectory)).not.toHaveBeenCalled();
      expect((await row(repo.id)).storagePurgedAt).toBeNull();
    });

    it("refuses when the typed name does not match", async () => {
      const { admin, repo } = await deletedRepo({ daysAgo: 31 });

      for (const confirmName of ["", "Ledger", "ledger ", (await row(repo.id)).name]) {
        await expect(
          admin.admin.purgeDeletedRepoStorage({ repoId: repo.id, confirmName }),
        ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      }
      expect(vi.mocked(storageService.deleteRepoDirectory)).not.toHaveBeenCalled();
    });

    it("refuses a repo that is not deleted", async () => {
      const { admin, org, owner } = await deletedRepo({ daysAgo: 31 });
      const live = await makeRepo(testDb.client, org.id, owner.id, {
        name: "alive",
      });

      await expect(
        admin.admin.purgeDeletedRepoStorage({
          repoId: live.id,
          confirmName: "alive",
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      expect(vi.mocked(storageService.deleteRepoDirectory)).not.toHaveBeenCalled();
    });

    it("refuses an unknown repo", async () => {
      const { admin } = await deletedRepo({ daysAgo: 31 });
      await expect(
        admin.admin.purgeDeletedRepoStorage({
          repoId: "no-such-repo",
          confirmName: "ledger",
        }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
    });

    it("refuses a second purge of the same repo", async () => {
      const { admin, repo } = await deletedRepo({ daysAgo: 31 });
      await admin.admin.purgeDeletedRepoStorage({
        repoId: repo.id,
        confirmName: "ledger",
      });

      await expect(
        admin.admin.purgeDeletedRepoStorage({
          repoId: repo.id,
          confirmName: "ledger",
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      expect(vi.mocked(storageService.deleteRepoDirectory)).toHaveBeenCalledTimes(1);
    });

    it("leaves the repo unpurged when the storage delete fails", async () => {
      const { admin, repo } = await deletedRepo({
        daysAgo: 31,
        r2Bucket: "checkpoint-ledger",
      });
      vi.mocked(r2Service.deleteR2Bucket).mockRejectedValueOnce(
        new Error("The bucket you tried to delete is not empty"),
      );

      await expect(
        admin.admin.purgeDeletedRepoStorage({
          repoId: repo.id,
          confirmName: "ledger",
        }),
      ).rejects.toThrow(/not empty/);

      const after = await row(repo.id);
      expect(after.storagePurgedAt).toBeNull();
      expect(after.r2BucketName).toBe("checkpoint-ledger");
    });

    it("lifts the bucket's lock rules before deleting it", async () => {
      const { admin, repo } = await deletedRepo({
        daysAgo: 31,
        r2Bucket: "checkpoint-ledger",
      });

      await admin.admin.purgeDeletedRepoStorage({
        repoId: repo.id,
        confirmName: "ledger",
      });

      const lift = vi.mocked(r2Service.setR2BucketLocks);
      expect(lift).toHaveBeenCalledWith("checkpoint-ledger", []);
      expect(lift.mock.invocationCallOrder[0]!).toBeLessThan(
        vi.mocked(r2Service.deleteR2Bucket).mock.invocationCallOrder[0]!,
      );
    });

    it("does not try to delete a bucket whose lock rules could not be lifted", async () => {
      const { admin, repo } = await deletedRepo({
        daysAgo: 31,
        r2Bucket: "checkpoint-ledger",
      });
      vi.mocked(r2Service.setR2BucketLocks).mockRejectedValueOnce(
        new Error("Authentication error"),
      );

      await expect(
        admin.admin.purgeDeletedRepoStorage({
          repoId: repo.id,
          confirmName: "ledger",
        }),
      ).rejects.toThrow(/lock rules.*may edit bucket settings.*not marked as purged/);

      expect(vi.mocked(r2Service.deleteR2Bucket)).not.toHaveBeenCalled();
      const after = await row(repo.id);
      expect(after.storagePurgedAt).toBeNull();
      expect(after.r2BucketName).toBe("checkpoint-ledger");
    });

    it("says the locks are lifted when only the bucket delete fails, and a second purge finishes", async () => {
      const { admin, repo } = await deletedRepo({
        daysAgo: 31,
        r2Bucket: "checkpoint-ledger",
      });
      vi.mocked(r2Service.deleteR2Bucket).mockRejectedValueOnce(
        new Error("The bucket you tried to delete is not empty"),
      );

      await expect(
        admin.admin.purgeDeletedRepoStorage({
          repoId: repo.id,
          confirmName: "ledger",
        }),
      ).rejects.toThrow(/lock rules are removed.*empty it, then purge again/);
      expect((await row(repo.id)).storagePurgedAt).toBeNull();

      await admin.admin.purgeDeletedRepoStorage({
        repoId: repo.id,
        confirmName: "ledger",
      });
      expect((await row(repo.id)).storagePurgedAt).not.toBeNull();
    });

    it("touches no lock rules for a gateway repo", async () => {
      const { admin, repo } = await deletedRepo({ daysAgo: 31 });
      await admin.admin.purgeDeletedRepoStorage({
        repoId: repo.id,
        confirmName: "ledger",
      });
      expect(vi.mocked(r2Service.setR2BucketLocks)).not.toHaveBeenCalled();
    });

    it("explains a storage server failure and leaves the repo unpurged", async () => {
      const { admin, repo } = await deletedRepo({ daysAgo: 31 });
      vi.mocked(storageService.deleteRepoDirectory).mockRejectedValueOnce(
        new TypeError("fetch failed"),
      );

      await expect(
        admin.admin.purgeDeletedRepoStorage({
          repoId: repo.id,
          confirmName: "ledger",
        }),
      ).rejects.toThrow(/storage server \(fetch failed\).*not marked as purged/);

      const after = await row(repo.id);
      expect(after.storagePurgedAt).toBeNull();
      expect(after.storagePurgedBy).toBeNull();
    });

    it("allows an immediate purge when the retention period is 0 days", async () => {
      setConfig("storage.deletion.retention-days", 0);
      const { admin, repo } = await deletedRepo({ daysAgo: 0 });

      await admin.admin.purgeDeletedRepoStorage({
        repoId: repo.id,
        confirmName: "ledger",
      });
      expect((await row(repo.id)).storagePurgedAt).not.toBeNull();
    });

    it("refuses every purge when the retention setting is invalid", async () => {
      setConfig("storage.deletion.retention-days", -1);
      const { admin, repo } = await deletedRepo({ daysAgo: 365 });

      await expect(
        admin.admin.purgeDeletedRepoStorage({
          repoId: repo.id,
          confirmName: "ledger",
        }),
      ).rejects.toThrow(/retention-days/);
      expect(vi.mocked(storageService.deleteRepoDirectory)).not.toHaveBeenCalled();
    });

    it("is refused for users who are not instance admins, even org admins", async () => {
      const { ownerCaller, repo } = await deletedRepo({ daysAgo: 31 });
      await expect(
        ownerCaller.admin.purgeDeletedRepoStorage({
          repoId: repo.id,
          confirmName: "ledger",
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect(vi.mocked(storageService.deleteRepoDirectory)).not.toHaveBeenCalled();
    });
  });

  describe("restoreDeletedRepo", () => {
    it("restores a repo under its original name", async () => {
      const { admin, repo } = await deletedRepo({ daysAgo: 3 });

      await admin.admin.restoreDeletedRepo({ repoId: repo.id });

      const after = await row(repo.id);
      expect(after.deletedAt).toBeNull();
      expect(after.deletedBy).toBeNull();
      expect(after.name).toBe("ledger");
    });

    it("puts an R2 repo's lock rules back before restoring it", async () => {
      // A purge that lifted the locks and then could not delete the bucket
      // leaves its content unprotected.
      const { admin, repo, org } = await deletedRepo({
        daysAgo: 31,
        r2Bucket: "checkpoint-ledger",
      });
      vi.mocked(r2Service.deleteR2Bucket).mockRejectedValueOnce(
        new Error("The bucket you tried to delete is not empty"),
      );
      await expect(
        admin.admin.purgeDeletedRepoStorage({
          repoId: repo.id,
          confirmName: "ledger",
        }),
      ).rejects.toThrow();

      await admin.admin.restoreDeletedRepo({ repoId: repo.id });

      expect(vi.mocked(r2Service.setR2BucketLocks)).toHaveBeenLastCalledWith(
        "checkpoint-ledger",
        [`${org.id}/${repo.id}/chunks/`, `${org.id}/${repo.id}/versions/`],
      );
      expect((await row(repo.id)).deletedAt).toBeNull();
    });

    it("stays deleted when its lock rules cannot be put back", async () => {
      const { admin, repo } = await deletedRepo({
        daysAgo: 3,
        r2Bucket: "checkpoint-ledger",
      });
      vi.mocked(r2Service.setR2BucketLocks).mockRejectedValueOnce(
        new Error("Authentication error"),
      );

      await expect(
        admin.admin.restoreDeletedRepo({ repoId: repo.id }),
      ).rejects.toThrow(/Authentication error/);
      expect((await row(repo.id)).deletedAt).not.toBeNull();
    });

    it("still restores after the retention period if nothing was purged", async () => {
      const { admin, repo } = await deletedRepo({ daysAgo: 400 });
      await admin.admin.restoreDeletedRepo({ repoId: repo.id });
      expect((await row(repo.id)).deletedAt).toBeNull();
    });

    it("refuses when a live repo in the org already has the name", async () => {
      const { admin, repo, org, owner } = await deletedRepo({ daysAgo: 3 });
      await makeRepo(testDb.client, org.id, owner.id, { name: "ledger" });

      await expect(
        admin.admin.restoreDeletedRepo({ repoId: repo.id }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      expect((await row(repo.id)).deletedAt).not.toBeNull();
    });

    it("refuses a repo whose content was purged", async () => {
      const { admin, repo } = await deletedRepo({ daysAgo: 31 });
      await admin.admin.purgeDeletedRepoStorage({
        repoId: repo.id,
        confirmName: "ledger",
      });

      await expect(
        admin.admin.restoreDeletedRepo({ repoId: repo.id }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      expect((await row(repo.id)).deletedAt).not.toBeNull();
    });

    it("refuses a repo that is not deleted", async () => {
      const { admin, org, owner } = await deletedRepo();
      const live = await makeRepo(testDb.client, org.id, owner.id, {
        name: "alive",
      });
      await expect(
        admin.admin.restoreDeletedRepo({ repoId: live.id }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    });

    it("restores a repo soft-deleted in bulk, which kept its name", async () => {
      const { admin, org, owner } = await deletedRepo();
      const bulk = await makeRepo(testDb.client, org.id, owner.id, {
        name: "bulk",
      });
      await testDb.client.repo.update({
        where: { id: bulk.id },
        data: { deletedAt: new Date() },
      });

      await admin.admin.restoreDeletedRepo({ repoId: bulk.id });
      const after = await row(bulk.id);
      expect(after.name).toBe("bulk");
      expect(after.deletedAt).toBeNull();
    });

    it("keeps a name that only looks like a deleted suffix in the middle", async () => {
      const { admin, repo } = await deletedRepo({
        daysAgo: 1,
        name: "art-deleted-assets",
      });
      await admin.admin.restoreDeletedRepo({ repoId: repo.id });
      expect((await row(repo.id)).name).toBe("art-deleted-assets");
    });

    it("is refused for users who are not instance admins", async () => {
      const { ownerCaller, repo } = await deletedRepo({ daysAgo: 1 });
      await expect(
        ownerCaller.admin.restoreDeletedRepo({ repoId: repo.id }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    });
  });
});
