import { CreateApiClientAuth } from "@checkpointvcs/common";
import {
  pullAsync,
  pollHandle,
  freeHandle,
  GetLogLevel,
  type LongtailLogLevel,
} from "@checkpointvcs/longtail-addon";
import { existsSync, promises as fs } from "fs";
import path from "path";
import { homedir } from "os";

import {
  updateWorkspaceState,
  getWorkspaceState,
  type AppliedArtifactInfo,
  type ArtifactStateFile,
  type Workspace,
  type WorkspaceTeamSyncSettings,
} from "../util.js";
import {
  toStorageOptions,
  resolveStorageEndpoints,
  STORAGE_PROTOCOL,
} from "../storage-options.js";
import { Logger } from "../../logging.js";
import { DaemonConfig, type DaemonConfigType } from "../../daemon-config.js";
import { isSafeWorkspacePath, resolveInWorkspace } from "../workspace-path.js";

type StateBackend = DaemonConfigType["stateBackend"];

export interface AppliedArtifactSummary {
  type: string;
  changelistNumber: number;
  fileCount: number;
}

export interface ApplyArtifactsResult {
  artifactFiles: Record<string, ArtifactStateFile>;
  appliedArtifacts: Record<string, AppliedArtifactInfo>;
  applied: AppliedArtifactSummary[];
  /** Artifact types requested but with no set at or before the source CL. */
  missingTypes: string[];
}

