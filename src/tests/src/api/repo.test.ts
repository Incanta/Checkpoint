// Tests for `repo` router: createRepo / getRepo / getMyRepoAccess /
// updateRepo / deleteRepo / list. Exercises the org-membership gate, the
// rollback of createRepo when storage or the tree block store fails, and the
// access-filtering on list.

import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  afterEach,
  beforeEach,
  vi,
} from "vitest";
import { createTestDb, type TestDb } from "../harness/db";
import { setConfig } from "../harness/config";
import { makeUser, makeOrg, makeRepo } from "../harness/fixtures";
import { makeAppCaller } from "../harness/caller";
import * as storageService from "~/server/storage-service";
import * as r2Service from "~/server/r2-service";

describe("repo router", () => {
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

  describe("createRepo", () => {
    it("creates a repo, the initial changelist #0, and the main branch", async () => {
      const admin = await makeUser(testDb.client);
      const org = await makeOrg(testDb.client, {
        ownerId: admin.id,
        ownerRole: "ADMIN",
      });
      const caller = await makeAppCaller({ asUser: admin });

      const repo = await caller.repo.createRepo({
        name: "ledger",
        orgId: org.id,
      });

      expect(repo.name).toBe("ledger");
      expect(repo.orgId).toBe(org.id);

      const initial = await testDb.client.changelist.findFirstOrThrow({
        where: { repoId: repo.id, number: 0 },
      });
      expect(initial.message).toBe("Repo Creation");

      const main = await testDb.client.branch.findFirstOrThrow({
        where: { repoId: repo.id, name: "main" },
      });
      expect(main.isDefault).toBe(true);
      expect(main.type).toBe("MAINLINE");
    });

    describe("when a step fails", () => {
      let fetchSpy: ReturnType<typeof vi.spyOn> | undefined;

      afterEach(() => {
        fetchSpy?.mockRestore();
        fetchSpy = undefined;
      });

      // What fetch throws when nothing listens on the storage server's port.
      function connectionRefused(): TypeError {
        return new TypeError("fetch failed", {
          cause: Object.assign(new Error("connect ECONNREFUSED"), {
            code: "ECONNREFUSED",
          }),
        });
      }

      // Tree blocks go through the storage server, which is down.
      function storageServerDown(): void {
        setConfig("state-tree.block-store", "storage");
        fetchSpy = vi
          .spyOn(globalThis, "fetch")
          .mockRejectedValue(connectionRefused());
      }

      async function adminAndOrg() {
        const admin = await makeUser(testDb.client);
        const org = await makeOrg(testDb.client, {
          ownerId: admin.id,
          ownerRole: "ADMIN",
        });
        const caller = await makeAppCaller({ asUser: admin });
        return { admin, org, caller };
      }

      async function expectNothingLeft(orgId: string, name: string) {
        expect(
          await testDb.client.repo.findMany({ where: { orgId, name } }),
        ).toHaveLength(0);
        // Nothing for any repo either: the failed repo's id is gone with it.
        expect(await testDb.client.changelist.count()).toBe(0);
        expect(await testDb.client.branch.count()).toBe(0);
        expect(await testDb.client.repoRole.count()).toBe(0);
        expect(await testDb.client.treeBlock.count()).toBe(0);
        expect(await testDb.client.treeBlockLength.count()).toBe(0);
      }

      it("rolls back and says the storage server is unreachable when a tree block write fails", async () => {
        storageServerDown();
        const { org, caller } = await adminAndOrg();

        const err = await caller.repo
          .createRepo({ name: "doomed", orgId: org.id })
          .catch((e: unknown) => e);

        expect(err).toMatchObject({ code: "INTERNAL_SERVER_ERROR" });
        expect((err as Error).message).toMatch(
          /could not reach the storage server/i,
        );
        await expectNothingLeft(org.id, "doomed");
        // The directory it made before the write failed is removed again.
        const [made] = vi.mocked(storageService.createRepoDirectory).mock.calls;
        expect(vi.mocked(storageService.deleteRepoDirectory)).toHaveBeenCalledWith(
          made![0],
          made![1],
        );
      });

      it("rolls back for a member, including their repo role", async () => {
        storageServerDown();
        const member = await makeUser(testDb.client);
        const org = await makeOrg(testDb.client, {
          ownerId: member.id,
          ownerRole: "MEMBER",
          defaultCanCreateRepos: true,
        });
        const caller = await makeAppCaller({ asUser: member });

        await expect(
          caller.repo.createRepo({ name: "doomed", orgId: org.id }),
        ).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR" });
        await expectNothingLeft(org.id, "doomed");
      });

      it("rolls back when the storage directory cannot be created", async () => {
        vi.mocked(storageService.createRepoDirectory).mockRejectedValueOnce(
          connectionRefused(),
        );
        const { org, caller } = await adminAndOrg();

        const err = await caller.repo
          .createRepo({ name: "doomed", orgId: org.id })
          .catch((e: unknown) => e);

        expect(err).toMatchObject({ code: "INTERNAL_SERVER_ERROR" });
        expect((err as Error).message).toMatch(
          /could not reach the storage server/i,
        );
        await expectNothingLeft(org.id, "doomed");
        // It never made a directory, so there is none to remove.
        expect(
          vi.mocked(storageService.deleteRepoDirectory),
        ).not.toHaveBeenCalled();
      });

      it("reports a storage failure that is not a connection error as such", async () => {
        vi.mocked(storageService.createRepoDirectory).mockRejectedValueOnce(
          new Error("Failed to create storage directory: quota exceeded"),
        );
        const { org, caller } = await adminAndOrg();

        const err = await caller.repo
          .createRepo({ name: "doomed", orgId: org.id })
          .catch((e: unknown) => e);

        expect((err as Error).message).toMatch(
          /failed to create storage for the repository/i,
        );
        await expectNothingLeft(org.id, "doomed");
      });

      it("rolls back when the R2 bucket cannot be created", async () => {
        vi.mocked(r2Service.isR2Enabled).mockReturnValueOnce(true);
        vi.mocked(r2Service.createR2Bucket).mockRejectedValueOnce(
          connectionRefused(),
        );
        const { org, caller } = await adminAndOrg();

        const err = await caller.repo
          .createRepo({ name: "doomed", orgId: org.id })
          .catch((e: unknown) => e);

        expect(err).toMatchObject({ code: "INTERNAL_SERVER_ERROR" });
        expect((err as Error).message).toMatch(/could not reach cloudflare r2/i);
        await expectNothingLeft(org.id, "doomed");
        expect(vi.mocked(r2Service.deleteR2Bucket)).not.toHaveBeenCalled();
        expect(
          vi.mocked(storageService.createRepoDirectory),
        ).not.toHaveBeenCalled();
      });

      it("locks an R2 repo's blocks and versions as soon as its bucket exists", async () => {
        vi.mocked(r2Service.isR2Enabled).mockReturnValueOnce(true);
        const { org, caller } = await adminAndOrg();

        const repo = await caller.repo.createRepo({
          name: "locked",
          orgId: org.id,
        });

        const [bucket] = vi.mocked(r2Service.createR2Bucket).mock.calls[0]!;
        expect(vi.mocked(r2Service.setR2BucketLocks)).toHaveBeenCalledWith(
          bucket,
          [`${org.id}/${repo.id}/chunks/`, `${org.id}/${repo.id}/versions/`],
        );
        expect(
          vi.mocked(r2Service.setR2BucketLocks).mock.invocationCallOrder[0]!,
        ).toBeGreaterThan(
          vi.mocked(r2Service.createR2Bucket).mock.invocationCallOrder[0]!,
        );
      });

      it("rolls back, bucket included, when the bucket cannot be locked", async () => {
        vi.mocked(r2Service.isR2Enabled).mockReturnValueOnce(true);
        vi.mocked(r2Service.setR2BucketLocks).mockRejectedValueOnce(
          new Error("Failed to set lock rules: Authentication error"),
        );
        const { org, caller } = await adminAndOrg();

        await expect(
          caller.repo.createRepo({ name: "doomed", orgId: org.id }),
        ).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR" });

        await expectNothingLeft(org.id, "doomed");
        const [bucket] = vi.mocked(r2Service.createR2Bucket).mock.calls[0]!;
        expect(vi.mocked(r2Service.deleteR2Bucket)).toHaveBeenCalledWith(
          bucket,
        );
      });

      it("removes the R2 bucket it made when a later step fails", async () => {
        vi.mocked(r2Service.isR2Enabled).mockReturnValueOnce(true);
        storageServerDown();
        const { org, caller } = await adminAndOrg();

        const err = await caller.repo
          .createRepo({ name: "doomed", orgId: org.id })
          .catch((e: unknown) => e);

        expect((err as Error).message).toMatch(
          /could not reach the storage server/i,
        );
        await expectNothingLeft(org.id, "doomed");
        const [bucket] = vi.mocked(r2Service.createR2Bucket).mock.calls[0]!;
        expect(vi.mocked(r2Service.deleteR2Bucket)).toHaveBeenCalledWith(
          bucket,
        );
        // The bucket was locked when it was made, and a locked bucket cannot
        // be emptied, so the rollback lifts the locks first.
        expect(vi.mocked(r2Service.setR2BucketLocks)).toHaveBeenLastCalledWith(
          bucket,
          [],
        );
      });

      it("still rolls back the rows when removing storage also fails", async () => {
        storageServerDown();
        vi.mocked(storageService.deleteRepoDirectory).mockRejectedValueOnce(
          connectionRefused(),
        );
        const { org, caller } = await adminAndOrg();

        await expect(
          caller.repo.createRepo({ name: "doomed", orgId: org.id }),
        ).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR" });
        await expectNothingLeft(org.id, "doomed");
      });

      it("lets a retry with the same name succeed once storage is back", async () => {
        storageServerDown();
        const { org, caller } = await adminAndOrg();

        await expect(
          caller.repo.createRepo({ name: "phoenix", orgId: org.id }),
        ).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR" });

        // Storage is back.
        fetchSpy!.mockRestore();
        fetchSpy = undefined;
        setConfig("state-tree.block-store", "postgres");

        const repo = await caller.repo.createRepo({
          name: "phoenix",
          orgId: org.id,
        });
        expect(repo.name).toBe("phoenix");
        await testDb.client.changelist.findFirstOrThrow({
          where: { repoId: repo.id, number: 0 },
        });
        await testDb.client.branch.findFirstOrThrow({
          where: { repoId: repo.id, name: "main" },
        });
        expect(
          await testDb.client.repo.count({ where: { orgId: org.id } }),
        ).toBe(1);
      });
    });

    it("MEMBER without defaultCanCreateRepos is rejected", async () => {
      const member = await makeUser(testDb.client);
      const org = await makeOrg(testDb.client, {
        ownerId: member.id,
        ownerRole: "MEMBER",
        defaultCanCreateRepos: false,
      });
      const caller = await makeAppCaller({ asUser: member });

      await expect(
        caller.repo.createRepo({ name: "x", orgId: org.id }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    });

    it("MEMBER with defaultCanCreateRepos is allowed", async () => {
      const member = await makeUser(testDb.client);
      const org = await makeOrg(testDb.client, {
        ownerId: member.id,
        ownerRole: "MEMBER",
        defaultCanCreateRepos: true,
      });
      const caller = await makeAppCaller({ asUser: member });

      const repo = await caller.repo.createRepo({
        name: "open",
        orgId: org.id,
      });
      expect(repo.name).toBe("open");
    });

    it("non-member is rejected", async () => {
      const eve = await makeUser(testDb.client);
      const someoneElse = await makeUser(testDb.client);
      const org = await makeOrg(testDb.client, { ownerId: someoneElse.id });
      const caller = await makeAppCaller({ asUser: eve });

      await expect(
        caller.repo.createRepo({ name: "x", orgId: org.id }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    });
  });

  describe("getMyRepoAccess", () => {
    it("org admins get both isAdmin and canWrite even under a default-READ org", async () => {
      const admin = await makeUser(testDb.client);
      const org = await makeOrg(testDb.client, {
        ownerId: admin.id,
        ownerRole: "ADMIN",
        // READ is the tightest org-wide default; admins should still write.
        defaultRepoAccess: "READ",
      });
      const repo = await makeRepo(testDb.client, org.id, admin.id);
      const caller = await makeAppCaller({ asUser: admin });

      const access = await caller.repo.getMyRepoAccess({ repoId: repo.id });
      expect(access).toEqual({
        isMember: true,
        canWrite: true,
        isAdmin: true,
        mfaBlocked: false,
      });
    });

    it("returns canWrite for MEMBER when defaultRepoAccess is WRITE", async () => {
      const member = await makeUser(testDb.client);
      const org = await makeOrg(testDb.client, {
        ownerId: member.id,
        ownerRole: "MEMBER",
        defaultRepoAccess: "WRITE",
      });
      const repo = await makeRepo(testDb.client, org.id, member.id);
      const caller = await makeAppCaller({ asUser: member });

      const access = await caller.repo.getMyRepoAccess({ repoId: repo.id });
      expect(access).toEqual({
        isMember: true,
        canWrite: true,
        isAdmin: false,
        mfaBlocked: false,
      });
    });

    it("returns no write for MEMBER when defaultRepoAccess is READ", async () => {
      const member = await makeUser(testDb.client);
      const org = await makeOrg(testDb.client, {
        ownerId: member.id,
        ownerRole: "MEMBER",
        defaultRepoAccess: "READ",
      });
      const repo = await makeRepo(testDb.client, org.id, member.id);
      const caller = await makeAppCaller({ asUser: member });

      const access = await caller.repo.getMyRepoAccess({ repoId: repo.id });
      expect(access).toEqual({
        isMember: true,
        canWrite: false,
        isAdmin: false,
        mfaBlocked: false,
      });
    });

    it("returns all-false for non-members", async () => {
      const owner = await makeUser(testDb.client);
      const stranger = await makeUser(testDb.client);
      const org = await makeOrg(testDb.client, { ownerId: owner.id });
      const repo = await makeRepo(testDb.client, org.id, owner.id);
      const caller = await makeAppCaller({ asUser: stranger });

      const access = await caller.repo.getMyRepoAccess({ repoId: repo.id });
      expect(access).toEqual({
        isMember: false,
        canWrite: false,
        isAdmin: false,
        mfaBlocked: false,
      });
    });

    it("throws NOT_FOUND for unknown repos", async () => {
      const u = await makeUser(testDb.client);
      const caller = await makeAppCaller({ asUser: u });
      await expect(
        caller.repo.getMyRepoAccess({ repoId: "nonexistent" }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
    });

    it("WRITE repoRole upgrades canWrite for an otherwise-READ org", async () => {
      const member = await makeUser(testDb.client);
      const org = await makeOrg(testDb.client, {
        ownerId: member.id,
        ownerRole: "MEMBER",
        defaultRepoAccess: "READ",
      });
      const repo = await makeRepo(testDb.client, org.id, member.id);
      await testDb.client.repoRole.create({
        data: { repoId: repo.id, userId: member.id, access: "WRITE" },
      });
      const caller = await makeAppCaller({ asUser: member });
      const access = await caller.repo.getMyRepoAccess({ repoId: repo.id });
      expect(access.canWrite).toBe(true);
    });
  });

  describe("updateRepo", () => {
    it("ADMIN can rename a repo", async () => {
      const admin = await makeUser(testDb.client);
      const org = await makeOrg(testDb.client, {
        ownerId: admin.id,
        ownerRole: "ADMIN",
      });
      const repo = await makeRepo(testDb.client, org.id, admin.id, {
        name: "old-name",
      });
      const caller = await makeAppCaller({ asUser: admin });

      const updated = await caller.repo.updateRepo({
        id: repo.id,
        name: "new-name",
      });
      expect(updated.name).toBe("new-name");
    });

    it("non-admin cannot update a repo", async () => {
      const member = await makeUser(testDb.client);
      const org = await makeOrg(testDb.client, {
        ownerId: member.id,
        ownerRole: "MEMBER",
        defaultRepoAccess: "READ",
      });
      const repo = await makeRepo(testDb.client, org.id, member.id);
      const caller = await makeAppCaller({ asUser: member });
      await expect(
        caller.repo.updateRepo({ id: repo.id, name: "no" }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    });
  });

  describe("deleteRepo", () => {
    it("ADMIN can soft-delete a repo, which keeps its stored content", async () => {
      const admin = await makeUser(testDb.client);
      const org = await makeOrg(testDb.client, {
        ownerId: admin.id,
        ownerRole: "ADMIN",
      });
      const repo = await makeRepo(testDb.client, org.id, admin.id);
      const caller = await makeAppCaller({ asUser: admin });

      await caller.repo.deleteRepo({ id: repo.id });

      const row = await testDb.client.repo.findUniqueOrThrow({
        where: { id: repo.id },
      });
      expect(row.deletedAt).not.toBeNull();
      expect(row.deletedBy).toBe(admin.id);
      // Name rewritten so the original is reusable.
      expect(row.name.startsWith(repo.name + "-deleted-")).toBe(true);

      // Content is only removed by an admin purge after the retention period.
      expect(vi.mocked(storageService.deleteRepoDirectory)).not.toHaveBeenCalled();
      expect(vi.mocked(r2Service.deleteR2Bucket)).not.toHaveBeenCalled();
    });

    it("non-admin cannot delete", async () => {
      const member = await makeUser(testDb.client);
      const org = await makeOrg(testDb.client, {
        ownerId: member.id,
        ownerRole: "MEMBER",
        defaultRepoAccess: "WRITE",
      });
      const repo = await makeRepo(testDb.client, org.id, member.id);
      const caller = await makeAppCaller({ asUser: member });
      await expect(
        caller.repo.deleteRepo({ id: repo.id }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    });
  });

  describe("list", () => {
    it("returns all repos for org admins", async () => {
      const admin = await makeUser(testDb.client);
      const org = await makeOrg(testDb.client, {
        ownerId: admin.id,
        ownerRole: "ADMIN",
      });
      await makeRepo(testDb.client, org.id, admin.id, { name: "a" });
      await makeRepo(testDb.client, org.id, admin.id, { name: "b" });
      const caller = await makeAppCaller({ asUser: admin });

      const repos = await caller.repo.list({ orgId: org.id });
      expect(repos.map((r) => r.name).sort()).toEqual(["a", "b"]);
    });

    it("excludes soft-deleted repos", async () => {
      const admin = await makeUser(testDb.client);
      const org = await makeOrg(testDb.client, {
        ownerId: admin.id,
        ownerRole: "ADMIN",
      });
      const live = await makeRepo(testDb.client, org.id, admin.id, {
        name: "live",
      });
      const ghost = await makeRepo(testDb.client, org.id, admin.id, {
        name: "ghost",
      });
      await testDb.client.repo.update({
        where: { id: ghost.id },
        data: { deletedAt: new Date() },
      });
      const caller = await makeAppCaller({ asUser: admin });

      const repos = await caller.repo.list({ orgId: org.id });
      expect(repos.map((r) => r.id)).toEqual([live.id]);
    });

    it("non-member is rejected with FORBIDDEN", async () => {
      const owner = await makeUser(testDb.client);
      const stranger = await makeUser(testDb.client);
      const org = await makeOrg(testDb.client, { ownerId: owner.id });
      const caller = await makeAppCaller({ asUser: stranger });
      await expect(caller.repo.list({ orgId: org.id })).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
    });

    it("MEMBER sees only public repos when they hold no per-repo role", async () => {
      const admin = await makeUser(testDb.client);
      const member = await makeUser(testDb.client);
      const org = await makeOrg(testDb.client, {
        ownerId: admin.id,
        ownerRole: "ADMIN",
        defaultRepoAccess: "NONE",
      });
      await testDb.client.orgUser.create({
        data: { orgId: org.id, userId: member.id, role: "MEMBER" },
      });
      await makeRepo(testDb.client, org.id, admin.id, {
        name: "public-repo",
        public: true,
      });
      await makeRepo(testDb.client, org.id, admin.id, {
        name: "private-repo",
        public: false,
      });

      const caller = await makeAppCaller({ asUser: member });
      const repos = await caller.repo.list({ orgId: org.id });
      expect(repos.map((r) => r.name)).toEqual(["public-repo"]);
    });

    it("MEMBER sees a private repo when granted an explicit repoRole", async () => {
      const admin = await makeUser(testDb.client);
      const member = await makeUser(testDb.client);
      const org = await makeOrg(testDb.client, {
        ownerId: admin.id,
        ownerRole: "ADMIN",
        defaultRepoAccess: "NONE",
      });
      await testDb.client.orgUser.create({
        data: { orgId: org.id, userId: member.id, role: "MEMBER" },
      });
      const granted = await makeRepo(testDb.client, org.id, admin.id, {
        name: "granted-repo",
      });
      await makeRepo(testDb.client, org.id, admin.id, {
        name: "ungranted-repo",
      });
      await testDb.client.repoRole.create({
        data: { repoId: granted.id, userId: member.id, access: "READ" },
      });

      const caller = await makeAppCaller({ asUser: member });
      const repos = await caller.repo.list({ orgId: org.id });
      expect(repos.map((r) => r.name)).toEqual(["granted-repo"]);
    });

    it("MEMBER does NOT see a repo where their repoRole is explicitly NONE", async () => {
      const admin = await makeUser(testDb.client);
      const member = await makeUser(testDb.client);
      const org = await makeOrg(testDb.client, {
        ownerId: admin.id,
        ownerRole: "ADMIN",
        defaultRepoAccess: "NONE",
      });
      await testDb.client.orgUser.create({
        data: { orgId: org.id, userId: member.id, role: "MEMBER" },
      });
      const denied = await makeRepo(testDb.client, org.id, admin.id, {
        name: "denied-repo",
      });
      await testDb.client.repoRole.create({
        data: { repoId: denied.id, userId: member.id, access: "NONE" },
      });

      const caller = await makeAppCaller({ asUser: member });
      const repos = await caller.repo.list({ orgId: org.id });
      expect(repos).toEqual([]);
    });
  });
});
