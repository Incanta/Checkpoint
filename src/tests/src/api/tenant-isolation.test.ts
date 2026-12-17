// Tenant isolation across routers: public repos are read-only for outsiders
// and hide email addresses from them, comment and workspace actions need
// current access to the repo, notifications only reach people who can still
// read it, and repo listings and lookups respect membership and deletion.

import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  beforeEach,
  afterEach,
} from "vitest";
import type { PrismaClient } from "@prisma/client";
import { createTestDb, type TestDb } from "../harness/db";
import {
  makeUser,
  makeOrg,
  makeRepo,
  makeBranch,
  makeChangelist,
  makeWorkspace,
  type TestUser,
} from "../harness/fixtures";
import { makeAppCaller } from "../harness/caller";
import { setConfig } from "../harness/config";
import {
  enableLicenseManager,
  disableLicenseManager,
} from "../billing/harness/gates";
import { redactEmails } from "~/server/api/trpc";
import {
  notifyBadgeTransition,
  notifyChangelistComment,
  notifyChangelistMarkedBad,
} from "~/server/team-sync/notifications";

/** Every value under an `email` key anywhere in `value`. */
function collectEmails(value: unknown, out: unknown[] = []): unknown[] {
  if (Array.isArray(value)) {
    for (const item of value) collectEmails(item, out);
  } else if (value !== null && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      if (key === "email") out.push(item);
      else collectEmails(item, out);
    }
  }
  return out;
}

