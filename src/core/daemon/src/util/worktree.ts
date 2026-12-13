import { execFile } from "child_process";
import { constants, promises as fs } from "fs";
import os from "os";
import path from "path";
import { promisify } from "util";
import {
  CreateApiClientAuth,
  hashFileMD5,
  type TeamSyncConfig,
  type WorkspaceStateFile,
} from "@checkpointvcs/common";

import { DaemonConfig } from "../daemon-config.js";
import type { DaemonManager } from "../daemon-manager.js";
import {
  HIDDEN_FILE,
  IGNORE_FILE,
  isWorkspaceRoot,
  ownerOf,
} from "../file-status.js";
import { Logger } from "../logging.js";
import { FileStatus, type Workspace } from "../types/index.js";
import { compareWithBaseline } from "./baseline.js";
import type { PullMergeResult } from "./pull.js";
import { BACKUP_DIR } from "./pull-local-changes.js";
import { getSyncTargetHead } from "./missing-branch.js";
import { compileFilter } from "./team-sync/filter.js";
import {
  mountPathsOf,
  pullFiltered,
  resolveSyncFilter,
  runSyncPipeline,
} from "./team-sync/sync-pipeline.js";
import {
  getWorkspaceConfig,
  getWorkspaceState,
  resolveBranchChain,
  saveWorkspaceConfig,
  syncTargetBranch,
  updateWorkspaceState,
  type WorkspaceTeamSyncSettings,
} from "./util.js";
import { createAndRegisterWorkspace } from "./workspace-create.js";
import {
  isSafeWorkspacePath,
  pathsOverlap,
  resolveInWorkspace,
} from "./workspace-path.js";

// Worktrees: a second workspace on the same repo whose files are cloned from
// an existing one rather than pulled. On a filesystem with copy-on-write
// clones (ReFS, APFS, btrfs, XFS) the two share their blocks on disk until a
// file is written; elsewhere the clone is an ordinary copy. Either way the
// worktree is a full workspace of its own, with its own state, claims, and
// pending changes, so nothing done in one shows in the other.
//
// Only files that provably match the server's tree are cloned. Everything
// else (edited, missing, locked, or newer than the tree in the source) is
// left to the pull that finishes the worktree.

const execFileAsync = promisify(execFile);

/** Files copied at once. */
const CLONE_CONCURRENCY = 16;

/** How long changing a worktree waits for an operation in it to finish. */
const BUSY_WAIT_MS = 5000;

/** How long deleting a folder waits for programs to let go of its files. */
const DELETE_WAIT_MS = 3000;

/** The first Windows build whose CopyFile clones blocks on ReFS (24H2). */
const WINDOWS_CLONING_BUILD = 26100;

interface TreeEntry {
  path: string;
  cl: number;
  fileId: string;
}

export interface CreateWorktreeInput {
  /** The folder to create; it must not exist, or be empty. */
  path: string;
  name: string;
  /** An existing branch to put the worktree on. Defaults to the source's. */
  branch?: string;
  /** A feature branch to create where the source is, and put it on. */
  newBranch?: string;
  /** Gitignore-style rules for the only files the worktree gets. */
  include?: string[];
  /** Gitignore-style rules for files it leaves out. */
  exclude?: string[];
}

export interface CreateWorktreeResult {
  workspaceId: string;
  localPath: string;
  branchName: string;
  changelistNumber: number;
  clonedFiles: number;
  clonedBytes: number;
  /** Files the pull brought in because they could not be cloned. */
  pulledFiles: number;
  /** Whether cloned files share disk space with the source until written. */
  sharesStorage: boolean;
}

interface Progress {
  onStep?: (step: string) => void;
  onProgress?: (step: string, done: number, total: number) => void;
}

