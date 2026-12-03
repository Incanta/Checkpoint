import { z } from "zod";
import { TRPCError } from "@trpc/server";

import { createTRPCRouter, protectedProcedure } from "~/server/api/trpc";
import { RepoAccess, type BuildBadgeState } from "@prisma/client";
import { getUserAndRepoWithAccess } from "../auth-utils";
import { assertFeature } from "~/server/license-client";
import { getTeamSyncConfig } from "~/server/team-sync/config";
import { TEAM_SYNC_CONFIG_PATH } from "~/server/team-sync/config-schema";
import { classifyPaths } from "~/server/team-sync/classify";
import {
  comparePinsBetween,
  pinChangesForChangelists,
  type LinkPinChange,
} from "~/server/team-sync/pin-changes";

import {
  loadBinariesStatus,
  type BinariesStatusEntry,
} from "~/server/team-sync/binaries-status";

export type { LinkPin, LinkPinChange } from "~/server/team-sync/pin-changes";
export type {
  BinariesStatus,
  BinariesStatusEntry,
} from "~/server/team-sync/binaries-status";

export type ChangelistVerdict = "good" | "bad" | "mixed" | null;

export interface ChangelistReviewSummary {
  verdict: ChangelistVerdict;
  goodVotes: number;
  badVotes: number;
  compileSuccesses: number;
  compileFailures: number;
  myReview: {
    vote: string | null;
    starred: boolean;
    investigating: boolean;
  } | null;
  starCount: number;
  investigators: {
    userId: string;
    name: string | null;
    username: string | null;
  }[];
  commentCount: number;
  lastComment: {
    authorName: string | null;
    body: string;
    createdAt: Date;
  } | null;
}

export interface ChangelistMeta {
  badges: {
    name: string;
    group: string | null;
    state: BuildBadgeState;
    url: string | null;
    updatedAt: Date;
  }[];
  reviews: ChangelistReviewSummary;
  syncedUsers: {
    userId: string;
    name: string | null;
    username: string | null;
    workspaceName: string;
  }[];
  artifactTypes: string[];
  hasCodeChanges: boolean;
  hasContentChanges: boolean;
  /** Linked repo pins this changelist moves (teamsync.yaml `linkedRepos`). */
  pinChanges: LinkPinChange[];
  /**
   * Per requested artifact type, how well the binaries a sync to this
   * changelist would apply match its code. Empty unless the request named
   * `artifactTypes`.
   */
  binaries: Record<string, BinariesStatusEntry>;
  /**
   * The same for linked repos (an engine's binaries), by repo name then
   * type, graded at the pin this changelist sets for that repo. Empty unless
   * the request named `linkedArtifactTypes`.
   */
  linkedBinaries: Record<string, Record<string, BinariesStatusEntry>>;
}

function emptyReviewSummary(): ChangelistReviewSummary {
  return {
    verdict: null,
    goodVotes: 0,
    badVotes: 0,
    compileSuccesses: 0,
    compileFailures: 0,
    myReview: null,
    starCount: 0,
    investigators: [],
    commentCount: 0,
    lastComment: null,
  };
}

