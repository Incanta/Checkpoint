// Invites are capabilities bound to their token: registration, acceptance,
// and the grants an invite applies all depend on who holds the token and on
// what the inviter may still grant. Also covers which invites an org admin
// can see and manage.

import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { createTestDb, type TestDb } from "../harness/db";
import {
  makeUser,
  makeOrg,
  makeRepo,
  type TestUser,
} from "../harness/fixtures";
import { makeAppCaller } from "../harness/caller";
import { setConfig } from "../harness/config";
import { consumeInvite, registrationAllowed } from "~/server/invites";

const DAY_MS = 24 * 60 * 60 * 1000;

describe("invite redemption", () => {
  let testDb: TestDb;
  let db: PrismaClient;

  beforeAll(async () => {
    testDb = await createTestDb();
    db = testDb.client;
    globalThis.__checkpointTestDb = db;
  }, 120_000);

  afterAll(async () => {
    await testDb.teardown();
    delete globalThis.__checkpointTestDb;
  });

  beforeEach(async () => {
    await testDb.reset();
    // The harness reset does not cover these tables.
    await db.invite.deleteMany();
    await db.instanceSettings.deleteMany();
    setConfig("auth.invite-only", "member");
  });

  async function completeSetup() {
    await db.instanceSettings.upsert({
      where: { id: "default" },
      create: { id: "default", setupCompletedAt: new Date() },
      update: { setupCompletedAt: new Date() },
    });
  }

  async function makeInvite(
    inviter: TestUser,
    email: string,
    opts: {
      status?: "PENDING" | "ACCEPTED" | "REVOKED";
      expiresAt?: Date | null;
      orgRoles?: Array<{ orgId: string; role?: "ADMIN" | "MEMBER" }>;
      repoRoles?: Array<{ repoId: string; access?: "READ" | "WRITE" }>;
    } = {},
  ) {
    return db.invite.create({
      data: {
        email: email.toLowerCase(),
        invitedById: inviter.id,
        status: opts.status ?? "PENDING",
        expiresAt:
          opts.expiresAt === undefined
            ? new Date(Date.now() + 7 * DAY_MS)
            : opts.expiresAt,
        orgRoles: {
          create: (opts.orgRoles ?? []).map((r) => ({
            orgId: r.orgId,
            role: r.role ?? "MEMBER",
          })),
        },
        repoRoles: {
          create: (opts.repoRoles ?? []).map((r) => ({
            repoId: r.repoId,
            access: r.access ?? "WRITE",
          })),
        },
      },
    });
  }

  // ── registrationAllowed ────────────────────────────────────────

  describe("registrationAllowed", () => {
    const newcomer = (
      email: string,
      emailVerified: boolean | null = false,
    ) => ({ email, emailVerified });
    const withToken = (token: string) => ({ body: { inviteToken: token } });

    it("allows the very first account", async () => {
      expect(
        await registrationAllowed(db, newcomer("first@test.local"), null),
      ).toBe(true);
    });

    it("refuses everyone else until setup is complete, even in public mode", async () => {
      await makeUser(db);
      setConfig("auth.invite-only", "public");
      expect(
        await registrationAllowed(db, newcomer("second@test.local"), null),
      ).toBe(false);

      await db.instanceSettings.create({
        data: { id: "default", setupCompletedAt: null },
      });
      expect(
        await registrationAllowed(db, newcomer("second@test.local"), null),
      ).toBe(false);
    });

    it("allows anyone in public mode once setup is complete", async () => {
      await makeUser(db);
      await completeSetup();
      setConfig("auth.invite-only", "public");
      expect(
        await registrationAllowed(db, newcomer("anyone@test.local"), null),
      ).toBe(true);
    });

    for (const mode of ["member", "admin"] as const) {
      describe(`in ${mode} mode`, () => {
        let inviter: TestUser;
        beforeEach(async () => {
          setConfig("auth.invite-only", mode);
          // A checkpointAdmin's invite admits sign-ups in both modes, so the
          // token rules are what these cases exercise.
          inviter = await makeUser(db, { checkpointAdmin: true });
          await completeSetup();
        });

        it("refuses an invited email that presents no token", async () => {
          await makeInvite(inviter, "invitee@test.local");
          expect(
            await registrationAllowed(db, newcomer("invitee@test.local"), null),
          ).toBe(false);
          expect(
            await registrationAllowed(db, newcomer("invitee@test.local"), {
              body: {},
            }),
          ).toBe(false);
        });

        it("allows the invited email with its token", async () => {
          const invite = await makeInvite(inviter, "invitee@test.local");
          expect(
            await registrationAllowed(
              db,
              newcomer("invitee@test.local"),
              withToken(invite.token),
            ),
          ).toBe(true);
        });

        it("matches the email case-insensitively", async () => {
          const invite = await makeInvite(inviter, "invitee@test.local");
          expect(
            await registrationAllowed(
              db,
              newcomer("InVitee@TEST.local"),
              withToken(invite.token),
            ),
          ).toBe(true);
        });

        it("refuses a token issued to a different email", async () => {
          const invite = await makeInvite(inviter, "invitee@test.local");
          expect(
            await registrationAllowed(
              db,
              newcomer("thief@test.local"),
              withToken(invite.token),
            ),
          ).toBe(false);
        });

        it("refuses an unknown token", async () => {
          await makeInvite(inviter, "invitee@test.local");
          expect(
            await registrationAllowed(
              db,
              newcomer("invitee@test.local"),
              withToken("not-a-real-token"),
            ),
          ).toBe(false);
        });

        it("refuses the token of an expired invite", async () => {
          const invite = await makeInvite(inviter, "invitee@test.local", {
            expiresAt: new Date(Date.now() - DAY_MS),
          });
          expect(
            await registrationAllowed(
              db,
              newcomer("invitee@test.local"),
              withToken(invite.token),
            ),
          ).toBe(false);
        });

        it("refuses the token of a revoked invite", async () => {
          const invite = await makeInvite(inviter, "invitee@test.local", {
            status: "REVOKED",
          });
          expect(
            await registrationAllowed(
              db,
              newcomer("invitee@test.local"),
              withToken(invite.token),
            ),
          ).toBe(false);
        });

        it("refuses the token of an accepted invite", async () => {
          const invite = await makeInvite(inviter, "invitee@test.local", {
            status: "ACCEPTED",
          });
          expect(
            await registrationAllowed(
              db,
              newcomer("invitee@test.local"),
              withToken(invite.token),
            ),
          ).toBe(false);
        });

        it("allows an identity-provider sign-up whose verified email has an invite", async () => {
          await makeInvite(inviter, "invitee@test.local");
          expect(
            await registrationAllowed(
              db,
              newcomer("Invitee@Test.Local", true),
              null,
            ),
          ).toBe(true);
        });

        it("refuses an identity-provider sign-up with no valid invite", async () => {
          await makeInvite(inviter, "invitee@test.local", {
            status: "REVOKED",
          });
          expect(
            await registrationAllowed(
              db,
              newcomer("invitee@test.local", true),
              null,
            ),
          ).toBe(false);
          expect(
            await registrationAllowed(
              db,
              newcomer("stranger@test.local", true),
              null,
            ),
          ).toBe(false);
        });
      });
    }

    describe("in admin mode", () => {
      beforeEach(async () => {
        setConfig("auth.invite-only", "admin");
      });

      it("an org admin's invite does not admit a new account", async () => {
        const orgAdmin = await makeUser(db);
        const org = await makeOrg(db, { ownerId: orgAdmin.id });
        await completeSetup();
        const invite = await makeInvite(orgAdmin, "invitee@test.local", {
          orgRoles: [{ orgId: org.id }],
        });
        expect(
          await registrationAllowed(
            db,
            newcomer("invitee@test.local"),
            withToken(invite.token),
          ),
        ).toBe(false);
        expect(
          await registrationAllowed(
            db,
            newcomer("invitee@test.local", true),
            null,
          ),
        ).toBe(false);
      });

      it("a checkpointAdmin's invite admits a new account", async () => {
        const admin = await makeUser(db, { checkpointAdmin: true });
        await completeSetup();
        const invite = await makeInvite(admin, "invitee@test.local");
        expect(
          await registrationAllowed(
            db,
            newcomer("invitee@test.local"),
            withToken(invite.token),
          ),
        ).toBe(true);
      });
    });

    it("in member mode an org admin's invite admits a new account", async () => {
      const orgAdmin = await makeUser(db);
      const org = await makeOrg(db, { ownerId: orgAdmin.id });
      await completeSetup();
      const invite = await makeInvite(orgAdmin, "invitee@test.local", {
        orgRoles: [{ orgId: org.id }],
      });
      expect(
        await registrationAllowed(
          db,
          newcomer("invitee@test.local"),
          withToken(invite.token),
        ),
      ).toBe(true);
    });
  });

  // ── consumeInvite ──────────────────────────────────────────────

  describe("consumeInvite", () => {
    async function scenario() {
      const inviter = await makeUser(db);
      const keptOrg = await makeOrg(db, { ownerId: inviter.id });
      const otherOrg = await makeOrg(db, { ownerId: inviter.id });
      // A second admin keeps otherOrg administered after the inviter leaves.
      const coAdmin = await makeUser(db);
      await db.orgUser.create({
        data: { orgId: otherOrg.id, userId: coAdmin.id, role: "ADMIN" },
      });
      const keptRepo = await makeRepo(db, keptOrg.id, inviter.id);
      const otherRepo = await makeRepo(db, keptOrg.id, inviter.id);
      const invitee = await makeUser(db);
      const invite = await makeInvite(inviter, invitee.email, {
        orgRoles: [{ orgId: keptOrg.id }, { orgId: otherOrg.id }],
        repoRoles: [{ repoId: keptRepo.id }, { repoId: otherRepo.id }],
      });
      return {
        inviter,
        keptOrg,
        otherOrg,
        keptRepo,
        otherRepo,
        invitee,
        invite,
      };
    }

    async function membershipOf(orgId: string, userId: string) {
      return db.orgUser.findFirst({ where: { orgId, userId } });
    }

    async function repoRoleOf(repoId: string, userId: string) {
      return db.repoRole.findFirst({ where: { repoId, userId } });
    }

    async function statusOf(inviteId: string) {
      return (await db.invite.findUniqueOrThrow({ where: { id: inviteId } }))
        .status;
    }

    it("applies every grant while the inviter can still give them", async () => {
      const s = await scenario();
      await consumeInvite(db, s.invite.id, s.invitee.id);
      expect(await membershipOf(s.keptOrg.id, s.invitee.id)).not.toBeNull();
      expect(await membershipOf(s.otherOrg.id, s.invitee.id)).not.toBeNull();
      expect(await repoRoleOf(s.keptRepo.id, s.invitee.id)).not.toBeNull();
      expect(await repoRoleOf(s.otherRepo.id, s.invitee.id)).not.toBeNull();
      expect(await statusOf(s.invite.id)).toBe("ACCEPTED");
    });

    it("skips the org grant of an org where the inviter was demoted", async () => {
      const s = await scenario();
      await db.orgUser.updateMany({
        where: { orgId: s.otherOrg.id, userId: s.inviter.id },
        data: { role: "MEMBER" },
      });
      await consumeInvite(db, s.invite.id, s.invitee.id);
      expect(await membershipOf(s.otherOrg.id, s.invitee.id)).toBeNull();
      expect(await membershipOf(s.keptOrg.id, s.invitee.id)).not.toBeNull();
      expect(await repoRoleOf(s.keptRepo.id, s.invitee.id)).not.toBeNull();
      expect(await statusOf(s.invite.id)).toBe("ACCEPTED");
    });

    it("skips the org grant of an org the inviter was removed from", async () => {
      const s = await scenario();
      await db.orgUser.deleteMany({
        where: { orgId: s.otherOrg.id, userId: s.inviter.id },
      });
      await consumeInvite(db, s.invite.id, s.invitee.id);
      expect(await membershipOf(s.otherOrg.id, s.invitee.id)).toBeNull();
      expect(await membershipOf(s.keptOrg.id, s.invitee.id)).not.toBeNull();
      expect(await statusOf(s.invite.id)).toBe("ACCEPTED");
    });

    it("skips the grants of a soft-deleted org, including its repos", async () => {
      const s = await scenario();
      await db.org.update({
        where: { id: s.keptOrg.id },
        data: { deletedAt: new Date() },
      });
      await consumeInvite(db, s.invite.id, s.invitee.id);
      expect(await membershipOf(s.keptOrg.id, s.invitee.id)).toBeNull();
      expect(await repoRoleOf(s.keptRepo.id, s.invitee.id)).toBeNull();
      expect(await repoRoleOf(s.otherRepo.id, s.invitee.id)).toBeNull();
      expect(await membershipOf(s.otherOrg.id, s.invitee.id)).not.toBeNull();
      expect(await statusOf(s.invite.id)).toBe("ACCEPTED");
    });

    it("skips the grant of a soft-deleted repo and applies the rest", async () => {
      const s = await scenario();
      await db.repo.update({
        where: { id: s.otherRepo.id },
        data: { deletedAt: new Date() },
      });
      await consumeInvite(db, s.invite.id, s.invitee.id);
      expect(await repoRoleOf(s.otherRepo.id, s.invitee.id)).toBeNull();
      expect(await repoRoleOf(s.keptRepo.id, s.invitee.id)).not.toBeNull();
      expect(await membershipOf(s.keptOrg.id, s.invitee.id)).not.toBeNull();
      expect(await statusOf(s.invite.id)).toBe("ACCEPTED");
    });

    it("skips repo grants after the inviter loses admin of the repo's org", async () => {
      const s = await scenario();
      await db.orgUser.updateMany({
        where: { orgId: s.keptOrg.id, userId: s.inviter.id },
        data: { role: "MEMBER" },
      });
      await consumeInvite(db, s.invite.id, s.invitee.id);
      expect(await repoRoleOf(s.keptRepo.id, s.invitee.id)).toBeNull();
      expect(await repoRoleOf(s.otherRepo.id, s.invitee.id)).toBeNull();
      expect(await membershipOf(s.keptOrg.id, s.invitee.id)).toBeNull();
      expect(await membershipOf(s.otherOrg.id, s.invitee.id)).not.toBeNull();
      expect(await statusOf(s.invite.id)).toBe("ACCEPTED");
    });
  });

  // ── invite.accept ──────────────────────────────────────────────

  describe("invite.accept", () => {
    async function orgInvite(email: string) {
      const admin = await makeUser(db);
      const org = await makeOrg(db, { ownerId: admin.id });
      const asAdmin = await makeAppCaller({ asUser: admin });
      const created = await asAdmin.invite.create({
        email,
        orgRoles: [{ orgId: org.id, role: "MEMBER" }],
      });
      return { admin, org, asAdmin, token: created.token, id: created.id };
    }

    it("adds an existing account whose email matches", async () => {
      const invitee = await makeUser(db, { email: "Existing@Test.Local" });
      const { org, token, id } = await orgInvite("existing@test.local");
      const caller = await makeAppCaller({ asUser: invitee });
      await expect(caller.invite.accept({ token })).resolves.toEqual({
        success: true,
      });
      const membership = await db.orgUser.findFirst({
        where: { orgId: org.id, userId: invitee.id },
      });
      expect(membership?.role).toBe("MEMBER");
      const invite = await db.invite.findUniqueOrThrow({ where: { id } });
      expect(invite.status).toBe("ACCEPTED");
      expect(invite.acceptedById).toBe(invitee.id);
    });

    it("is NOT_FOUND for an account with a different email", async () => {
      await makeUser(db, { email: "invitee@test.local" });
      const other = await makeUser(db, { email: "other@test.local" });
      const { org, token, id } = await orgInvite("invitee@test.local");
      const caller = await makeAppCaller({ asUser: other });
      await expect(caller.invite.accept({ token })).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
      expect(
        await db.orgUser.findFirst({
          where: { orgId: org.id, userId: other.id },
        }),
      ).toBeNull();
      expect(
        (await db.invite.findUniqueOrThrow({ where: { id } })).status,
      ).toBe("PENDING");
    });

    it("is NOT_FOUND for a revoked invite", async () => {
      const invitee = await makeUser(db, { email: "invitee@test.local" });
      const { org, token, id, asAdmin } = await orgInvite(invitee.email);
      await asAdmin.invite.revoke({ id });
      const caller = await makeAppCaller({ asUser: invitee });
      await expect(caller.invite.accept({ token })).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
      expect(
        await db.orgUser.findFirst({
          where: { orgId: org.id, userId: invitee.id },
        }),
      ).toBeNull();
    });

    it("is NOT_FOUND on a second use of the same token", async () => {
      const invitee = await makeUser(db, { email: "invitee@test.local" });
      const { token } = await orgInvite(invitee.email);
      const caller = await makeAppCaller({ asUser: invitee });
      await caller.invite.accept({ token });
      await expect(caller.invite.accept({ token })).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
    });
  });

  // ── invite.create ──────────────────────────────────────────────

  describe("invite.create", () => {
    it("reveals nothing about whether an email is registered or already invited", async () => {
      const admin = await makeUser(db);
      const org = await makeOrg(db, { ownerId: admin.id });
      const registered = await makeUser(db, { email: "taken@test.local" });
      const caller = await makeAppCaller({ asUser: admin });

      const forRegistered = await caller.invite.create({
        email: registered.email,
        orgRoles: [{ orgId: org.id, role: "MEMBER" }],
      });
      const again = await caller.invite.create({
        email: registered.email.toUpperCase(),
        orgRoles: [{ orgId: org.id, role: "MEMBER" }],
      });
      const forUnknown = await caller.invite.create({
        email: "nobody@test.local",
        orgRoles: [{ orgId: org.id, role: "MEMBER" }],
      });

      expect(Object.keys(forRegistered).sort()).toEqual(
        Object.keys(forUnknown).sort(),
      );
      expect(Object.keys(again).sort()).toEqual(Object.keys(forUnknown).sort());
      expect(again.token).not.toBe(forRegistered.token);
      expect(
        await db.invite.count({
          where: { email: "taken@test.local", status: "PENDING" },
        }),
      ).toBe(2);
    });
  });

  // ── invite.list / revoke / resend ──────────────────────────────

  describe("managing invites", () => {
    async function world() {
      const adminA = await makeUser(db);
      const adminB = await makeUser(db);
      const org = await makeOrg(db, { ownerId: adminA.id });
      await db.orgUser.create({
        data: { orgId: org.id, userId: adminB.id, role: "ADMIN" },
      });
      const outsider = await makeUser(db);
      await makeOrg(db, { ownerId: outsider.id });

      const asA = await makeAppCaller({ asUser: adminA });
      const created = await asA.invite.create({
        email: "invitee@test.local",
        orgRoles: [{ orgId: org.id, role: "MEMBER" }],
      });
      return { adminA, adminB, outsider, org, inviteId: created.id };
    }

    it("another admin of the org sees and can revoke the invite", async () => {
      const w = await world();
      const asB = await makeAppCaller({ asUser: w.adminB });
      const listed = await asB.invite.list();
      expect(listed.map((i) => i.id)).toContain(w.inviteId);

      await expect(
        asB.invite.resend({ id: w.inviteId }),
      ).resolves.toMatchObject({ emailSent: false });
      await expect(asB.invite.revoke({ id: w.inviteId })).resolves.toEqual({
        success: true,
      });
      expect(
        (await db.invite.findUniqueOrThrow({ where: { id: w.inviteId } }))
          .status,
      ).toBe("REVOKED");
    });

    it("an admin of an unrelated org neither sees nor manages it", async () => {
      const w = await world();
      const asOutsider = await makeAppCaller({ asUser: w.outsider });
      const listed = await asOutsider.invite.list();
      expect(listed.map((i) => i.id)).not.toContain(w.inviteId);

      await expect(
        asOutsider.invite.revoke({ id: w.inviteId }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(
        asOutsider.invite.resend({ id: w.inviteId }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect(
        (await db.invite.findUniqueOrThrow({ where: { id: w.inviteId } }))
          .status,
      ).toBe("PENDING");
    });
  });
});
