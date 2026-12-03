/**
 * Feature branches end to end, through the real addon and real storage: work
 * submitted to a branch, merged into main or brought in from main, and then
 * pulled into a workspace byte for byte.
 *
 * The server-side merge rules are covered without storage in
 * src/api/branch-merge.test.ts and friends. What only this layer can show is
 * that the content arrives. A merge changelist uploads nothing: each path in
 * its tree points at the changelist that uploaded it, and each changelist's
 * version index holds only its own changes. So a pull across a merge has to
 * read every file from the right changelist's index, including ones the
 * branch wrote several changelists before its head.
 */
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { DaemonConfig } from "../../../core/daemon/src/daemon-config.js";
import { pull } from "../../../core/daemon/src/util/pull.js";
import { hasLocalChanges } from "../../../core/daemon/src/util/pull-local-changes.js";
import { closeAllStateStores } from "../../../core/daemon/src/util/state-store.js";
import { submit } from "../../../core/daemon/src/util/submit.js";
import {
  getWorkspaceState,
  type Workspace,
} from "../../../core/daemon/src/util/util.js";

import {
  DAEMON_ID,
  createContext,
  enabled,
  type IntegrationContext,
} from "./harness.js";

interface Seat {
  workspace: Workspace;
  root: string;
}

type Files = Map<string, Buffer>;

