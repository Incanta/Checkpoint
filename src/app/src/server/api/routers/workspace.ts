import { z } from "zod";
import { TRPCError } from "@trpc/server";

import { createTRPCRouter, protectedProcedure } from "~/server/api/trpc";
import {
  assertWorkspaceOwnership,
  getUserAndRepoWithAccess,
} from "../auth-utils";
import { ClaimState, RepoAccess } from "@prisma/client";
import { releaseClaim } from "~/server/claims/claims";
import { resolveDomainBranchName } from "~/server/claims/domain";
import type { TRPCContextPrivate } from "~/server/api/trpc";

/**
 * Throws unless the workspace is the caller's and the caller can still read
 * its repo. A workspace outlives its owner's access (removal from the org, a
 * deleted repo), and these procedures read and write the repo's branch and
 * sync state.
 */
async function assertWorkspaceRepoAccess(
  ctx: TRPCContextPrivate,
  workspaceId: string,
): Promise<void> {
  await assertWorkspaceOwnership(ctx, workspaceId);
  const workspace = await ctx.db.workspace.findUniqueOrThrow({
    where: { id: workspaceId },
    select: { repoId: true },
  });
  await getUserAndRepoWithAccess(ctx, workspace.repoId, RepoAccess.READ);
}

export const workspaceRouter = createTRPCRouter({
  list: protectedProcedure.query(async ({ ctx }) => {
    return ctx.db.workspace.findMany({
      where: {
        deletedAt: null,
        userId: ctx.session.user.id,
      },
    });
  }),

  create: protectedProcedure
    .input(
      z.object({
        name: z.string().min(1).max(100),
        repoId: z.string(),
        defaultBranchName: z.string(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const { repo } = await getUserAndRepoWithAccess(
        ctx,
        input.repoId,
        RepoAccess.READ,
      );

      const newWorkspace = await ctx.db.workspace.create({
        data: {
          name: input.name,
          userId: ctx.session.user.id,
          repoId: input.repoId,
          orgId: repo.orgId,
          domainBranchName: input.defaultBranchName,
        },
      });

      return newWorkspace;
    }),

  rename: protectedProcedure
    .input(
      z.object({
        workspaceId: z.string(),
        name: z.string().trim().min(1).max(100),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await assertWorkspaceOwnership(ctx, input.workspaceId);

      return ctx.db.workspace.update({
        where: { id: input.workspaceId },
        data: { name: input.name },
      });
    }),

  /**
   * Retires a workspace whose files are going away. Its OPEN claims are
   * released, since nobody can finish that work. SUBMITTED claims stay: they
   * guard work already on a feature branch, and end when that branch merges
   * or is deleted.
   */
  delete: protectedProcedure
    .input(z.object({ workspaceId: z.string() }))
    .output(z.object({ releasedClaims: z.number() }))
    .mutation(async ({ ctx, input }) => {
      await assertWorkspaceOwnership(ctx, input.workspaceId);

      const open = await ctx.db.fileClaim.findMany({
        where: {
          workspaceId: input.workspaceId,
          releasedAt: null,
          state: ClaimState.OPEN,
        },
      });
      for (const claim of open) {
        await releaseClaim(ctx.db, claim, {
          userId: ctx.session.user.id,
          workspaceId: input.workspaceId,
        });
      }

      await ctx.db.workspace.update({
        where: { id: input.workspaceId },
        data: { deletedAt: new Date() },
      });

      return { releasedClaims: open.length };
    }),

  /**
   * Reports the workspace's branch state to the server.
   *
   * Claims are attributed per branch and taken at checkout time, so the server
   * needs to know the branch then, not only at submit. `activeBranches` is the
   * set of feature branches overlaid on the tree; empty means the workspace is
   * working directly on its domain root, which is what every workspace did
   * before multi-branch workspaces existed.
   */
  setBranchState: protectedProcedure
    .input(
      z.object({
        workspaceId: z.string(),
        domainBranchName: z.string(),
        activeBranches: z.array(z.string()).default([]),
      }),
    )
    .output(z.object({ ok: z.literal(true) }))
    .mutation(async ({ ctx, input }) => {
      await assertWorkspaceRepoAccess(ctx, input.workspaceId);

      const workspace = await ctx.db.workspace.findUnique({
        where: { id: input.workspaceId },
      });

      if (!workspace) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Workspace not found",
        });
      }

      const domain = await ctx.db.branch.findUnique({
        where: {
          repoId_name: {
            repoId: workspace.repoId,
            name: input.domainBranchName,
          },
        },
      });

      if (!domain) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: `Branch "${input.domainBranchName}" not found`,
        });
      }

      if (!domain.isClaimDomainRoot) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `"${input.domainBranchName}" is not a domain root. A workspace materializes from a mainline or release branch and overlays feature branches on top.`,
        });
      }

      // A stacked branch expresses its changes relative to its parent, so it
      // cannot be overlaid alone: activating it activates its whole ancestor
      // chain. Validate that the client sent complete chains rather than
      // silently producing a tree that is missing a layer.
      const active = new Set(input.activeBranches);
      const parents = new Map<string, string | null>();
      for (const branchName of input.activeBranches) {
        const branch = await ctx.db.branch.findUnique({
          where: { repoId_name: { repoId: workspace.repoId, name: branchName } },
        });

        if (!branch) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: `Branch "${branchName}" not found`,
          });
        }
        parents.set(branchName, branch.parentBranchName);

        const branchDomain = await resolveDomainBranchName(
          ctx.db,
          workspace.repoId,
          branch,
        );

        if (branchDomain !== input.domainBranchName) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: `"${branchName}" belongs to the "${branchDomain}" domain and cannot be overlaid on "${input.domainBranchName}"`,
          });
        }

        if (
          branch.parentBranchName &&
          branch.parentBranchName !== input.domainBranchName &&
          !active.has(branch.parentBranchName)
        ) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: `"${branchName}" is stacked on "${branch.parentBranchName}", which must be active too`,
          });
        }
      }

      // And only one chain, ancestor first. The workspace syncs the last
      // branch's head, which holds the branches beneath it; two siblings have
      // no head that holds both, so a pull would take one's changes out and a
      // submit would have no head to check its bases against.
      input.activeBranches.forEach((branchName, i) => {
        const beneath =
          i === 0 ? input.domainBranchName : input.activeBranches[i - 1]!;
        const parent = parents.get(branchName) ?? input.domainBranchName;
        if (parent !== beneath) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message:
              i === 0
                ? `"${branchName}" is stacked on "${parent}", which must come before it`
                : `"${branchName}" is not stacked on "${beneath}". A workspace has one chain of branches active: activate one of them at a time, or stack one on the other.`,
          });
        }
      });

      // A cross-domain move cannot carry claims: they are anchored to the
      // domain they were taken in, and re-anchoring would silently validate
      // against a domain that may already hold the path.
      //
      // Only OPEN claims block. An OPEN claim means the work is still in this
      // working tree, which is what a domain switch is about to replace. A
      // SUBMITTED claim has already reached the server and left the tree; it
      // stays anchored in its own domain and resolves when its branch merges,
      // regardless of where this workspace points next. Counting those too
      // would make submitting to a branch fail to clear the way for a switch,
      // which is exactly what the message below tells people to do.
      if (
        workspace.domainBranchName &&
        workspace.domainBranchName !== input.domainBranchName
      ) {
        const outstanding = await ctx.db.fileClaim.count({
          where: {
            workspaceId: input.workspaceId,
            releasedAt: null,
            state: ClaimState.OPEN,
            domainBranchName: workspace.domainBranchName,
          },
        });

        if (outstanding > 0) {
          throw new TRPCError({
            code: "CONFLICT",
            message: `This workspace has ${outstanding} file${outstanding === 1 ? "" : "s"} checked out in the "${workspace.domainBranchName}" domain. Submit or release them before switching to "${input.domainBranchName}".`,
          });
        }
      }

      await ctx.db.$transaction([
        ctx.db.workspace.update({
          where: { id: input.workspaceId },
          data: { domainBranchName: input.domainBranchName },
        }),
        ctx.db.workspaceBranch.deleteMany({
          where: {
            workspaceId: input.workspaceId,
            branchName: { notIn: input.activeBranches },
          },
        }),
        ...input.activeBranches.map((branchName) =>
          ctx.db.workspaceBranch.upsert({
            where: {
              workspaceId_branchName: {
                workspaceId: input.workspaceId,
                branchName,
              },
            },
            create: { workspaceId: input.workspaceId, branchName },
            update: {},
          }),
        ),
      ]);

      return { ok: true as const };
    }),

  getBranchState: protectedProcedure
    .input(z.object({ workspaceId: z.string() }))
    .query(async ({ ctx, input }) => {
      await assertWorkspaceRepoAccess(ctx, input.workspaceId);

      const workspace = await ctx.db.workspace.findUnique({
        where: { id: input.workspaceId },
        include: { activeBranches: true },
      });

      if (!workspace) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Workspace not found",
        });
      }

      return {
        domainBranchName: workspace.domainBranchName,
        activeBranches: workspace.activeBranches.map((b) => b.branchName),
      };
    }),

  // Team Sync presence: the daemon reports the CL a workspace synced to after
  // each successful pull so other clients can show "N users synced here".
  updateSyncStatus: protectedProcedure
    .input(
      z.object({
        workspaceId: z.string(),
        changelistNumber: z.number().nullable(),
      }),
    )
    .output(z.object({ ok: z.literal(true) }))
    .mutation(async ({ ctx, input }) => {
      await assertWorkspaceRepoAccess(ctx, input.workspaceId);

      await ctx.db.workspace.update({
        where: { id: input.workspaceId },
        data: {
          syncedChangelistNumber: input.changelistNumber,
          syncedAt: new Date(),
        },
      });

      return { ok: true as const };
    }),
});
