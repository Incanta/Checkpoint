import config from "@incanta/config";
import { TRPCError } from "@trpc/server";
import { type PrismaClient } from "@prisma/client";
import { deleteRepoDirectory } from "~/server/storage-service";
import { deleteR2Bucket, setR2BucketLocks } from "~/server/r2-service";
import { lockedR2Prefixes } from "~/server/r2-scope";
import { Logger } from "~/server/logging";
import { TimeManager } from "~/server/time";

/**
 * Deleted repos keep their stored content. An instance admin can restore a
 * deleted repo until its content is purged, and can purge it once the
 * retention period (storage.deletion.retention-days) has passed. Nothing in
 * the app purges content on its own.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

// deleteRepo renames a repo to "<name>-deleted-<epoch ms>" so the name is free
// for a new repo. Repos soft-deleted in bulk (adminDeleteOrgRepos) keep their
// name, which this leaves unchanged.
const DELETED_SUFFIX = /-deleted-\d+$/;

export function getRetentionDays(): number {
  const days = config.get<number>("storage.deletion.retention-days");
  if (typeof days !== "number" || !Number.isFinite(days) || days < 0) {
    throw new Error(
      `storage.deletion.retention-days must be a number of days, 0 or more (got ${String(days)})`,
    );
  }
  return days;
}

export function originalRepoName(name: string): string {
  return name.replace(DELETED_SUFFIX, "");
}

export function purgeEligibleAt(deletedAt: Date): Date {
  return new Date(deletedAt.getTime() + getRetentionDays() * DAY_MS);
}

export async function listDeletedRepos(db: PrismaClient) {
  const repos = await db.repo.findMany({
    where: { deletedAt: { not: null } },
    select: {
      id: true,
      name: true,
      deletedAt: true,
      deletedBy: true,
      storagePurgedAt: true,
      storagePurgedBy: true,
      storageBytes: true,
      r2BucketName: true,
      org: { select: { id: true, name: true, deletedAt: true } },
    },
    orderBy: { deletedAt: "desc" },
  });

  const userIds = [
    ...new Set(
      repos
        .flatMap((r) => [r.deletedBy, r.storagePurgedBy])
        .filter((id): id is string => !!id),
    ),
  ];
  const users = await db.user.findMany({
    where: { id: { in: userIds } },
    select: { id: true, name: true, email: true },
  });
  const userLabel = new Map(users.map((u) => [u.id, u.name ?? u.email]));

  const now = TimeManager.now();

  return repos.map((repo) => {
    const eligibleAt = purgeEligibleAt(repo.deletedAt!);
    return {
      id: repo.id,
      name: originalRepoName(repo.name),
      orgId: repo.org.id,
      orgName: repo.org.name,
      orgDeleted: !!repo.org.deletedAt,
      deletedAt: repo.deletedAt!,
      deletedBy: repo.deletedBy
        ? (userLabel.get(repo.deletedBy) ?? repo.deletedBy)
        : null,
      storageBytes: Number(repo.storageBytes),
      storage: repo.r2BucketName ? ("r2" as const) : ("gateway" as const),
      purgeEligibleAt: eligibleAt,
      purgeable: !repo.storagePurgedAt && eligibleAt.getTime() <= now,
      storagePurgedAt: repo.storagePurgedAt,
      storagePurgedBy: repo.storagePurgedBy
        ? (userLabel.get(repo.storagePurgedBy) ?? repo.storagePurgedBy)
        : null,
    };
  });
}

async function getDeletedRepo(db: PrismaClient, repoId: string) {
  const repo = await db.repo.findUnique({ where: { id: repoId } });
  if (!repo) {
    throw new TRPCError({ code: "NOT_FOUND", message: "Repo not found" });
  }
  if (!repo.deletedAt) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "This repo is not deleted",
    });
  }
  return { ...repo, deletedAt: repo.deletedAt };
}

/**
 * Brings back a deleted repo whose content has not been purged, under its
 * original name. Refuses if a live repo in the org already has that name.
 */