export const teamSyncRouter = createTRPCRouter({
  // Parsed + validated repo-committed Team Sync config (`teamsync.yaml` at
  // the repo root) as resolved at a changelist (default: the default
  // branch's head).
  getConfig: protectedProcedure
    .input(
      z.object({
        repoId: z.string(),
        changelistNumber: z.number().optional(),
      }),
    )
    .query(async ({ ctx, input }) => {
      const { repo } = await getUserAndRepoWithAccess(
        ctx,
        input.repoId,
        RepoAccess.READ,
      );

      let changelistNumber = input.changelistNumber;
      if (changelistNumber === undefined) {
        const defaultBranch = await ctx.db.branch.findFirst({
          where: { repoId: input.repoId, isDefault: true },
        });

        if (!defaultBranch) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Repo has no default branch",
          });
        }

        changelistNumber = defaultBranch.headNumber;
      }

      return getTeamSyncConfig(
        ctx.db,
        ctx.session.user.id,
        repo,
        changelistNumber,
      );
    }),

  // The changelist browser's single per-page metadata round trip: badges,
  // review/vote summaries, presence, exactly-attached artifact types, and
  // code/content classification for a page of changelists.
  getChangelistMeta: protectedProcedure
    .input(
      z.object({
        repoId: z.string(),
        changelistNumbers: z.array(z.number()).min(1).max(250),
        // The artifact types the asking workspace takes, for `binaries`.
        artifactTypes: z.array(z.string().min(1)).max(50).optional(),
        // Linked repo name -> the types its linked workspace takes, for
        // `linkedBinaries`.
        linkedArtifactTypes: z
          .record(z.string().min(1), z.array(z.string().min(1)).max(50))
          .optional(),
      }),
    )
    .query(async ({ ctx, input }) => {
      const { repo } = await getUserAndRepoWithAccess(
        ctx,
        input.repoId,
        RepoAccess.READ,
      );
      await assertFeature(repo.orgId, "teamSync", ctx.db);

      const numbers = [...new Set(input.changelistNumbers)];
      const userId = ctx.session.user.id;

      const [badges, reviews, commentCounts, lastComments, syncedWorkspaces, artifactSets] =
        await Promise.all([
          ctx.db.buildBadge.findMany({
            where: { repoId: input.repoId, changelistNumber: { in: numbers } },
            select: {
              changelistNumber: true,
              name: true,
              group: true,
              state: true,
              url: true,
              updatedAt: true,
            },
          }),
          ctx.db.changelistReview.findMany({
            where: { repoId: input.repoId, changelistNumber: { in: numbers } },
            include: {
              user: { select: { id: true, name: true, username: true } },
            },
          }),
          ctx.db.changelistComment.groupBy({
            by: ["changelistNumber"],
            where: { repoId: input.repoId, changelistNumber: { in: numbers } },
            _count: { _all: true },
          }),
          ctx.db.changelistComment.findMany({
            where: { repoId: input.repoId, changelistNumber: { in: numbers } },
            orderBy: { createdAt: "desc" },
            distinct: ["changelistNumber"],
            include: {
              author: { select: { name: true, username: true } },
            },
          }),
          ctx.db.workspace.findMany({
            where: {
              repoId: input.repoId,
              deletedAt: null,
              syncedChangelistNumber: { in: numbers },
            },
            include: {
              user: { select: { id: true, name: true, username: true } },
            },
          }),
          ctx.db.artifactSet.findMany({
            where: { repoId: input.repoId, changelistNumber: { in: numbers } },
            select: { changelistNumber: true, type: true },
          }),
        ]);

      const classification = await classifyChangelists(
        ctx,
        repo,
        input.repoId,
        numbers,
      );
      const pinChanges = await changelistPinChanges(
        ctx,
        repo,
        input.repoId,
        numbers,
      );

      const binaries = await changelistBinariesStatus(
        ctx,
        repo,
        input.repoId,
        numbers,
        [...new Set(input.artifactTypes ?? [])],
      );
      const linkedBinaries = await changelistLinkedBinariesStatus(
        ctx,
        repo,
        numbers,
        input.linkedArtifactTypes ?? {},
      );

      const result: Record<string, ChangelistMeta> = {};
      for (const number of numbers) {
        result[String(number)] = {
          badges: [],
          reviews: emptyReviewSummary(),
          syncedUsers: [],
          artifactTypes: [],
          hasCodeChanges: classification.get(number)?.hasCodeChanges ?? false,
          hasContentChanges:
            classification.get(number)?.hasContentChanges ?? false,
          pinChanges: pinChanges.get(number) ?? [],
          binaries: binaries.get(number) ?? {},
          linkedBinaries: linkedBinaries.get(number) ?? {},
        };
      }

      for (const badge of badges) {
        result[String(badge.changelistNumber)]?.badges.push({
          name: badge.name,
          group: badge.group,
          state: badge.state,
          url: badge.url,
          updatedAt: badge.updatedAt,
        });
      }

      for (const review of reviews) {
        const summary = result[String(review.changelistNumber)]?.reviews;
        if (!summary) continue;

        switch (review.vote) {
          case "GOOD":
            summary.goodVotes++;
            break;
          case "BAD":
            summary.badVotes++;
            break;
          case "COMPILE_SUCCESS":
            summary.compileSuccesses++;
            break;
          case "COMPILE_FAILURE":
            summary.compileFailures++;
            break;
          case null:
            break;
        }

        if (review.starred) {
          summary.starCount++;
        }

        if (review.investigating) {
          summary.investigators.push({
            userId: review.user.id,
            name: review.user.name,
            username: review.user.username,
          });
        }

        if (review.userId === userId) {
          summary.myReview = {
            vote: review.vote,
            starred: review.starred,
            investigating: review.investigating,
          };
        }
      }

      for (const meta of Object.values(result)) {
        const summary = meta.reviews;
        if (summary.goodVotes > 0 && summary.badVotes > 0) {
          summary.verdict = "mixed";
        } else if (summary.goodVotes > 0) {
          summary.verdict = "good";
        } else if (summary.badVotes > 0) {
          summary.verdict = "bad";
        }
      }

      for (const count of commentCounts) {
        const summary = result[String(count.changelistNumber)]?.reviews;
        if (summary) {
          summary.commentCount = count._count._all;
        }
      }

      for (const comment of lastComments) {
        const summary = result[String(comment.changelistNumber)]?.reviews;
        if (summary) {
          summary.lastComment = {
            authorName: comment.author.name ?? comment.author.username,
            body: comment.body,
            createdAt: comment.createdAt,
          };
        }
      }

      for (const workspace of syncedWorkspaces) {
        result[String(workspace.syncedChangelistNumber)]?.syncedUsers.push({
          userId: workspace.user.id,
          name: workspace.user.name,
          username: workspace.user.username,
          workspaceName: workspace.name,
        });
      }

      for (const set of artifactSets) {
        result[String(set.changelistNumber)]?.artifactTypes.push(set.type);
      }

      return result;
    }),

  // The linked repo pins that differ between the configs at two changelists,
  // so bisect can warn that its range moves them. Null when either config is
  // invalid. A pin moved and moved back in between does not show.
  comparePins: protectedProcedure
    .input(
      z.object({
        repoId: z.string(),
        fromChangelist: z.number().int().min(0),
        toChangelist: z.number().int().min(0),
      }),
    )
    .query(async ({ ctx, input }): Promise<LinkPinChange[] | null> => {
      const { repo } = await getUserAndRepoWithAccess(
        ctx,
        input.repoId,
        RepoAccess.READ,
      );
      return comparePinsBetween(
        input.fromChangelist,
        input.toChangelist,
        (n) => getTeamSyncConfig(ctx.db, ctx.session.user.id, repo, n),
      );
    }),
});

