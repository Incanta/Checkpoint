import "server-only";

import type { PrismaClient } from "@prisma/client";
import config from "@incanta/config";
import { Logger } from "./logging";
import { isMfaCompliant } from "./auth/mfa";
import { sendEmail, isEmailEnabled, inviteToSignupEmail } from "./email";

export type InviteMode = "public" | "member" | "org-admin" | "admin";

/**
 * Registration policy for the instance.
 *   "public"    - anyone may register; the invite page is still available so
 *                 members can pre-provision access.
 *   "member"    - only the first user may self-register; everyone else needs
 *                 an invite, and any member may create invites.
 *   "org-admin" - like "member", but only a checkpointAdmin, or an org admin
 *                 inviting someone into an org they administer, may bring a
 *                 new person onto the instance.
 *   "admin"     - like "member", but only a checkpointAdmin may create
 *                 invites.
 */
export function getInviteMode(): InviteMode {
  const mode = config.get<string>("auth.invite-only");
  if (
    mode === "public" ||
    mode === "member" ||
    mode === "org-admin" ||
    mode === "admin"
  ) {
    return mode;
  }
  // Fail closed to the most restrictive setting if misconfigured.
  Logger.warn(
    `[invites] Unknown auth.invite-only value "${mode}"; defaulting to "admin"`,
  );
  return "admin";
}

/** Emails are stored/compared lowercased so matching is provider-agnostic. */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

const validInviteWhere = () => ({
  status: "PENDING" as const,
  OR: [{ expiresAt: null }, { expiresAt: { gte: new Date() } }],
});

/**
 * Every PENDING, unexpired invite for the given email, most recent first.
 * Only for an email whose owner has been proven (an identity provider that
 * verified it): an email typed into a form proves nothing.
 */
export async function findValidInvitesByEmail(
  db: PrismaClient,
  email: string,
) {
  return db.invite.findMany({
    where: { email: normalizeEmail(email), ...validInviteWhere() },
    orderBy: { createdAt: "desc" },
  });
}

/**
 * The PENDING, unexpired invite with this token, provided it was issued to
 * `email`. The token is the capability: it only reaches the invitee through
 * the invite link, so holding it (for the invited address) is what lets
 * someone redeem the invite.
 */
export async function findValidInviteByToken(
  db: PrismaClient,
  token: string,
  email: string,
) {
  if (!token) return null;
  const invite = await db.invite.findFirst({
    where: { token, ...validInviteWhere() },
  });
  if (invite?.email !== normalizeEmail(email)) {
    return null;
  }
  return invite;
}

/**
 * Whether an invite may admit a new account under the registration policy.
 * A checkpointAdmin's invites always do. In "org-admin" mode an invite also
 * does when it grants a role in an org its inviter still administers, so new
 * people only arrive as members of an org. In "admin" mode no other invite
 * does: an org admin's invites are then for existing accounts only.
 */
export async function inviteAdmitsSignup(
  db: PrismaClient,
  invite: { id: string; invitedById: string },
): Promise<boolean> {
  const mode = getInviteMode();
  if (mode === "public" || mode === "member") return true;
  const inviter = await db.user.findUnique({
    where: { id: invite.invitedById },
    select: { checkpointAdmin: true },
  });
  if (!inviter) return false;
  if (inviter.checkpointAdmin) return true;
  if (mode !== "org-admin") return false;

  const orgRoles = await db.inviteOrgRole.findMany({
    where: { inviteId: invite.id },
    select: { orgId: true },
  });
  if (orgRoles.length === 0) return false;
  const { orgIds } = await getGrantableScope(db, invite.invitedById, false);
  return orgRoles.some((r) => orgIds.has(r.orgId));
}

/**
 * Whether a user may create invites under the registration policy. In
 * "org-admin" mode that is anyone who administers an org or repo (their
 * invites must grant access to something they administer).
 */
export async function userCanInvite(
  db: PrismaClient,
  user: { id: string; checkpointAdmin: boolean },
): Promise<boolean> {
  if (user.checkpointAdmin) return true;
  const mode = getInviteMode();
  if (mode === "admin") return false;
  if (mode !== "org-admin") return true;
  const { orgIds, repoIds } = await getGrantableScope(db, user.id, false);
  return orgIds.size > 0 || repoIds.size > 0;
}

/**
 * Orgs a user may grant membership in, and repos they may grant access to:
 * orgs they administer (with all their repos) and repos they hold ADMIN on,
 * minus deleted ones and any whose org requires MFA the user lacks.
 * checkpointAdmins may grant anything.
 */