function normalizeArtifactPath(p: string): string {
  return p.replace(/^\//, "").replace(/\\/g, "/");
}

/**
 * Apply (or remove) artifact sets for a workspace, decoupled from the source
 * changelist. For each artifact type the workspace syncs we ask the server
 * for the newest set at or before the source CL (gated on the repo config's
 * required badges), remove any stale files from the previously applied set,
 * longtail-pull the chosen set, and record what was applied.
 *
 * Files of a type the workspace no longer syncs are removed from disk, and
 * with no types chosen every applied artifact file is.
 */
export async function applyArtifacts(
  workspace: Workspace,
  orgId: string,
  sourceChangelistNumber: number,
  settings: WorkspaceTeamSyncSettings,
  onStep?: (step: string) => void,
  onProgress?: (step: string, done: number, total: number) => void,
  logLevel?: LongtailLogLevel,
): Promise<ApplyArtifactsResult> {
  const daemonConfig = await DaemonConfig.Get();
  const stateBackend = daemonConfig.stateBackend;
  const resolvedLogLevel =
    logLevel ?? (daemonConfig.longtail.logLevel as LongtailLogLevel);

  const state = await getWorkspaceState(workspace.localPath, stateBackend);
  const previousArtifacts = state.artifactFiles ?? {};
  const types = [...new Set(settings.artifactTypes ?? [])];

  // Files of types no longer synced (or recorded without a type) go first.
  const unselected = Object.entries(previousArtifacts)
    .filter(([, f]) => !f.artifactType || !types.includes(f.artifactType))
    .map(([p]) => p);
  await removeArtifactPaths(workspace, unselected, onStep);
  const existingArtifacts = Object.fromEntries(
    Object.entries(previousArtifacts).filter(
      ([, f]) => f.artifactType && types.includes(f.artifactType),
    ),
  );

  // None chosen: nothing left to apply, so clear the tracking.
  if (types.length === 0) {
    await persistArtifactState(workspace, {}, {}, stateBackend);
    return {
      artifactFiles: {},
      appliedArtifacts: {},
      applied: [],
      missingTypes: [],
    };
  }

  const client = await CreateApiClientAuth(workspace.daemonId);

  // Required badges per artifact type from the repo config at the source CL.
  const configResult = await client.teamSync.getConfig
    .query({
      repoId: workspace.repoId,
      changelistNumber: sourceChangelistNumber,
    })
    .catch(() => null);
  const requiredBadgesByType = new Map<string, string[]>();
  for (const channel of configResult?.config?.artifacts ?? []) {
    requiredBadgesByType.set(channel.type, channel.requiredBadges);
  }

  // Storage plumbing (shared across the per-type pulls).
  const rawStorageTokenResponse = await client.storage.getToken.query({
    clientProtocol: STORAGE_PROTOCOL,
    repoId: workspace.repoId,
    write: true,
  });
  if (!rawStorageTokenResponse.expiration) {
    throw new Error("Could not get storage token for artifact application");
  }
  const storageTokenResponse = await resolveStorageEndpoints(
    rawStorageTokenResponse,
  );
  const storageOptions = toStorageOptions(storageTokenResponse);
  const refreshStorageToken = async () => {
    const newToken = await client.storage.getToken.query({
      clientProtocol: STORAGE_PROTOCOL,
      repoId: workspace.repoId,
      write: true,
    });
    return {
      jwt: newToken.token,
      jwtExpirationMs: (newToken.expiration ?? 0) * 1000,
      ...(newToken.r2 && {
        s3AccessKeyId: newToken.r2.accessKeyId,
        s3SecretAccessKey: newToken.r2.secretAccessKey,
        s3SessionToken: newToken.r2.sessionToken,
      }),
    };
  };

  const blockCachePath =
    (daemonConfig.longtail.enableBlockCache ?? true)
      ? path.join(homedir(), ".checkpoint", "cache", "blocks")
      : undefined;

  const nextArtifactFiles: Record<string, ArtifactStateFile> = {};
  const nextApplied: Record<string, AppliedArtifactInfo> = {};
  const applied: AppliedArtifactSummary[] = [];
  const missingTypes: string[] = [];

  for (const type of types) {
    const oldEntriesForType = Object.entries(existingArtifacts).filter(
      ([, f]) => f.artifactType === type,
    );
    const prevApplied = state.teamSync?.appliedArtifacts?.[type];

    const set = await client.artifact.findLatestSet.query({
      repoId: workspace.repoId,
      type,
      maxChangelistNumber: sourceChangelistNumber,
      requiredBadges: requiredBadgesByType.get(type),
    });

    if (!set) {
      Logger.warn(
        `No '${type}' artifacts at or before CL ${sourceChangelistNumber} for workspace ${workspace.workspaceName}`,
      );
      missingTypes.push(type);
      // Remove any previously applied files of this type (they are now stale).
      await removeArtifactPaths(
        workspace,
        oldEntriesForType.map(([p]) => p),
        onStep,
      );
      continue;
    }

    onStep?.(`Applying ${type} binaries from CL ${set.changelistNumber}`);

    // Resolve file paths for the set's fileIds and the previously applied set.
    const fileIds = Object.keys(set.stateTree);
    const oldFileIds = oldEntriesForType.map(([, f]) => f.fileId);
    const allIds = [...new Set([...fileIds, ...oldFileIds])];
    const files =
      allIds.length > 0
        ? await client.file.getFiles.mutate({
            ids: allIds,
            repoId: workspace.repoId,
          })
        : [];
    const pathById = new Map(
      files.map((f) => [f.id, normalizeArtifactPath(f.path)]),
    );

    // Remove stale files first (present in the old set, absent or changed in
    // the new one), unless a local build invalidated this type, in which case
    // we re-extract everything.
    const invalidated = prevApplied?.invalidatedByLocalBuild ?? false;
    const newPathToFileId = new Map<string, string>();
    for (const fileId of fileIds) {
      const p = pathById.get(fileId);
      if (p) newPathToFileId.set(p, fileId);
    }
    const stalePaths: string[] = [];
    for (const [oldPath, oldFile] of oldEntriesForType) {
      const stillPresent =
        newPathToFileId.get(oldPath) === oldFile.fileId &&
        set.stateTree[oldFile.fileId] === oldFile.changelist;
      if (!stillPresent) {
        stalePaths.push(oldPath);
      }
    }
    // A local build overwrote this type's files: clear the set's paths so the
    // pull below writes the downloaded files fresh rather than leaving the
    // local build's in place.
    if (invalidated) {
      for (const p of newPathToFileId.keys()) {
        if (!stalePaths.includes(p)) stalePaths.push(p);
      }
    }
    await removeArtifactPaths(workspace, stalePaths, onStep);

    // Pull the set's single version index.
    const handle = pullAsync({
      versionIndex: set.versionIndex,
      enableMmapIndexing: daemonConfig.longtail.enableMmapIndexing,
      enableMmapBlockStore: daemonConfig.longtail.enableMmapBlockStore,
      localRootPath: workspace.localPath,
      remoteBasePath: `/${orgId}/${workspace.repoId}`,
      cachePath: blockCachePath,
      ...storageOptions,
      logLevel: GetLogLevel(resolvedLogLevel),
    });
    if (!handle) {
      throw new Error(`Failed to create longtail handle for ${type} artifacts`);
    }
    const pollOptions: Parameters<typeof pollHandle>[1] = {
      onTokenRefresh: refreshStorageToken,
    };
    if (onStep) {
      pollOptions.onStep = (step) => onStep(`[${type}] ${step}`);
    }
    if (onProgress) {
      pollOptions.onProgress = (step, done, total) =>
        onProgress(`[${type}] ${step}`, done, total);
    }
    if (!onStep && !onProgress) {
      pollOptions.intervalMs = 250;
    }
    const { status } = await pollHandle(handle, pollOptions);
    freeHandle(handle);
    if (status.error !== 0) {
      throw new Error(
        `Artifact pull for ${type} failed: ${status.error} ${status.currentStep}`,
      );
    }

    // Record on-disk state for the set's files.
    const oldByFileId = new Map(
      oldEntriesForType.map(([, f]) => [f.fileId, f]),
    );
    let fileCount = 0;
    for (const fileId of fileIds) {
      const relPath = pathById.get(fileId);
      if (!relPath || !isSafeWorkspacePath(relPath)) continue;
      const fullPath = resolveInWorkspace(workspace.localPath, relPath);
      if (!existsSync(fullPath)) continue;
      const changelist = set.stateTree[fileId]!;

      const reusable =
        !invalidated &&
        oldByFileId.get(fileId)?.changelist === changelist &&
        existingArtifacts[relPath] !== undefined;
      if (reusable) {
        nextArtifactFiles[relPath] = {
          ...existingArtifacts[relPath]!,
          artifactType: type,
        };
      } else {
        const stat = await fs.stat(fullPath);
        nextArtifactFiles[relPath] = {
          fileId,
          changelist,
          md5: "",
          size: stat.size,
          mtime: stat.mtimeMs,
          artifactType: type,
        };
      }
      fileCount++;
    }

    nextApplied[type] = {
      changelistNumber: set.changelistNumber,
      sourceChangelistNumber,
      appliedAt: new Date().toISOString(),
    };
    applied.push({ type, changelistNumber: set.changelistNumber, fileCount });
  }

  await persistArtifactState(
    workspace,
    nextArtifactFiles,
    nextApplied,
    stateBackend,
  );

  return {
    artifactFiles: nextArtifactFiles,
    appliedArtifacts: nextApplied,
    applied,
    missingTypes,
  };
}

/**
 * After a local build: every applied artifact type with a file the build
 * overwrote or removed (its size or mtime no longer what the sync recorded)
 * is marked invalidated, so the next sync replaces the local build with the
 * downloaded set again (the "save time with prebuilt binaries, build when you
 * must" workflow). Returns the types it marked.
 */
export async function invalidateLocallyBuiltArtifacts(
  workspace: Workspace,
): Promise<string[]> {
  const stateBackend = (await DaemonConfig.Get()).stateBackend;
  const state = await getWorkspaceState(workspace.localPath, stateBackend);
  const changedByType = new Map<string, string[]>();
  for (const [relPath, file] of Object.entries(state.artifactFiles ?? {})) {
    if (!file.artifactType || !isSafeWorkspacePath(relPath)) continue;
    const fullPath = resolveInWorkspace(workspace.localPath, relPath);
    let changed: boolean;
    try {
      const stat = await fs.stat(fullPath);
      changed =
        stat.size !== file.size ||
        (file.mtime !== undefined &&
          Math.trunc(stat.mtimeMs) !== Math.trunc(file.mtime));
    } catch {
      changed = true;
    }
    if (changed) {
      const list = changedByType.get(file.artifactType) ?? [];
      list.push(relPath);
      changedByType.set(file.artifactType, list);
    }
  }
  for (const [type, paths] of changedByType) {
    await invalidateArtifactType(workspace, type, paths);
    Logger.info(
      `A local build replaced ${paths.length} downloaded ${type} file(s); the next sync puts the downloaded set back`,
    );
  }
  return [...changedByType.keys()];
}

/**
 * Mark an artifact type as invalidated by a local build so the next
 * applyArtifacts re-extracts it, and drop the overlapping tracked files.
 */
export async function invalidateArtifactType(
  workspace: Workspace,
  type: string,
  overlappingPaths: string[],
): Promise<void> {
  const daemonConfig = await DaemonConfig.Get();
  const stateBackend = daemonConfig.stateBackend;
  const state = await getWorkspaceState(workspace.localPath, stateBackend);

  const appliedArtifacts = { ...(state.teamSync?.appliedArtifacts ?? {}) };
  const info = appliedArtifacts[type];
  if (info) {
    appliedArtifacts[type] = { ...info, invalidatedByLocalBuild: true };
  }

  await updateWorkspaceState(
    workspace,
    {
      artifactFiles: { delete: overlappingPaths.map(normalizeArtifactPath) },
      ...(info && { meta: { appliedArtifacts } }),
    },
    stateBackend,
  );
}

async function removeArtifactPaths(
  workspace: Workspace,
  relPaths: string[],
  onStep?: (step: string) => void,
): Promise<void> {
  if (relPaths.length === 0) return;
  onStep?.("Removing stale binaries");
  for (const relPath of relPaths) {
    if (!isSafeWorkspacePath(relPath)) continue;
    const fullPath = resolveInWorkspace(workspace.localPath, relPath);
    if (existsSync(fullPath)) {
      await fs.rm(fullPath, { force: true });
    }
  }
}

async function persistArtifactState(
  workspace: Workspace,
  artifactFiles: Record<string, ArtifactStateFile>,
  appliedArtifacts: Record<string, AppliedArtifactInfo>,
  stateBackend: StateBackend,
): Promise<void> {
  await updateWorkspaceState(
    workspace,
    {
      artifactFiles: { replaceAll: artifactFiles },
      meta: {
        appliedArtifacts:
          Object.keys(appliedArtifacts).length > 0 ? appliedArtifacts : null,
      },
    },
    stateBackend,
  );
}
