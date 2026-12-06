import { CreateApiClientAuth } from "@checkpointvcs/common";
import { getWorkspaceState, syncTargetBranch, type Workspace } from "./util.js";
import { getBinaryExtensions, isBinaryFile } from "./binary-extensions.js";
import { DaemonConfig } from "../daemon-config.js";
import {
  getSyncTargetHead,
  MissingBranchError,
  type MissingBranch,
} from "./missing-branch.js";

import type { WatcherIssue } from "./watch-limit.js";

export type { MissingBranch } from "./missing-branch.js";
export type { WatcherIssue } from "./watch-limit.js";

/**
 * Represents a file that is outdated (remote has a newer version).
 */
export interface OutdatedFile {
  /** File ID on the server */
  fileId: string;
  /** Relative file path in the workspace */
  path: string;
  /** The CL number the local workspace has for this file */
  localChangelist: number;
  /** The latest CL number on the server for this file */
  remoteChangelist: number;
}

/**
 * Represents a file that conflicts between local changes and remote changes.
 * A conflict occurs when a file has been modified locally AND has a newer
 * version on the remote.
 */
export interface ConflictedFile {
  /** File ID on the server */
  fileId: string;
  /** Relative file path in the workspace */
  path: string;
  /** The CL number the local workspace has for this file */
  localChangelist: number;
  /** The latest CL number on the server for this file */
  remoteChangelist: number;
}

/**
 * Result of checking the sync status of a workspace against the remote.
 */
export interface SyncStatus {
  /** Whether the workspace is fully up to date */
  upToDate: boolean;
  /** The local workspace's current CL number */
  localChangelistNumber: number;
  /** The remote branch head CL number */
  remoteHeadNumber: number;
  /** Number of changelists behind the remote head */
  changelistsBehind: number;
  /** CL numbers that need to be pulled */
  changelistsToPull: number[];
  /** Files that are outdated (remote has newer version) */
  outdatedFiles: OutdatedFile[];
  /** Files that have been deleted on the remote but still exist locally */
  deletedOnRemote: string[];
  /** Files that are new on the remote */
  newOnRemote: string[];
  /** Timestamp of when this check was performed */
  checkedAt: Date;
  /**
   * Set when the branch this workspace syncs was merged or deleted on the
   * server. Nothing can be pulled until the workspace switches to
   * `missingBranch.switchTo`; clients show `missingBranch.message`.
   */
  missingBranch?: MissingBranch;
  /**
   * Set while the daemon cannot watch the workspace for a reason the user has
   * to fix (Linux's inotify watch limit). Clients show `watcherIssue.message`
   * and the `fix` commands. Not part of the remote check: the getSyncStatus
   * endpoint adds the current value to every answer, cached or not.
   */
  watcherIssue?: WatcherIssue;
}

/**
 * Result of detecting conflicts between local changes and remote changes.
 */
export interface ConflictCheckResult {
  /** Whether there are any conflicts */
  hasConflicts: boolean;
  /** Files that conflict (modified locally AND updated remotely) */
  conflicts: ConflictedFile[];
}

/**
 * Check the sync status of a workspace by comparing local state against
 * the remote branch head.
 */