/** The worktree's sync settings, from its source's and the requested rules. */
export function worktreeSettings(
  source: WorkspaceTeamSyncSettings | undefined,
  repoConfig: TeamSyncConfig | null,
  include: string[],
  exclude: string[],
): WorkspaceTeamSyncSettings {
  // Linked repos have one holder each, and schedules and after-sync builds
  // are for the workspace a person works in, so none of those carry over.
  const settings: WorkspaceTeamSyncSettings = { ...source };
  delete settings.linkedWorkspaces;
  delete settings.scheduledSync;
  delete settings.lastScheduledSyncResult;
  delete settings.afterSync;

  if (include.length > 0) {
    // Categories add to what a filter includes, so every one is turned off
    // for the given rules to be all there is. The root ignore files always
    // come along: without them build output would show as untracked files.
    settings.categoryOverrides = Object.fromEntries(
      (repoConfig?.syncCategories ?? []).map((c) => [c.id, false]),
    );
    settings.customIncludeRules = [
      ...include,
      `/${IGNORE_FILE}`,
      `/${HIDDEN_FILE}`,
    ];
    settings.customExcludeRules = exclude;
  } else if (exclude.length > 0) {
    settings.customExcludeRules = [
      ...(settings.customExcludeRules ?? []),
      ...exclude,
    ];
    // Exclude rules only apply to a filter that includes something.
    if (compileFilter(repoConfig, settings).isNoOp) {
      settings.customIncludeRules = ["*"];
    }
  }
  return settings;
}

/** Whether `folder` is free to become a worktree: absent, or empty. */
async function folderState(folder: string): Promise<"absent" | "empty"> {
  try {
    const entries = await fs.readdir(folder);
    if (entries.length === 0) return "empty";
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return "absent";
    if (code === "ENOTDIR") throw new Error(`${folder} is a file`);
    throw err;
  }
  throw new Error(`${folder} already exists and is not empty`);
}

/**
 * Whether copying a file from `sourceRoot` to `destRoot` clones its blocks.
 * Any doubt answers false, which only affects the free-space check and what
 * the user is told; the copies are made the same way regardless.
 */
export async function sharesStorage(
  sourceRoot: string,
  destRoot: string,
  probeFile: string | undefined,
): Promise<boolean> {
  try {
    const [from, to] = await Promise.all([
      fs.stat(sourceRoot),
      fs.stat(destRoot),
    ]);
    if (from.dev !== to.dev) return false;

    if (process.platform === "win32") {
      const build = Number(os.release().split(".")[2]);
      if (!(build >= WINDOWS_CLONING_BUILD)) return false;
      const { stdout } = await execFileAsync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "(Get-Volume -FilePath $env:CHECKPOINT_VOLUME_PATH).FileSystemType",
        ],
        {
          env: {
            ...process.env,
            CHECKPOINT_VOLUME_PATH: path.resolve(destRoot),
          },
          windowsHide: true,
          timeout: 15_000,
        },
      );
      return stdout.trim() === "ReFS";
    }

    if (!probeFile) return false;
    const probe = path.join(destRoot, ".checkpoint", "clone-probe");
    try {
      await fs.copyFile(
        path.join(sourceRoot, probeFile),
        probe,
        constants.COPYFILE_FICLONE_FORCE,
      );
      return true;
    } finally {
      await fs.rm(probe, { force: true });
    }
  } catch {
    return false;
  }
}

/**
 * Clones one tracked file, or returns null when the source's copy is not
 * provably the version `baseline` names (or cannot be read), leaving nothing
 * of its own at `dest`. A file already at `dest` is never touched.
 */
async function cloneFile(
  source: string,
  dest: string,
  baseline: WorkspaceStateFile,
): Promise<{ size: number; mtimeMs: number } | null> {
  let created = false;
  try {
    // lstat: a link's target is not this workspace's to vouch for.
    const before = await fs.lstat(source);
    if (!before.isFile()) return null;
    const verdict = compareWithBaseline(before, baseline, {
      whenUnknowable: "changed",
    });
    if (verdict === "changed") return null;

    await fs.copyFile(
      source,
      dest,
      constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL,
    );
    created = true;

    // The source may be written while it is copied, so what is checked is
    // the copy, or that the source is still the file that was examined.
    if (verdict === "compare-hash") {
      if ((await hashFileMD5(dest)) !== baseline.md5) {
        await fs.rm(dest, { force: true });
        return null;
      }
    } else {
      const after = await fs.lstat(source);
      if (after.size !== before.size || after.mtimeMs !== before.mtimeMs) {
        await fs.rm(dest, { force: true });
        return null;
      }
    }

    if (process.platform !== "win32" && baseline.mode !== undefined) {
      await fs.chmod(dest, baseline.mode);
    }
    // The source's mtime, so build tools see the same ages in both trees.
    let stat = await fs.stat(dest);
    if (stat.mtimeMs !== before.mtimeMs) {
      await fs.utimes(dest, before.atime, before.mtime);
      stat = await fs.stat(dest);
    }
    return { size: stat.size, mtimeMs: stat.mtimeMs };
  } catch (err) {
    if (created) await fs.rm(dest, { force: true }).catch(() => undefined);
    if ((err as NodeJS.ErrnoException).code === "ENOSPC") throw err;
    return null;
  }
}

