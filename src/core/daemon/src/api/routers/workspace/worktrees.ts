import { TRPCError } from "@trpc/server";
import * as path from "node:path";
import { z } from "zod";

import { publicProcedure, router } from "../../trpc.js";
import { DaemonConfig } from "../../../daemon-config.js";
import type { DaemonManager } from "../../../daemon-manager.js";
import { JobManager } from "../../../job-manager.js";
import { Logger } from "../../../logging.js";
import type { Workspace } from "../../../types/index.js";
import { getWorkspaceConfig, syncTargetBranch } from "../../../util/util.js";
import {
  checkWorktreePath,
  createWorktree,
  includeInWorktree,
  removeWorktree,
} from "../../../util/worktree.js";

async function findWorkspace(
  manager: DaemonManager,
  daemonId: string,
  workspaceId: string,
): Promise<Workspace> {
  const workspace = await manager.workspaceWithId(workspaceId);
  if (!workspace || workspace.daemonId !== daemonId) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: `Could not find workspace ID ${workspaceId}`,
    });
  }
  return workspace;
}

const rules = z.array(z.string().trim().min(1)).optional();

/** Workspaces cloned from another one on this machine (see worktree.ts). */
export const worktreesRouter = router({
  /**
   * Starts creating a worktree of `workspaceId`. Returns a job to poll with
   * jobs.getStatus; its result is a CreateWorktreeResult.
   */
  create: publicProcedure
    .input(
      z.object({
        daemonId: z.string(),
        workspaceId: z.string(),
        path: z.string().min(1),
        /** Defaults to the folder's name. */
        name: z.string().trim().min(1).max(100).optional(),
        branch: z.string().min(1).optional(),
        newBranch: z.string().min(1).optional(),
        include: rules,
        exclude: rules,
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const source = await findWorkspace(
        ctx.manager,
        input.daemonId,
        input.workspaceId,
      );
      try {
        await checkWorktreePath(ctx.manager, input.path);
      } catch (e: any) {
        throw new TRPCError({ code: "BAD_REQUEST", message: e.message });
      }

      const jobs = JobManager.Get();
      const job = jobs.createJob("worktree-create", source.id);
      void createWorktree(
        ctx.manager,
        source,
        {
          path: path.resolve(input.path),
          name: input.name ?? path.basename(path.resolve(input.path)),
          branch: input.branch,
          newBranch: input.newBranch,
          include: input.include,
          exclude: input.exclude,
        },
        {
          onStep: (step) => jobs.updateStep(job.id, step),
          onProgress: (_step, done, total) =>
            jobs.updateProgress(job.id, done, total),
        },
      ).then(
        (result) => jobs.completeJob(job.id, result),
        (e: any) => {
          Logger.error(`Could not create worktree: ${e?.message ?? e}`);
          jobs.failJob(job.id, e?.message ?? String(e));
        },
      );
      return { jobId: job.id };
    }),

  /**
   * Widens a sparse worktree: adds gitignore-style rules to the ones it was
   * created with, and brings in the files they match. Returns a job to poll
   * with jobs.getStatus; its result is an IncludeInWorktreeResult.
   */
  include: publicProcedure
    .input(
      z.object({
        daemonId: z.string(),
        workspaceId: z.string(),
        include: z.array(z.string().trim().min(1)).min(1),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const workspace = await findWorkspace(
        ctx.manager,
        input.daemonId,
        input.workspaceId,
      );
      const jobs = JobManager.Get();
      const job = jobs.createJob("worktree-include", workspace.id);
      void includeInWorktree(ctx.manager, workspace, input.include, {
        onStep: (step) => jobs.updateStep(job.id, step),
        onProgress: (_step, done, total) =>
          jobs.updateProgress(job.id, done, total),
      }).then(
        (result) => jobs.completeJob(job.id, result),
        (e: any) => {
          Logger.error(`Could not widen worktree: ${e?.message ?? e}`);
          jobs.failJob(job.id, e?.message ?? String(e));
        },
      );
      return { jobId: job.id };
    }),

  /** Every worktree on this machine, or those of one source workspace. */
  list: publicProcedure
    .input(
      z.object({
        daemonId: z.string(),
        sourceWorkspaceId: z.string().optional(),
      }),
    )
    .query(async ({ ctx, input }) => {
      if (ctx.manager.ephemeral) await DaemonConfig.Load();
      const worktrees = [];
      for (const w of DaemonConfig.Ensure().vars.workspaces) {
        if (w.daemonId !== input.daemonId) continue;
        const config = await getWorkspaceConfig(w.localPath);
        if (config?.id !== w.id || !config.worktree) continue;
        if (
          input.sourceWorkspaceId &&
          config.worktree.sourceWorkspaceId !== input.sourceWorkspaceId
        ) {
          continue;
        }
        worktrees.push({
          workspaceId: w.id,
          name: config.workspaceName,
          localPath: w.localPath,
          branchName: syncTargetBranch(config),
          ...config.worktree,
        });
      }
      return { worktrees };
    }),

  /**
   * Deletes a worktree and its folder. Refused while it holds changes that
   * were never submitted, unless `force` is set.
   */
  remove: publicProcedure
    .input(
      z.object({
        daemonId: z.string(),
        workspaceId: z.string(),
        force: z.boolean().default(false),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const workspace = await findWorkspace(
        ctx.manager,
        input.daemonId,
        input.workspaceId,
      );
      try {
        return await removeWorktree(ctx.manager, workspace, {
          force: input.force,
        });
      } catch (e: any) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: e?.message ?? String(e),
          cause: e,
        });
      }
    }),
});
