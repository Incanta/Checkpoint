import { publicProcedure, router } from "../../trpc.js";
import { CreateApiClientAuth } from "@checkpointvcs/common";
import { z } from "zod";
import * as fs from "node:fs/promises";
import * as path from "node:path";

import { DaemonConfig } from "../../../daemon-config.js";
import { Logger } from "../../../logging.js";
import { createAndRegisterWorkspace } from "../../../util/workspace-create.js";
import {
  getWorkspaceConfig,
  saveWorkspaceConfig,
} from "../../../util/index.js";
import { TRPCError } from "@trpc/server";

export const opsRouter = router({
  list: {
    local: publicProcedure
      .input(
        z.object({
          daemonId: z.string(),
        }),
      )
      .query(async ({ ctx, input }) => {
        const manager = ctx.manager;

        return { workspaces: manager.workspaces.get(input.daemonId) || [] };
      }),

    all: publicProcedure
      .input(
        z.object({
          daemonId: z.string(),
        }),
      )
      .query(async ({ ctx, input }) => {
        const client = await CreateApiClientAuth(input.daemonId);

        const workspaces = await client.workspace.list.query();
        return { workspaces };
      }),
  },

  create: publicProcedure
    .input(
      z.object({
        daemonId: z.string(),
        name: z.string().min(1).max(100),
        repoId: z.string(),
        path: z.string(),
        defaultBranchName: z.string(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const workspace = await createAndRegisterWorkspace(ctx.manager, {
        ...input,
        reloadConfig: ctx.manager.ephemeral,
      });
      return { workspace };
    }),

  /**
   * Renames a workspace on the server and in every local copy of its name:
   * the manager's list, daemon.json, and `.checkpoint/workspace.json`.
   */
  rename: publicProcedure
    .input(
      z.object({
        daemonId: z.string(),
        workspaceId: z.string(),
        name: z.string().trim().min(1).max(100),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const manager = ctx.manager;
      const workspace = (manager.workspaces.get(input.daemonId) ?? []).find(
        (w) => w.id === input.workspaceId,
      );
      if (!workspace) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: `Could not find workspace ID ${input.workspaceId}`,
        });
      }

      const client = await CreateApiClientAuth(input.daemonId);
      await client.workspace.rename.mutate({
        workspaceId: workspace.id,
        name: input.name,
      });

      workspace.name = input.name;

      if (manager.ephemeral) await DaemonConfig.Load();
      const configWorkspace = DaemonConfig.Ensure().vars.workspaces.find(
        (w) => w.id === workspace.id,
      );
      if (configWorkspace) {
        configWorkspace.name = input.name;
        await DaemonConfig.Save();
      }

      // Re-read workspace.json so its other settings (Team Sync and so on)
      // survive; only the name changes.
      const workspaceConfig = await getWorkspaceConfig(workspace.localPath);
      if (workspaceConfig) {
        workspaceConfig.workspaceName = input.name;
        await saveWorkspaceConfig(workspaceConfig);
      }

      Logger.info(`Workspace ${workspace.id} renamed to "${input.name}"`);

      return { workspace };
    }),

  remove: publicProcedure
    .input(
      z.object({
        daemonId: z.string(),
        workspaceId: z.string(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const manager = ctx.manager;

      // Stop watching and clear cached state
      manager.unlinkWorkspace(input.workspaceId, input.daemonId);

      // Remove from daemon.json
      const config = DaemonConfig.Ensure().vars;
      config.workspaces = config.workspaces.filter(
        (w) => w.id !== input.workspaceId,
      );
      await DaemonConfig.Save();

      Logger.info(
        `Workspace ${input.workspaceId} unlinked for daemon ${input.daemonId}`,
      );

      return { success: true };
    }),
});
