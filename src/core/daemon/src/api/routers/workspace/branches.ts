import { publicProcedure, router } from "../../trpc.js";
import { CreateApiClientAuth } from "@checkpointvcs/common";
import { z } from "zod";

import { FileStatus } from "../../../types/index.js";
import { DaemonConfig } from "../../../daemon-config.js";
import {
  getBinaryExtensions,
  isBinaryFile,
  getWorkspaceConfig,
  resolveBranchChain,
  saveWorkspaceConfig,
  type Workspace as UtilWorkspace,
} from "../../../util/index.js";
import { pullFiltered } from "../../../util/team-sync/sync-pipeline.js";
import { TRPCError } from "@trpc/server";

/**
 * Records a workspace's domain root and overlay in memory, in the daemon's
 * config, and in the workspace's own config file. The server's copy is the
 * caller's to set first (workspace.setBranchState), since it may refuse.
 */
async function saveBranchStateLocally(
  workspace: {
    id: string;
    repoId: string;
    name: string;
    localPath: string;
    daemonId: string;
    domainBranchName: string;
    activeBranches: string[];
  },
  domainBranchName: string,
  activeBranches: string[],
): Promise<void> {
  workspace.domainBranchName = domainBranchName;
  workspace.activeBranches = activeBranches;

  const daemonConfig = DaemonConfig.Ensure();
  const configWorkspace = daemonConfig.vars.workspaces.find(
    (w) => w.id === workspace.id,
  );
  if (configWorkspace) {
    configWorkspace.domainBranchName = domainBranchName;
    configWorkspace.activeBranches = activeBranches;
  }
  await DaemonConfig.Save();

  const workspaceConfig = await getWorkspaceConfig(workspace.localPath);
  const workspaceConfigToSave: UtilWorkspace = workspaceConfig ?? {
    id: workspace.id,
    repoId: workspace.repoId,
    domainBranchName,
    activeBranches,
    workspaceName: workspace.name,
    localPath: workspace.localPath,
    daemonId: workspace.daemonId,
  };
  workspaceConfigToSave.domainBranchName = domainBranchName;
  workspaceConfigToSave.activeBranches = activeBranches;
  await saveWorkspaceConfig(workspaceConfigToSave);
}