describe("tenant isolation", () => {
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
  });

  /**
   * An org with an admin owner and a member, one repo with a feature branch,
   * and an unrelated logged-in user.
   */
  async function world(
    opts: { public?: boolean; defaultRepoAccess?: "READ" | "WRITE" } = {},
  ) {
    const owner = await makeUser(db, { name: "Owner Person" });
    const member = await makeUser(db, { name: "Member Person" });
    const outsider = await makeUser(db, { name: "Outside Person" });
    const org = await makeOrg(db, {
      ownerId: owner.id,
      ownerRole: "ADMIN",
      defaultRepoAccess: opts.defaultRepoAccess ?? "WRITE",
    });
    await db.orgUser.create({
      data: { orgId: org.id, userId: member.id, role: "MEMBER" },
    });
    const repo = await makeRepo(db, org.id, owner.id, {
      public: opts.public ?? false,
    });
    await makeBranch(db, repo.id, member.id, {
      name: "feature/x",
      type: "FEATURE",
      parentName: "main",
    });
    return { owner, member, outsider, org, repo };
  }

  async function removeFromOrg(orgId: string, userId: string) {
    await db.orgUser.deleteMany({ where: { orgId, userId } });
  }

  async function softDeleteRepo(repoId: string) {
    await db.repo.update({
      where: { id: repoId },
      data: { deletedAt: new Date() },
    });
  }

  /** A password with no second factor: not MFA-compliant. */
  async function givePasswordOnly(user: TestUser) {
    await db.account.create({
      data: {
        userId: user.id,
        accountId: user.id,
        providerId: "credential",
        password: "hashed:secret",
      },
    });
  }

  // ── B. Public repos are read-only for outsiders ────────────────

  describe("outsiders on a public repo", () => {
    async function publicWorld() {
      const w = await world({ public: true });
      const asMember = await makeAppCaller({ asUser: w.member });
      const asOutsider = await makeAppCaller({ asUser: w.outsider });
      const mr = await asMember.mergeRequest.create({
        repoId: w.repo.id,
        title: "MR",
        sourceBranchName: "feature/x",
        targetBranchName: "main",
      });
      const issue = await asMember.issue.create({
        repoId: w.repo.id,
        title: "Issue",
      });
      return { ...w, asMember, asOutsider, mr, issue };
    }

    it("cannot vote, star, investigate, or comment on changelists", async () => {
      const w = await publicWorld();
      const target = { repoId: w.repo.id, changelistNumber: 0 };
      await expect(
        w.asOutsider.changelistReview.setVote({ ...target, vote: "GOOD" }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(
        w.asOutsider.changelistReview.setStarred({ ...target, starred: true }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(
        w.asOutsider.changelistReview.setInvestigating({
          ...target,
          investigating: true,
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(
        w.asOutsider.changelistReview.addComment({ ...target, body: "hi" }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      expect(
        await db.changelistReview.count({
          where: { repoId: w.repo.id, userId: w.outsider.id },
        }),
      ).toBe(0);
      expect(
        await db.changelistComment.count({
          where: { repoId: w.repo.id, authorId: w.outsider.id },
        }),
      ).toBe(0);
    });

    it("a member of the org can do all of those", async () => {
      const w = await publicWorld();
      const target = { repoId: w.repo.id, changelistNumber: 0 };
      await expect(
        w.asMember.changelistReview.setVote({ ...target, vote: "GOOD" }),
      ).resolves.toEqual({ ok: true });
      await expect(
        w.asMember.changelistReview.setStarred({ ...target, starred: true }),
      ).resolves.toEqual({ ok: true });
      await expect(
        w.asMember.changelistReview.setInvestigating({
          ...target,
          investigating: true,
        }),
      ).resolves.toEqual({ ok: true });
      const comment = await w.asMember.changelistReview.addComment({
        ...target,
        body: "hi",
      });
      expect(comment.id).toBeTruthy();
    });

    it("cannot comment on merge requests or issues", async () => {
      const w = await publicWorld();
      await expect(
        w.asOutsider.mergeRequest.addComment({
          repoId: w.repo.id,
          mrNumber: w.mr.number,
          body: "hi",
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(
        w.asOutsider.issue.addComment({ issueId: w.issue.id, body: "hi" }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect(
        await db.mergeRequestComment.count({
          where: { authorId: w.outsider.id },
        }),
      ).toBe(0);
      expect(
        await db.issueComment.count({ where: { authorId: w.outsider.id } }),
      ).toBe(0);
    });

    it("a member can comment on merge requests and issues", async () => {
      const w = await publicWorld();
      await expect(
        w.asMember.mergeRequest.addComment({
          repoId: w.repo.id,
          mrNumber: w.mr.number,
          body: "hi",
        }),
      ).resolves.toMatchObject({ body: "hi" });
      await expect(
        w.asMember.issue.addComment({ issueId: w.issue.id, body: "hi" }),
      ).resolves.toMatchObject({ body: "hi" });
    });

    it("listExternal is FORBIDDEN for an outsider before the tracker check", async () => {
      const w = await publicWorld();
      await expect(
        w.asOutsider.issueTracker.listExternal({ repoId: w.repo.id }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(
        w.asMember.issueTracker.listExternal({ repoId: w.repo.id }),
      ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    });

    it("an MFA-blocked member is treated as an outsider", async () => {
      const w = await publicWorld();
      await givePasswordOnly(w.member);
      await db.org.update({
        where: { id: w.org.id },
        data: { requireMfa: true },
      });
      await expect(
        w.asMember.changelistReview.addComment({
          repoId: w.repo.id,
          changelistNumber: 0,
          body: "hi",
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      const branches = await w.asMember.branch.listBranches({
        repoId: w.repo.id,
      });
      expect(branches.length).toBeGreaterThan(0);
      const emails = collectEmails(branches);
      expect(emails.length).toBeGreaterThan(0);
      expect(emails.every((e) => e === null)).toBe(true);
    });
  });

  // ── B. Email redaction ─────────────────────────────────────────

  describe("email redaction on public repos", () => {
    async function redactionWorld() {
      const w = await world({ public: true });
      // A changelist by the member, with a comment by the owner, so reads
      // carry both users' emails.
      await makeChangelist(db, w.repo.id, w.member.id, { number: 1 });
      await db.changelistComment.create({
        data: {
          repoId: w.repo.id,
          changelistNumber: 1,
          authorId: w.owner.id,
          body: "looks good",
        },
      });
      return {
        ...w,
        asMember: await makeAppCaller({ asUser: w.member }),
        asOutsider: await makeAppCaller({ asUser: w.outsider }),
      };
    }

    it("changelistReview.listComments hides emails from an outsider only", async () => {
      const w = await redactionWorld();
      const input = { repoId: w.repo.id, changelistNumber: 1 };

      const forOutsider =
        await w.asOutsider.changelistReview.listComments(input);
      expect(forOutsider).toHaveLength(1);
      expect(forOutsider[0]!.author.email).toBeNull();
      expect(forOutsider[0]!.author.name).toBe("Owner Person");
      expect(forOutsider[0]!.body).toBe("looks good");

      const forMember = await w.asMember.changelistReview.listComments(input);
      expect(forMember[0]!.author.email).toBe(w.owner.email);
    });

    it("branch.listBranches hides emails from an outsider only", async () => {
      const w = await redactionWorld();
      const input = { repoId: w.repo.id };

      const forOutsider = await w.asOutsider.branch.listBranches(input);
      const outsiderEmails = collectEmails(forOutsider);
      expect(outsiderEmails.length).toBeGreaterThan(0);
      expect(outsiderEmails.every((e) => e === null)).toBe(true);
      const names = forOutsider.map((b) => b.createdBy?.name).sort();
      expect(names).toEqual(["Member Person", "Owner Person"]);

      const forMember = await w.asMember.branch.listBranches(input);
      expect(collectEmails(forMember).sort()).toEqual(
        [w.member.email, w.owner.email].sort(),
      );
    });

    it("changelist.getChangelist hides emails from an outsider only", async () => {
      const w = await redactionWorld();
      const input = { repoId: w.repo.id, changelistNumber: 1 };

      const forOutsider = await w.asOutsider.changelist.getChangelist(input);
      expect(forOutsider?.user?.email).toBeNull();
      expect(forOutsider?.user?.name).toBe("Member Person");
      expect(forOutsider?.number).toBe(1);

      const forMember = await w.asMember.changelist.getChangelist(input);
      expect(forMember?.user?.email).toBe(w.member.email);
    });

    it("a member reading a private repo keeps emails", async () => {
      const w = await world({ public: false });
      const asMember = await makeAppCaller({ asUser: w.member });
      const branches = await asMember.branch.listBranches({
        repoId: w.repo.id,
      });
      const emails = collectEmails(branches);
      expect(emails.length).toBeGreaterThan(0);
      expect(emails.every((e) => typeof e === "string")).toBe(true);
    });
  });

  describe("redactEmails", () => {
    it("nulls every email key in nested objects and arrays", () => {
      const input = {
        email: "top@x.local",
        name: "Top",
        items: [
          { email: "a@x.local", name: "A", tags: ["email", "x"] },
          { nested: { deeper: [{ email: "b@x.local", id: 1 }] } },
        ],
        emails: ["kept@x.local"],
        emailVerified: true,
      };
      expect(redactEmails(input)).toEqual({
        email: null,
        name: "Top",
        items: [
          { email: null, name: "A", tags: ["email", "x"] },
          { nested: { deeper: [{ email: null, id: 1 }] } },
        ],
        emails: ["kept@x.local"],
        emailVerified: true,
      });
    });

    it("keeps Date and BigInt values as they are", () => {
      const when = new Date("2026-01-02T03:04:05Z");
      const out = redactEmails({
        createdAt: when,
        size: 12n,
        user: { email: "u@x.local", joined: when },
      });
      expect(out.createdAt).toBeInstanceOf(Date);
      expect(out.createdAt.getTime()).toBe(when.getTime());
      expect(out.size).toBe(12n);
      expect(out.user.joined).toBeInstanceOf(Date);
      expect(out.user.email).toBeNull();
    });

    it("does not modify its input and passes primitives through", () => {
      const input = { email: "x@x.local" };
      redactEmails(input);
      expect(input.email).toBe("x@x.local");
      expect(redactEmails("plain")).toBe("plain");
      expect(redactEmails(null)).toBeNull();
      expect(redactEmails(5)).toBe(5);
    });
  });

  // ── C. Comment edits need current access ───────────────────────

  describe("editing your own comments", () => {
    async function commentWorld() {
      const w = await world({ public: false });
      const asMember = await makeAppCaller({ asUser: w.member });
      const mr = await asMember.mergeRequest.create({
        repoId: w.repo.id,
        title: "MR",
        sourceBranchName: "feature/x",
        targetBranchName: "main",
      });
      const issue = await asMember.issue.create({
        repoId: w.repo.id,
        title: "Issue",
      });
      const mrComment = await asMember.mergeRequest.addComment({
        repoId: w.repo.id,
        mrNumber: mr.number,
        body: "original",
      });
      const issueComment = await asMember.issue.addComment({
        issueId: issue.id,
        body: "original",
      });
      return { ...w, asMember, mrComment, issueComment };
    }

    async function bodies(mrCommentId: string, issueCommentId: string) {
      const mr = await db.mergeRequestComment.findUnique({
        where: { id: mrCommentId },
      });
      const issue = await db.issueComment.findUnique({
        where: { id: issueCommentId },
      });
      return { mr: mr?.body ?? null, issue: issue?.body ?? null };
    }

    it("the author can edit and delete while a member", async () => {
      const w = await commentWorld();
      await w.asMember.mergeRequest.updateComment({
        commentId: w.mrComment.id,
        body: "edited",
      });
      await w.asMember.issue.updateComment({
        commentId: w.issueComment.id,
        body: "edited",
      });
      expect(await bodies(w.mrComment.id, w.issueComment.id)).toEqual({
        mr: "edited",
        issue: "edited",
      });

      await w.asMember.mergeRequest.deleteComment({
        commentId: w.mrComment.id,
      });
      await w.asMember.issue.deleteComment({ commentId: w.issueComment.id });
      expect(await bodies(w.mrComment.id, w.issueComment.id)).toEqual({
        mr: null,
        issue: null,
      });
    });

    it("the author removed from the org gets FORBIDDEN and the comments stay", async () => {
      const w = await commentWorld();
      await removeFromOrg(w.org.id, w.member.id);

      await expect(
        w.asMember.mergeRequest.updateComment({
          commentId: w.mrComment.id,
          body: "edited",
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(
        w.asMember.mergeRequest.deleteComment({ commentId: w.mrComment.id }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(
        w.asMember.issue.updateComment({
          commentId: w.issueComment.id,
          body: "edited",
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(
        w.asMember.issue.deleteComment({ commentId: w.issueComment.id }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      expect(await bodies(w.mrComment.id, w.issueComment.id)).toEqual({
        mr: "original",
        issue: "original",
      });
    });

    it("after the repo is soft-deleted the author gets NOT_FOUND", async () => {
      const w = await commentWorld();
      await softDeleteRepo(w.repo.id);

      await expect(
        w.asMember.mergeRequest.updateComment({
          commentId: w.mrComment.id,
          body: "edited",
        }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(
        w.asMember.mergeRequest.deleteComment({ commentId: w.mrComment.id }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(
        w.asMember.issue.updateComment({
          commentId: w.issueComment.id,
          body: "edited",
        }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(
        w.asMember.issue.deleteComment({ commentId: w.issueComment.id }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });

      expect(await bodies(w.mrComment.id, w.issueComment.id)).toEqual({
        mr: "original",
        issue: "original",
      });
    });
  });

  // ── C. repo.getRepo ────────────────────────────────────────────

  describe("repo.getRepo", () => {
    it("returns only the org's id and name and no internal repo fields", async () => {
      const w = await world();
      await db.org.update({
        where: { id: w.org.id },
        data: { stripeCustomerId: "cus_x", stripeSubscriptionId: "sub_x" },
      });
      await db.repo.update({
        where: { id: w.repo.id },
        data: { r2BucketName: "bucket-x" },
      });
      await db.repoRole.create({
        data: { repoId: w.repo.id, userId: w.member.id, access: "WRITE" },
      });
      const caller = await makeAppCaller({ asUser: w.member });
      const repo = await caller.repo.getRepo({ id: w.repo.id });

      expect(repo.id).toBe(w.repo.id);
      expect(Object.keys(repo.org).sort()).toEqual(["id", "name"]);
      expect(repo.org).toEqual({ id: w.org.id, name: w.org.name });
      expect(repo).not.toHaveProperty("r2BucketName");
      expect(repo).not.toHaveProperty("additionalRoles");
      const serialized = JSON.stringify(repo, (_key, value: unknown) =>
        typeof value === "bigint" ? value.toString() : value,
      );
      expect(serialized).not.toMatch(/cus_x|sub_x|bucket-x/);
    });
  });

  // ── C. repo.setMergePermissions ────────────────────────────────

  describe("repo.setMergePermissions", () => {
    async function permittedUserIds(repoId: string) {
      const rows = await db.mergePermission.findMany({
        where: { repoId, type: "MAINLINE" },
        select: { userId: true },
      });
      return rows.map((r) => r.userId).sort();
    }

    it("accepts org members by email in any case", async () => {
      const w = await world();
      const caller = await makeAppCaller({ asUser: w.owner });
      await expect(
        caller.repo.setMergePermissions({
          repoId: w.repo.id,
          type: "MAINLINE",
          userEmails: [w.member.email.toUpperCase(), w.owner.email],
        }),
      ).resolves.toEqual({ count: 2 });
      expect(await permittedUserIds(w.repo.id)).toEqual(
        [w.member.id, w.owner.id].sort(),
      );
    });

    it("rejects a non-member's email and leaves the list untouched", async () => {
      const w = await world();
      const caller = await makeAppCaller({ asUser: w.owner });
      await caller.repo.setMergePermissions({
        repoId: w.repo.id,
        type: "MAINLINE",
        userEmails: [w.member.email],
      });

      await expect(
        caller.repo.setMergePermissions({
          repoId: w.repo.id,
          type: "MAINLINE",
          userEmails: [w.owner.email, w.outsider.email],
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      expect(await permittedUserIds(w.repo.id)).toEqual([w.member.id]);
    });
  });

  // ── C. workspace branch state and sync status ──────────────────

  describe("workspace procedures", () => {
    async function workspaceWorld() {
      const w = await world({ public: false });
      const ws = await makeWorkspace(db, w.repo.id, w.org.id, w.member.id);
      return {
        ...w,
        ws,
        asMember: await makeAppCaller({ asUser: w.member }),
      };
    }

    it("the owner who is a member can set and read state", async () => {
      const w = await workspaceWorld();
      await expect(
        w.asMember.workspace.setBranchState({
          workspaceId: w.ws.id,
          domainBranchName: "main",
          activeBranches: ["feature/x"],
        }),
      ).resolves.toEqual({ ok: true });
      await expect(
        w.asMember.workspace.getBranchState({ workspaceId: w.ws.id }),
      ).resolves.toEqual({
        domainBranchName: "main",
        activeBranches: ["feature/x"],
      });
      await expect(
        w.asMember.workspace.updateSyncStatus({
          workspaceId: w.ws.id,
          changelistNumber: 0,
        }),
      ).resolves.toEqual({ ok: true });
    });

    it("the owner removed from the org gets FORBIDDEN", async () => {
      const w = await workspaceWorld();
      await removeFromOrg(w.org.id, w.member.id);

      await expect(
        w.asMember.workspace.setBranchState({
          workspaceId: w.ws.id,
          domainBranchName: "main",
          activeBranches: ["feature/x"],
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(
        w.asMember.workspace.getBranchState({ workspaceId: w.ws.id }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(
        w.asMember.workspace.updateSyncStatus({
          workspaceId: w.ws.id,
          changelistNumber: 0,
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      const row = await db.workspace.findUniqueOrThrow({
        where: { id: w.ws.id },
        include: { activeBranches: true },
      });
      expect(row.activeBranches).toEqual([]);
      expect(row.syncedChangelistNumber).toBeNull();
    });
  });

  // ── C. Team-sync notifications ─────────────────────────────────

  describe("team-sync notifications", () => {
    async function notifyWorld() {
      const w = await world({ public: false, defaultRepoAccess: "READ" });
      const former = await makeUser(db);
      const stayer = await makeUser(db);
      for (const u of [former, stayer]) {
        await db.orgUser.create({
          data: { orgId: w.org.id, userId: u.id, role: "MEMBER" },
        });
      }
      return { ...w, former, stayer };
    }

    async function notificationsFor(userId: string, type?: string) {
      return db.notification.count({
        where: { userId, ...(type && { type }) },
      });
    }

    const opts = (
      w: {
        repo: { id: string; name: string };
        org: { name: string };
        owner: { id: string };
      },
      changelistNumber: number,
    ) => ({
      repoId: w.repo.id,
      orgName: w.org.name,
      repoName: w.repo.name,
      changelistNumber,
      actorId: w.owner.id,
    });

    it("notifyChangelistComment skips an author and commenter who lost access", async () => {
      const w = await notifyWorld();
      await makeChangelist(db, w.repo.id, w.former.id, { number: 1 });
      for (const authorId of [w.former.id, w.stayer.id, w.member.id]) {
        await db.changelistComment.create({
          data: {
            repoId: w.repo.id,
            changelistNumber: 1,
            authorId,
            body: "c",
          },
        });
      }
      await removeFromOrg(w.org.id, w.former.id);
      await removeFromOrg(w.org.id, w.member.id);

      await notifyChangelistComment(db, opts(w, 1));

      expect(await notificationsFor(w.former.id)).toBe(0);
      expect(await notificationsFor(w.member.id)).toBe(0);
      expect(await notificationsFor(w.stayer.id, "changelist_comment")).toBe(1);
      expect(await notificationsFor(w.owner.id)).toBe(0);
    });

    it("notifyChangelistComment reaches a past author who still has access", async () => {
      const w = await notifyWorld();
      await makeChangelist(db, w.repo.id, w.stayer.id, { number: 1 });
      await notifyChangelistComment(db, opts(w, 1));
      expect(await notificationsFor(w.stayer.id, "changelist_comment")).toBe(1);
    });

    it("notifyChangelistMarkedBad skips an author who lost access", async () => {
      const w = await notifyWorld();
      await makeChangelist(db, w.repo.id, w.former.id, { number: 1 });
      await makeChangelist(db, w.repo.id, w.stayer.id, { number: 2 });
      await removeFromOrg(w.org.id, w.former.id);

      await notifyChangelistMarkedBad(db, opts(w, 1));
      await notifyChangelistMarkedBad(db, opts(w, 2));

      expect(await notificationsFor(w.former.id)).toBe(0);
      expect(await notificationsFor(w.stayer.id, "changelist_marked_bad")).toBe(
        1,
      );
    });

    it("notifyChangelistMarkedBad sends nothing once the repo is soft-deleted", async () => {
      const w = await notifyWorld();
      await makeChangelist(db, w.repo.id, w.stayer.id, { number: 1 });
      await softDeleteRepo(w.repo.id);
      await notifyChangelistMarkedBad(db, opts(w, 1));
      expect(await notificationsFor(w.stayer.id)).toBe(0);
    });

    it("notifyBadgeTransition skips a blamed author who lost access", async () => {
      const w = await notifyWorld();
      await db.changelist.create({
        data: {
          number: 1,
          parentNumber: 0,
          message: "by former",
          versionIndex: "",
          repoId: w.repo.id,
          userId: w.former.id,
        },
      });
      await db.changelist.create({
        data: {
          number: 2,
          parentNumber: 1,
          message: "by stayer",
          versionIndex: "",
          repoId: w.repo.id,
          userId: w.stayer.id,
        },
      });
      await removeFromOrg(w.org.id, w.former.id);

      await notifyBadgeTransition(db, {
        ...opts(w, 2),
        badgeName: "build",
        transition: "failure",
      });

      expect(await notificationsFor(w.former.id)).toBe(0);
      expect(await notificationsFor(w.stayer.id, "build_badge_failure")).toBe(
        1,
      );
    });
  });

  // ── C. repo.list ───────────────────────────────────────────────

  describe("repo.list", () => {
    async function listWorld(defaultRepoAccess: "NONE" | "READ") {
      const admin = await makeUser(db);
      const billing = await makeUser(db);
      const member = await makeUser(db);
      const org = await makeOrg(db, {
        ownerId: admin.id,
        ownerRole: "ADMIN",
        defaultRepoAccess,
      });
      await db.orgUser.create({
        data: { orgId: org.id, userId: billing.id, role: "BILLING" },
      });
      await db.orgUser.create({
        data: { orgId: org.id, userId: member.id, role: "MEMBER" },
      });
      const mk = (name: string, isPublic = false) =>
        makeRepo(db, org.id, admin.id, { name, public: isPublic });
      await mk("pub", true);
      const granted = await mk("granted");
      const noneRole = await mk("none-role");
      await mk("hidden");
      const gone = await mk("gone", true);
      await softDeleteRepo(gone.id);
      for (const userId of [billing.id, member.id]) {
        await db.repoRole.create({
          data: { repoId: granted.id, userId, access: "READ" },
        });
        await db.repoRole.create({
          data: { repoId: noneRole.id, userId, access: "NONE" },
        });
      }
      return { admin, billing, member, org };
    }

    async function namesFor(user: TestUser, orgId: string) {
      const caller = await makeAppCaller({ asUser: user });
      return (await caller.repo.list({ orgId })).map((r) => r.name).sort();
    }

    it("with default access NONE, BILLING sees public and granted repos only", async () => {
      const w = await listWorld("NONE");
      expect(await namesFor(w.billing, w.org.id)).toEqual(["granted", "pub"]);
      expect(await namesFor(w.member, w.org.id)).toEqual(["granted", "pub"]);
    });

    it("an ADMIN sees every live repo", async () => {
      const w = await listWorld("NONE");
      expect(await namesFor(w.admin, w.org.id)).toEqual(
        ["granted", "hidden", "none-role", "pub"].sort(),
      );
    });

    it("with default access READ, members see every live repo", async () => {
      const w = await listWorld("READ");
      const all = ["granted", "hidden", "none-role", "pub"].sort();
      expect(await namesFor(w.member, w.org.id)).toEqual(all);
      expect(await namesFor(w.billing, w.org.id)).toEqual(all);
    });

    it("a non-member gets FORBIDDEN", async () => {
      const w = await listWorld("READ");
      const stranger = await makeUser(db);
      const caller = await makeAppCaller({ asUser: stranger });
      await expect(caller.repo.list({ orgId: w.org.id })).rejects.toMatchObject(
        { code: "FORBIDDEN" },
      );
    });
  });

  // ── C. repo.getMyRepoAccess ────────────────────────────────────

  describe("repo.getMyRepoAccess", () => {
    it("reports access for a live repo", async () => {
      const w = await world();
      const caller = await makeAppCaller({ asUser: w.member });
      await expect(
        caller.repo.getMyRepoAccess({ repoId: w.repo.id }),
      ).resolves.toMatchObject({ isMember: true, canWrite: true });
    });

    it("is NOT_FOUND for a soft-deleted repo", async () => {
      const w = await world();
      await softDeleteRepo(w.repo.id);
      const caller = await makeAppCaller({ asUser: w.owner });
      await expect(
        caller.repo.getMyRepoAccess({ repoId: w.repo.id }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
    });

    it("is NOT_FOUND for a repo in a soft-deleted org", async () => {
      const w = await world();
      await db.org.update({
        where: { id: w.org.id },
        data: { deletedAt: new Date() },
      });
      const caller = await makeAppCaller({ asUser: w.owner });
      await expect(
        caller.repo.getMyRepoAccess({ repoId: w.repo.id }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
    });
  });

  // ── C. org.createOrg with billing ──────────────────────────────

  describe("org.createOrg", () => {
    afterEach(() => {
      disableLicenseManager();
    });

    it("is FORBIDDEN when Stripe is enabled", async () => {
      enableLicenseManager();
      setConfig("stripe.enabled", true);
      const user = await makeUser(db);
      const caller = await makeAppCaller({ asUser: user });
      await expect(
        caller.org.createOrg({ name: "Through checkout" }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect(await db.org.count({ where: { name: "Through checkout" } })).toBe(
        0,
      );
    });

    it("succeeds on a license manager with Stripe turned off", async () => {
      enableLicenseManager();
      setConfig("stripe.enabled", false);
      const user = await makeUser(db);
      const caller = await makeAppCaller({ asUser: user });
      await expect(
        caller.org.createOrg({ name: "Direct" }),
      ).resolves.toMatchObject({ name: "Direct" });
    });

    it("succeeds on an instance that is not a license manager", async () => {
      const user = await makeUser(db);
      const caller = await makeAppCaller({ asUser: user });
      await expect(
        caller.org.createOrg({ name: "Self-hosted" }),
      ).resolves.toMatchObject({ name: "Self-hosted" });
    });
  });
});