/**
 * Clones `entries` into `destRoot`; returns the state rows for the clones.
 * When it fails it deletes the ones it made.
 */
async function cloneFiles(
  sourceRoot: string,
  destRoot: string,
  entries: TreeEntry[],
  baselines: Record<string, WorkspaceStateFile>,
  activeBranches: readonly string[],
  progress: Progress,
): Promise<{ files: Record<string, WorkspaceStateFile>; bytes: number }> {
  const files: Record<string, WorkspaceStateFile> = {};
  let bytes = 0;
  let done = 0;
  let next = 0;

  const folders = new Set(entries.map((e) => path.posix.dirname(e.path)));
  for (const folder of folders) {
    try {
      await fs.mkdir(path.join(destRoot, folder), { recursive: true });
    } catch (err) {
      // A file where the folder goes: its clones fail too, and the pull
      // decides what becomes of it.
      if ((err as NodeJS.ErrnoException).code === "ENOSPC") throw err;
    }
  }

  const worker = async (): Promise<void> => {
    while (next < entries.length) {
      const entry = entries[next++]!;
      const baseline = baselines[entry.path]!;
      const stat = await cloneFile(
        resolveInWorkspace(sourceRoot, entry.path),
        resolveInWorkspace(destRoot, entry.path),
        baseline,
      );
      if (stat) {
        const { branch, ...rest } = baseline;
        files[entry.path] = {
          ...rest,
          fileId: entry.fileId,
          changelist: entry.cl,
          size: stat.size,
          mtime: stat.mtimeMs,
          ...(branch && activeBranches.includes(branch) && { branch }),
        };
        bytes += stat.size;
      }
      progress.onProgress?.("Cloning files", ++done, entries.length);
    }
  };
  // Every worker settles before a failure is reported, so nothing is still
  // writing into the folder when it is cleaned up.
  const results = await Promise.allSettled(
    Array.from({ length: CLONE_CONCURRENCY }, worker),
  );
  const failed = results.find((r) => r.status === "rejected");
  if (failed) {
    for (const made of Object.keys(files)) {
      await fs
        .rm(resolveInWorkspace(destRoot, made), { force: true })
        .catch(() => undefined);
    }
    throw (failed as PromiseRejectedResult).reason;
  }
  return { files, bytes };
}

/** Throws when plain copies of `entries` are needed and would not fit. */
async function checkRoom(
  folder: string,
  entries: TreeEntry[],
  baselines: Record<string, WorkspaceStateFile>,
  sharing: Promise<boolean>,
): Promise<void> {
  const needed = entries.reduce((sum, e) => sum + baselines[e.path]!.size, 0);
  const volume = await fs.statfs(folder);
  const free = volume.bavail * volume.bsize;
  if (needed > free && !(await sharing)) {
    throw new Error(
      `Not enough disk space: this drive cannot share files between workspaces, so the worktree needs ${gigabytes(needed)} and ${gigabytes(free)} is free. Use include rules to take fewer files, or a drive with copy-on-write clones (a Dev Drive on Windows).`,
    );
  }
}

/**
 * Folders with a worktree being created in them. Two callers asking for the
 * same or nested folders at once would both find it free, and the one that
 * failed would then delete the other's files.
 */
const creatingIn = new Set<string>();