describe.skipIf(!enabled)("feature branches: merge, then pull", () => {
  let ctx: IntegrationContext;
  const seats: Seat[] = [];
  let counter = 0;

  beforeAll(async () => {
    ctx = await createContext("branch-merge");
  });

  afterAll(async () => {
    closeAllStateStores();
    await Promise.all(
      seats.map((seat) => rm(seat.root, { recursive: true, force: true })),
    );
  });

  /** A fresh workspace directory on main, registered with the server. */
  async function seat(name: string): Promise<Seat> {
    const root = (
      await mkdtemp(path.join(tmpdir(), `chk-branch-${name}-`))
    ).replace(/\\/g, "/");
    const row = await ctx.client.workspace.create.mutate({
      name: `${name}-${path.basename(root)}`,
      repoId: ctx.repoId,
      defaultBranchName: "main",
    });
    const workspace = {
      id: row.id,
      repoId: ctx.repoId,
      domainBranchName: "main",
      activeBranches: [],
      workspaceName: row.name,
      localPath: root,
      daemonId: DAEMON_ID,
    } as unknown as Workspace;
    const created = { workspace, root };
    seats.push(created);
    return created;
  }

  const file = (s: Seat, relativePath: string) =>
    path.join(s.root, relativePath);

  async function put(s: Seat, relativePath: string, content: string | Buffer) {
    await mkdir(path.dirname(file(s, relativePath)), { recursive: true });
    await writeFile(file(s, relativePath), content);
  }

  /** Submits to the seat's active branch, or main with none active. */
  async function send(s: Seat, mods: Record<string, "write" | "delete">) {
    const active = s.workspace.activeBranches ?? [];
    const branch = active.length > 0 ? active[active.length - 1]! : "main";
    await submit(
      s.workspace,
      ctx.orgId,
      `${branch}: ${Object.keys(mods).join(", ")}`,
      Object.entries(mods).map(([p, kind]) => ({
        path: p,
        delete: kind === "delete",
      })),
      s.workspace.id,
      false,
      undefined,
      undefined,
      undefined,
      undefined,
      branch,
    );
  }

  /** Writes the files into the seat and submits them in one changelist. */
  async function commit(s: Seat, files: Record<string, string | Buffer>) {
    for (const [p, content] of Object.entries(files)) await put(s, p, content);
    await send(
      s,
      Object.fromEntries(Object.keys(files).map((p) => [p, "write" as const])),
    );
  }

  async function remove(s: Seat, paths: string[]) {
    for (const p of paths) await rm(file(s, p));
    await send(s, Object.fromEntries(paths.map((p) => [p, "delete" as const])));
  }

  const sync = (s: Seat) => pull(s.workspace, ctx.orgId, null);

  /**
   * Overlays a branch on the seat (the same thing the daemon's switch does to
   * the workspace it hands to pull) and pulls it.
   */
  async function activate(s: Seat, chain: string[]) {
    s.workspace.activeBranches = chain;
    await sync(s);
  }

  async function branchOff(parent: string, name: string) {
    await ctx.client.branch.createBranch.mutate({
      repoId: ctx.repoId,
      name,
      type: "FEATURE",
      parentBranchName: parent,
    });
  }

  const merge = (incomingBranchName: string, targetBranchName = "main") =>
    ctx.client.branch.mergeBranch.mutate({
      repoId: ctx.repoId,
      incomingBranchName,
      targetBranchName,
    });

  /** Every file under `dir` in the workspace (tests share the repo). */
  async function contents(s: Seat, dir: string): Promise<Files> {
    const out: Files = new Map();
    const walk = async (dir: string, prefix: string): Promise<void> => {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) await walk(full, rel);
        else out.set(rel, await readFile(full));
      }
    };
    if (existsSync(file(s, dir))) await walk(file(s, dir), dir);
    return out;
  }

  const digest = (files: Files) =>
    Object.fromEntries(
      [...files.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([p, b]) => [
          p,
          `${b.length}:${createHash("sha256").update(b).digest("hex")}`,
        ]),
    );

  /**
   * Asserts the seat holds exactly `expected` under `dir`, and nothing there
   * reads as changed.
   */
  async function expectWorkspace(s: Seat, dir: string, expected: Files) {
    expect(digest(await contents(s, dir))).toEqual(digest(expected));
    const state = await getWorkspaceState(
      s.root,
      (await DaemonConfig.Get()).stateBackend,
    );
    for (const p of expected.keys()) {
      expect(await hasLocalChanges(file(s, p), state.files[p]), p).toBe(false);
    }
    expect(existsSync(path.join(s.root, ".checkpoint", "pull-backups"))).toBe(
      false,
    );
  }

  const name = (stem: string) => `${stem}-${++counter}`;
  const text = (label: string) =>
    Buffer.from(`${label}\n${"line\n".repeat(20)}`);

  it("merges a multi-changelist branch into a main that moved on, and a fresh workspace pulls every byte", async () => {
    const dir = name("merge");
    const branch = name("feature");
    const alice = await seat("alice");
    const bob = await seat("bob");

    const expected: Files = new Map();
    const base = {
      [`${dir}/keep.txt`]: text("untouched"),
      [`${dir}/edited-on-branch.txt`]: text("before the branch"),
      [`${dir}/deleted-on-branch.txt`]: text("the branch removes this"),
      [`${dir}/edited-on-main.txt`]: text("main edits this"),
      [`${dir}/art/big.uasset`]: randomBytes(3 * 1024 * 1024),
    };
    await commit(alice, base);
    for (const [p, c] of Object.entries(base)) expected.set(p, Buffer.from(c));

    await branchOff("main", branch);
    await activate(alice, [branch]);

    // Three changelists on the branch. The first one's files are read from
    // the first one's index, not the head's.
    const early = {
      [`${dir}/early/added-first.txt`]: text("first branch changelist"),
      [`${dir}/art/big.uasset`]: randomBytes(3 * 1024 * 1024),
    };
    await commit(alice, early);
    await remove(alice, [`${dir}/deleted-on-branch.txt`]);
    const late = {
      [`${dir}/edited-on-branch.txt`]: text("edited on the branch"),
      [`${dir}/deep/a/b/c/added-last.bin`]: randomBytes(200_000),
    };
    await commit(alice, late);
    for (const [p, c] of Object.entries({ ...early, ...late })) {
      expected.set(p, Buffer.from(c));
    }
    expected.delete(`${dir}/deleted-on-branch.txt`);

    // main moves on meanwhile.
    await sync(bob);
    const onMain = {
      [`${dir}/edited-on-main.txt`]: text("edited on main"),
      [`${dir}/added-on-main.txt`]: text("main adds this"),
    };
    await commit(bob, onMain);
    for (const [p, c] of Object.entries(onMain))
      expected.set(p, Buffer.from(c));

    const merged = await merge(branch);
    expect(merged.mergeChangelist.number).toBeGreaterThan(0);

    // Someone who has never synced gets the whole merged tree.
    const carol = await seat("carol");
    await sync(carol);
    await expectWorkspace(carol, dir, expected);

    // Someone on main before the merge gets just what it changed.
    await sync(bob);
    await expectWorkspace(bob, dir, expected);

    // And the merger, back on main.
    await activate(alice, []);
    await expectWorkspace(alice, dir, expected);
  });

  it("brings main into a branch, then merges the branch, and both pulls carry every byte", async () => {
    const dir = name("update");
    const branch = name("feature");
    const alice = await seat("alice");
    const bob = await seat("bob");

    const base = {
      [`${dir}/shared.txt`]: text("shared"),
      [`${dir}/asset.uasset`]: randomBytes(500_000),
    };
    await commit(alice, base);
    await branchOff("main", branch);
    await activate(alice, [branch]);
    const onBranch = { [`${dir}/branch.txt`]: text("on the branch") };
    await commit(alice, onBranch);

    await sync(bob);
    const onMain = {
      [`${dir}/asset.uasset`]: randomBytes(500_000),
      [`${dir}/main/new.txt`]: text("new on main"),
    };
    await commit(bob, onMain);
    await remove(bob, [`${dir}/shared.txt`]);

    const updated = await ctx.client.branch.updateFromParent.mutate({
      repoId: ctx.repoId,
      branchName: branch,
    });
    expect(updated).toMatchObject({ status: "updated" });

    const branchFiles: Files = new Map(
      Object.entries({ ...onBranch, ...onMain }).map(([p, c]) => [
        p,
        Buffer.from(c),
      ]),
    );
    // Alice, with the branch active, pulls main's changes in.
    await sync(alice);
    await expectWorkspace(alice, dir, branchFiles);
    // So does a fresh workspace that activates it.
    const carol = await seat("carol");
    await activate(carol, [branch]);
    await expectWorkspace(carol, dir, branchFiles);

    // A further change on the branch, then the merge.
    const later = { [`${dir}/branch.txt`]: text("edited after the update") };
    await commit(alice, later);
    branchFiles.set(
      `${dir}/branch.txt`,
      Buffer.from(later[`${dir}/branch.txt`]),
    );
    await merge(branch);

    await sync(bob);
    await expectWorkspace(bob, dir, branchFiles);
    const dave = await seat("dave");
    await sync(dave);
    await expectWorkspace(dave, dir, branchFiles);
  });

  it("merges a stack bottom-up, and main ends with both branches' bytes", async () => {
    const dir = name("stack");
    const lower = name("lower");
    const upper = name("upper");
    const alice = await seat("alice");

    await commit(alice, { [`${dir}/root.txt`]: text("root") });
    await branchOff("main", lower);
    await activate(alice, [lower]);
    const lowerFiles = {
      [`${dir}/lower.bin`]: randomBytes(300_000),
      [`${dir}/root.txt`]: text("root, edited on lower"),
    };
    await commit(alice, lowerFiles);

    await branchOff(lower, upper);
    await activate(alice, [lower, upper]);
    const upperFiles = {
      [`${dir}/upper.bin`]: randomBytes(300_000),
      [`${dir}/root.txt`]: text("root, edited on upper"),
    };
    await commit(alice, upperFiles);

    await merge(lower);
    // The server restacked upper onto main; merge it there.
    await merge(upper);

    const expected: Files = new Map(
      Object.entries({ ...lowerFiles, ...upperFiles }).map(([p, c]) => [
        p,
        Buffer.from(c),
      ]),
    );
    const bob = await seat("bob");
    await sync(bob);
    await expectWorkspace(bob, dir, expected);
  });
});