export async function getGrantableScope(
  db: PrismaClient,
  userId: string,
  isCheckpointAdmin: boolean,
): Promise<{ orgIds: Set<string>; repoIds: Set<string> }> {
  if (isCheckpointAdmin) {
    const [orgs, repos] = await Promise.all([
      db.org.findMany({ where: { deletedAt: null }, select: { id: true } }),
      db.repo.findMany({
        where: { deletedAt: null, org: { deletedAt: null } },
        select: { id: true },
      }),
    ]);
    return {
      orgIds: new Set(orgs.map((o) => o.id)),
      repoIds: new Set(repos.map((r) => r.id)),
    };
  }

  const orgIds = new Set<string>();
  const repoIds = new Set<string>();

  const adminMemberships = await db.orgUser.findMany({
    where: { userId, role: "ADMIN" },
    include: {
      org: {
        include: {
          repos: { where: { deletedAt: null }, select: { id: true } },
        },
      },
    },
  });
  // An org's MFA requirement takes away the admin rights of anyone who does
  // not meet it, including the right to invite.
  const adminRepoRoles = await db.repoRole.findMany({
    where: { userId, access: "ADMIN" },
    include: {
      repo: {
        select: {
          id: true,
          deletedAt: true,
          org: { select: { requireMfa: true, deletedAt: true } },
        },
      },
    },
  });
  const compliant =
    adminMemberships.some((m) => m.org.requireMfa) ||
    adminRepoRoles.some((rr) => rr.repo.org.requireMfa)
      ? await isMfaCompliant(db, userId)
      : true;

  for (const m of adminMemberships) {
    if (m.org.deletedAt) continue;
    if (m.org.requireMfa && !compliant) continue;
    orgIds.add(m.orgId);
    for (const repo of m.org.repos) {
      repoIds.add(repo.id);
    }
  }

  for (const rr of adminRepoRoles) {
    if (rr.repo.deletedAt || rr.repo.org.deletedAt) continue;
    if (rr.repo.org.requireMfa && !compliant) continue;
    repoIds.add(rr.repoId);
  }

  return { orgIds, repoIds };
}

/**
 * Materialize an invite's access grants onto a user and mark the invite
 * ACCEPTED. Each grant is applied only if the inviter may still bestow it
 * (still an admin there, org or repo not deleted), so an invite cannot
 * outlive its inviter's rights. Grants that already exist are skipped.
 */
export async function consumeInvite(
  db: PrismaClient,
  inviteId: string,
  userId: string,
): Promise<void> {
  const invite = await db.invite.findUnique({
    where: { id: inviteId },
    include: {
      orgRoles: true,
      repoRoles: true,
      invitedBy: { select: { id: true, checkpointAdmin: true } },
    },
  });

  if (invite?.status !== "PENDING") {
    return;
  }
  if (invite.expiresAt && invite.expiresAt < new Date()) {
    return;
  }

  const scope = invite.invitedBy
    ? await getGrantableScope(
        db,
        invite.invitedBy.id,
        invite.invitedBy.checkpointAdmin,
      )
    : { orgIds: new Set<string>(), repoIds: new Set<string>() };

  // Apply the username from the invite if the user didn't set one at signup.
  if (invite.username) {
    const user = await db.user.findUnique({
      where: { id: userId },
      select: { username: true },
    });
    if (user && !user.username) {
      await db.user.update({
        where: { id: userId },
        data: { username: invite.username },
      });
    }
  }

  // Org memberships. Skip any the user is already a member of.
  for (const orgRole of invite.orgRoles) {
    if (!scope.orgIds.has(orgRole.orgId)) {
      Logger.warn(
        `[invites] Skipping org grant ${orgRole.orgId} of invite ${invite.id}: the inviter can no longer grant it`,
      );
      continue;
    }
    const existing = await db.orgUser.findFirst({
      where: { orgId: orgRole.orgId, userId },
    });
    if (!existing) {
      await db.orgUser.create({
        data: { orgId: orgRole.orgId, userId, role: orgRole.role },
      });
    }
  }

  // Repo-specific roles. Skip any that already exist.
  for (const repoRole of invite.repoRoles) {
    if (!scope.repoIds.has(repoRole.repoId)) {
      Logger.warn(
        `[invites] Skipping repo grant ${repoRole.repoId} of invite ${invite.id}: the inviter can no longer grant it`,
      );
      continue;
    }
    const existing = await db.repoRole.findFirst({
      where: { repoId: repoRole.repoId, userId },
    });
    if (!existing) {
      await db.repoRole.create({
        data: {
          repoId: repoRole.repoId,
          userId,
          access: repoRole.access,
        },
      });
    }
  }

  await db.invite.update({
    where: { id: inviteId },
    data: {
      status: "ACCEPTED",
      acceptedById: userId,
      acceptedAt: new Date(),
    },
  });
}