/** Throws when `folder` cannot hold a worktree of any known workspace. */
export async function checkWorktreePath(
  manager: DaemonManager,
  folder: string,
): Promise<void> {
  if (!path.isAbsolute(folder)) {
    throw new Error("Choose a full folder path for the worktree.");
  }
  const known = [
    ...[...manager.workspaces.values()].flat(),
    ...DaemonConfig.Ensure().vars.workspaces,
  ];
  const clash = known.find((w) => pathsOverlap(folder, w.localPath));
  if (clash) {
    throw new Error(
      `That folder overlaps workspace ${clash.name} (${clash.localPath}). Choose a folder outside every workspace.`,
    );
  }
  await folderState(folder);
}

/**
 * Creates a worktree of `source`. Nothing is left behind when it fails: the
 * folder, the server's workspace record, and a branch made for it all go.
 */
export async function createWorktree(
  manager: DaemonManager,
  source: Workspace,
  input: CreateWorktreeInput,
  progress: Progress = {},
): Promise<CreateWorktreeResult> {
  if ([...creatingIn].some((folder) => pathsOverlap(folder, input.path))) {
    throw new Error(`A worktree is already being created in ${input.path}`);
  }
  creatingIn.add(input.path);
  try {
    return await createWorktreeIn(manager, source, input, progress);
  } finally {
    creatingIn.delete(input.path);
  }
}

