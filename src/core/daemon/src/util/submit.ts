import {
  type Modification,
  CreateApiClientAuth,
  GetAuthConfigUser,
  type WorkspaceStateFile,
} from "@checkpointvcs/common";
import {
  submitAsync,
  pollHandle,
  freeHandle,
  GetLogLevel,
  type LongtailLogLevel,
  type SubmitAsyncOptions,
} from "@checkpointvcs/longtail-addon";
import {
  getWorkspaceState,
  updateWorkspaceState,
  type Workspace,
} from "./util.js";
import {
  toStorageOptions,
  resolveStorageEndpoints,
  STORAGE_PROTOCOL,
} from "./storage-options.js";
import { interruptedPullMessage } from "./interrupted-pull.js";
import { StageTimer } from "./stage-timer.js";
import path from "path";
import { promises as fs } from "fs";
import { DaemonConfig } from "../daemon-config.js";

// A modification plus what the local copy was based on: a changelist number,
// or null for a file that is new to the branch. Declared here rather than
// taken from the addon's types so this builds against an installed addon that
// predates the field; such an addon ignores it and the server skips the check.
// The same goes for mode (the file's permission bits, sent on Windows, which
// has no executable bit of its own; an older addon records 0644).
type SubmitModification = Modification & {
  baseChangelist?: number | null;
  mode?: number;
  /** The server may treat a missing base on this write as a conflict. */
  requireBase?: boolean;
};

