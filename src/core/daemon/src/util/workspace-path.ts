import path from "path";

import { canonicalPathProblem } from "./repo-path-rules.js";

// Every path the daemon writes, deletes, or backs up comes from the server,
// which stores what clients send. Repositories already hold paths that climb
// out of the workspace ("../x"), name its own .checkpoint directory, or (on
// Windows) contain a ":" that NTFS reads as a stream separator, and an older
// or compromised server will keep sending them. Each one is checked here
// before it is joined to the workspace root.

export class UnsafePathError extends Error {
  public constructor(
    public readonly relativePath: string,
    public readonly reason: string,
  ) {
    super(`Refusing unsafe path ${JSON.stringify(relativePath)}: ${reason}`);
    this.name = "UnsafePathError";
  }
}

/** Why the daemon must not touch `relativePath` on this OS, or null. */
export function unsafePathReason(
  relativePath: string,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const problem = canonicalPathProblem(relativePath.replace(/\\/g, "/"));
  if (problem) return problem;
  if (platform === "win32" && relativePath.includes(":")) {
    // "a:b" is the stream "b" of a file "a" on NTFS: the content would land
    // in a hidden stream and the real path would look deleted.
    return 'a ":", which Windows reads as a stream separator';
  }
  return null;
}

export function isSafeWorkspacePath(relativePath: string): boolean {
  return unsafePathReason(relativePath) === null;
}

/**
 * The absolute path of `relativePath` inside `root`, or an UnsafePathError if
 * it is not a path the daemon may touch.
 */
export function resolveInWorkspace(root: string, relativePath: string): string {
  const reason = unsafePathReason(relativePath);
  if (reason) throw new UnsafePathError(relativePath, reason);
  // Repo paths use "/" (the server converts backslashes on the way in), so a
  // backslash here is a separator on every OS, as the check above read it.
  const resolved = path.resolve(root, relativePath.replace(/\\/g, "/"));
  const inside = path.relative(path.resolve(root), resolved);
  if (
    inside === "" ||
    inside === ".." ||
    inside.startsWith(`..${path.sep}`) ||
    path.isAbsolute(inside)
  ) {
    throw new UnsafePathError(
      relativePath,
      "it resolves outside the workspace",
    );
  }
  return resolved;
}

/** Splits `paths` into the ones the daemon may touch and the rest. */
export function partitionSafePaths(paths: readonly string[]): {
  safe: string[];
  unsafe: { path: string; reason: string }[];
} {
  const safe: string[] = [];
  const unsafe: { path: string; reason: string }[] = [];
  for (const p of paths) {
    const reason = unsafePathReason(p);
    if (reason) unsafe.push({ path: p, reason });
    else safe.push(p);
  }
  return { safe, unsafe };
}

/**
 * Why a file name found on disk cannot be submitted, or null. Linux and macOS
 * allow almost any name, but a backslash there is part of the name, while the
 * server (and every Windows client) reads it as a separator; control
 * characters are refused by the server outright. Such a file is listed as
 * unsupported so the user can rename it, and never staged.
 */
export function unsupportedNameReason(
  name: string,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (platform !== "win32" && name.includes("\\")) {
    return "a backslash, which Windows and the server read as a folder separator";
  }
  if (/[\u0000-\u001f\u007f]/.test(name)) {
    return "a control character";
  }
  return null;
}

/** Whether one folder is, contains, or is inside the other. */
export function pathsOverlap(a: string, b: string): boolean {
  const caseless =
    process.platform === "win32" || process.platform === "darwin";
  const norm = (p: string) => {
    const resolved = path.resolve(p).replace(/\\/g, "/").replace(/\/+$/, "");
    return caseless ? resolved.toLowerCase() : resolved;
  };
  const na = norm(a);
  const nb = norm(b);
  return na === nb || na.startsWith(`${nb}/`) || nb.startsWith(`${na}/`);
}

/** A repo-relative path from an OS path relative to the workspace root. */
export function toRelativeRepoPath(osRelativePath: string): string {
  return process.platform === "win32"
    ? osRelativePath.replace(/\\/g, "/")
    : osRelativePath;
}
