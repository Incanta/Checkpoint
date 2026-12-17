import { z } from "zod";
import { TRPCError } from "@trpc/server";

import { createTRPCRouter, protectedProcedure } from "~/server/api/trpc";
import {
  createRepoDirectory,
  deleteRepoDirectory,
} from "~/server/storage-service";
import { getRetentionDays } from "~/server/repo-retention";
import {
  isR2Enabled,
  createR2Bucket,
  deleteR2Bucket,
  setR2BucketLocks,
} from "~/server/r2-service";
import { lockedR2Prefixes } from "~/server/r2-scope";
import {
  RepoAccess,
  type OrgUser,
  type PrismaClient,
  type RepoRole,
} from "@prisma/client";
import { getUserAndRepoWithAccess } from "../auth-utils";
import { assertOrgMfa, isMfaCompliant } from "~/server/auth/mfa";
import { Logger } from "~/server/logging";
import { buildStateTreeBlocks } from "~/server/state-tree";
import { auditRepoPaths } from "~/server/repo-path-audit";
import { snapshotStoragePeak } from "~/server/billing/storage-usage";

/** What createRepo was doing when it failed. */
type CreateRepoStep = "r2-bucket" | "storage" | "records";

/** Storage createRepo has made so far, which a rollback removes. */
interface CreatedStorage {
  r2Bucket: string | null;
  directory: boolean;
}

const UNREACHABLE_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_SOCKET",
]);

/**
 * True for an error from a request that never got a response: fetch's
 * "fetch failed" TypeError, or a connection error code anywhere in the cause
 * chain.
 */
function isUnreachableError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; current && depth < 5; depth++) {
    if (current instanceof TypeError && current.message === "fetch failed") {
      return true;
    }
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string" && UNREACHABLE_CODES.has(code)) {
      return true;
    }
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function createRepoFailureMessage(step: CreateRepoStep, error: unknown): string {
  const unreachable = isUnreachableError(error);
  switch (step) {
    case "r2-bucket":
      return unreachable
        ? "Could not reach Cloudflare R2 to create the repository's bucket. The repository was not created; try again."
        : "Failed to create the R2 bucket for the repository. The repository was not created.";
    case "storage":
      return unreachable
        ? "Could not reach the storage server. The repository was not created; check that the storage server is running and try again."
        : "Failed to create storage for the repository. The repository was not created.";
    case "records":
      return "Failed to create the repository.";
  }
}

/**
 * Removes everything a failed createRepo made: its rows, then its storage.
 * Storage cleanup is best effort (the server may be the thing that is down);
 * a leftover directory or bucket is named by the repo's id, so it never
 * blocks creating a repo with the same name.
 */
async function rollbackRepoCreation(
  db: PrismaClient,
  repoId: string,
  orgId: string,
  created: CreatedStorage,
): Promise<void> {
  await db.repoRole.deleteMany({ where: { repoId } });
  await db.deletedBranch.deleteMany({ where: { repoId } });
  await db.branch.deleteMany({ where: { repoId } });
  await db.changelist.deleteMany({ where: { repoId } });
  await db.treeBlock.deleteMany({ where: { repoId } });
  await db.treeBlockLength.deleteMany({ where: { repoId } });
  await db.repo.delete({ where: { id: repoId } });

  if (created.directory) {
    try {
      await deleteRepoDirectory(orgId, repoId);
    } catch (error) {
      Logger.warn(
        `Could not remove storage directory of failed repo ${repoId}: ${errorText(error)}`,
      );
    }
  }
  if (created.r2Bucket) {
    try {
      await setR2BucketLocks(created.r2Bucket, []);
      await deleteR2Bucket(created.r2Bucket);
    } catch (error) {
      Logger.warn(
        `Could not remove R2 bucket ${created.r2Bucket} of failed repo ${repoId}: ${errorText(error)}`,
      );
    }
  }
}