export const branchesRouter = router({
  list: publicProcedure
    .input(
      z.object({
        daemonId: z.string(),
        workspaceId: z.string(),
        includeArchived: z.boolean().default(false),
      }),
    )
    .query(async ({ ctx, input }) => {
      const manager = ctx.manager;
      const workspaces = manager.workspaces.get(input.daemonId);
      if (!workspaces) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: `Could not find any workspaces locally for daemon ID ${input.daemonId}`,
        });
      }

      const workspace = workspaces.find((w) => w.id === input.workspaceId);
      if (!workspace) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: `Could not find workspace ID ${input.workspaceId}`,
        });
      }

      const client = await CreateApiClientAuth(input.daemonId);
      const branches = await client.branch.listBranches.query({
        repoId: workspace.repoId,
        includeArchived: input.includeArchived,
      });

      return { branches, currentBranchName: workspace.domainBranchName };
    }),

  create: publicProcedure
    .input(
      z.object({
        daemonId: z.string(),
        workspaceId: z.string(),
        name: z.string().min(1),
        /**
         * The changelist the branch starts at. Defaults to the one this
         * workspace is synced to, not the parent's head: being behind head is
         * normal on a busy team, and a branch cut where the workspace already
         * is activates without pulling anything.
         */
        headNumber: z.number().optional(),
        type: z.enum(["MAINLINE", "RELEASE", "FEATURE"]).default("FEATURE"),
        parentBranchName: z.string().nullable().default(null),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const manager = ctx.manager;
      const workspaces = manager.workspaces.get(input.daemonId);
      if (!workspaces) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: `Could not find any workspaces locally for daemon ID ${input.daemonId}`,
        });
      }

      const workspace = workspaces.find((w) => w.id === input.workspaceId);
      if (!workspace) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: `Could not find workspace ID ${input.workspaceId}`,
        });
      }

      const headNumber =
        input.headNumber ??
        manager.getWorkspaceState(workspace.id)?.changelistNumber;
      if (headNumber === undefined) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message:
            "This workspace has not synced a changelist yet, so there is nothing to start the branch from. Pull first.",
        });
      }

      const client = await CreateApiClientAuth(input.daemonId);
      const branch = await client.branch.createBranch.mutate({
        repoId: workspace.repoId,
        name: input.name,
        headNumber,
        type: input.type,
        parentBranchName: input.parentBranchName,
      });

      return branch;
    }),

  switch: publicProcedure
    .input(
      z.object({
        daemonId: z.string(),
        workspaceId: z.string(),
        branchName: z.string(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const manager = ctx.manager;
      const workspaces = manager.workspaces.get(input.daemonId);
      if (!workspaces) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: `Could not find any workspaces locally for daemon ID ${input.daemonId}`,
        });
      }

      const workspace = workspaces.find((w) => w.id === input.workspaceId);
      if (!workspace) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: `Could not find workspace ID ${input.workspaceId}`,
        });
      }

      const client = await CreateApiClientAuth(input.daemonId);

      // Get the target branch
      const targetBranch = await client.branch.getBranch.query({
        repoId: workspace.repoId,
        name: input.branchName,
      });

      if (!targetBranch) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: `Branch "${input.branchName}" not found`,
        });
      }

      if (targetBranch.archivedAt) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Cannot switch to an archived branch",
        });
      }

      // Check for conflicts: get pending changes
      const pendingChanges = manager.workspacePendingChanges.get(workspace.id);
      if (pendingChanges && pendingChanges.numChanges > 0) {
        // Check if any binary files have been modified
        const locallyModifiedPaths = Object.entries(pendingChanges.files)
          .filter(([_, file]) => {
            const status = file.status;
            return (
              // A new file the user means to submit, which the switch could
              // overwrite if the target branch has one at the same path.
              (status === FileStatus.Local && file.staged) ||
              status === FileStatus.Renamed ||
              status === FileStatus.Deleted ||
              status === FileStatus.ChangedCheckedOut ||
              status === FileStatus.ChangedNotCheckedOut
            );
          })
          .map(([path]) => path);

        if (locallyModifiedPaths.length > 0) {
          // The switch pulls from what this workspace has to the target's
          // head, so that range is what can overwrite local work. Not the
          // current branch's head: a workspace behind it (normal on a busy
          // team) would be refused over changes it is not about to receive,
          // including when the target was cut right where it is synced.
          const currentBranch = await client.branch.getBranch.query({
            repoId: workspace.repoId,
            name: workspace.domainBranchName,
          });
          const fromNumber =
            manager.getWorkspaceState(workspace.id)?.changelistNumber ??
            currentBranch?.headNumber;

          if (
            fromNumber !== undefined &&
            fromNumber !== targetBranch.headNumber
          ) {
            // Check for binary file conflicts
            const { paths: remoteChangedPaths } =
              (await client.changelist.getFilePathsChangedBetween.query({
                repoId: workspace.repoId,
                fromNumber: Math.min(fromNumber, targetBranch.headNumber),
                toNumber: Math.max(fromNumber, targetBranch.headNumber),
              })) as { paths: string[] };

            const conflictingPaths = locallyModifiedPaths.filter((p) =>
              remoteChangedPaths.includes(p),
            );

            if (conflictingPaths.length > 0) {
              // Check for binary files in conflicts
              const binaryExts = await getBinaryExtensions(
                input.daemonId,
                workspace.repoId,
              );
              const binaryConflicts = conflictingPaths.filter((p) =>
                isBinaryFile(p, binaryExts),
              );

              if (binaryConflicts.length > 0) {
                throw new TRPCError({
                  code: "CONFLICT",
                  message: `Cannot switch branches: the following binary files have local changes that conflict: ${binaryConflicts.join(", ")}`,
                });
              }
            }
          }
        }
      }

      // A workspace materializes from a domain root and overlays feature
      // branches on top, so "switch" means two different operations depending
      // on what you point it at.
      //
      // Switching domains re-pulls the whole tree, and the server refuses it
      // outright when this workspace still holds claims in the old domain:
      // claims are anchored to the domain they were taken in and cannot follow.
      //
      // Activating a feature branch is not a re-pull at all. It adds the branch
      // to the overlay and pulls only its delta, which is the entire reason
      // multi-branch workspaces are worth having.
      const activatingOverlay = !targetBranch.isClaimDomainRoot;

      const domainBranchName = activatingOverlay
        ? (targetBranch.domainBranchName ?? workspace.domainBranchName)
        : input.branchName;

      // A stacked branch expresses its changes relative to its parent, so it
      // cannot be overlaid alone: activating it activates its whole chain.
      const activeBranches = activatingOverlay
        ? await resolveBranchChain(client, workspace.repoId, input.branchName)
        : [];

      if (
        activatingOverlay &&
        domainBranchName !== workspace.domainBranchName
      ) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `"${input.branchName}" belongs to the "${domainBranchName}" domain. Switch this workspace to "${domainBranchName}" before activating it.`,
        });
      }

      // The server owns the decision: it rejects a cross-domain move that
      // would strand claims, and validates that the chain is complete.
      await client.workspace.setBranchState.mutate({
        workspaceId: workspace.id,
        domainBranchName,
        activeBranches,
      });

      await saveBranchStateLocally(workspace, domainBranchName, activeBranches);

      // Pull to the target head. For an overlay this is the feature branch's
      // head, which carries the domain root's content plus that branch's
      // changes; for a domain switch it is the new root's head.
      const repo = await client.repo.getRepo.query({ id: workspace.repoId });
      if (repo) {
        manager.beginVcsOperation(workspace.id);
        try {
          await pullFiltered(
            {
              id: workspace.id,
              repoId: workspace.repoId,
              domainBranchName: input.branchName,
              activeBranches,
              workspaceName: workspace.name,
              localPath: workspace.localPath,
              daemonId: workspace.daemonId,
            },
            repo.orgId,
            { changelistId: null, filePaths: null },
          );
        } finally {
          await manager.endVcsOperation(workspace.id);
        }
      }

      // Reload workspace state
      await manager.reloadWorkspaceState(workspace);
      manager.clearSyncStatus(workspace.id);

      return {
        success: true,
        branchName: input.branchName,
        domainBranchName,
        activeBranches,
      };
    }),

  /**
   * Removes a feature branch from the workspace's overlay and re-pulls to
   * whatever remains. Anything stacked on it comes off too, since a stacked
   * branch cannot stand without its parent.
   */
  deactivate: publicProcedure
    .input(
      z.object({
        daemonId: z.string(),
        workspaceId: z.string(),
        branchName: z.string(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const manager = ctx.manager;
      const workspaces = manager.workspaces.get(input.daemonId);
      const workspace = workspaces?.find((w) => w.id === input.workspaceId);

      if (!workspace) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: `Could not find workspace ID ${input.workspaceId}`,
        });
      }

      const client = await CreateApiClientAuth(input.daemonId);

      const remaining: string[] = [];
      for (const name of workspace.activeBranches) {
        if (name === input.branchName) {
          continue;
        }
        const chain = await resolveBranchChain(client, workspace.repoId, name);
        if (chain.includes(input.branchName)) {
          continue;
        }
        remaining.push(name);
      }

      await client.workspace.setBranchState.mutate({
        workspaceId: workspace.id,
        domainBranchName: workspace.domainBranchName,
        activeBranches: remaining,
      });

      workspace.activeBranches = remaining;

      const daemonConfig = DaemonConfig.Ensure();
      const configWorkspace = daemonConfig.vars.workspaces.find(
        (w) => w.id === workspace.id,
      );
      if (configWorkspace) {
        configWorkspace.activeBranches = remaining;
      }
      await DaemonConfig.Save();

      const workspaceConfig = await getWorkspaceConfig(workspace.localPath);
      if (workspaceConfig) {
        workspaceConfig.activeBranches = remaining;
        await saveWorkspaceConfig(workspaceConfig);
      }

      const repo = await client.repo.getRepo.query({ id: workspace.repoId });
      if (repo) {
        manager.beginVcsOperation(workspace.id);
        try {
          await pullFiltered(
            {
              id: workspace.id,
              repoId: workspace.repoId,
              domainBranchName:
                remaining[remaining.length - 1] ?? workspace.domainBranchName,
              activeBranches: remaining,
              workspaceName: workspace.name,
              localPath: workspace.localPath,
              daemonId: workspace.daemonId,
            },
            repo.orgId,
            { changelistId: null, filePaths: null },
          );
        } finally {
          await manager.endVcsOperation(workspace.id);
        }
      }

      await manager.reloadWorkspaceState(workspace);
      manager.clearSyncStatus(workspace.id);

      return { success: true, activeBranches: remaining };
    }),

  archive: publicProcedure
    .input(
      z.object({
        daemonId: z.string(),
        workspaceId: z.string(),
        branchName: z.string(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const manager = ctx.manager;
      const workspaces = manager.workspaces.get(input.daemonId);
      if (!workspaces) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: `Could not find any workspaces locally for daemon ID ${input.daemonId}`,
        });
      }

      const workspace = workspaces.find((w) => w.id === input.workspaceId);
      if (!workspace) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: `Could not find workspace ID ${input.workspaceId}`,
        });
      }

      const client = await CreateApiClientAuth(input.daemonId);

      // return client.branch.archiveBranch.mutate({
      //   repoId: workspace.repoId,
      //   branchName: input.branchName,
      // });
    }),

  unarchive: publicProcedure
    .input(
      z.object({
        daemonId: z.string(),
        workspaceId: z.string(),
        branchName: z.string(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const manager = ctx.manager;
      const workspaces = manager.workspaces.get(input.daemonId);
      if (!workspaces) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: `Could not find any workspaces locally for daemon ID ${input.daemonId}`,
        });
      }

      const workspace = workspaces.find((w) => w.id === input.workspaceId);
      if (!workspace) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: `Could not find workspace ID ${input.workspaceId}`,
        });
      }

      const client = await CreateApiClientAuth(input.daemonId);

      // return client.branch.unarchiveBranch.mutate({
      //   repoId: workspace.repoId,
      //   branchName: input.branchName,
      // });
    }),

  delete: publicProcedure
    .input(
      z.object({
        daemonId: z.string(),
        workspaceId: z.string(),
        branchName: z.string(),
        /** Discard changelists the parent never got (see branch.deleteBranch). */
        discardUnmerged: z.boolean().default(false),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const manager = ctx.manager;
      const workspaces = manager.workspaces.get(input.daemonId);
      if (!workspaces) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: `Could not find any workspaces locally for daemon ID ${input.daemonId}`,
        });
      }

      const workspace = workspaces.find((w) => w.id === input.workspaceId);
      if (!workspace) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: `Could not find workspace ID ${input.workspaceId}`,
        });
      }

      const client = await CreateApiClientAuth(input.daemonId);

      return await client.branch.deleteBranch.mutate({
        repoId: workspace.repoId,
        branchName: input.branchName,
        discardUnmerged: input.discardUnmerged,
      });
    }),

  /**
   * Brings a feature branch's parent into it (branch.updateFromParent on the
   * server), then, when this workspace has the branch active, pulls the
   * result. A conflict comes back as the server's CONFLICT error listing the
   * paths: resolve each on the branch (submit the resolved file there) and
   * call again with that changelist as `resolvedInNumber`.
   */
  updateFromParent: publicProcedure
    .input(
      z.object({
        daemonId: z.string(),
        workspaceId: z.string(),
        branchName: z.string(),
        parentHeadNumber: z.number().int().nonnegative().optional(),
        resolvedInNumber: z.number().int().nonnegative().optional(),
        /**
         * The branch's latest changelist is the resolution: what a client
         * sends after the user resolved the listed conflicts on the branch
         * and submitted them there. Ignored when resolvedInNumber is given.
         */
        resolvedInLatest: z.boolean().optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const manager = ctx.manager;
      const workspace = manager.workspaces
        .get(input.daemonId)
        ?.find((w) => w.id === input.workspaceId);
      if (!workspace) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: `Could not find workspace ID ${input.workspaceId}`,
        });
      }

      const client = await CreateApiClientAuth(input.daemonId);
      let resolvedInNumber = input.resolvedInNumber;
      if (resolvedInNumber === undefined && input.resolvedInLatest) {
        const branch = await client.branch.getBranch.query({
          repoId: workspace.repoId,
          name: input.branchName,
        });
        resolvedInNumber = branch?.headNumber;
      }
      const result = await client.branch.updateFromParent.mutate({
        repoId: workspace.repoId,
        branchName: input.branchName,
        ...(input.parentHeadNumber !== undefined && {
          parentHeadNumber: input.parentHeadNumber,
        }),
        ...(resolvedInNumber !== undefined && { resolvedInNumber }),
      });

      if (
        result.status === "updated" &&
        workspace.activeBranches.includes(input.branchName)
      ) {
        const repo = await client.repo.getRepo.query({ id: workspace.repoId });
        if (repo) {
          manager.beginVcsOperation(workspace.id);
          try {
            await pullFiltered(
              {
                id: workspace.id,
                repoId: workspace.repoId,
                domainBranchName: workspace.domainBranchName,
                activeBranches: workspace.activeBranches,
                workspaceName: workspace.name,
                localPath: workspace.localPath,
                daemonId: workspace.daemonId,
              },
              repo.orgId,
              { changelistId: null, filePaths: null },
            );
          } finally {
            await manager.endVcsOperation(workspace.id);
          }
          await manager.reloadWorkspaceState(workspace);
          manager.clearSyncStatus(workspace.id);
        }
      }

      return result;
    }),

  merge: publicProcedure
    .input(
      z.object({
        daemonId: z.string(),
        workspaceId: z.string(),
        incomingBranchName: z.string(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const manager = ctx.manager;
      const workspaces = manager.workspaces.get(input.daemonId);
      if (!workspaces) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: `Could not find any workspaces locally for daemon ID ${input.daemonId}`,
        });
      }

      const workspace = workspaces.find((w) => w.id === input.workspaceId);
      if (!workspace) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: `Could not find workspace ID ${input.workspaceId}`,
        });
      }

      const client = await CreateApiClientAuth(input.daemonId);

      const result = await client.branch.mergeBranch.mutate({
        repoId: workspace.repoId,
        incomingBranchName: input.incomingBranchName,
        targetBranchName: workspace.domainBranchName,
      });

      // The merge deleted the branch, and the server restacked any branch
      // built on it onto its parent. A workspace that had it in its overlay
      // would otherwise go on syncing to a branch that no longer exists, and
      // every pull after this one would fail.
      if (workspace.activeBranches.includes(input.incomingBranchName)) {
        const activeBranches = workspace.activeBranches.filter(
          (b) => b !== input.incomingBranchName,
        );
        await client.workspace.setBranchState.mutate({
          workspaceId: workspace.id,
          domainBranchName: workspace.domainBranchName,
          activeBranches,
        });
        await saveBranchStateLocally(
          workspace,
          workspace.domainBranchName,
          activeBranches,
        );
      }

      // Pull the merge CL into the workspace
      const repo = await client.repo.getRepo.query({ id: workspace.repoId });
      if (repo) {
        manager.beginVcsOperation(workspace.id);
        try {
          await pullFiltered(
            {
              id: workspace.id,
              repoId: workspace.repoId,
              domainBranchName: workspace.domainBranchName,
              activeBranches: workspace.activeBranches,
              workspaceName: workspace.name,
              localPath: workspace.localPath,
              daemonId: workspace.daemonId,
            },
            repo.orgId,
            { changelistId: null, filePaths: null, logLevel: "off" },
          );
        } finally {
          await manager.endVcsOperation(workspace.id);
        }
      }

      // Reload workspace state
      await manager.reloadWorkspaceState(workspace);
      manager.clearSyncStatus(workspace.id);

      return result;
    }),
});