export async function restoreDeletedRepo(db: PrismaClient, repoId: string) {
  const repo = await getDeletedRepo(db, repoId);

  if (repo.storagePurgedAt) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "This repo's content was purged, so it cannot be restored",
    });
  }

  const name = originalRepoName(repo.name);
  const clash = await db.repo.findFirst({
    where: { orgId: repo.orgId, name, deletedAt: null },
    select: { id: true },
  });
  if (clash) {
    throw new TRPCError({
      code: "CONFLICT",
      message: `The org already has a repo named "${name}". Rename it, then restore this one.`,
    });
  }

  // A purge that lifted the bucket's locks and then failed to delete it
  // leaves the content unprotected; a restored repo gets its locks back
  // before anyone can write to it again.
  if (repo.r2BucketName) {
    await setR2BucketLocks(repo.r2BucketName, lockedR2Prefixes(repo));
  }

  const restored = await db.repo.update({
    where: { id: repo.id },
    data: { name, deletedAt: null, deletedBy: null },
  });

  Logger.info(`[Repo] Restored deleted repo ${repo.id} as "${name}"`);
  return restored;
}

/**
 * Permanently removes a deleted repo's stored content: its R2 bucket, or its
 * prefix on the core server's storage in the gateway modes. Only allowed once
 * the retention period has passed, and only when `confirmName` matches the
 * repo's original name. The repo's database rows are kept as a record.
 */
export async function purgeDeletedRepoStorage(
  db: PrismaClient,
  input: { repoId: string; confirmName: string; actorId: string },
) {
  const repo = await getDeletedRepo(db, input.repoId);

  if (repo.storagePurgedAt) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "This repo's content was already purged",
    });
  }

  const name = originalRepoName(repo.name);
  if (input.confirmName !== name) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: `Type the repo's name, "${name}", to confirm the purge`,
    });
  }

  const eligibleAt = purgeEligibleAt(repo.deletedAt);
  if (TimeManager.now() < eligibleAt.getTime()) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: `This repo's content can be purged from ${eligibleAt.toISOString()}, ${getRetentionDays()} days after it was deleted`,
    });
  }

  let locksLifted = false;
  try {
    if (repo.r2BucketName) {
      // The bucket's lock rules keep its blocks and versions from being
      // deleted, and Cloudflare refuses to empty a bucket that has any, so
      // they go first. Cloudflare also refuses to delete a bucket that still
      // holds objects, so a repo with content needs its bucket emptied (for
      // example with a lifecycle rule) between the two; running the purge
      // again then deletes it.
      await setR2BucketLocks(repo.r2BucketName, []);
      locksLifted = true;
      await deleteR2Bucket(repo.r2BucketName);
    } else {
      await deleteRepoDirectory(repo.orgId, repo.id);
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    Logger.error(
      `[Retention] Purging storage of repo ${repo.id} failed: ${reason}`,
    );
    let message: string;
    if (!repo.r2BucketName) {
      message = `Could not delete the repo's content from the storage server (${reason}). Check that the server is running. The repo was not marked as purged.`;
    } else if (!locksLifted) {
      message = `Could not remove the lock rules of R2 bucket ${repo.r2BucketName} (${reason}), so its content cannot be deleted. Check that the R2 API token may edit bucket settings. The repo was not marked as purged.`;
    } else {
      message = `Could not delete R2 bucket ${repo.r2BucketName} (${reason}). Its lock rules are removed, so if it still holds objects, empty it, then purge again. The repo was not marked as purged.`;
    }
    throw new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      message,
      cause: error,
    });
  }

  const purged = await db.repo.update({
    where: { id: repo.id },
    data: {
      storagePurgedAt: TimeManager.date(),
      storagePurgedBy: input.actorId,
      r2BucketName: null,
    },
  });

  Logger.warn(
    `[Repo] Purged stored content of deleted repo ${repo.id} ("${name}") by user ${input.actorId}`,
  );
  return purged;
}