export const repoRouter = createTRPCRouter({
  getRepo: protectedProcedure
    .input(
      z.object({
        id: z.string(),
      }),
    )
    .query(async ({ ctx, input }) => {
      const { repo } = await getUserAndRepoWithAccess(
        ctx,
        input.id,
        RepoAccess.READ,
      );

      // The gate loads the whole org row (billing state, Stripe ids) and the
      // caller's own grants; readers get the repo and the org's name only.
      const {
        org,
        additionalRoles: _roles,
        r2BucketName: _bucket,
        ...fields
      } = repo;
      return { ...fields, org: { id: org.id, name: org.name } };
    }),

  getMyRepoAccess: protectedProcedure
    .input(z.object({ repoId: z.string() }))
    .query(async ({ ctx, input }) => {
      const userId = ctx.session.user.id;

      const repo = await ctx.db.repo.findUnique({
        where: { id: input.repoId },
        include: {
          org: { include: { users: { where: { userId } } } },
          additionalRoles: { where: { userId } },
        },
      });

      if (!repo || repo.deletedAt || repo.org.deletedAt) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Repository not found",
        });
      }

      let orgUser: OrgUser | undefined = repo.org.users[0];
      let repoRole: RepoRole | undefined = repo.additionalRoles[0];

      // Mirrors getUserAndRepoWithAccess, so the UI does not offer actions
      // the server will refuse.
      const mfaBlocked =
        repo.org.requireMfa &&
        !!(orgUser || repoRole) &&
        !(await isMfaCompliant(ctx.db, userId));
      if (mfaBlocked) {
        orgUser = undefined;
        repoRole = undefined;
      }

      const isMember = !!orgUser;

      const canWrite = !!(
        orgUser &&
        (orgUser.role === "ADMIN" ||
          repo.org.defaultRepoAccess === "WRITE" ||
          repo.org.defaultRepoAccess === "ADMIN" ||
          (repoRole &&
            (repoRole.access === "WRITE" || repoRole.access === "ADMIN")))
      );

      const isAdmin = !!(
        orgUser &&
        (orgUser.role === "ADMIN" ||
          repo.org.defaultRepoAccess === "ADMIN" ||
          repoRole?.access === "ADMIN")
      );

      return { isMember, canWrite, isAdmin, mfaBlocked };
    }),

  createRepo: protectedProcedure
    .input(
      z.object({
        name: z.string().min(1),
        orgId: z.string(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const orgUser = await ctx.db.orgUser.findFirst({
        where: {
          orgId: input.orgId,
          userId: ctx.session.user.id,
        },
        include: {
          org: true,
        },
      });

      if (
        !orgUser ||
        (!orgUser.org.defaultCanCreateRepos && orgUser.role !== "ADMIN")
      ) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "User does not have permission to create a repo",
        });
      }
      await assertOrgMfa(ctx.db, input.orgId, ctx.session.user.id);

      const repo = await ctx.db.repo.create({
        data: {
          name: input.name,
          orgId: input.orgId,
          public: false,
        },
      });

      // Every step from here on is undone if a later one fails, so a failed
      // creation leaves no row behind to hold the name. Storage comes first:
      // the state tree's blocks are written into it (and into the repo's R2
      // bucket, which the block store reads off the repo row).
      const created: CreatedStorage = { r2Bucket: null, directory: false };
      let step: CreateRepoStep = "storage";
      try {
        if (isR2Enabled()) {
          step = "r2-bucket";
          const bucketName = `checkpoint-${repo.id}`;
          await createR2Bucket(bucketName);
          created.r2Bucket = bucketName;
          // Before anyone can get credentials for it, so no stored block or
          // version is ever unprotected.
          await setR2BucketLocks(
            bucketName,
            lockedR2Prefixes({ id: repo.id, orgId: input.orgId }),
          );
          await ctx.db.repo.update({
            where: { id: repo.id },
            data: { r2BucketName: bucketName },
          });
        } else {
          step = "storage";
          await createRepoDirectory(input.orgId, repo.id);
          created.directory = true;
        }

        // Initial changelist (CL 0) with an empty state tree.
        step = "storage";
        const initRootHash = await buildStateTreeBlocks(ctx.db, repo.id, []);

        step = "records";
        await ctx.db.changelist.create({
          data: {
            number: 0,
            message: "Repo Creation",
            versionIndex: "",
            stateRootHash: initRootHash,
            fileCount: 0,
            repoId: repo.id,
            userId: ctx.session.user.id,
          },
        });

        await ctx.db.branch.create({
          data: {
            name: "main",
            repoId: repo.id,
            headNumber: 0,
            isDefault: true,
            type: "MAINLINE",
            createdById: ctx.session.user.id,
          },
        });

        // A creator who is not an org admin gets admin access to the repo.
        if (orgUser.role === "MEMBER") {
          await ctx.db.repoRole.create({
            data: {
              access: "ADMIN",
              repoId: repo.id,
              userId: ctx.session.user.id,
            },
          });
        }
      } catch (error) {
        Logger.error(
          `Failed to create repo ${repo.id} at step ${step}: ${errorText(error)}`,
        );
        await rollbackRepoCreation(ctx.db, repo.id, input.orgId, created);
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: createRepoFailureMessage(step, error),
          cause: error,
        });
      }

      return { ...repo, r2BucketName: created.r2Bucket };
    }),

  updateRepo: protectedProcedure
    .input(
      z.object({
        id: z.string(),
        name: z.string().optional(),
        public: z.boolean().optional(),
        requiredReviews: z.number().min(0).optional(),
        mergePermissionsSame: z.boolean().optional(),
        pathPortability: z.boolean().optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await getUserAndRepoWithAccess(ctx, input.id, RepoAccess.ADMIN);

      const { id, ...updateData } = input;

      return ctx.db.repo.update({
        where: { id },
        data: updateData,
      });
    }),

  // Paths at each branch head that the path rules would refuse today, so a
  // repo stored before the rules can find and rename them.
  auditPaths: protectedProcedure
    .input(z.object({ id: z.string() }))
    .query(async ({ ctx, input }) => {
      await getUserAndRepoWithAccess(ctx, input.id, RepoAccess.ADMIN);
      return auditRepoPaths(ctx.db, input.id);
    }),

  deleteRepo: protectedProcedure
    .input(
      z.object({
        id: z.string(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const { repo } = await getUserAndRepoWithAccess(
        ctx,
        input.id,
        RepoAccess.ADMIN,
      );

      // Snapshot peak storage before deletion so billing remembers this period's usage
      try {
        await snapshotStoragePeak(repo.orgId, ctx.db);
      } catch (err: unknown) {
        Logger.warn(
          `[Repo] Failed to snapshot storage peak for org ${repo.orgId}: ${String(err)}`,
        );
      }

      // Soft-delete only: the stored content stays until an instance admin
      // purges it after the retention period (see ~/server/repo-retention),
      // so a deleted repo can be restored.
      return ctx.db.repo.update({
        where: { id: input.id },
        data: {
          name: `${repo.name}-deleted-${Date.now()}`,
          deletedAt: new Date(),
          deletedBy: ctx.session.user.id,
        },
      });
    }),

  getDeleteStats: protectedProcedure
    .input(
      z.object({
        id: z.string(),
      }),
    )
    .query(async ({ ctx, input }) => {
      const { repo } = await getUserAndRepoWithAccess(
        ctx,
        input.id,
        RepoAccess.ADMIN,
      );

      const [commitCount, branchCount, claimCount] = await Promise.all([
        // CL 0 is the auto-generated "Repo Creation" changelist; exclude it so
        // the count reflects real commits.
        ctx.db.changelist.count({
          where: { repoId: repo.id, number: { gt: 0 } },
        }),
        ctx.db.branch.count({ where: { repoId: repo.id } }),
        ctx.db.fileClaim.count({
          where: { repoId: repo.id, releasedAt: null },
        }),
      ]);

      return {
        storageBytes: Number(repo.storageBytes),
        commitCount,
        branchCount,
        claimCount,
        retentionDays: getRetentionDays(),
      };
    }),

  list: protectedProcedure
    .input(
      z.object({
        orgId: z.string(),
      }),
    )
    .query(async ({ ctx, input }) => {
      const orgUser = await ctx.db.orgUser.findFirst({
        where: {
          orgId: input.orgId,
          userId: ctx.session.user.id,
        },
      });

      if (!orgUser) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "User does not have access to this organization",
        });
      }
      await assertOrgMfa(ctx.db, input.orgId, ctx.session.user.id);

      const repos = await ctx.db.repo.findMany({
        where: {
          orgId: input.orgId,
          deletedAt: null,
        },
      });

      // Org admins see every repo in the org.
      if (orgUser.role === "ADMIN") {
        return repos;
      }

      // Everyone else (members, billing) sees what the access gate lets them
      // read: public repos, all repos when the org grants default access, and
      // repos they hold a non-NONE role on.
      const org = await ctx.db.org.findUniqueOrThrow({
        where: { id: input.orgId },
        select: { defaultRepoAccess: true },
      });
      if (org.defaultRepoAccess !== "NONE") {
        return repos;
      }
      const grantedRoles = await ctx.db.repoRole.findMany({
        where: {
          repoId: { in: repos.map((r) => r.id) },
          userId: ctx.session.user.id,
          access: { not: "NONE" },
        },
        select: { repoId: true },
      });
      const grantedRepoIds = new Set(grantedRoles.map((r) => r.repoId));

      return repos.filter((repo) => repo.public || grantedRepoIds.has(repo.id));
    }),

  getMergePermissions: protectedProcedure
    .input(z.object({ repoId: z.string() }))
    .query(async ({ ctx, input }) => {
      await getUserAndRepoWithAccess(ctx, input.repoId, RepoAccess.ADMIN);

      return ctx.db.mergePermission.findMany({
        where: { repoId: input.repoId },
        include: {
          user: { select: { id: true, name: true, email: true, image: true } },
        },
      });
    }),

  setMergePermissions: protectedProcedure
    .input(
      z.object({
        repoId: z.string(),
        type: z.enum(["MAINLINE", "RELEASE"]),
        userEmails: z.array(z.string().email()),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const { repo } = await getUserAndRepoWithAccess(
        ctx,
        input.repoId,
        RepoAccess.ADMIN,
      );

      // Only the org's members can merge (merging needs WRITE, which needs
      // membership), so emails resolve among them and nowhere else on the
      // instance.
      const emails = [
        ...new Set(input.userEmails.map((e) => e.trim().toLowerCase())),
      ];
      const members = await ctx.db.orgUser.findMany({
        where: { orgId: repo.orgId, user: { email: { in: emails } } },
        select: { user: { select: { id: true, email: true } } },
      });
      const users = members.map((m) => m.user);
      const found = new Set(users.map((u) => u.email.toLowerCase()));
      const unknown = emails.filter((e) => !found.has(e));
      if (unknown.length > 0) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `Not a member of this organization: ${unknown.join(", ")}`,
        });
      }

      // Delete existing permissions for this type
      await ctx.db.mergePermission.deleteMany({
        where: { repoId: input.repoId, type: input.type },
      });

      // Create new permissions
      if (users.length > 0) {
        await ctx.db.mergePermission.createMany({
          data: users.map((u) => ({
            repoId: input.repoId,
            userId: u.id,
            type: input.type,
          })),
        });
      }

      return { count: users.length };
    }),
});
