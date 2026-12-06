import { z } from "zod";
import { TRPCError } from "@trpc/server";

import { createTRPCRouter, protectedProcedure } from "~/server/api/trpc";
import { Prisma, RepoAccess, type File } from "@prisma/client";
import { getUserAndRepoWithAccess } from "../auth-utils";
import { IN_LIST_BATCH_SIZE, inBatches } from "~/server/db-batch";
import { recordActivity } from "../activity";
import { assertFeature } from "~/server/license-client";
import { walkChangelistAncestry } from "~/server/changelist-walk";
import { compareTreePaths } from "~/lib/file-tree-sort";
import { canonicalProblems, describePathProblems } from "~/server/repo-path";
import { versionIndexProblem } from "~/server/version-index";

/** Rows per ArtifactFile upsert statement: 7 bound values per row. */
const ARTIFACT_UPSERT_ROWS = Math.floor(IN_LIST_BATCH_SIZE / 7);

const artifactTypeSchema = z
  .string()
  .min(1)
  .max(100)
  .regex(/^[a-zA-Z0-9_-]+$/);

export const artifactRouter = createTRPCRouter({
  // Called by the backend server when artifacts are uploaded for an existing
  // CL. Merges the files into that CL's set of the type (additive overwrite).
  attachToChangelist: protectedProcedure
    .input(
      z.object({
        repoId: z.string(),
        changelistNumber: z.number(),
        versionIndex: z.string(),
        // The artifact set (channel) to attach to. There is no default.
        type: artifactTypeSchema,
        // Replace the set's files at this changelist rather than add to them,
        // so files a rebuild no longer produces stop being applied.
        replace: z.boolean().default(false),
        modifications: z.array(
          z.object({
            delete: z.boolean(),
            path: z.string(),
            oldPath: z.string().optional(),
          }),
        ),
      }),
    )
    .output(
      z.object({
        changelistNumber: z.number(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const { repo } = await getUserAndRepoWithAccess(
        ctx,
        input.repoId,
        RepoAccess.WRITE,
      );
      await assertFeature(repo.orgId, "artifacts", ctx.db);

      if (input.versionIndex !== "") {
        const problem = await versionIndexProblem(
          ctx.db,
          input.repoId,
          input.versionIndex,
        );
        if (problem) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: `Cannot attach the artifacts: ${problem}`,
          });
        }
      }

      // Artifact paths are written into workspaces like source paths.
      const pathProblems = canonicalProblems(input.modifications);
      if (pathProblems.length > 0) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: describePathProblems(pathProblems),
        });
      }

      const changelist = await ctx.db.changelist.findUnique({
        where: {
          repoId_number: {
            repoId: input.repoId,
            number: input.changelistNumber,
          },
        },
      });

      if (!changelist) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: `Changelist ${input.changelistNumber} not found`,
        });
      }

      // Resolve file records for modifications
      const normalizedMods = input.modifications.map((mod) => ({
        ...mod,
        path: mod.path.replaceAll("\\", "/"),
      }));

      // Every list below is sized by the upload, so each statement is batched
      // to stay under the database's bind-variable limit.
      const existingFiles: File[] = [];
      for (const batch of inBatches(normalizedMods.map((m) => m.path))) {
        existingFiles.push(
          ...(await ctx.db.file.findMany({
            where: { repoId: input.repoId, path: { in: batch } },
          })),
        );
      }

      const existingPathSet = new Set(existingFiles.map((f) => f.path));
      const newFilePaths = normalizedMods
        .filter((mod) => !mod.delete)
        .map((mod) => mod.path)
        .filter((p) => !existingPathSet.has(p));

      if (newFilePaths.length > 0) {
        await ctx.db.file.createMany({
          data: newFilePaths.map((path) => ({
            repoId: input.repoId,
            path,
          })),
        });

        for (const batch of inBatches(newFilePaths)) {
          existingFiles.push(
            ...(await ctx.db.file.findMany({
              where: { repoId: input.repoId, path: { in: batch } },
            })),
          );
        }
      }

      const fileIdsForPaths: Record<string, string | undefined> = {};
      for (const mod of normalizedMods) {
        const existingFile = existingFiles.find((f) => f.path === mod.path);
        fileIdsForPaths[mod.path] = existingFile?.id;
      }

      // Merge into the set for this (CL, type), or start it over.
      const existingSet = await ctx.db.artifactSet.findUnique({
        where: {
          repoId_changelistNumber_type: {
            repoId: input.repoId,
            changelistNumber: input.changelistNumber,
            type: input.type,
          },
        },
      });

      const baseStateTree: Record<string, number> = input.replace
        ? {}
        : ((existingSet?.stateTree as Record<string, number> | null) ?? {});

      const artifactStateTree: Record<string, number> = { ...baseStateTree };

      for (const mod of normalizedMods) {
        const fileId = fileIdsForPaths[mod.path];
        if (!fileId) continue;
        if (mod.delete) {
          delete artifactStateTree[fileId];
        } else {
          artifactStateTree[fileId] = input.changelistNumber;
        }
      }

      await ctx.db.artifactSet.upsert({
        where: {
          repoId_changelistNumber_type: {
            repoId: input.repoId,
            changelistNumber: input.changelistNumber,
            type: input.type,
          },
        },
        create: {
          repoId: input.repoId,
          changelistNumber: input.changelistNumber,
          type: input.type,
          versionIndex: input.versionIndex,
          stateTree: artifactStateTree,
        },
        update: {
          versionIndex: input.versionIndex,
          stateTree: artifactStateTree,
        },
      });

      // A replacing upload drops every file record of the set first.
      if (input.replace) {
        await ctx.db.artifactFile.deleteMany({
          where: {
            repoId: input.repoId,
            changelistNumber: input.changelistNumber,
            type: input.type,
          },
        });
      }

      // Batch upsert/delete ArtifactFile records
      const deleteFileIds = normalizedMods
        .filter((mod) => mod.delete && fileIdsForPaths[mod.path])
        .map((mod) => fileIdsForPaths[mod.path]!);

      for (const batch of inBatches(deleteFileIds)) {
        await ctx.db.artifactFile.deleteMany({
          where: {
            repoId: input.repoId,
            changelistNumber: input.changelistNumber,
            type: input.type,
            fileId: { in: batch },
          },
        });
      }

      const upsertMods = normalizedMods.filter(
        (mod) => !mod.delete && fileIdsForPaths[mod.path],
      );

      if (upsertMods.length > 0) {
        const now = new Date().toISOString();
        const values = upsertMods.map((mod) => {
          const fileId = fileIdsForPaths[mod.path]!;
          const id = crypto.randomUUID();
          return Prisma.sql`(${id}, ${now}, ${input.repoId}, ${input.changelistNumber}, ${input.type}, ${fileId}, ${BigInt(0)})`;
        });

        // Each row binds 7 values, so a single statement would hit the limit
        // at under 5,000 files. Batch by rows, not by values.
        for (const batch of inBatches(values, ARTIFACT_UPSERT_ROWS)) {
          await ctx.db.$executeRaw`
            INSERT INTO "ArtifactFile" ("id", "createdAt", "repoId", "changelistNumber", "type", "fileId", "size")
            VALUES ${Prisma.join(batch)}
            ON CONFLICT ("repoId", "changelistNumber", "type", "fileId") DO UPDATE SET "size" = ${BigInt(0)}
          `;
        }
      }

      void recordActivity(ctx.db, {
        userId: ctx.session.user.id,
        orgId: repo.orgId,
        type: "write",
      });

      return { changelistNumber: input.changelistNumber };
    }),

  // List artifact files for a specific changelist
  list: protectedProcedure
    .input(
      z.object({
        repoId: z.string(),
        changelistNumber: z.number(),
      }),
    )
    .output(
      z.array(
        z.object({
          id: z.string(),
          fileId: z.string(),
          path: z.string(),
          size: z.number(),
          createdAt: z.date(),
        }),
      ),
    )
    .query(async ({ ctx, input }) => {
      await getUserAndRepoWithAccess(ctx, input.repoId, RepoAccess.READ);

      const artifacts = await ctx.db.artifactFile.findMany({
        where: {
          repoId: input.repoId,
          changelistNumber: input.changelistNumber,
        },
        include: {
          file: { select: { id: true, path: true } },
        },
      });

      // Sorted here rather than by the database, so the list reads as a tree.
      return artifacts
        .map((a) => ({
          id: a.id,
          fileId: a.file.id,
          path: a.file.path,
          size: Number(a.size),
          createdAt: a.createdAt,
        }))
        .sort((a, b) => compareTreePaths(a.path, b.path));
    }),

  // Batch query: which of the given CL numbers have artifacts of any type
  // attached exactly there?
  getForChangelists: protectedProcedure
    .input(
      z.object({
        repoId: z.string(),
        changelistNumbers: z.array(z.number()),
      }),
    )
    .output(z.array(z.number()))
    .query(async ({ ctx, input }) => {
      await getUserAndRepoWithAccess(ctx, input.repoId, RepoAccess.READ);

      const sets = await ctx.db.artifactSet.findMany({
        where: {
          repoId: input.repoId,
          changelistNumber: { in: input.changelistNumbers },
        },
        select: { changelistNumber: true },
        distinct: ["changelistNumber"],
      });

      return sets.map((set) => set.changelistNumber).sort((a, b) => a - b);
    }),

  // Batch query: which artifact set types are attached exactly at each of
  // the given CLs?
  getSetsForChangelists: protectedProcedure
    .input(
      z.object({
        repoId: z.string(),
        changelistNumbers: z.array(z.number()).max(250),
      }),
    )
    .output(z.record(z.string(), z.array(z.string())))
    .query(async ({ ctx, input }) => {
      await getUserAndRepoWithAccess(ctx, input.repoId, RepoAccess.READ);

      const sets = await ctx.db.artifactSet.findMany({
        where: {
          repoId: input.repoId,
          changelistNumber: { in: input.changelistNumbers },
        },
        select: { changelistNumber: true, type: true },
      });

      const result: Record<string, string[]> = {};
      for (const set of sets) {
        (result[String(set.changelistNumber)] ??= []).push(set.type);
      }
      return result;
    }),

  // List the artifact sets attached exactly at a changelist.
  listSets: protectedProcedure
    .input(
      z.object({
        repoId: z.string(),
        changelistNumber: z.number(),
      }),
    )
    .output(
      z.array(
        z.object({
          type: z.string(),
          versionIndex: z.string(),
          fileCount: z.number(),
          updatedAt: z.date(),
        }),
      ),
    )
    .query(async ({ ctx, input }) => {
      await getUserAndRepoWithAccess(ctx, input.repoId, RepoAccess.READ);

      const sets = await ctx.db.artifactSet.findMany({
        where: {
          repoId: input.repoId,
          changelistNumber: input.changelistNumber,
        },
        orderBy: { type: "asc" },
      });

      return sets.map((set) => ({
        type: set.type,
        versionIndex: set.versionIndex,
        fileCount: Object.keys(
          (set.stateTree as Record<string, number> | null) ?? {},
        ).length,
        updatedAt: set.updatedAt,
      }));
    }),

  // Find the newest artifact set of `type` at or before `maxChangelistNumber`
  // on the ancestor chain, optionally gated on required badges being SUCCESS
  // at the set's changelist (UGS RequiredBadges parity). This is the daemon's
  // lookup for "which binaries should I apply when synced to CL X".
  findLatestSet: protectedProcedure
    .input(
      z.object({
        repoId: z.string(),
        type: artifactTypeSchema,
        maxChangelistNumber: z.number(),
        requiredBadges: z.array(z.string().min(1)).optional(),
        maxScan: z.number().int().min(1).max(2000).default(200),
      }),
    )
    .output(
      z
        .object({
          changelistNumber: z.number(),
          versionIndex: z.string(),
          stateTree: z.record(z.string(), z.number()),
        })
        .nullable(),
    )
    .query(async ({ ctx, input }) => {
      const { repo } = await getUserAndRepoWithAccess(
        ctx,
        input.repoId,
        RepoAccess.READ,
      );
      await assertFeature(repo.orgId, "artifacts", ctx.db);

      const pageSize = 250;
      let cursor: number | null = input.maxChangelistNumber;
      let scanned = 0;

      while (cursor !== null && scanned < input.maxScan) {
        const limit = Math.min(pageSize, input.maxScan - scanned);
        const { numbers, nextNumber } = await walkChangelistAncestry(
          ctx.db,
          input.repoId,
          cursor,
          limit,
        );

        if (numbers.length === 0) {
          break;
        }
        scanned += numbers.length;

        const sets = await ctx.db.artifactSet.findMany({
          where: {
            repoId: input.repoId,
            type: input.type,
            changelistNumber: { in: numbers },
          },
        });

        if (sets.length > 0) {
          const setsByNumber = new Map(
            sets.map((set) => [set.changelistNumber, set]),
          );
          const candidates = numbers.filter((number) =>
            setsByNumber.has(number),
          );

          const requiredBadges = input.requiredBadges ?? [];
          let chosenNumber: number | undefined;

          if (requiredBadges.length === 0) {
            chosenNumber = candidates[0];
          } else {
            const badges = await ctx.db.buildBadge.findMany({
              where: {
                repoId: input.repoId,
                changelistNumber: { in: candidates },
                name: { in: requiredBadges },
              },
              select: { changelistNumber: true, name: true, state: true },
            });

            chosenNumber = candidates.find((number) =>
              requiredBadges.every((name) =>
                badges.some(
                  (badge) =>
                    badge.changelistNumber === number &&
                    badge.name === name &&
                    badge.state === "SUCCESS",
                ),
              ),
            );
          }

          if (chosenNumber !== undefined) {
            const chosen = setsByNumber.get(chosenNumber)!;
            return {
              changelistNumber: chosen.changelistNumber,
              versionIndex: chosen.versionIndex,
              stateTree:
                (chosen.stateTree as Record<string, number> | null) ?? {},
            };
          }
        }

        cursor = nextNumber;
      }

      return null;
    }),
});