export async function submit(
  workspace: Workspace,
  orgId: string,
  message: string,
  modifications: Modification[],
  workspaceId: string,
  keepCheckedOut: boolean = false,
  logLevel?: LongtailLogLevel,
  onStep?: (step: string) => void,
  onProgress?: (step: string, done: number, total: number) => void,
  artifactForChangelistNum?: number,
  /**
   * Branch this changelist lands on. Defaults to the workspace's domain root,
   * which is where work goes when no feature branch is overlaid.
   */
  targetBranchName?: string,
  /** For an artifact upload: the set it attaches to, and whether it replaces it. */
  artifact?: { type?: string; replace?: boolean },
): Promise<void> {
  // Until the native submit starts: the storage token, the workspace state,
  // and a stat of every file.
  const timer = new StageTimer();
  timer.stage("Preparing");
  const daemonConfig = await DaemonConfig.Get();
  const resolvedLogLevel =
    logLevel ?? (daemonConfig.longtail.logLevel as LongtailLogLevel);
  const stateBackend = daemonConfig.stateBackend;
  const user = await GetAuthConfigUser(workspace.daemonId);

  if (!user) {
    throw new Error("Could not get user");
  }

  if (!user.apiToken) {
    throw new Error("User not authenticated");
  }

  const client = await CreateApiClientAuth(workspace.daemonId);

  const rawStorageTokenResponse = await client.storage.getToken.query({
    clientProtocol: STORAGE_PROTOCOL,
    repoId: workspace.repoId,
    write: true,
  });

  if (!rawStorageTokenResponse || !rawStorageTokenResponse.expiration) {
    throw new Error("Could not get storage token");
  }

  // Prefer the LAN address when the daemon can reach it (falls back otherwise).
  const storageTokenResponse = await resolveStorageEndpoints(
    rawStorageTokenResponse,
  );

  const storageOptions = toStorageOptions(storageTokenResponse);

  const branchName = targetBranchName ?? workspace.domainBranchName;

  // Last line of defense against a caller handing us the same path twice. The
  // native submit sizes files by name, so a duplicate path used to come back
  // with size 0 and commit an empty file over real content; it also writes a
  // duplicate FileChange row server-side. Callers are expected to have
  // deduplicated already, so a hit here is a bug worth seeing in the log.
  const seenPaths = new Set<string>();
  const uniqueModifications = modifications.filter((mod) => {
    const normalized = mod.path.replace(/^[/\\]/, "").replace(/\\/g, "/");
    if (seenPaths.has(normalized)) {
      return false;
    }
    seenPaths.add(normalized);
    return true;
  });

  if (uniqueModifications.length !== modifications.length) {
    console.warn(
      `[submit] Dropped ${
        modifications.length - uniqueModifications.length
      } duplicate path(s) from the modification list`,
    );
  }

  // Tell the server what each file was based on, so it can refuse a submit
  // that would replace a change this workspace never pulled. The per-file
  // changelist in the workspace state is exactly that: the changelist the
  // local copy came from.
  //
  // A base is sent for every file the workspace tracks: a workspace with a
  // feature branch active syncs that branch's head, so its files can be
  // compared with the head they are submitted to. A domain root's changes
  // reach the branch by bringing the parent in (branch.updateFromParent).
  const isArtifactSubmit =
    artifactForChangelistNum != null && artifactForChangelistNum >= 0;
  const baseState = isArtifactSubmit
    ? null
    : await getWorkspaceState(workspace.localPath, stateBackend);
  if (baseState?.interruptedPull) {
    throw new Error(interruptedPullMessage(baseState.interruptedPull));
  }
  const windows = process.platform === "win32";
  const modificationsWithBase: SubmitModification[] = uniqueModifications.map(
    (mod) => {
      // A mode set with pending.setExecutable wins; otherwise the mode the
      // file has at its base, so an edit never strips +x.
      const withMode = (m: SubmitModification): SubmitModification => {
        if (!windows || m.delete || !baseState) return m;
        const normalized = m.path.replace(/\\/g, "/").replace(/^\//, "");
        const known =
          baseState.pendingModes?.[normalized] ??
          baseState.files[normalized]?.mode;
        return known !== undefined ? { ...m, mode: known } : m;
      };
      // This daemon sends a base for every file it tracks (null for one it
      // does not), so the server may hold every write to it.
      const m = withMode(baseFor(mod));
      return m.delete ? m : { ...m, requireBase: true };
    },
  );
  // What each file was based on: see the comment above.
  function baseFor(
    mod: (typeof uniqueModifications)[number],
  ): SubmitModification {
    if (!baseState) {
      return mod;
    }
    const normalized = mod.path.replace(/\\/g, "/").replace(/^\//, "");
    const entry = baseState.files[normalized];
    if (!entry) {
      // Nothing local to have been based on. An add asserts the path is new
      // to the branch; a delete of an untracked path asserts nothing.
      return mod.delete ? mod : { ...mod, baseChangelist: null };
    }
    // Always the changelist the local copy came from. A workspace with a
    // feature branch active syncs that branch's head (syncTargetBranch), so
    // its files match the head they are compared with; a file that does not
    // is a real conflict, not one to skip (DL-12).
    return { ...mod, baseChangelist: entry.changelist };
  }

  console.log(`[submit] Calling SubmitAsync:`);
  console.log(`[submit]   branchName: ${branchName}`);
  console.log(`[submit]   message: ${message}`);
  console.log(`[submit]   localPath: ${workspace.localPath}`);
  console.log(`[submit]   remoteRoot: /${orgId}/${workspace.repoId}`);
  console.log(`[submit]   storage: ${storageOptions.storageType}`);
  console.log(`[submit]   serverUrl: ${storageTokenResponse.serverUrl}`);
  console.log(`[submit]   workspaceId: ${workspaceId}`);
  console.log(`[submit]   modifications: ${uniqueModifications.length}`);

  // The repo's format settings come from the server, so every teammate's
  // changelists chunk and hash alike; servers before that leave them to
  // this daemon's config.
  const format = storageTokenResponse.longtail ?? daemonConfig.longtail;
  // Read by addons released after 3.1.0; an older addon drops them, and the
  // server refuses an artifact upload without a type (the upload checks).
  const artifactOptions: { artifactType?: string; artifactReplace?: boolean } =
    isArtifactSubmit
      ? {
          ...(artifact?.type && { artifactType: artifact.type }),
          ...(artifact?.replace && { artifactReplace: true }),
        }
      : {};
  const submitOptions: SubmitAsyncOptions = {
    ...artifactOptions,
    branchName,
    message,
    targetChunkSize: format.targetChunkSize,
    targetBlockSize: format.targetBlockSize,
    maxChunksPerBlock: format.maxChunksPerBlock,
    minBlockUsagePercent: format.minBlockUsagePercent,
    hashingAlgo: format.hashingAlgo,
    compressionAlgo: format.compressionAlgo,
    enableMmapIndexing: daemonConfig.longtail.enableMmapIndexing,
    enableMmapBlockStore: daemonConfig.longtail.enableMmapBlockStore,
    localRootPath: workspace.localPath,
    remoteBasePath: `/${orgId}/${workspace.repoId}`,
    backendUrl: storageTokenResponse.serverUrl,
    ...storageOptions,
    apiJwt: user.apiToken,
    keepCheckedOut,
    workspaceId,
    modifications: modificationsWithBase,
    logLevel: GetLogLevel(resolvedLogLevel),
  };

  if (artifactForChangelistNum != null && artifactForChangelistNum >= 0) {
    submitOptions.artifactForChangelistNum = artifactForChangelistNum;
  }

  // What each file looked like before the submit read it. This, not a stat
  // taken when the submit returns, is what gets recorded as "the submitted
  // version": a file edited while a long submit was running would otherwise
  // have its newer, unsubmitted content recorded as the baseline, and that
  // edit would never show as pending.
  const statBeforeSubmit = new Map<
    string,
    { size: number; mtimeMs: number; mode: number }
  >();
  for (const mod of uniqueModifications) {
    if (mod.delete) continue;
    try {
      const stat = await fs.stat(path.join(workspace.localPath, mod.path));
      statBeforeSubmit.set(mod.path, {
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        mode: stat.mode & 0o777,
      });
    } catch {
      // The addon reports a missing file itself.
    }
  }

  const handle = submitAsync(submitOptions);
  if (!handle) {
    throw new Error("Failed to create longtail handle");
  }

  // Per-stage wall-clock breakdown of the native submit (indexing, getting
  // existing content, writing blocks, flushing, uploading). We always observe
  // step transitions via onStep (it is cheap, one timestamp per transition) so
  // the breakdown is captured even with --no-progress; pollHandle invokes
  // onStep on every step change regardless of progress reporting. Granularity is
  // the poll interval, which we keep coarse (250ms) when no consumer asked for
  // progress, so this adds no meaningful overhead.
  //
  // The daemon's own work before and after the native submit is timed too
  // ("Preparing", "Getting file ids", "Updating workspace state"), so the
  // breakdown covers the whole submit: a slow step after the upload once cost
  // minutes without showing up in any stage.
  timer.count("modifications", uniqueModifications.length);

  // Whether a consumer (e.g. the CLI without --no-progress) wants progress
  // callbacks. We still wire onStep internally for timing either way.
  const wantProgress = !!(onStep || onProgress);

  const pollOptions: Parameters<typeof pollHandle>[1] = {
    onTokenRefresh: async () => {
      console.log("[submit] Token refresh requested by native addon");
      const newToken = await client.storage.getToken.query({
        clientProtocol: STORAGE_PROTOCOL,
        repoId: workspace.repoId,
        write: true,
      });
      console.log("[submit] Token refreshed successfully");
      return {
        jwt: newToken.token,
        jwtExpirationMs: (newToken.expiration ?? 0) * 1000,
        ...(newToken.r2 && {
          s3AccessKeyId: newToken.r2.accessKeyId,
          s3SecretAccessKey: newToken.r2.secretAccessKey,
          s3SessionToken: newToken.r2.sessionToken,
        }),
      };
    },
    onStep: (step) => {
      timer.stage(step);
      if (onStep) {
        console.log(`[submit] Step: ${step}`);
        onStep(step);
      }
    },
  };
  if (onProgress) {
    pollOptions.onProgress = (step, done, total) =>
      onProgress(step, done, total);
  }
  if (!wantProgress) {
    pollOptions.intervalMs = 250;
  }

  const { status, result } = await pollHandle(handle, pollOptions);

  if (status.error !== 0) {
    console.log(
      `Completed with exit code: ${status.error} and last step ${status.currentStep}`,
    );
  }

  freeHandle(handle);

  if (status.error === 0 && result) {
    timer.stage("Getting file ids");
    onStep?.("Updating workspace state");
    const workspaceState = await getWorkspaceState(
      workspace.localPath,
      stateBackend,
    );
    const upsert: Record<string, WorkspaceStateFile> = {};
    const removed: string[] = [];
    let advanceTo: number | undefined;

    // The workspace's changelist number says "this workspace has everything up
    // to here", and the next pull only fetches what came after it. So it may
    // move to the new changelist only if that changelist sits directly on top
    // of what the workspace already had. If other people's changelists landed
    // in between, the workspace does not have them, and claiming otherwise
    // would make every later pull skip them for good. The files just submitted
    // are recorded at the new changelist individually, below, either way.
    try {
      const created = await client.changelist.getChangelist.query({
        repoId: workspace.repoId,
        changelistNumber: result.changelistNumber,
      });
      if (
        created &&
        created.parentNumber === workspaceState.changelistNumber &&
        !isArtifactSubmit
      ) {
        advanceTo = result.changelistNumber;
      }
    } catch {
      // Could not check. Staying where it is only means the next pull looks at
      // a few changelists it did not need to.
    }

    const fileIds = await client.file.getFileIds.mutate({
      repoId: workspace.repoId,
      paths: uniqueModifications.map((mod) => mod.path),
    });
    timer.stage("Updating workspace state");

    let processed = 0;
    const total = uniqueModifications.length;
    onProgress?.("Updating workspace state", 0, total);

    const idByPath = new Map(fileIds.map((f) => [f.path, f.id]));
    // The mode each path was submitted with. A lookup per file must not scan
    // the whole list: on a 194k-file submit that scan was O(n^2) and took
    // about five minutes of one core after the upload had finished.
    const sentModeByPath = new Map(
      modificationsWithBase.map((m) => [m.path, m.mode]),
    );
    for (const modification of uniqueModifications) {
      // Normalize the path (use forward slashes, no leading slash)
      const normalizedPath = modification.path
        .replace(/\\/g, "/")
        .replace(/^\//, "");
      const fileId =
        idByPath.get(normalizedPath) ?? idByPath.get(modification.path);

      if (!fileId) {
        processed++;
        onProgress?.("Updating workspace state", processed, total);
        continue;
      }

      if (modification.delete) {
        // Remove the file entry using the path key
        removed.push(normalizedPath);
      } else {
        // Add/update the file entry: hash deferred until change detection
        const fullPath = path.join(workspace.localPath, modification.path);
        const stat =
          statBeforeSubmit.get(modification.path) ?? (await fs.stat(fullPath));

        // The mode the submit recorded: the file's own on Linux and macOS,
        // the one sent (or 0644 for a new file) on Windows.
        const mode = windows
          ? (sentModeByPath.get(modification.path) ?? 0o644)
          : (statBeforeSubmit.get(modification.path)?.mode ??
            (stat as { mode?: number }).mode! & 0o777);
        const stateFile: WorkspaceStateFile = {
          fileId: fileId,
          changelist: result.changelistNumber,
          md5: "",
          size: stat.size,
          mtime: stat.mtimeMs,
          mode,
          // Which head this matches (absent means the domain root).
          ...(branchName !== workspace.domainBranchName && {
            branch: branchName,
          }),
        };

        upsert[normalizedPath] = stateFile;
      }

      processed++;
      onProgress?.("Updating workspace state", processed, total);
    }

    // Modes set from Windows are submitted now (or the file is gone).
    const pendingModes = baseState?.pendingModes;
    const modesLeft = pendingModes ? { ...pendingModes } : undefined;
    if (modesLeft) {
      for (const p of [...removed, ...Object.keys(upsert)]) delete modesLeft[p];
    }
    const modesChanged =
      modesLeft !== undefined &&
      Object.keys(modesLeft).length !== Object.keys(pendingModes!).length;

    await updateWorkspaceState(
      workspace,
      {
        files: { delete: removed, upsert },
        ...((advanceTo !== undefined || modesChanged) && {
          meta: {
            ...(advanceTo !== undefined && { changelistNumber: advanceTo }),
            ...(modesChanged && { pendingModes: modesLeft }),
          },
        }),
      },
      stateBackend,
    );
  }

  // The breakdown as one parseable line, so tooling (e.g. the benchmark
  // harness) can attribute where a large submit spends its time. Values are
  // milliseconds.
  timer.log("submit-timing");

  if (status.error !== 0) {
    throw new Error(
      `Error submitting changes: ${status.error} ${status.currentStep}`,
    );
  }

  console.log(`[submit] Submit completed successfully.`);
}