async function createWorktreeIn(
  manager: DaemonManager,
  source: Workspace,
  input: CreateWorktreeInput,
  progress: Progress,
): Promise<CreateWorktreeResult> {
  if (input.branch && input.newBranch) {
    throw new Error("Name an existing branch or a new one, not both.");
  }
  await checkWorktreePath(manager, input.path);
  const backend = (await DaemonConfig.Get()).stateBackend;
  const client = await CreateApiClientAuth(source.daemonId);

  progress.onStep?.("Reading the source workspace");
  const sourceState = await getWorkspaceState(source.localPath, backend);
  const baseNumber = sourceState.changelistNumber;
  if (!baseNumber) {
    throw new Error(
      "This workspace has not synced a changelist yet, so there is nothing to make a worktree from. Pull first.",
    );
  }
  // A copy: the source's own state changes as it is used meanwhile.
  const baselines = { ...sourceState.files };

  const treeAt = async (number: number): Promise<TreeEntry[]> =>
    (
      await client.changelist.diffChangelists.query({
        repoId: source.repoId,
        fromNumber: 0,
        toNumber: number,
      })
    ).added;

  const repo = await client.repo.getRepo.query({ id: source.repoId });
  if (!repo) throw new Error("Could not find this workspace's repo");
  const repoConfig: TeamSyncConfig | null = (
    await client.teamSync.getConfig.query({
      repoId: source.repoId,
      changelistNumber: baseNumber,
    })
  ).config;
  const settings = worktreeSettings(
    (await getWorkspaceConfig(source.localPath))?.teamSync,
    repoConfig,
    input.include ?? [],
    input.exclude ?? [],
  );
  const filter = compileFilter(repoConfig, settings);
  const mountPaths = mountPathsOf(repoConfig);
  const wanted = (await treeAt(baseNumber)).filter(
    (e) =>
      isSafeWorkspacePath(e.path) &&
      ownerOf(mountPaths, e.path) === null &&
      filter.matches(e.path),
  );
  if (
    (input.include?.length ?? 0) > 0 &&
    !wanted.some((e) => ![IGNORE_FILE, HIDDEN_FILE].includes(e.path))
  ) {
    throw new Error(
      `No files match the include rules: ${input.include!.join(", ")}`,
    );
  }
  // The source's copy is of use only where it is at the tree's version. A
  // file the source submitted after its last sync is ahead of it.
  const clonable = wanted.filter((e) => baselines[e.path]?.changelist === e.cl);

  // ── Branch ──────────────────────────────────────────────────────────
  let domainBranchName = source.domainBranchName;
  let activeBranches = [...(source.activeBranches ?? [])];
  // Staying on the source's branch means staying where the source is, as
  // another checkout of the same tree; another branch means its head.
  let targetNumber: number | null = baseNumber;
  if (input.branch && input.branch !== syncTargetBranch(source)) {
    const branch = await client.branch.getBranch.query({
      repoId: source.repoId,
      name: input.branch,
    });
    if (!branch) throw new Error(`Branch "${input.branch}" not found`);
    if (branch.archivedAt) {
      throw new Error(`Branch "${input.branch}" is archived`);
    }
    domainBranchName = branch.isClaimDomainRoot
      ? branch.name
      : (branch.domainBranchName ?? source.domainBranchName);
    activeBranches = await resolveBranchChain(
      client,
      source.repoId,
      branch.name,
    );
    targetNumber = null;
  }

  const existedEmpty = (await folderState(input.path)) === "empty";
  const undo: (() => Promise<unknown>)[] = [];
  try {
    if (input.newBranch) {
      const name = input.newBranch;
      await client.branch.createBranch.mutate({
        repoId: source.repoId,
        name,
        headNumber: baseNumber,
        type: "FEATURE",
        parentBranchName: syncTargetBranch(source),
      });
      undo.push(() =>
        client.branch.deleteBranch.mutate({
          repoId: source.repoId,
          branchName: name,
        }),
      );
      activeBranches.push(name);
    }

    // ── Workspace ─────────────────────────────────────────────────────
    progress.onStep?.("Creating the workspace");
    await fs.mkdir(input.path, { recursive: true });
    undo.push(async () => {
      if (!existedEmpty) {
        await removeFolder(input.path);
        return;
      }
      for (const name of await fs.readdir(input.path)) {
        await removeFolder(path.join(input.path, name));
      }
    });
    const workspace = await createAndRegisterWorkspace(manager, {
      daemonId: source.daemonId,
      name: input.name,
      repoId: source.repoId,
      path: input.path,
      defaultBranchName: domainBranchName,
      activeBranches,
      teamSync: settings,
      worktree: {
        sourceWorkspaceId: source.id,
        sourcePath: source.localPath,
        createdAt: new Date().toISOString(),
      },
      reloadConfig: manager.ephemeral,
    });
    undo.push(async () => {
      await unregister(manager, workspace);
      await client.workspace.delete.mutate({ workspaceId: workspace.id });
    });
    await client.workspace.setBranchState.mutate({
      workspaceId: workspace.id,
      domainBranchName,
      activeBranches,
    });

    manager.beginVcsOperation(workspace.id);
    try {
      // ── Clone ───────────────────────────────────────────────────────
      // Asking Windows takes a second or two, so the cloning only waits for
      // the answer when plain copies would not fit.
      const sharing = sharesStorage(
        source.localPath,
        input.path,
        clonable.find((e) => baselines[e.path]!.size > 0)?.path,
      );
      await checkRoom(input.path, clonable, baselines, sharing);
      progress.onStep?.("Cloning files");
      const cloned = await manager.withoutWatching(workspace, () =>
        cloneFiles(
          source.localPath,
          input.path,
          clonable,
          baselines,
          activeBranches,
          progress,
        ),
      );
      await updateWorkspaceState(
        workspace,
        {
          files: { replaceAll: cloned.files },
          meta: {
            changelistNumber: baseNumber,
            ...(!filter.isNoOp && { syncFilterHash: filter.hash }),
          },
        },
        backend,
      );

      // ── Pull the rest ───────────────────────────────────────────────
      const result = await runSyncPipeline(
        {
          id: workspace.id,
          repoId: workspace.repoId,
          domainBranchName,
          activeBranches,
          workspaceName: workspace.name,
          localPath: workspace.localPath,
          daemonId: workspace.daemonId,
        },
        repo.orgId,
        {
          changelistId: targetNumber,
          filePaths: null,
          reportProgress: true,
          onStep: progress.onStep,
          onProgress: progress.onProgress,
          resolveMissing: async (number, tracked) => {
            const target = await resolveSyncFilter(workspace, number);
            if (!target.repoConfigResolved) {
              throw new Error("Could not read the repo's sync configuration");
            }
            return (await treeAt(number)).filter(
              (e) =>
                !tracked.has(e.path) &&
                ownerOf(target.mountPaths, e.path) === null &&
                target.filter.matches(e.path),
            );
          },
        },
      );
      await manager.reloadWorkspaceState(workspace);
      manager.clearSyncStatus(workspace.id);

      const summary: CreateWorktreeResult = {
        workspaceId: workspace.id,
        localPath: workspace.localPath,
        branchName: syncTargetBranch({ domainBranchName, activeBranches }),
        changelistNumber: result.syncedChangelistNumber,
        clonedFiles: Object.keys(cloned.files).length,
        clonedBytes: cloned.bytes,
        pulledFiles: result.mergeResult.pulledPaths?.length ?? 0,
        sharesStorage: await sharing,
      };
      Logger.info(`Worktree created: ${JSON.stringify(summary)}`);
      return summary;
    } finally {
      await manager.endVcsOperation(workspace.id);
    }
  } catch (err) {
    for (const step of undo.reverse()) {
      await step().catch((e) =>
        Logger.warn(`Could not undo part of a failed worktree: ${e}`),
      );
    }
    throw err;
  }
}