type TeamSyncContext = Parameters<
  Parameters<typeof protectedProcedure.query>[0]
>[0]["ctx"];

/**
 * Pin changes for the changelists in a page that touched teamsync.yaml.
 * Config edits are rare, so this is usually one cheap query; each edit then
 * reads the config at it and at its parent. Failures leave the badge off.
 */
async function changelistPinChanges(
  ctx: TeamSyncContext,
  repo: { id: string; orgId: string; r2BucketName: string | null },
  repoId: string,
  numbers: number[],
): Promise<Map<number, LinkPinChange[]>> {
  try {
    const touched = await ctx.db.fileChange.findMany({
      where: {
        repoId,
        changelistNumber: { in: numbers },
        file: { path: TEAM_SYNC_CONFIG_PATH },
      },
      select: {
        changelistNumber: true,
        changelist: { select: { parentNumber: true } },
      },
    });
    if (touched.length === 0) return new Map();
    return await pinChangesForChangelists(
      touched.map((t) => ({
        number: t.changelistNumber,
        parentNumber: t.changelist?.parentNumber ?? null,
      })),
      (n) => getTeamSyncConfig(ctx.db, ctx.session.user.id, repo, n),
    );
  } catch {
    return new Map();
  }
}

/**
 * Binaries freshness for a page (see binaries-status.ts). Required badges per
 * type come from the config at the page's newest changelist, as a sync to it
 * would read them. Failures leave `binaries` empty rather than failing the
 * page.
 */
async function changelistBinariesStatus(
  ctx: TeamSyncContext,
  repo: { id: string; orgId: string; r2BucketName: string | null },
  repoId: string,
  numbers: number[],
  types: string[],
): Promise<Map<number, Record<string, BinariesStatusEntry>>> {
  if (types.length === 0) return new Map();
  try {
    const configResult = await getTeamSyncConfig(
      ctx.db,
      ctx.session.user.id,
      repo,
      Math.max(...numbers),
    ).catch(() => null);
    const requiredBadgesByType = new Map<string, string[]>();
    for (const channel of configResult?.config?.artifacts ?? []) {
      requiredBadgesByType.set(channel.type, channel.requiredBadges);
    }
    return await loadBinariesStatus(
      ctx.db,
      repoId,
      numbers,
      buildOutputTypes(types, configResult?.config?.artifacts),
      requiredBadgesByType,
      (all) => classifyForBinaries(ctx, repo, repoId, all),
    );
  } catch {
    return new Map();
  }
}

