import { z } from "zod";
import { TRPCError } from "@trpc/server";

import {
  createTRPCRouter,
  protectedProcedure,
  publicProcedure,
} from "~/server/api/trpc";
import { getCheckpointUser } from "~/server/api/auth-utils";
import {
  consumeInvite,
  findValidInviteByToken,
  getGrantableScope,
  getInviteMode,
  normalizeEmail,
  userCanInvite,
  buildSignupUrl,
  maybeSendInviteEmail,
} from "~/server/invites";
import { isLicenseManager } from "~/server/license-utils";
import type { Prisma, PrismaClient } from "@prisma/client";

const orgRoleInput = z.object({
  orgId: z.string(),
  role: z.enum(["MEMBER", "BILLING", "ADMIN"]).default("MEMBER"),
});

const repoRoleInput = z.object({
  repoId: z.string(),
  access: z.enum(["READ", "WRITE", "ADMIN"]).default("WRITE"),
});

export const inviteRouter = createTRPCRouter({
  /** Whether the current user may create invitations. */
  canInvite: protectedProcedure.query(async ({ ctx }) => {
    const mode = getInviteMode();
    const user = await getCheckpointUser(ctx);
    const canInvite = await userCanInvite(ctx.db, user);
    // The BILLING org role only makes sense on license-manager instances; the
    // UI uses this to hide it as a grantable option elsewhere.
    // In "org-admin" mode only an instance admin may invite someone without
    // giving them access to anything, and only an org grant brings a new
    // person onto the instance.
    const grantRequired = mode === "org-admin" && !user.checkpointAdmin;
    return {
      canInvite,
      mode,
      grantRequired,
      isLicenseManager: isLicenseManager(),
    };
  }),

  /**
   * Look up an invite by token for prefilling the signup form. Public so the
   * signin page can call it before the user is authenticated.
   */
  getByToken: publicProcedure
    .input(z.object({ token: z.string() }))
    .query(async ({ ctx, input }) => {
      const invite = await ctx.db.invite.findUnique({
        where: { token: input.token },
      });

      if (invite?.status !== "PENDING") {
        return { valid: false as const };
      }
      if (invite.expiresAt && invite.expiresAt < new Date()) {
        return { valid: false as const };
      }

      const grants = await ctx.db.invite.findUnique({
        where: { id: invite.id },
        select: {
          orgRoles: { select: { org: { select: { name: true } } } },
          repoRoles: {
            select: {
              repo: {
                select: { name: true, org: { select: { name: true } } },
              },
            },
          },
        },
      });

      return {
        valid: true as const,
        email: invite.email,
        displayName: invite.displayName,
        orgNames: grants?.orgRoles.map((r) => r.org.name) ?? [],
        repoNames:
          grants?.repoRoles.map((r) => `${r.repo.org.name}/${r.repo.name}`) ??
          [],
      };
    }),

  /**
   * Accept an invite into the signed-in account. The token comes from the
   * invite link and must belong to an invite issued to this account's email;
   * accepting is how an existing user agrees to join.
   */
  accept: protectedProcedure
    .input(z.object({ token: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      const user = await getCheckpointUser(ctx);
      const invite = await findValidInviteByToken(
        ctx.db,
        input.token,
        user.email,
      );
      if (!invite) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message:
            "This invitation is not valid for your account. It may have expired, been revoked, or been sent to a different email address.",
        });
      }

      await consumeInvite(ctx.db, invite.id, user.id);
      return { success: true };
    }),

  /**
   * Invitations visible to the current user: their own, and any that grant
   * access to an org they administer or a repo they hold ADMIN on. A
   * checkpointAdmin sees all of them.
   */
  list: protectedProcedure.query(async ({ ctx }) => {
    const user = await getCheckpointUser(ctx);
    const invites = await ctx.db.invite.findMany({
      where: user.checkpointAdmin
        ? {}
        : await manageableInvitesWhere(ctx.db, user.id),
      orderBy: { createdAt: "desc" },
      include: {
        invitedBy: { select: { id: true, name: true, email: true } },
        orgRoles: { include: { org: { select: { id: true, name: true } } } },
        repoRoles: {
          include: {
            repo: {
              select: { id: true, name: true, org: { select: { name: true } } },
            },
          },
        },
      },
    });

    return invites.map((invite) => ({
      id: invite.id,
      email: invite.email,
      displayName: invite.displayName,
      username: invite.username,
      status: invite.status,
      token: invite.token,
      signupUrl: buildSignupUrl(invite.token),
      expiresAt: invite.expiresAt,
      createdAt: invite.createdAt,
      acceptedAt: invite.acceptedAt,
      invitedBy: invite.invitedBy,
      orgRoles: invite.orgRoles.map((r) => ({
        orgId: r.orgId,
        orgName: r.org.name,
        role: r.role,
      })),
      repoRoles: invite.repoRoles.map((r) => ({
        repoId: r.repoId,
        repoName: r.repo.name,
        orgName: r.repo.org.name,
        access: r.access,
      })),
    }));
  }),

  /** Orgs and repos the current user may grant access to when inviting. */
  grantableTargets: protectedProcedure.query(async ({ ctx }) => {
    const user = await getCheckpointUser(ctx);
    const { orgIds, repoIds } = await getGrantableScope(
      ctx.db,
      user.id,
      user.checkpointAdmin,
    );

    const [orgs, repos] = await Promise.all([
      ctx.db.org.findMany({
        where: { id: { in: [...orgIds] }, deletedAt: null },
        select: { id: true, name: true },
        orderBy: { name: "asc" },
      }),
      ctx.db.repo.findMany({
        where: { id: { in: [...repoIds] }, deletedAt: null },
        select: { id: true, name: true, org: { select: { name: true } } },
        orderBy: { name: "asc" },
      }),
    ]);

    return {
      orgs,
      repos: repos.map((r) => ({
        id: r.id,
        name: r.name,
        orgName: r.org.name,
      })),
    };
  }),

  create: protectedProcedure
    .input(
      z.object({
        email: z.string().email(),
        displayName: z.string().trim().min(1).optional(),
        username: z.string().trim().min(1).optional(),
        orgRoles: z.array(orgRoleInput).default([]),
        repoRoles: z.array(repoRoleInput).default([]),
        expiresInDays: z.number().int().min(1).max(365).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const user = await getCheckpointUser(ctx);
      if (!(await userCanInvite(ctx.db, user))) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "You do not have permission to invite users",
        });
      }
      // Only an instance admin may invite someone onto the instance without
      // giving them access to anything; other inviters bring people into
      // something they administer.
      if (
        getInviteMode() === "org-admin" &&
        !user.checkpointAdmin &&
        input.orgRoles.length === 0 &&
        input.repoRoles.length === 0
      ) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Choose an organization or repository to invite them to",
        });
      }

      // An invite works for both new and existing accounts, and several
      // inviters may each have one outstanding for the same address, so the
      // response never says whether the email is registered or invited.
      const email = normalizeEmail(input.email);

      // The BILLING org role is only meaningful on license-manager instances.
      if (!isLicenseManager()) {
        for (const orgRole of input.orgRoles) {
          if (orgRole.role === "BILLING") {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: "The Billing role is not available on this instance",
            });
          }
        }
      }

      // Validate the requested grants against what this user may bestow.
      const { orgIds, repoIds } = await getGrantableScope(
        ctx.db,
        user.id,
        user.checkpointAdmin,
      );
      for (const orgRole of input.orgRoles) {
        if (!orgIds.has(orgRole.orgId)) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message:
              "You cannot grant access to one of the selected organizations",
          });
        }
      }
      for (const repoRole of input.repoRoles) {
        if (!repoIds.has(repoRole.repoId)) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message:
              "You cannot grant access to one of the selected repositories",
          });
        }
      }

      const expiresAt = input.expiresInDays
        ? new Date(Date.now() + input.expiresInDays * 24 * 60 * 60 * 1000)
        : null;

      const invite = await ctx.db.invite.create({
        data: {
          email,
          displayName: input.displayName,
          username: input.username,
          invitedById: user.id,
          expiresAt,
          orgRoles: {
            create: input.orgRoles.map((r) => ({
              orgId: r.orgId,
              role: r.role,
            })),
          },
          repoRoles: {
            create: input.repoRoles.map((r) => ({
              repoId: r.repoId,
              access: r.access,
            })),
          },
        },
        include: {
          orgRoles: { include: { org: { select: { name: true } } } },
          repoRoles: { include: { repo: { select: { name: true } } } },
        },
      });

      const signupUrl = buildSignupUrl(invite.token);
      const emailSent = await maybeSendInviteEmail(
        email,
        user.name ?? user.email ?? "A Checkpoint user",
        signupUrl,
        invite.orgRoles.map((r) => r.org.name),
        invite.repoRoles.map((r) => r.repo.name),
      );

      return { id: invite.id, token: invite.token, signupUrl, emailSent };
    }),

  revoke: protectedProcedure
    .input(z.object({ id: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const user = await getCheckpointUser(ctx);
      const invite = await ctx.db.invite.findUnique({
        where: { id: input.id },
      });
      if (!invite) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Invite not found" });
      }
      if (!(await canManageInvite(ctx.db, user, invite.id))) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "You cannot revoke this invite",
        });
      }
      if (invite.status !== "PENDING") {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Only pending invites can be revoked",
        });
      }

      await ctx.db.invite.update({
        where: { id: input.id },
        data: { status: "REVOKED" },
      });
      return { success: true };
    }),

  resend: protectedProcedure
    .input(z.object({ id: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const user = await getCheckpointUser(ctx);
      const invite = await ctx.db.invite.findUnique({
        where: { id: input.id },
        include: {
          orgRoles: { include: { org: { select: { name: true } } } },
          repoRoles: { include: { repo: { select: { name: true } } } },
        },
      });
      if (!invite) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Invite not found" });
      }
      if (!(await canManageInvite(ctx.db, user, invite.id))) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "You cannot resend this invite",
        });
      }
      if (invite.status !== "PENDING") {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Only pending invites can be resent",
        });
      }

      const signupUrl = buildSignupUrl(invite.token);
      const emailSent = await maybeSendInviteEmail(
        invite.email,
        user.name ?? user.email ?? "A Checkpoint user",
        signupUrl,
        invite.orgRoles.map((r) => r.org.name),
        invite.repoRoles.map((r) => r.repo.name),
      );
      return { emailSent, signupUrl };
    }),
});

/**
 * Invites a user may see and manage: their own, plus any that grant access
 * to an org they administer or a repo they hold ADMIN on, so an org's admins
 * can find and revoke every invite into it.
 */
async function manageableInvitesWhere(
  db: PrismaClient,
  userId: string,
): Promise<Prisma.InviteWhereInput> {
  const { orgIds, repoIds } = await getGrantableScope(db, userId, false);
  return {
    OR: [
      { invitedById: userId },
      { orgRoles: { some: { orgId: { in: [...orgIds] } } } },
      { repoRoles: { some: { repoId: { in: [...repoIds] } } } },
    ],
  };
}

async function canManageInvite(
  db: PrismaClient,
  user: { id: string; checkpointAdmin: boolean },
  inviteId: string,
): Promise<boolean> {
  if (user.checkpointAdmin) return true;
  const match = await db.invite.findFirst({
    where: {
      id: inviteId,
      ...(await manageableInvitesWhere(db, user.id)),
    },
    select: { id: true },
  });
  return match !== null;
}