function gigabytes(bytes: number): string {
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}

async function removeFolder(folder: string): Promise<void> {
  // Retries cover a watcher or virus scanner letting go of a file late. Not
  // fs.rm's own: it retries in every folder above a file that stays open, so
  // one such file holds it up for minutes.
  const deadline = Date.now() + DELETE_WAIT_MS;
  for (;;) {
    try {
      await fs.rm(folder, { recursive: true, force: true });
      return;
    } catch (err) {
      if (Date.now() >= deadline) throw err;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
}

async function unregister(
  manager: DaemonManager,
  workspace: Workspace,
): Promise<void> {
  manager.unlinkWorkspace(workspace.id, workspace.daemonId);
  if (manager.ephemeral) await DaemonConfig.Load();
  const config = DaemonConfig.Ensure().vars;
  config.workspaces = config.workspaces.filter((w) => w.id !== workspace.id);
  await DaemonConfig.Save();
}

/**
 * Waits for the operation running in a worktree to end. A workspace stays
 * busy for a moment after a pull or submit reports that it is done, and the
 * next command often follows at once. `claim` runs in the same tick as the
 * check that found it idle, so of two callers waiting only one gets in.
 */
async function waitUntilIdle(
  manager: DaemonManager,
  workspace: Workspace,
  claim?: () => void,
): Promise<void> {
  const { isBusy } = manager.linkedSyncDeps();
  const deadline = Date.now() + BUSY_WAIT_MS;
  while (isBusy(workspace.id)) {
    if (Date.now() >= deadline) {
      throw new Error("This worktree is busy. Try again when it has finished.");
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  claim?.();
}

export interface IncludeInWorktreeResult {
  /** Files cloned from the source workspace. */
  clonedFiles: number;
  clonedBytes: number;
  /** Files the pull brought in because they could not be cloned. */
  pulledFiles: number;
  sharesStorage: boolean;
  /** Files the rules match that the worktree's other rules still leave out. */
  stillLeftOut: number;
  /** Local files that were in the way, with where each one was moved. */
  setAside: PullMergeResult["localChangesSetAside"];
}

/**
 * Adds include rules to a sparse worktree and brings in the files they match,
 * at the changelist it is synced to. An exclude rule spelled the same as one
 * of them is dropped. If it fails once the rules are saved, they stay, and
 * the next pull or another call brings in what is missing.
 */
export async function includeInWorktree(
  manager: DaemonManager,
  workspace: Workspace,
  rules: string[],
  progress: Progress = {},
): Promise<IncludeInWorktreeResult> {
  await waitUntilIdle(manager, workspace, () =>
    manager.beginVcsOperation(workspace.id),
  );
  try {
    const result = await includeRules(manager, workspace, rules, progress);
    await manager.reloadWorkspaceState(workspace);
    Logger.info(
      `Worktree ${workspace.localPath} now includes ${rules.join(", ")}: ${result.clonedFiles} cloned, ${result.pulledFiles} pulled`,
    );
    return result;
  } finally {
    await manager.endVcsOperation(workspace.id);
  }
}

async function includeRules(
  manager: DaemonManager,
  workspace: Workspace,
  rules: string[],
  progress: Progress,
): Promise<IncludeInWorktreeResult> {
  const config = await getWorkspaceConfig(workspace.localPath);
  if (config?.id !== workspace.id || !config.worktree) {
    throw new Error(`${workspace.localPath} is not a worktree.`);
  }
  const backend = (await DaemonConfig.Get()).stateBackend;
  const state = await getWorkspaceState(workspace.localPath, backend);
  const number = state.changelistNumber;
  const client = await CreateApiClientAuth(workspace.daemonId);

  progress.onStep?.("Finding the files to add");
  const before = await resolveSyncFilter(workspace, number);
  if (!before.repoConfigResolved) {
    throw new Error("Could not read the repo's sync configuration");
  }
  // Include rules on an unfiltered worktree would narrow it.
  if (before.filter.isNoOp) {
    throw new Error("This worktree already includes every file.");
  }

  // The worktree may be synced behind changelists of its own, so a file it
  // deleted can still be in the tree at `number`. Whatever the branch no
  // longer has stays out.
  const head = await getSyncTargetHead(client, config);
  const [tree, ahead, repo] = await Promise.all([
    client.changelist.diffChangelists.query({
      repoId: workspace.repoId,
      fromNumber: 0,
      toNumber: number,
    }),
    client.changelist.diffChangelists.query({
      repoId: workspace.repoId,
      fromNumber: number,
      toNumber: head.headNumber,
    }),
    client.repo.getRepo.query({ id: workspace.repoId }),
  ]);
  if (!repo) throw new Error("Could not find this workspace's repo");
  const gone = new Set<string>(ahead.removed);
  const available = (tree.added as TreeEntry[]).filter(
    (e) =>
      !gone.has(e.path) &&
      isSafeWorkspacePath(e.path) &&
      ownerOf(before.mountPaths, e.path) === null,
  );
  const requested = compileFilter(null, { customIncludeRules: rules });
  const matched = available.filter((e) => requested.matches(e.path));
  if (matched.length === 0) {
    throw new Error(`No files match the include rules: ${rules.join(", ")}`);
  }

  const settings = config.teamSync ?? {};
  const include = settings.customIncludeRules ?? [];
  const exclude = settings.customExcludeRules ?? [];
  const previous = config.teamSync;
  config.teamSync = {
    ...settings,
    customIncludeRules: [...new Set([...include, ...rules])],
    customExcludeRules: exclude.filter((rule) => !rules.includes(rule)),
  };
  await saveWorkspaceConfig(config);
  const { filter, repoConfigResolved } = await resolveSyncFilter(
    workspace,
    number,
  );
  const stillLeftOut = matched.filter((e) => !filter.matches(e.path)).length;
  if (!repoConfigResolved || stillLeftOut === matched.length) {
    config.teamSync = previous;
    await saveWorkspaceConfig(config);
    throw new Error(
      repoConfigResolved
        ? `This worktree's exclude rules leave out every file that matches: ${exclude.join(", ")}. Include one of those rules, exactly as written here, to lift it.`
        : "Could not read the repo's sync configuration",
    );
  }

  const missing = available.filter(
    (e) => !(e.path in state.files) && filter.matches(e.path),
  );

  // ── Clone ─────────────────────────────────────────────────────────────
  // The source may have been removed, or moved to another repo, since.
  const source = await manager.workspaceWithId(
    config.worktree.sourceWorkspaceId,
  );
  let cloned: Awaited<ReturnType<typeof cloneFiles>> = { files: {}, bytes: 0 };
  let sharing = Promise.resolve(false);
  if (source && source.repoId === workspace.repoId && missing.length > 0) {
    const baselines = {
      ...(await getWorkspaceState(source.localPath, backend)).files,
    };
    const clonable = missing.filter(
      (e) => baselines[e.path]?.changelist === e.cl,
    );
    if (clonable.length > 0) {
      sharing = sharesStorage(
        source.localPath,
        workspace.localPath,
        clonable.find((e) => baselines[e.path]!.size > 0)?.path,
      );
      await checkRoom(workspace.localPath, clonable, baselines, sharing);
      progress.onStep?.("Cloning files");
      cloned = await manager.withoutWatching(workspace, () =>
        cloneFiles(
          source.localPath,
          workspace.localPath,
          clonable,
          baselines,
          config.activeBranches ?? [],
          progress,
        ),
      );
      await updateWorkspaceState(
        workspace,
        { files: { upsert: cloned.files } },
        backend,
      );
    }
  }

  // ── Pull the rest ─────────────────────────────────────────────────────
  const { mergeResult } = await pullFiltered(config, repo.orgId, {
    changelistId: number,
    filePaths: null,
    onStep: progress.onStep,
    onProgress: progress.onProgress,
    resolveMissing: async (_number, tracked) =>
      missing.filter((e) => !tracked.has(e.path)),
  });

  return {
    clonedFiles: Object.keys(cloned.files).length,
    clonedBytes: cloned.bytes,
    pulledFiles: (mergeResult.pulledPaths ?? []).filter((p) =>
      filter.matches(p),
    ).length,
    sharesStorage: await sharing,
    stillLeftOut,
    setAside: mergeResult.localChangesSetAside,
  };
}

/** Work in a worktree that exists nowhere else, as paths. */
async function unsavedWork(
  manager: DaemonManager,
  workspace: Workspace,
): Promise<string[]> {
  const nothingToLose = new Set<FileStatus>([
    FileStatus.Unknown,
    FileStatus.NotInWorkspaceRoot,
    FileStatus.Ignored,
    FileStatus.Artifact,
    FileStatus.ReadOnlyControlled,
    FileStatus.WritableControlled,
    FileStatus.NotChangedCheckedOut,
  ]);
  const pending = await manager.refreshWorkspaceContents(workspace, {
    forceFullRefresh: true,
  });
  const paths = Object.values(pending.files)
    .filter((f) => !nothingToLose.has(f.status))
    .map((f) => f.path);
  paths.push(...(pending.unsupported ?? []).map((u) => u.path));

  // Local versions a pull set aside, which no pending list shows.
  const backups = path.join(workspace.localPath, ".checkpoint", BACKUP_DIR);
  const kept = await fs.readdir(backups).catch(() => []);
  paths.push(...kept.map((name) => `.checkpoint/${BACKUP_DIR}/${name}`));
  return paths;
}

export interface RemoveWorktreeResult {
  releasedClaims: number;
  /** Why the folder is still (partly) there, when it could not be deleted. */
  folderError?: string;
}

/**
 * Deletes a worktree: its folder, its registration here, its record on the
 * server, and the claims on files it had checked out. Its branch stays.
 */
export async function removeWorktree(
  manager: DaemonManager,
  workspace: Workspace,
  options: { force: boolean },
): Promise<RemoveWorktreeResult> {
  const config = await getWorkspaceConfig(workspace.localPath);
  if (config?.id !== workspace.id || !config.worktree) {
    throw new Error(
      `${workspace.localPath} is not a worktree. Use unlink to stop tracking a workspace.`,
    );
  }
  await waitUntilIdle(manager, workspace);

  const inside = [...manager.workspaces.values()]
    .flat()
    .filter(
      (w) =>
        w.id !== workspace.id && pathsOverlap(workspace.localPath, w.localPath),
    )
    .map((w) => w.localPath);
  for (const owned of manager.getIgnoreCache(workspace.id).owned) {
    const folder = path.join(workspace.localPath, owned);
    if (await isWorkspaceRoot(folder)) inside.push(folder);
  }
  if (inside.length > 0) {
    throw new Error(
      `This worktree has another workspace inside it: ${inside[0]}. Move or remove that first.`,
    );
  }

  if (!options.force) {
    const unsaved = await unsavedWork(manager, workspace);
    if (unsaved.length > 0) {
      const shown = unsaved.slice(0, 5).join(", ");
      const more = unsaved.length > 5 ? `, and ${unsaved.length - 5} more` : "";
      throw new Error(
        `This worktree has ${unsaved.length} change(s) that were never submitted: ${shown}${more}. Submit or revert them, or force the removal to discard them.`,
      );
    }
  }

  const client = await CreateApiClientAuth(workspace.daemonId);
  const { releasedClaims } = await client.workspace.delete.mutate({
    workspaceId: workspace.id,
  });
  await unregister(manager, workspace);
  try {
    await removeFolder(workspace.localPath);
  } catch (err) {
    return {
      releasedClaims,
      folderError: err instanceof Error ? err.message : String(err),
    };
  }
  return { releasedClaims };
}