/**
 * The types worth grading: build outputs. A channel marked `buildOutput:
 * false` (screenshots) is attached now and then, so grading it would grey
 * nearly every row. A type the config doesn't list is graded, as a build
 * output.
 */
function buildOutputTypes(
  types: string[],
  channels: { type: string; buildOutput: boolean }[] | undefined,
): string[] {
  return types.filter(
    (type) => channels?.find((c) => c.type === type)?.buildOutput !== false,
  );
}

/**
 * Code/content flags as binaries freshness sees them. Moving a required
 * link's pin (an engine or shared plugin upgrade) changes what the binaries
 * are built against, so it counts as code even though only teamsync.yaml
 * changed. Optional links (art sources) don't.
 */
async function classifyForBinaries(
  ctx: TeamSyncContext,
  repo: { id: string; orgId: string; r2BucketName: string | null },
  repoId: string,
  numbers: number[],
): Promise<Map<number, { hasCodeChanges: boolean; hasContentChanges: boolean }>> {
  const classification = await classifyChangelists(ctx, repo, repoId, numbers);
  for (const number of await requiredPinMoves(ctx, repo, repoId, numbers)) {
    const flags = classification.get(number);
    classification.set(number, {
      hasContentChanges: flags?.hasContentChanges ?? false,
      hasCodeChanges: true,
    });
  }
  return classification;
}

/**
 * Binaries freshness of linked repos (an engine's binaries) for a page of
 * the parent's changelists: each changelist's config gives the pin for each
 * linked repo, and that repo's binaries are graded at the pin, in that repo.
 * Repos the user can't read, or links a changelist doesn't have, are left
 * out. Failures leave it empty rather than failing the page.
 */
async function changelistLinkedBinariesStatus(
  ctx: TeamSyncContext,
  repo: { id: string; orgId: string; r2BucketName: string | null },
  numbers: number[],
  linkedTypes: Record<string, string[]>,
): Promise<Map<number, Record<string, Record<string, BinariesStatusEntry>>>> {
  const result = new Map<number, Record<string, Record<string, BinariesStatusEntry>>>();
  const wanted = new Map(
    Object.entries(linkedTypes)
      .filter(([, types]) => types.length > 0)
      .map(([name, types]) => [name.toLowerCase(), { name, types: [...new Set(types)] }]),
  );
  if (wanted.size === 0) return result;

  try {
    // The pin each changelist sets for each wanted repo. Configs are cached by
    // the changelist that last touched teamsync.yaml, so this is cheap.
    const pinsByRepo = new Map<string, Map<number, number>>();
    for (const number of numbers) {
      const config = await getTeamSyncConfig(ctx.db, ctx.session.user.id, repo, number).catch(
        () => null,
      );
      for (const link of config?.config?.linkedRepos ?? []) {
        const key = link.repo.toLowerCase();
        if (!wanted.has(key)) continue;
        const pins = pinsByRepo.get(key) ?? new Map<number, number>();
        pins.set(number, link.changelist);
        pinsByRepo.set(key, pins);
      }
    }

    for (const [key, pins] of pinsByRepo) {
      const { name, types } = wanted.get(key)!;
      // Repo names match without case, as links do everywhere else.
      const linked = (
        await ctx.db.repo.findMany({
          where: { orgId: repo.orgId, deletedAt: null },
          select: { id: true, name: true },
        })
      ).find((r) => r.name.toLowerCase() === key);
      if (!linked) continue;
      let linkedRepo: { id: string; orgId: string; r2BucketName: string | null };
      try {
        linkedRepo = (await getUserAndRepoWithAccess(ctx, linked.id, RepoAccess.READ)).repo;
      } catch {
        continue;
      }

      const pinNumbers = [...new Set(pins.values())];
      const linkedConfig = await getTeamSyncConfig(
        ctx.db,
        ctx.session.user.id,
        linkedRepo,
        Math.max(...pinNumbers),
      ).catch(() => null);
      const requiredBadgesByType = new Map<string, string[]>();
      for (const channel of linkedConfig?.config?.artifacts ?? []) {
        requiredBadgesByType.set(channel.type, channel.requiredBadges);
      }
      const statuses = await loadBinariesStatus(
        ctx.db,
        linkedRepo.id,
        pinNumbers,
        buildOutputTypes(types, linkedConfig?.config?.artifacts),
        requiredBadgesByType,
        (all) => classifyForBinaries(ctx, linkedRepo, linkedRepo.id, all),
      );

      for (const [number, pin] of pins) {
        const atPin = statuses.get(pin);
        if (!atPin) continue;
        const record = result.get(number) ?? {};
        record[name] = atPin;
        result.set(number, record);
      }
    }
  } catch {
    return new Map();
  }
  return result;
}

