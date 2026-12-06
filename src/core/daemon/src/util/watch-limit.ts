import { readFileSync } from "fs";

/**
 * A workspace the daemon cannot watch because Linux's inotify watch limit is
 * too low for its folder tree. Reported on the workspace's sync status so
 * every client can tell the user how to raise it.
 */
export interface WatcherIssue {
  reason: "inotify-limit";
  /** The current `fs.inotify.max_user_watches`, when it could be read. */
  limit: number | null;
  /** One-line explanation, shown as is. */
  message: string;
  /** Shell commands that raise the limit for good, one per line. */
  fix: string[];
}

/** The value the fix sets: about 1 KiB of kernel memory per watch in use. */
export const RECOMMENDED_MAX_USER_WATCHES = 1_048_576;

const SYSCTL_PATH = "/proc/sys/fs/inotify/max_user_watches";

/**
 * Whether a watcher error means the inotify watch limit was reached. Linux
 * inotify cannot watch a tree, so a recursive watch holds one watch per
 * directory, and adding one past `fs.inotify.max_user_watches` fails with
 * ENOSPC (nothing to do with disk space). Other platforms watch a tree with a
 * single handle and have no such limit.
 */
export function isWatchLimitError(
  err: unknown,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return (
    platform === "linux" &&
    err instanceof Error &&
    (err as NodeJS.ErrnoException).code === "ENOSPC"
  );
}

/** The current inotify watch limit, or null when it cannot be read. */
export function readWatchLimit(path: string = SYSCTL_PATH): number | null {
  try {
    const value = parseInt(readFileSync(path, "utf8").trim(), 10);
    return Number.isFinite(value) && value > 0 ? value : null;
  } catch {
    return null;
  }
}

export function watchLimitIssue(limit: number | null): WatcherIssue {
  const current = limit === null ? "" : ` (currently ${limit.toLocaleString("en-US")})`;
  return {
    reason: "inotify-limit",
    limit,
    message:
      `Checkpoint can't watch this workspace for changes: the Linux inotify watch limit${current} ` +
      "is too low for this many folders. Changes are still found, but every refresh rescans the " +
      "whole workspace, which is slow. Raise the limit and Checkpoint picks it up within a minute.",
    fix: [
      `echo fs.inotify.max_user_watches=${RECOMMENDED_MAX_USER_WATCHES} | sudo tee /etc/sysctl.d/90-checkpoint-inotify.conf`,
      "sudo sysctl --system",
    ],
  };
}