export async function checkSyncStatus(
  workspace: Workspace,
  /** The branch to compare with; the workspace's sync target by default. */
  targetBranch: string = syncTargetBranch(workspace),
): Promise<SyncStatus> {
  const client = await CreateApiClientAuth(workspace.daemonId);
  const daemonConfig = await DaemonConfig.Get();
  const workspaceState = await getWorkspaceState(
    workspace.localPath,
    daemonConfig.stateBackend,
  );

  const localChangelistNumber = workspaceState.changelistNumber;

  // Get branch head info. A branch that is gone is a status to report, not a
  // failed check: clients poll this, and it is how they learn of it.
  let remoteHeadNumber: number;
  try {
    remoteHeadNumber = (
      await getSyncTargetHead(client, workspace, targetBranch)
    ).headNumber;
  } catch (err) {
    if (!(err instanceof MissingBranchError)) throw err;
    return {
      upToDate: false,
      localChangelistNumber,
      remoteHeadNumber: localChangelistNumber,
      changelistsBehind: 0,
      changelistsToPull: [],
      outdatedFiles: [],
      deletedOnRemote: [],
      newOnRemote: [],
      checkedAt: new Date(),
      missingBranch: err.missing,
    };
  }

  // If already at head, no diff needed
  if (localChangelistNumber === remoteHeadNumber) {
    return {
      upToDate: true,
      localChangelistNumber,
      remoteHeadNumber,
      changelistsBehind: 0,
      changelistsToPull: [],
      outdatedFiles: [],
      deletedOnRemote: [],
      newOnRemote: [],
      checkedAt: new Date(),
    };
  }

  // Ask the server for the path-keyed diff between our base and the head. This
  // returns only the changed paths (and the source CLs to pull), not the whole
  // state tree. We don't need fileIds for added paths here (newOnRemote is
  // reported by path), so skip resolving them. On a fresh full sync that set is
  // the entire repo and resolving it server-side dominates the cost (and was
  // pushing this synchronous check past the CLI's request timeout on large
  // repos). fileIds for modified paths are still resolved (outdatedFiles uses
  // them); that set is typically small.
  const diff = await client.changelist.diffChangelists.query({
    repoId: workspace.repoId,
    fromNumber: localChangelistNumber,
    toNumber: remoteHeadNumber,
    resolveAddedFileIds: false,
  });

  // Modified files: present locally with a newer version on the server.
  const outdatedFiles: OutdatedFile[] = diff.modified.map((change) => {
    const local = workspaceState.files[change.path];
    return {
      fileId: change.fileId,
      path: change.path,
      localChangelist: local?.changelist ?? localChangelistNumber,
      remoteChangelist: change.cl,
    };
  });

  // New on remote: paths come straight from the diff (no getFiles round-trip).
  const newOnRemote = diff.added.map((change) => change.path);

  // Deleted on remote: only those we actually have locally need removing.
  const deletedOnRemote = diff.removed.filter(
    (path) => workspaceState.files[path] !== undefined,
  );

  return {
    upToDate: false,
    localChangelistNumber,
    remoteHeadNumber,
    changelistsBehind: diff.changelistsToPull.length,
    changelistsToPull: diff.changelistsToPull,
    outdatedFiles,
    deletedOnRemote,
    newOnRemote,
    checkedAt: new Date(),
  };
}

/**
 * Check for conflicts between locally modified files and remote changes.
 * A conflict occurs when a file that has been modified locally also has
 * a newer version on the remote.
 *
 * @param workspace - The workspace to check
 * @param locallyModifiedPaths - Relative paths of files that have been modified locally
 * @param syncStatus - Optional pre-computed sync status to avoid re-fetching
 */
export async function checkConflicts(
  workspace: Workspace,
  locallyModifiedPaths: string[],
  syncStatus?: SyncStatus,
  /** The branch being submitted to (see pullTextFilesForSubmit). */
  targetBranch?: string,
): Promise<ConflictCheckResult> {
  const status = syncStatus ?? (await checkSyncStatus(workspace, targetBranch));

  if (status.upToDate) {
    return { hasConflicts: false, conflicts: [] };
  }

  // Build set of locally modified paths for quick lookup
  const modifiedSet = new Set(
    locallyModifiedPaths.map((p) =>
      p.replace(/^[/\\]/, "").replace(/\\/g, "/"),
    ),
  );

  const binaryExts = await getBinaryExtensions(
    workspace.daemonId,
    workspace.repoId,
  );

  const conflicts: ConflictedFile[] = [];

  // Check if any outdated files are also locally modified
  // Only binary files are reported as conflicts — text files will be auto-merged during pull
  for (const outdated of status.outdatedFiles) {
    const normalizedPath = outdated.path
      .replace(/^[/\\]/, "")
      .replace(/\\/g, "/");
    if (
      modifiedSet.has(normalizedPath) &&
      isBinaryFile(normalizedPath, binaryExts)
    ) {
      conflicts.push({
        fileId: outdated.fileId,
        path: normalizedPath,
        localChangelist: outdated.localChangelist,
        remoteChangelist: outdated.remoteChangelist,
      });
    }
  }

  // Files deleted on remote that are modified locally are also conflicts
  // (both binary and text — deletion conflicts can't be auto-merged)
  for (const deletedPath of status.deletedOnRemote) {
    const normalizedPath = deletedPath
      .replace(/^[/\\]/, "")
      .replace(/\\/g, "/");
    if (modifiedSet.has(normalizedPath)) {
      conflicts.push({
        fileId: "",
        path: normalizedPath,
        localChangelist: status.localChangelistNumber,
        remoteChangelist: -1, // Indicates deletion
      });
    }
  }

  return {
    hasConflicts: conflicts.length > 0,
    conflicts,
  };
}