/**
 * The changelists among `numbers` that move the pin of a link their config
 * marks `required`. Only changelists that touch teamsync.yaml are read.
 */
async function requiredPinMoves(
  ctx: TeamSyncContext,
  repo: { id: string; orgId: string; r2BucketName: string | null },
  repoId: string,
  numbers: number[],
): Promise<number[]> {
  const pinChanges = await changelistPinChanges(ctx, repo, repoId, numbers);
  const moves: number[] = [];
  for (const [number, changes] of pinChanges) {
    if (changes.length === 0) continue;
    const config = await getTeamSyncConfig(
      ctx.db,
      ctx.session.user.id,
      repo,
      number,
    ).catch(() => null);
    const required = new Set(
      (config?.config?.linkedRepos ?? [])
        .filter((link) => link.required)
        .map((link) => link.repo.toLowerCase()),
    );
    if (changes.some((change) => required.has(change.repo.toLowerCase()))) {
      moves.push(number);
    }
  }
  return moves;
}

async function classifyChangelists(
  ctx: TeamSyncContext,
  repo: { id: string; orgId: string; r2BucketName: string | null },
  repoId: string,
  numbers: number[],
): Promise<Map<number, { hasCodeChanges: boolean; hasContentChanges: boolean }>> {
  const classification = new Map<
    number,
    { hasCodeChanges: boolean; hasContentChanges: boolean }
  >();

  // codeExtensions override: classify the whole page per-request without
  // persisting (materialized flags could disagree with the override).
  const maxNumber = Math.max(...numbers);
  const configResult = await getTeamSyncConfig(
    ctx.db,
    ctx.session.user.id,
    repo,
    maxNumber,
  ).catch(() => null);
  const codeExtensions = configResult?.config?.codeExtensions;

  const rows = await ctx.db.changelist.findMany({
    where: { repoId, number: { in: numbers } },
    select: { number: true, hasCodeChanges: true, hasContentChanges: true },
  });

  const toCompute: number[] = [];
  for (const row of rows) {
    if (
      codeExtensions === undefined &&
      row.hasCodeChanges !== null &&
      row.hasContentChanges !== null
    ) {
      classification.set(row.number, {
        hasCodeChanges: row.hasCodeChanges,
        hasContentChanges: row.hasContentChanges,
      });
    } else {
      toCompute.push(row.number);
    }
  }

  if (toCompute.length === 0) {
    return classification;
  }

  const fileChanges = await ctx.db.fileChange.findMany({
    where: { repoId, changelistNumber: { in: toCompute } },
    select: {
      changelistNumber: true,
      file: { select: { path: true } },
    },
  });

  const pathsByNumber = new Map<number, string[]>();
  for (const change of fileChanges) {
    (pathsByNumber.get(change.changelistNumber) ??
      pathsByNumber
        .set(change.changelistNumber, [])
        .get(change.changelistNumber)!).push(change.file.path);
  }

  for (const number of toCompute) {
    classification.set(
      number,
      classifyPaths(pathsByNumber.get(number) ?? [], codeExtensions),
    );
  }

  // Materialize the default-extension classification for future pages.
  if (codeExtensions === undefined) {
    const groups = new Map<string, number[]>();
    for (const number of toCompute) {
      const flags = classification.get(number)!;
      const key = `${flags.hasCodeChanges}:${flags.hasContentChanges}`;
      (groups.get(key) ?? groups.set(key, []).get(key)!).push(number);
    }

    await Promise.all(
      [...groups.entries()].map(([key, groupNumbers]) => {
        const [code, content] = key.split(":");
        return ctx.db.changelist.updateMany({
          where: { repoId, number: { in: groupNumbers } },
          data: {
            hasCodeChanges: code === "true",
            hasContentChanges: content === "true",
          },
        });
      }),
    );
  }

  return classification;
}
