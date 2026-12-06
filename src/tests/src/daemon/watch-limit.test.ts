/**
 * Recognizing Linux's inotify watch limit, and the fix-it notice the daemon
 * reports for it (util/watch-limit.ts).
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  isWatchLimitError,
  readWatchLimit,
  RECOMMENDED_MAX_USER_WATCHES,
  watchLimitIssue,
} from "../../../core/daemon/src/util/watch-limit.js";

const errno = (code: string) =>
  Object.assign(new Error(code), { code, syscall: "watch" });

describe("isWatchLimitError", () => {
  it("is ENOSPC on Linux", () => {
    expect(isWatchLimitError(errno("ENOSPC"), "linux")).toBe(true);
  });

  it("is not ENOSPC elsewhere, where watching a tree takes one handle", () => {
    expect(isWatchLimitError(errno("ENOSPC"), "win32")).toBe(false);
    expect(isWatchLimitError(errno("ENOSPC"), "darwin")).toBe(false);
  });

  it("is not another watcher error on Linux", () => {
    for (const code of ["EMFILE", "EACCES", "EPERM", "ENOENT"]) {
      expect(isWatchLimitError(errno(code), "linux")).toBe(false);
    }
    expect(isWatchLimitError(new Error("ENOSPC"), "linux")).toBe(false);
  });

  it("is not a non-error value", () => {
    expect(isWatchLimitError("ENOSPC", "linux")).toBe(false);
    expect(isWatchLimitError({ code: "ENOSPC" }, "linux")).toBe(false);
    expect(isWatchLimitError(undefined, "linux")).toBe(false);
  });
});

describe("readWatchLimit", () => {
  let dir: string;
  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "watch-limit-"));
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const withContent = async (content: string) => {
    const file = path.join(dir, `limit-${Math.random()}`);
    await writeFile(file, content);
    return readWatchLimit(file);
  };

  it("reads the value with its trailing newline", async () => {
    expect(await withContent("65536\n")).toBe(65536);
  });

  it("is null when the file is missing (not Linux)", () => {
    expect(readWatchLimit(path.join(dir, "missing"))).toBeNull();
  });

  it("is null for content that is not a positive number", async () => {
    expect(await withContent("")).toBeNull();
    expect(await withContent("unlimited\n")).toBeNull();
    expect(await withContent("0\n")).toBeNull();
    expect(await withContent("-1\n")).toBeNull();
  });
});

describe("watchLimitIssue", () => {
  it("names the current limit when it is known", () => {
    const issue = watchLimitIssue(65536);
    expect(issue.reason).toBe("inotify-limit");
    expect(issue.limit).toBe(65536);
    expect(issue.message).toContain("(currently 65,536)");
  });

  it("leaves the limit out when it is not", () => {
    const issue = watchLimitIssue(null);
    expect(issue.limit).toBeNull();
    expect(issue.message).not.toContain("currently");
  });

  it("gives commands that raise the limit for good, not just until reboot", () => {
    const { fix } = watchLimitIssue(8192);
    expect(fix.join("\n")).toContain(
      `fs.inotify.max_user_watches=${RECOMMENDED_MAX_USER_WATCHES}`,
    );
    expect(fix.some((line) => line.includes("/etc/sysctl.d/"))).toBe(true);
    expect(fix.at(-1)).toBe("sudo sysctl --system");
  });

  it("uses no em-dashes or other characters a terminal might mangle", () => {
    const { message, fix } = watchLimitIssue(65536);
    // eslint-disable-next-line no-control-regex
    expect(/^[\x20-\x7e]*$/.test([message, ...fix].join(" "))).toBe(true);
  });
});
