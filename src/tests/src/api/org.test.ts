// Tests for `org` router: createOrg / myOrgs / getOrg / updateOrg / deleteOrg
// / addUserToOrg / membership changes. Exercises the protectedProcedure auth gate and the org-
// admin permission checks.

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
import { makeUser, makeOrg } from "../harness/fixtures";
import { makeAppCaller } from "../harness/caller";
import * as storageService from "~/server/storage-service";

describe("org router", () => {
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

  describe("createOrg", () => {
    it("creates the org and attaches the caller as ADMIN", async () => {
      const alice = await makeUser(testDb.client);
      const caller = await makeAppCaller({ asUser: alice });

      const org = await caller.org.createOrg({ name: "Acme" });

      expect(org.name).toBe("Acme");
      const orgUser = await testDb.client.orgUser.findFirstOrThrow({
        where: { orgId: org.id, userId: alice.id },
      });
      expect(orgUser.role).toBe("ADMIN");
    });

    it("invokes createOrgDirectory in storage", async () => {
      const alice = await makeUser(testDb.client);
      const caller = await makeAppCaller({ asUser: alice });
      const created = await caller.org.createOrg({ name: "Storage Test" });

      expect(vi.mocked(storageService.createOrgDirectory)).toHaveBeenCalledWith(
        created.id,
      );
    });

    it("does not fail the procedure when storage provisioning errors", async () => {
      vi.mocked(storageService.createOrgDirectory).mockRejectedValueOnce(
        new Error("storage offline"),
      );
      const alice = await makeUser(testDb.client);
      const caller = await makeAppCaller({ asUser: alice });

      // Should still return the org — the error is logged and swallowed.
      const org = await caller.org.createOrg({ name: "Resilient" });
      expect(org.name).toBe("Resilient");
    });

    it("requires authentication", async () => {
      const caller = await makeAppCaller();
      await expect(caller.org.createOrg({ name: "x" })).rejects.toThrow(
        /UNAUTHORIZED/,
      );
    });
  });

  describe("myOrgs", () => {
    it("returns only the orgs the caller is a member of", async () => {
      const alice = await makeUser(testDb.client);
      const bob = await makeUser(testDb.client);
      await makeOrg(testDb.client, { name: "Alice's", ownerId: alice.id });
      await makeOrg(testDb.client, { name: "Bob's", ownerId: bob.id });
      await makeOrg(testDb.client, {
        name: "Alice and Bob's",
        ownerId: alice.id,
      });

      const caller = await makeAppCaller({ asUser: alice });
      const orgs = await caller.org.myOrgs();
      const names = orgs.map((o) => o.name).sort();
      expect(names).toEqual(["Alice and Bob's", "Alice's"]);
    });

    it("hides soft-deleted orgs", async () => {
      const alice = await makeUser(testDb.client);
      const org = await makeOrg(testDb.client, { ownerId: alice.id });
      await testDb.client.org.update({
        where: { id: org.id },
        data: { deletedAt: new Date() },
      });

      const caller = await makeAppCaller({ asUser: alice });
      const orgs = await caller.org.myOrgs();
      expect(orgs).toEqual([]);
    });
  });

  describe("updateOrg", () => {
    it("ADMIN can rename the org", async () => {
      const alice = await makeUser(testDb.client);
      const org = await makeOrg(testDb.client, {
        ownerId: alice.id,
        ownerRole: "ADMIN",
      });
      const caller = await makeAppCaller({ asUser: alice });

      const updated = await caller.org.updateOrg({
        id: org.id,
        name: "Renamed",
      });
      expect(updated.name).toBe("Renamed");
    });

    it("MEMBER cannot update the org", async () => {
      const member = await makeUser(testDb.client);
      const org = await makeOrg(testDb.client, {
        ownerId: member.id,
        ownerRole: "MEMBER",
      });
      const caller = await makeAppCaller({ asUser: member });

      await expect(
        caller.org.updateOrg({ id: org.id, name: "Hack" }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    });

    it("non-member cannot update the org", async () => {
      const alice = await makeUser(testDb.client);
      const eve = await makeUser(testDb.client);
      const org = await makeOrg(testDb.client, { ownerId: alice.id });
      const caller = await makeAppCaller({ asUser: eve });

      await expect(
        caller.org.updateOrg({ id: org.id, name: "Pwned" }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    });
  });

  describe("deleteOrg", () => {
    it("ADMIN soft-deletes the org", async () => {
      const alice = await makeUser(testDb.client);
      const org = await makeOrg(testDb.client, {
        ownerId: alice.id,
        ownerRole: "ADMIN",
      });
      const caller = await makeAppCaller({ asUser: alice });

      await caller.org.deleteOrg({ id: org.id });

      const row = await testDb.client.org.findUniqueOrThrow({
        where: { id: org.id },
      });
      expect(row.deletedAt).not.toBeNull();
      expect(row.deletedBy).toBe(alice.id);
    });

    it("MEMBER cannot delete the org", async () => {
      const member = await makeUser(testDb.client);
      const org = await makeOrg(testDb.client, {
        ownerId: member.id,
        ownerRole: "MEMBER",
      });
      const caller = await makeAppCaller({ asUser: member });
      await expect(caller.org.deleteOrg({ id: org.id })).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
    });
  });

  describe("addUserToOrg", () => {
    it("invites an existing user instead of adding them", async () => {
      const admin = await makeUser(testDb.client);
      const newbie = await makeUser(testDb.client, {
        email: "newbie@org-test.local",
      });
      const org = await makeOrg(testDb.client, {
        ownerId: admin.id,
        ownerRole: "ADMIN",
      });
      const caller = await makeAppCaller({ asUser: admin });

      const result = await caller.org.addUserToOrg({
        orgId: org.id,
        userEmail: newbie.email,
        role: "MEMBER",
      });
      expect(result.signupUrl).toContain("/signin?invite=");

      // Not a member until they accept.
      expect(
        await testDb.client.orgUser.findFirst({
          where: { orgId: org.id, userId: newbie.id },
        }),
      ).toBeNull();

      const invite = await testDb.client.invite.findUniqueOrThrow({
        where: { id: result.id },
        include: { orgRoles: true },
      });
      expect(invite.email).toBe("newbie@org-test.local");
      expect(invite.orgRoles).toEqual([
        expect.objectContaining({ orgId: org.id, role: "MEMBER" }),
      ]);

      const asNewbie = await makeAppCaller({ asUser: newbie });
      await asNewbie.invite.accept({ token: invite.token });
      const membership = await testDb.client.orgUser.findFirst({
        where: { orgId: org.id, userId: newbie.id },
      });
      expect(membership?.role).toBe("MEMBER");
    });

    it("answers the same for registered and unknown emails", async () => {
      const admin = await makeUser(testDb.client);
      const known = await makeUser(testDb.client);
      const org = await makeOrg(testDb.client, {
        ownerId: admin.id,
        ownerRole: "ADMIN",
      });
      const caller = await makeAppCaller({ asUser: admin });

      const forKnown = await caller.org.addUserToOrg({
        orgId: org.id,
        userEmail: known.email,
      });
      const forUnknown = await caller.org.addUserToOrg({
        orgId: org.id,
        userEmail: "ghost@nowhere.local",
      });
      expect(Object.keys(forKnown).sort()).toEqual(
        Object.keys(forUnknown).sort(),
      );
      expect(forKnown.emailSent).toBe(forUnknown.emailSent);
    });

    it("rejects inviting an existing member with CONFLICT", async () => {
      const admin = await makeUser(testDb.client);
      const member = await makeUser(testDb.client);
      const org = await makeOrg(testDb.client, {
        ownerId: admin.id,
        ownerRole: "ADMIN",
      });
      await testDb.client.orgUser.create({
        data: { orgId: org.id, userId: member.id, role: "MEMBER" },
      });
      const caller = await makeAppCaller({ asUser: admin });

      await expect(
        caller.org.addUserToOrg({
          orgId: org.id,
          userEmail: member.email.toUpperCase(),
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
    });

    it("MEMBER cannot invite users", async () => {
      const member = await makeUser(testDb.client);
      const target = await makeUser(testDb.client);
      const org = await makeOrg(testDb.client, {
        ownerId: member.id,
        ownerRole: "MEMBER",
      });
      const caller = await makeAppCaller({ asUser: member });
      await expect(
        caller.org.addUserToOrg({
          orgId: org.id,
          userEmail: target.email,
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    });

    it("an admin of another org cannot invite into this one", async () => {
      const outsider = await makeUser(testDb.client);
      await makeOrg(testDb.client, { ownerId: outsider.id, ownerRole: "ADMIN" });
      const owner = await makeUser(testDb.client);
      const org = await makeOrg(testDb.client, {
        ownerId: owner.id,
        ownerRole: "ADMIN",
      });
      const caller = await makeAppCaller({ asUser: outsider });
      await expect(
        caller.org.addUserToOrg({ orgId: org.id, userEmail: "x@y.local" }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    });
  });

  describe("membership changes", () => {
    async function orgWith(members: Array<"ADMIN" | "MEMBER">) {
      const users = [];
      for (const _ of members) users.push(await makeUser(testDb.client));
      const org = await makeOrg(testDb.client, {
        ownerId: users[0]!.id,
        ownerRole: members[0],
      });
      for (let i = 1; i < members.length; i++) {
        await testDb.client.orgUser.create({
          data: { orgId: org.id, userId: users[i]!.id, role: members[i]! },
        });
      }
      return { org, users };
    }

    const isMember = async (orgId: string, userId: string) =>
      (await testDb.client.orgUser.findFirst({ where: { orgId, userId } })) !==
      null;

    it("an admin removes a member along with their repo grants", async () => {
      const { org, users } = await orgWith(["ADMIN", "MEMBER"]);
      const [admin, member] = users as [
        (typeof users)[0],
        (typeof users)[0],
      ];
      const repo = await testDb.client.repo.create({
        data: { name: "grants", orgId: org.id },
      });
      await testDb.client.repoRole.create({
        data: { repoId: repo.id, userId: member.id, access: "WRITE" },
      });
      await testDb.client.mergePermission.create({
        data: { repoId: repo.id, userId: member.id, type: "MAINLINE" },
      });

      const caller = await makeAppCaller({ asUser: admin });
      await caller.org.removeMember({ orgId: org.id, userId: member.id });

      expect(await isMember(org.id, member.id)).toBe(false);
      expect(
        await testDb.client.repoRole.count({ where: { userId: member.id } }),
      ).toBe(0);
      expect(
        await testDb.client.mergePermission.count({
          where: { userId: member.id },
        }),
      ).toBe(0);
    });

    it("removing someone leaves their grants in other orgs alone", async () => {
      const { org, users } = await orgWith(["ADMIN", "MEMBER"]);
      const member = users[1]!;
      const other = await makeOrg(testDb.client, {
        ownerId: member.id,
        ownerRole: "ADMIN",
      });
      const otherRepo = await testDb.client.repo.create({
        data: { name: "theirs", orgId: other.id },
      });
      await testDb.client.repoRole.create({
        data: { repoId: otherRepo.id, userId: member.id, access: "ADMIN" },
      });

      const caller = await makeAppCaller({ asUser: users[0]! });
      await caller.org.removeMember({ orgId: org.id, userId: member.id });

      expect(await isMember(other.id, member.id)).toBe(true);
      expect(
        await testDb.client.repoRole.count({
          where: { userId: member.id, repoId: otherRepo.id },
        }),
      ).toBe(1);
    });

    it("a member cannot remove anyone", async () => {
      const { org, users } = await orgWith(["ADMIN", "MEMBER", "MEMBER"]);
      const caller = await makeAppCaller({ asUser: users[1]! });
      await expect(
        caller.org.removeMember({ orgId: org.id, userId: users[2]!.id }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(
        caller.org.setMemberRole({
          orgId: org.id,
          userId: users[1]!.id,
          role: "ADMIN",
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    });

    it("an admin of another org cannot remove members here", async () => {
      const { org, users } = await orgWith(["ADMIN", "MEMBER"]);
      const outsider = await makeUser(testDb.client);
      await makeOrg(testDb.client, { ownerId: outsider.id, ownerRole: "ADMIN" });
      const caller = await makeAppCaller({ asUser: outsider });
      await expect(
        caller.org.removeMember({ orgId: org.id, userId: users[1]!.id }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect(await isMember(org.id, users[1]!.id)).toBe(true);
    });

    it("the last admin can be neither removed, demoted, nor leave", async () => {
      const { org, users } = await orgWith(["ADMIN", "MEMBER"]);
      const admin = users[0]!;
      const caller = await makeAppCaller({ asUser: admin });

      await expect(
        caller.org.removeMember({ orgId: org.id, userId: admin.id }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      await expect(
        caller.org.setMemberRole({
          orgId: org.id,
          userId: admin.id,
          role: "MEMBER",
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      await expect(
        caller.org.leaveOrg({ orgId: org.id }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      expect(await isMember(org.id, admin.id)).toBe(true);
    });

    it("with a second admin, an admin can step down or leave", async () => {
      const { org, users } = await orgWith(["ADMIN", "ADMIN"]);
      const caller = await makeAppCaller({ asUser: users[0]! });
      await caller.org.setMemberRole({
        orgId: org.id,
        userId: users[0]!.id,
        role: "MEMBER",
      });
      await caller.org.leaveOrg({ orgId: org.id });
      expect(await isMember(org.id, users[0]!.id)).toBe(false);
      expect(await isMember(org.id, users[1]!.id)).toBe(true);
    });

    it("a member can leave on their own", async () => {
      const { org, users } = await orgWith(["ADMIN", "MEMBER"]);
      const caller = await makeAppCaller({ asUser: users[1]! });
      await caller.org.leaveOrg({ orgId: org.id });
      expect(await isMember(org.id, users[1]!.id)).toBe(false);
    });

    it("leaving an org you are not in is NOT_FOUND", async () => {
      const { org } = await orgWith(["ADMIN"]);
      const stranger = await makeUser(testDb.client);
      const caller = await makeAppCaller({ asUser: stranger });
      await expect(
        caller.org.leaveOrg({ orgId: org.id }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
    });

    it("an admin promotes a member", async () => {
      const { org, users } = await orgWith(["ADMIN", "MEMBER"]);
      const caller = await makeAppCaller({ asUser: users[0]! });
      await caller.org.setMemberRole({
        orgId: org.id,
        userId: users[1]!.id,
        role: "ADMIN",
      });
      const row = await testDb.client.orgUser.findFirstOrThrow({
        where: { orgId: org.id, userId: users[1]!.id },
      });
      expect(row.role).toBe("ADMIN");
    });
  });

  describe("getOrg", () => {
    it("never returns Stripe ids or members' account flags", async () => {
      const admin = await makeUser(testDb.client);
      const org = await makeOrg(testDb.client, {
        ownerId: admin.id,
        ownerRole: "ADMIN",
      });
      await testDb.client.org.update({
        where: { id: org.id },
        data: { stripeCustomerId: "cus_x", stripeSubscriptionId: "sub_x" },
      });
      await testDb.client.user.update({
        where: { id: admin.id },
        data: { checkpointAdmin: true },
      });
      const caller = await makeAppCaller({ asUser: admin });
      const result = await caller.org.getOrg({
        id: org.id,
        includeUsers: true,
      });
      expect(result).not.toBeNull();
      expect(result).not.toHaveProperty("stripeCustomerId");
      expect(result).not.toHaveProperty("stripeSubscriptionId");
      const user = result!.users[0]!.user as Record<string, unknown>;
      expect(Object.keys(user).sort()).toEqual(
        ["email", "id", "image", "name", "username"].sort(),
      );
    });

    it("does not find a deleted org, or list deleted repos", async () => {
      const admin = await makeUser(testDb.client);
      const org = await makeOrg(testDb.client, {
        ownerId: admin.id,
        ownerRole: "ADMIN",
      });
      await testDb.client.repo.create({
        data: { name: "gone", orgId: org.id, deletedAt: new Date() },
      });
      const caller = await makeAppCaller({ asUser: admin });
      const live = await caller.org.getOrg({ id: org.id });
      expect(live!.repos.map((r) => r.name)).not.toContain("gone");

      await testDb.client.org.update({
        where: { id: org.id },
        data: { deletedAt: new Date() },
      });
      expect(await caller.org.getOrg({ id: org.id })).toBeNull();
      expect(
        await caller.org.getOrg({ id: org.name, idIsName: true }),
      ).toBeNull();
    });
  });
});