/** The link an invitee follows to sign up or, with an account, to accept. */
export function buildSignupUrl(token: string): string {
  const base = config.get<string>("server.external-url").replace(/\/$/, "");
  return `${base}/signin?invite=${encodeURIComponent(token)}`;
}

/** Send the invite email when email is configured; never throws. */
export async function maybeSendInviteEmail(
  to: string,
  inviterName: string,
  signupUrl: string,
  orgNames: string[],
  repoNames: string[],
): Promise<boolean> {
  if (!isEmailEnabled()) {
    return false;
  }
  const summaryParts = [...orgNames, ...repoNames];
  const summary = summaryParts.length > 0 ? summaryParts.join(", ") : undefined;
  try {
    return await sendEmail({
      to,
      ...inviteToSignupEmail(inviterName, signupUrl, summary),
    });
  } catch (err: unknown) {
    Logger.warn(
      `[invites] Failed to send invite email to ${to}: ${JSON.stringify(err)}`,
    );
    return false;
  }
}

/**
 * Invite someone into an org. Joining takes the invitee's consent: they
 * accept through the link, signing up first if they have no account. The
 * caller must already be allowed to grant the role.
 */
export async function createOrgInvite(
  db: PrismaClient,
  opts: {
    orgId: string;
    email: string;
    role: "ADMIN" | "MEMBER" | "BILLING";
    inviter: { id: string; name: string | null; email: string };
  },
): Promise<{ id: string; signupUrl: string; emailSent: boolean }> {
  const invite = await db.invite.create({
    data: {
      email: normalizeEmail(opts.email),
      invitedById: opts.inviter.id,
      expiresAt: new Date(Date.now() + 14 * 24 * 60 * 60 * 1000),
      orgRoles: { create: [{ orgId: opts.orgId, role: opts.role }] },
    },
    include: { orgRoles: { include: { org: { select: { name: true } } } } },
  });

  const signupUrl = buildSignupUrl(invite.token);
  const emailSent = await maybeSendInviteEmail(
    invite.email,
    opts.inviter.name ?? opts.inviter.email,
    signupUrl,
    invite.orgRoles.map((r) => r.org.name),
    [],
  );
  return { id: invite.id, signupUrl, emailSent };
}

/**
 * The invites a new account redeems. A password sign-up sends the invite's
 * token (`inviteToken` in the request body) and redeems that invite if it was
 * issued to the sign-up's email; an email typed into the form proves nothing
 * on its own. An identity provider that verified the email proves ownership,
 * so such a sign-up redeems every pending invite for that address.
 */
export async function signupInvites(
  db: PrismaClient,
  user: { email?: string | null; emailVerified?: boolean | null },
  context: { body?: unknown } | null,
): Promise<Array<{ id: string; invitedById: string }>> {
  const email = user.email;
  if (!email) return [];

  const body = context?.body;
  const token =
    body && typeof body === "object" && "inviteToken" in body
      ? (body as { inviteToken?: unknown }).inviteToken
      : undefined;
  if (typeof token === "string" && token.length > 0) {
    const invite = await findValidInviteByToken(db, token, email);
    return invite ? [invite] : [];
  }

  if (user.emailVerified === true) {
    return findValidInvitesByEmail(db, email);
  }
  return [];
}

/**
 * Whether a new account may be created. The very first account always may
 * (it bootstraps the instance and becomes its checkpointAdmin); after that,
 * registration stays closed until setup is complete, is open to anyone in
 * "public" mode, and otherwise needs an invite that admits new accounts,
 * redeemed by its token or by an email an identity provider verified.
 */
export async function registrationAllowed(
  db: PrismaClient,
  user: { email?: string | null; emailVerified?: boolean | null },
  context: { body?: unknown } | null,
): Promise<boolean> {
  if ((await db.user.count()) === 0) return true;

  const settings = await db.instanceSettings.findUnique({
    where: { id: "default" },
  });
  if (!settings?.setupCompletedAt) return false;

  if (getInviteMode() === "public") return true;

  for (const invite of await signupInvites(db, user, context)) {
    if (await inviteAdmitsSignup(db, invite)) return true;
  }
  return false;
}
