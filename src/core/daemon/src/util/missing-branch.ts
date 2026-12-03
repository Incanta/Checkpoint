import type { CreateApiClientAuth } from "@checkpointvcs/common";

import { syncTargetBranch } from "./util.js";

type ApiClient = Awaited<ReturnType<typeof CreateApiClientAuth>>;

/**
 * A workspace whose sync target, its deepest active feature branch, no longer
 * exists on the server: someone merged it (a merge deletes the branch) or
 * deleted it. Nothing can be pulled until the workspace is switched off it,
 * and that is the user's call, so the daemon reports it rather than quietly
 * dropping the overlay. Sync status carries it, and a pull fails with it.
 */
export interface MissingBranch {
  /** The active branch that no longer exists. */
  name: string;
  /**
   * "merged" when its merge deleted it, "deleted" when it was discarded, and
   * "unknown" when the server has no record of it.
   */
  reason: "merged" | "deleted" | "unknown";
  /** For a merge, the branch it was merged into. */
  mergedInto: string | null;
  /**
   * The branch to switch to in order to keep syncing: the nearest branch
   * below it in the workspace's overlay that still exists, else the domain
   * root.
   */
  switchTo: string;
  /** A sentence any client can show as is. */
  message: string;
}

export class MissingBranchError extends Error {
  constructor(readonly missing: MissingBranch) {
    super(missing.message);
    this.name = "MissingBranchError";
  }
}

interface BranchWorkspace {
  repoId: string;
  domainBranchName: string;
  activeBranches?: string[];
}

/** Explains why `name` is gone and where the workspace should go instead. */
export async function describeMissingBranch(
  client: ApiClient,
  workspace: BranchWorkspace,
  name: string,
): Promise<MissingBranch> {
  // Newest first, so a name reused and deleted again reads as its latest life.
  const record = (
    await client.branch.listDeletedBranches
      .query({ repoId: workspace.repoId })
      .catch(() => [])
  ).find((b) => b.name === name);

  const reason: MissingBranch["reason"] = !record
    ? "unknown"
    : record.merged
      ? "merged"
      : "deleted";
  const mergedInto =
    reason === "merged" ? (record?.parentBranchName ?? null) : null;

  // The branches beneath it in the overlay, nearest first, then the root.
  const active = workspace.activeBranches ?? [];
  const index = active.indexOf(name);
  const below = (index >= 0 ? active.slice(0, index) : active).reverse();
  let switchTo = workspace.domainBranchName;
  for (const candidate of below) {
    const branch = await client.branch.getBranch
      .query({ repoId: workspace.repoId, name: candidate })
      .catch(() => null);
    if (branch && !branch.archivedAt) {
      switchTo = branch.name;
      break;
    }
  }

  const what =
    reason === "merged"
      ? mergedInto
        ? `was merged into "${mergedInto}" and no longer exists`
        : "was merged and no longer exists"
      : reason === "deleted"
        ? "was deleted"
        : "no longer exists";
  const restore =
    reason === "deleted" ? ", or restore the branch to keep working on it" : "";
  const message = `The branch "${name}" this workspace is on ${what}. Switch this workspace to "${switchTo}" to keep syncing${restore}.`;

  return { name, reason, mergedInto, switchTo, message };
}

/**
 * The head of the branch this workspace syncs (see syncTargetBranch). Throws
 * MissingBranchError when that branch no longer exists.
 */
export async function getSyncTargetHead(
  client: ApiClient,
  workspace: BranchWorkspace,
  targetBranch: string = syncTargetBranch(workspace),
): Promise<{ name: string; headNumber: number }> {
  const branch = await client.branch.getBranch.query({
    repoId: workspace.repoId,
    name: targetBranch,
  });
  if (!branch) {
    throw new MissingBranchError(
      await describeMissingBranch(client, workspace, targetBranch),
    );
  }
  return branch;
}
