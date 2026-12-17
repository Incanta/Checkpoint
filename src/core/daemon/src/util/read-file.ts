import { existsSync, promises as fs } from "fs";
import path from "path";
import { CreateApiClientAuth } from "@checkpointvcs/common";
import {
  readFileFromVersionAsync,
  pollReadFileHandle,
  freeReadFileHandle,
  ReadFileError,
  GetLogLevel,
  type LongtailLogLevel,
} from "@checkpointvcs/longtail-addon";
import { DaemonConfig } from "../daemon-config.js";
import { getBinaryExtensions, isBinaryFile } from "./binary-extensions.js";
import {
  toStorageOptions,
  resolveStorageEndpoints,
  STORAGE_PROTOCOL,
} from "./storage-options.js";
import { describeDamagedBlock, reportDamagedBlock } from "./damaged-block.js";

export interface ReadFileWorkspace {
  daemonId: string;
  repoId: string;
  localPath?: string;
}

export interface ReadFileFromVersionOptions {
  workspace: ReadFileWorkspace;
  filePath: string; // Relative path within the version
  versionIndexName: string; // The version index name from the changelist record
  logLevel?: LongtailLogLevel;
}

export interface ReadFileFromChangelistOptions {
  workspace: ReadFileWorkspace;
  filePath: string; // Relative path within the version
  changelistNumber: number;
  logLevel?: LongtailLogLevel;
}

export interface ReadFileResult {
  cachePath: string;
  isBinary: boolean;
  size: number;
}

/**
 * Reads a single file from a historical version stored in Longtail
 * and writes it to the provided cachePath on disk.
 * Returns the cache path, binary flag, and size.
 */
export async function readFileFromVersion(
  options: ReadFileFromVersionOptions & { cachePath: string },
): Promise<ReadFileResult> {
  const daemonConfig = await DaemonConfig.Get();
  const {
    workspace,
    filePath,
    versionIndexName,
    cachePath,
    logLevel = daemonConfig.longtail.logLevel as LongtailLogLevel,
  } = options;

  const client = await CreateApiClientAuth(workspace.daemonId);

  // Get storage token (read-only)
  const rawStorageTokenResponse = await client.storage.getToken.query({
    clientProtocol: STORAGE_PROTOCOL,
    repoId: workspace.repoId,
    write: false,
  });

  if (!rawStorageTokenResponse.expiration) {
    throw new Error("Could not get storage token");
  }

  // Prefer the LAN address when the daemon can reach it (falls back otherwise).
  const storageTokenResponse = await resolveStorageEndpoints(
    rawStorageTokenResponse,
  );

  const storageOptions = toStorageOptions(storageTokenResponse);

  // Get the repo to construct the remote base path
  const repo = await client.repo.getRepo.query({ id: workspace.repoId });
  if (!repo) {
    throw new Error("Could not find repository");
  }

  const remoteBasePath = `/${repo.orgId}/${repo.id}`;

  console.log(
    `Reading file '${filePath.replace(/^[/\\]/, "")}' from version '${versionIndexName}'`,
  );

  const handle = readFileFromVersionAsync({
    filePath,
    versionIndexName,
    remoteBasePath,
    ...storageOptions,
    logLevel: GetLogLevel(logLevel),
  });

  if (!handle) {
    throw new Error("Failed to create async handle for reading file");
  }

  let data: Buffer;
  let size: number;
  try {
    ({ data, size } = await pollReadFileHandle(handle));
  } catch (e) {
    if (e instanceof ReadFileError && e.damagedBlock) {
      // Report it, so the server stops offering it, and say what it found.
      const report = await reportDamagedBlock(
        storageTokenResponse.serverUrl,
        storageTokenResponse.token,
        e.damagedBlock,
      );
      throw new Error(describeDamagedBlock(e.damagedBlock, e.message, report), { cause: e });
    }
    throw e;
  } finally {
    freeReadFileHandle(handle);
  }

  // Write the raw buffer to disk
  await fs.mkdir(path.dirname(cachePath), { recursive: true });
  if (data && size > 0) {
    await fs.writeFile(cachePath, data);
  } else {
    await fs.writeFile(cachePath, Buffer.alloc(0));
  }

  const binaryExts = await getBinaryExtensions(
    workspace.daemonId,
    workspace.repoId,
  );

  return {
    cachePath,
    isBinary: isBinaryFile(filePath, binaryExts),
    size: size ?? 0,
  };
}

/**
 * Reads a single file from a historical changelist and caches it on disk.
 * Returns the cache path, binary flag, and size.
 * This is a convenience wrapper that looks up the version index from the changelist.
 */
export async function readFileFromChangelist(
  options: ReadFileFromChangelistOptions,
): Promise<ReadFileResult> {
  const { workspace, filePath, changelistNumber, logLevel } = options;

  if (!workspace.localPath) {
    throw new Error(
      "workspace.localPath is required to cache file contents on disk",
    );
  }

  const cachePath = path.join(
    workspace.localPath,
    ".checkpoint",
    "cache",
    String(changelistNumber),
    filePath,
  );

  // Return cached file if it already exists
  if (existsSync(cachePath)) {
    const stat = await fs.stat(cachePath);
    const binaryExts = await getBinaryExtensions(
      workspace.daemonId,
      workspace.repoId,
    );
    return {
      cachePath,
      isBinary: isBinaryFile(filePath, binaryExts),
      size: stat.size,
    };
  }

  const client = await CreateApiClientAuth(workspace.daemonId);

  // Get the changelist to find the version index
  const changelist = await client.changelist.getChangelist.query({
    repoId: workspace.repoId,
    changelistNumber,
  });

  if (!changelist) {
    throw new Error(`Could not find changelist ${changelistNumber}`);
  }

  if (!changelist.versionIndex) {
    throw new Error(`Changelist ${changelistNumber} has no version index`);
  }

  return readFileFromVersion({
    workspace,
    filePath,
    versionIndexName: changelist.versionIndex,
    cachePath,
    logLevel,
  });
}
