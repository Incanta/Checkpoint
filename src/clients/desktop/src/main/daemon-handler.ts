import { clipboard, dialog, shell, type IpcMain } from "electron";
import {
  CreateDaemonClient,
  FileStatus,
  FileType,
} from "@checkpointvcs/daemon";
import {
  checkApiVersionCompatibility,
  DAEMON_API,
} from "@checkpointvcs/common";
import { MockedData } from "../common/mock-data";
import {
  User,
  PendingLogin,
  usersAtom,
  currentUserAtom,
  pendingLoginAtom,
} from "../common/state/auth";
import {
  daemonConnectionAtom,
  serverReachableAtom,
} from "../common/state/daemon";
import { store } from "../common/state/store";
import {
  Channels,
  InvokeChannels,
  ipcOn,
  ipcSend,
  ipcHandle,
} from "./channels";
import { getLastOpenedWorkspace, setLastOpenedWorkspace } from "./app-config";
import {
  currentWorkspaceAtom,
  fileHistoryAtom,
  changelistChangesAtom,
  workspaceDiffAtom,
  workspaceDirectoriesAtom,
  workspaceHistoryAtom,
  workspaceLabelsAtom,
  workspacePendingChangesAtom,
  workspacePendingChangelistsAtom,
  workspaceNestedAtom,
  workspacesAtom,
  workspaceSyncStatusAtom,
  workspaceSyncPreviewAtom,
  workspaceConflictsAtom,
  resolveConfirmSuppressedAtom,
  workspaceBranchesAtom,
  operationProgressAtom,
} from "../common/state/workspace";
import { promises as fs, existsSync } from "fs";
import path from "path";
import {
  dashboardNewWorkspaceFolderAtom,
  dashboardNewWorkspaceProgressAtom,
  dashboardOrgsAtom,
  dashboardReposAtom,
} from "../common/state/dashboard";
import { updateAtom } from "../common/state/update";
import { versionCheckAtom } from "../common/state/version";
import type { File, Workspace } from "@checkpointvcs/daemon";
import { exec } from "child_process";
import { promisify } from "util";
import { ensureTrayRunning } from "./tray-launcher";

const execAsync = promisify(exec);

const JOB_POLL_INTERVAL_MS = 500;

// How long to wait between attempts to reach the daemon while it is
// unreachable. The renderer shows a "connecting" screen during this time.
const DAEMON_CONNECT_RETRY_MS = 1500;

// Once connected, how often to confirm the daemon is still there, how long one
// check may take, and how many checks in a row must fail before we call the
// connection lost. Two failures keep one slow answer (a busy daemon) from
// flashing the "reconnecting" banner.
const DAEMON_HEALTH_INTERVAL_MS = 5000;
const DAEMON_HEALTH_TIMEOUT_MS = 5000;
const DAEMON_HEALTH_FAILURES_BEFORE_LOST = 2;

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`timed out after ${ms}ms`)),
      ms,
    );
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

interface DaemonJobResult {
  status: string;
  result: any;
  error: string | null;
}

async function pollDaemonJob(
  client: Awaited<ReturnType<typeof CreateDaemonClient>>,
  jobId: string,
  onProgress?: (job: any) => void,
): Promise<DaemonJobResult> {
  while (true) {
    const job = await client.jobs.getStatus.query({ jobId });

    if (onProgress) {
      onProgress(job);
    }

    if (job.status === "completed") {
      return { status: job.status, result: job.result, error: null };
    }
    if (job.status === "failed") {
      return { status: job.status, result: null, error: job.error };
    }

    await new Promise((r) => setTimeout(r, JOB_POLL_INTERVAL_MS));
  }
}

/**
 * Reads diffContent from the fileHistoryDiff response, which now returns
 * cache file paths instead of raw content.
 */
async function readDiffFromPaths(result: {
  left: { cachePath: string; isBinary: boolean } | null;
  right: { cachePath: string; isBinary: boolean } | null;
}): Promise<{ left: string; right: string }> {
  let left = "";
  let right = "";

  if (result.left) {
    if (result.left.isBinary) {
      left = "[Binary file]";
    } else {
      left = await fs.readFile(result.left.cachePath, "utf-8");
    }
  }

  if (result.right) {
    if (result.right.isBinary) {
      right = "[Binary file]";
    } else {
      right = await fs.readFile(result.right.cachePath, "utf-8");
    }
  }

  return { left, right };
}

export default class DaemonHandler {
  private isMocked: boolean;
  private ipcMain: IpcMain;
  private webContents: Electron.WebContents | null = null;
  private healthTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(ipcMain: IpcMain) {
    this.isMocked = process.env.USE_MOCK_DATA === "true";
    this.ipcMain = ipcMain;
  }

  public async init(webContents: Electron.WebContents): Promise<void> {
    this.webContents = webContents;

    ipcOn(this.ipcMain, "app:open-external", async (_event, data) => {
      try {
        await shell.openExternal(data.url);
      } catch (error) {
        console.error("Failed to open external URL:", error);
      }
    });

    ipcOn(this.ipcMain, "auth:login", async (_event, data) => {
      this.handleLogin(data);
    });

    ipcOn(this.ipcMain, "auth:login:cancel", async (_event, data) => {
      this.handleLoginCancel(data);
    });

    ipcOn(this.ipcMain, "auth:logout", async (_event, data) => {
      this.handleLogout(data);
    });

    ipcHandle(this.ipcMain, "accounts:update", async (_event, data) => {
      return this.handleAccountUpdate(data);
    });

    ipcHandle(this.ipcMain, "accounts:add-with-token", async (_event, data) => {
      return this.handleAccountAddWithToken(data);
    });

    ipcOn(this.ipcMain, "auth:recheck", async () => {
      try {
        await this.loadUsers();
      } catch (error) {
        console.error("Failed to recheck accounts:", error);
      }
    });

    ipcOn(this.ipcMain, "workspace:create", async (event, data) => {
      this.workspaceCreate(data);
    });

    ipcOn(this.ipcMain, "workspace:select", async (_event, data) => {
      let workspace = (store.get(workspacesAtom) || []).find(
        (ws) => ws.id === data.id,
      );
      // The daemon creates some workspaces itself (a Team Sync nested linked
      // repo's), which the list loaded for the dashboard doesn't have yet.
      const user = store.get(currentUserAtom);
      if (!workspace && user && !this.isMocked) {
        try {
          const client = await CreateDaemonClient();
          const { workspaces } = await client.workspaces.ops.list.local.query({
            daemonId: user.daemonId,
          });
          store.set(workspacesAtom, workspaces);
          workspace = workspaces.find((ws) => ws.id === data.id);
        } catch (error) {
          console.error("Failed to reload workspaces:", error);
        }
      }
      if (workspace) {
        this.selectWorkspace(workspace);
      }
    });

    ipcOn(this.ipcMain, "workspace:unlink", async (_event, data) => {
      this.handleUnlinkWorkspace(data);
    });

    ipcOn(this.ipcMain, "workspace:rename", async (_event, data) => {
      this.handleRenameWorkspace(data);
    });

    ipcOn(this.ipcMain, "workspace:refresh", async (event, data) => {
      this.workspaceRefresh();
    });

    ipcOn(this.ipcMain, "workspace:refresh-ignores", async (event, data) => {
      this.workspaceRefreshIgnores();
    });

    ipcOn(this.ipcMain, "workspace:history", async (event, data) => {
      this.workspaceHistory();
    });

    ipcOn(
      this.ipcMain,
      "workspace:history:view-changes",
      async (event, data) => {
        this.workspaceHistoryViewChanges(data);
      },
    );

    ipcOn(
      this.ipcMain,
      "workspace:history:select-file",
      async (event, data) => {
        this.workspaceHistorySelectFile(data);
      },
    );

    ipcOn(this.ipcMain, "workspace:history:close", async (event, data) => {
      store.set(changelistChangesAtom, null);
    });

    ipcOn(this.ipcMain, "workspace:get-directory", async (event, data) => {
      this.workspaceGetDirectory(data);
    });

    ipcOn(
      this.ipcMain,
      "workspace:get-directory-pending",
      async (event, data) => {
        this.workspaceGetDirectoryPending(data);
      },
    );

    ipcOn(this.ipcMain, "workspace:diff:file", async (event, data) => {
      this.workspaceDiffFile(data);
    });

    ipcOn(this.ipcMain, "workspace:pull", async (event, data) => {
      this.workspacePull(data);
    });

    ipcOn(this.ipcMain, "workspace:submit", async (event, data) => {
      this.workspaceSubmit(data);
    });

    ipcOn(this.ipcMain, "workspace:stage", async (_event, data) => {
      await this.workspaceStage(data);
    });

    ipcOn(this.ipcMain, "workspace:unstage", async (_event, data) => {
      await this.workspaceUnstage(data);
    });

    ipcOn(this.ipcMain, "workspace:pending-cl:create", async (_event, data) => {
      await this.pendingChangelistCall("create", async (client, ids) => {
        const { paths, ...changelist } = data;
        const created = await client.workspaces.pending.createChangelist.mutate(
          { ...ids, ...changelist },
        );
        if (paths?.length) {
          await this.workspaceStage({ paths, changelistId: created.id });
        }
      });
    });

    ipcOn(
      this.ipcMain,
      "workspace:pending-cl:set-description",
      async (_event, data) => {
        await this.pendingChangelistCall("set-description", (client, ids) =>
          client.workspaces.pending.setChangelistDescription.mutate({
            ...ids,
            ...data,
          }),
        );
      },
    );

    ipcOn(
      this.ipcMain,
      "workspace:pending-cl:set-branch",
      async (_event, data) => {
        await this.pendingChangelistSetBranch(data);
      },
    );

    ipcOn(this.ipcMain, "workspace:pending-cl:delete", async (_event, data) => {
      await this.pendingChangelistCall("delete", (client, ids) =>
        client.workspaces.pending.deleteChangelist.mutate({ ...ids, ...data }),
      );
    });

    ipcOn(this.ipcMain, "workspace:create-label", async (event, data) => {
      this.workspaceCreateLabel(data);
    });

    ipcOn(this.ipcMain, "workspace:labels", async (event, data) => {
      this.workspaceGetLabels();
    });

    ipcOn(this.ipcMain, "workspace:delete-label", async (event, data) => {
      this.workspaceDeleteLabel(data);
    });

    ipcOn(this.ipcMain, "workspace:rename-label", async (event, data) => {
      this.workspaceRenameLabel(data);
    });

    ipcOn(
      this.ipcMain,
      "workspace:change-label-changelist",
      async (event, data) => {
        this.workspaceChangeLabelChangelist(data);
      },
    );

    // Branch handlers
    ipcOn(this.ipcMain, "workspace:branches", async (event, data) => {
      this.workspaceGetBranches();
    });

    ipcOn(this.ipcMain, "workspace:create-branch", async (event, data) => {
      this.workspaceCreateBranch(data);
    });

    ipcOn(this.ipcMain, "workspace:select-branch", async (event, data) => {
      this.workspaceSwitchBranch(data);
    });

    ipcOn(this.ipcMain, "workspace:archive-branch", async (event, data) => {
      this.workspaceArchiveBranch(data);
    });

    ipcOn(this.ipcMain, "workspace:unarchive-branch", async (event, data) => {
      this.workspaceUnarchiveBranch(data);
    });

    ipcOn(this.ipcMain, "workspace:delete-branch", async (event, data) => {
      this.workspaceDeleteBranch(data);
    });

    ipcOn(this.ipcMain, "workspace:merge-branch", async (event, data) => {
      this.workspaceMergeBranch(data);
    });

    ipcOn(this.ipcMain, "workspace:update-branch", async (event, data) => {
      this.workspaceUpdateBranch(data);
    });

    ipcOn(this.ipcMain, "dashboard:refresh", async (event, data) => {
      this.refreshDashboard(data);
    });

    ipcOn(
      this.ipcMain,
      "dashboard:select-workspace-folder",
      async (event, data) => {
        if (!this.isMocked) {
          const results = await dialog.showOpenDialog({
            properties: ["openDirectory"],
          });

          if (!results.canceled && results.filePaths.length > 0) {
            store.set(dashboardNewWorkspaceFolderAtom, results.filePaths[0]);
          }
        }
      },
    );

    // Sync status & preview handlers
    ipcOn(this.ipcMain, "workspace:sync-status", async (event, data) => {
      this.workspaceSyncStatus(false);
    });

    ipcOn(
      this.ipcMain,
      "workspace:sync-status:refresh",
      async (event, data) => {
        this.workspaceSyncStatus(true);
      },
    );

    ipcOn(this.ipcMain, "workspace:sync-preview", async (event, data) => {
      this.workspaceSyncPreview();
    });

    ipcOn(
      this.ipcMain,
      "workspace:sync-preview:select-file",
      async (event, data) => {
        this.workspaceSyncPreviewSelectFile(data);
      },
    );

    ipcOn(this.ipcMain, "workspace:sync-preview:close", async (event, data) => {
      store.set(workspaceSyncPreviewAtom, null);
    });

    ipcOn(this.ipcMain, "workspace:check-conflicts", async (event, data) => {
      this.workspaceCheckConflicts();
    });

    ipcOn(this.ipcMain, "file:resolve-conflict", async (event, data) => {
      this.resolveConflicts(data);
    });

    ipcOn(
      this.ipcMain,
      "workspace:resolve-confirm-suppressed",
      async (event, data) => {
        this.getResolveConfirmSuppressed();
      },
    );

    ipcOn(
      this.ipcMain,
      "workspace:set-resolve-confirm-suppressed",
      async (event, data) => {
        this.setResolveConfirmSuppressed(data);
      },
    );

    // File context menu handlers
    this.initFileContextMenuHandlers();

    // Auto-update handlers
    this.initUpdateHandlers();

    // API version compatibility checker
    this.initVersionCheckHandlers();

    // Establish the daemon connection in the background, retrying until the
    // daemon answers. The renderer shows a "connecting" screen meanwhile.
    void this.connectToDaemon();
  }

  /**
   * Connects to the local daemon and loads the user list. Retries
   * indefinitely while the daemon is unreachable so the app recovers
   * automatically once the daemon is started. The renderer observes
   * `daemonConnectionAtom` to show a connecting screen on startup, or a
   * banner when an established connection was lost (`reconnect`).
   *
   * Opening the app should make sure Checkpoint is running, so the tray is
   * (re)launched up front and again while the daemon stays unreachable. On
   * Windows the tray is also what starts the daemon.
   */
  private async connectToDaemon(reconnect = false): Promise<void> {
    if (this.isMocked) {
      store.set(usersAtom, []);
      store.set(daemonConnectionAtom, "connected");
      return;
    }

    store.set(daemonConnectionAtom, reconnect ? "reconnecting" : "connecting");
    ensureTrayRunning();

    for (;;) {
      try {
        const client = await CreateDaemonClient();

        await this.loadUsers(client);
        if (reconnect) {
          // The user is already somewhere in the app; refresh what they're
          // looking at instead of re-routing them.
          void this.workspaceRefresh();
        } else {
          await this.restoreLastOpenedWorkspace(client);
        }

        store.set(daemonConnectionAtom, "connected");
        this.startDaemonHealthMonitor();
        return;
      } catch (error) {
        console.error("Could not reach the daemon, retrying shortly:", error);
        // Throttled inside, so this relaunches at most every few seconds.
        ensureTrayRunning();
        await new Promise((resolve) =>
          setTimeout(resolve, DAEMON_CONNECT_RETRY_MS),
        );
      }
    }
  }

  /**
   * Watches an established daemon connection and falls back to
   * `connectToDaemon(true)` once the daemon stops answering, so a crashed or
   * stopped daemon is noticed (and the tray relaunched) instead of every
   * action silently failing.
   */
  private startDaemonHealthMonitor(): void {
    if (this.healthTimer) return;

    let failures = 0;

    const check = async (): Promise<void> => {
      try {
        const client = await CreateDaemonClient();
        await withTimeout(
          client.version.check.query(),
          DAEMON_HEALTH_TIMEOUT_MS,
        );
        failures = 0;
      } catch (error) {
        failures++;
        if (failures >= DAEMON_HEALTH_FAILURES_BEFORE_LOST) {
          console.error("Lost the connection to the daemon:", error);
          this.healthTimer = null;
          void this.connectToDaemon(true);
          return;
        }
      }
      this.healthTimer = setTimeout(
        () => void check(),
        DAEMON_HEALTH_INTERVAL_MS,
      );
    };

    this.healthTimer = setTimeout(
      () => void check(),
      DAEMON_HEALTH_INTERVAL_MS,
    );
  }

  /**
   * Queries the daemon for the known accounts and reflects them into the
   * shared atoms. Each account's `reachable` flag reports whether its remote
   * server answered; the account is kept regardless (existence is a local
   * fact), and the current account's reachability drives the "server
   * unreachable" banner. Preserves the currently selected account when it's
   * still present so a recheck doesn't yank the user's selection.
   */
  private async loadUsers(
    clientArg?: Awaited<ReturnType<typeof CreateDaemonClient>>,
  ): Promise<void> {
    const client = clientArg ?? (await CreateDaemonClient());

    const users = await client.auth.getUsers.query();
    const usersValue: User[] = users.users.map((user) => ({
      daemonId: user.daemonId,
      endpoint: user.endpoint,
      label: user.label,
      reachable: user.reachable,
      details: {
        id: user.id,
        email: user.email,
        name: user.name,
        username: user.username,
        image: user.image ?? null,
      },
      auth: undefined,
    }));

    store.set(usersAtom, usersValue);

    // Keep the active account selected across rechecks; otherwise fall back to
    // the first known account.
    const previous = store.get(currentUserAtom);
    const nextCurrent =
      (previous && usersValue.find((u) => u.daemonId === previous.daemonId)) ||
      usersValue[0] ||
      null;
    store.set(currentUserAtom, nextCurrent);

    const currentReachable = nextCurrent
      ? (users.users.find((u) => u.daemonId === nextCurrent.daemonId)
          ?.reachable ?? true)
      : true;
    store.set(serverReachableAtom, currentReachable);
  }

  /**
   * On launch, reopen the workspace the user last had open (priority 1) so the
   * app lands directly in the workspace explorer. Only restores when the
   * account is still known and the workspace still exists locally on disk;
   * otherwise it's left to the dashboard/sign-in routing. Uses the daemon's
   * local workspace list so it works even when the remote server is down.
   */
  private async restoreLastOpenedWorkspace(
    client: Awaited<ReturnType<typeof CreateDaemonClient>>,
  ): Promise<void> {
    const last = getLastOpenedWorkspace();
    if (!last) return;

    const users = store.get(usersAtom) || [];
    const user = users.find((u) => u.daemonId === last.daemonId);
    if (!user) return;

    try {
      const localWorkspaces = await client.workspaces.ops.list.local.query({
        daemonId: last.daemonId,
      });
      store.set(workspacesAtom, localWorkspaces.workspaces);

      const workspace = localWorkspaces.workspaces.find(
        (w) => w.id === last.workspaceId,
      );
      if (!workspace || !existsSync(workspace.localPath)) {
        // No longer available; clear the stale pointer so we don't keep trying.
        setLastOpenedWorkspace(null);
        return;
      }

      // Make the workspace's account active so workspace ops target it, then
      // open it without pushing a renderer navigation (the launch router reads
      // currentWorkspaceAtom and routes to /workspace itself).
      store.set(currentUserAtom, user);
      await this.selectWorkspace(workspace, { navigate: false });
    } catch (error) {
      console.error("Failed to restore last opened workspace:", error);
    }
  }

  /**
   * Runs a browser (device-code) sign-in. Progress goes to pendingLoginAtom
   * rather than currentUserAtom, so adding an account from the Manage
   * Accounts dialog doesn't switch away from the active account until the
   * new one is authorized. On success the new account becomes active.
   */
  private async handleLogin(data: Channels["auth:login"]): Promise<void> {
    const { daemonId } = data;
    const endpoint = data.endpoint.trim().replace(/\/+$/, "");
    const label = data.label?.trim() || null;

    // Cancelling (or starting another sign-in) replaces pendingLoginAtom, which
    // is how the polling below knows to stop.
    const isStillPending = () =>
      store.get(pendingLoginAtom)?.daemonId === daemonId;

    const setPending = (patch: Partial<PendingLogin>) => {
      if (!isStillPending()) return;
      store.set(pendingLoginAtom, {
        ...store.get(pendingLoginAtom)!,
        ...patch,
      });
    };

    const finish = (user: User) => {
      if (!isStillPending()) return;
      const nextUsers = (store.get(usersAtom) || [])
        .filter((u) => u.daemonId !== daemonId)
        .concat(user);
      store.set(usersAtom, nextUsers);
      store.set(currentUserAtom, user);
      store.set(serverReachableAtom, true);
      store.set(pendingLoginAtom, null);
    };

    store.set(pendingLoginAtom, {
      daemonId,
      endpoint,
      code: null,
      url: null,
      error: null,
    });

    if (this.isMocked) {
      const index = MockedData.availableUsers.findIndex(
        (i) => MockedData.users[i].endpoint === endpoint,
      );
      if (index < 0) {
        setPending({ error: `No mocked account for ${endpoint}` });
        return;
      }
      const user = MockedData.users[MockedData.availableUsers[index]];
      MockedData.availableUsers.splice(index, 1);

      setPending({
        code: "1234",
        url: "http://localhost:13000/settings/devices?code=1234",
      });

      setTimeout(() => {
        if (!isStillPending()) return;
        finish({ ...user, daemonId, label, reachable: true, auth: undefined });
        store.set(workspacesAtom, MockedData.workspaces);
        this.selectWorkspace(MockedData.workspaces[0]);
      }, 2000);
      return;
    }

    let client: Awaited<ReturnType<typeof CreateDaemonClient>>;
    try {
      client = await CreateDaemonClient();
      const loginResponse = await client.auth.login.mutate({
        endpoint,
        daemonId,
      });
      setPending({ code: loginResponse.code, url: loginResponse.url });
    } catch (error: any) {
      setPending({
        error: `Could not start sign-in with ${endpoint}: ${
          error?.message || "unknown error"
        }`,
      });
      return;
    }

    // Wait for the daemon to report the authorized user.
    for (let i = 0; i < 5 * 60; i++) {
      if (!isStillPending()) return;

      try {
        const { user } = await client.auth.getUser.query({ daemonId });

        if (label) {
          try {
            await client.auth.updateUser.mutate({
              daemonId,
              label,
              skipValidation: true,
            });
          } catch (error) {
            console.error("Failed to save account label:", error);
          }
        }

        finish({
          daemonId,
          endpoint,
          label,
          reachable: true,
          details: {
            id: user.id,
            email: user.email,
            name: user.name,
            username: user.username,
            image: user.image ?? null,
          },
          auth: undefined,
        });
        return;
      } catch {
        // Not authorized yet.
      }

      await new Promise<void>((resolve) => setTimeout(resolve, 1000));
    }

    setPending({ error: "Timed out waiting for device authorization." });
  }

  private async handleLoginCancel(
    data: Channels["auth:login:cancel"],
  ): Promise<void> {
    if (store.get(pendingLoginAtom)?.daemonId !== data.daemonId) return;
    store.set(pendingLoginAtom, null);

    // If the user confirmed in the browser just as they cancelled, the daemon
    // may already have saved a token; drop it so a half-added account doesn't
    // show up on the next launch.
    if (!this.isMocked) {
      try {
        const client = await CreateDaemonClient();
        await client.auth.logout.mutate({ daemonId: data.daemonId });
      } catch (error) {
        console.error("Failed to clean up cancelled sign-in:", error);
      }
    }
  }

  private async handleAccountUpdate(
    data: InvokeChannels["accounts:update"]["request"],
  ): Promise<InvokeChannels["accounts:update"]["response"]> {
    try {
      if (!this.isMocked) {
        const client = await CreateDaemonClient();
        await client.auth.updateUser.mutate(data);
        await this.loadUsers(client);
      } else {
        const patch = (u: User): User =>
          u.daemonId === data.daemonId
            ? {
                ...u,
                endpoint: data.endpoint?.trim() ?? u.endpoint,
                label:
                  data.label === undefined
                    ? u.label
                    : data.label?.trim() || null,
              }
            : u;
        store.set(usersAtom, (store.get(usersAtom) || []).map(patch));
        const current = store.get(currentUserAtom);
        if (current) store.set(currentUserAtom, patch(current));
      }
      return { ok: true };
    } catch (error: any) {
      return { ok: false, error: error?.message || "Failed to save account" };
    }
  }

  private async handleAccountAddWithToken(
    data: InvokeChannels["accounts:add-with-token"]["request"],
  ): Promise<InvokeChannels["accounts:add-with-token"]["response"]> {
    if (this.isMocked) {
      return { ok: false, error: "Not supported with mocked data" };
    }
    try {
      const client = await CreateDaemonClient();
      await client.auth.loginWithToken.mutate(data);
      await this.loadUsers(client);

      // Make the new account active, as a browser sign-in does.
      const added = (store.get(usersAtom) || []).find(
        (u) => u.daemonId === data.daemonId,
      );
      if (added) {
        store.set(currentUserAtom, added);
        store.set(serverReachableAtom, added.reachable ?? true);
      }
      return { ok: true };
    } catch (error: any) {
      return { ok: false, error: error?.message || "Failed to add account" };
    }
  }

  private async handleLogout(data: Channels["auth:logout"]): Promise<void> {
    try {
      if (!this.isMocked) {
        const client = await CreateDaemonClient();
        await client.auth.logout.mutate({ daemonId: data.daemonId });
      }

      const currentUsers = store.get(usersAtom) || [];
      const nextUsers = currentUsers.filter(
        (u) => u.daemonId !== data.daemonId,
      );
      store.set(usersAtom, nextUsers.length > 0 ? nextUsers : null);

      // Drop the persisted workspace pointer if it belonged to this account.
      const last = getLastOpenedWorkspace();
      if (last?.daemonId === data.daemonId) {
        setLastOpenedWorkspace(null);
      }

      const currentUser = store.get(currentUserAtom);
      if (currentUser?.daemonId === data.daemonId) {
        if (nextUsers.length > 0) {
          store.set(currentUserAtom, nextUsers[0]);
        } else {
          store.set(currentUserAtom, null);
          store.set(workspacesAtom, null);
          store.set(currentWorkspaceAtom, null);
          store.set(dashboardOrgsAtom, []);
          store.set(dashboardReposAtom, []);
        }
      }

      if (this.webContents) {
        ipcSend(this.webContents, "auth:logout:success", null);
        // With no accounts left there's nothing for the dashboard to show.
        if (nextUsers.length === 0) {
          ipcSend(this.webContents, "set-renderer-url", { url: "/login" });
        }
      }
    } catch (error: any) {
      if (this.webContents) {
        ipcSend(this.webContents, "auth:logout:error", {
          message: error?.message || "Failed to logout",
        });
      }
    }
  }

  private async handleUnlinkWorkspace(
    data: Channels["workspace:unlink"],
  ): Promise<void> {
    try {
      const currentUser = store.get(currentUserAtom);
      if (!currentUser) {
        throw new Error("No user selected");
      }

      if (!this.isMocked) {
        const client = await CreateDaemonClient();
        await client.workspaces.ops.remove.mutate({
          daemonId: currentUser.daemonId,
          workspaceId: data.workspaceId,
        });
      }

      const currentWorkspaces = store.get(workspacesAtom) || [];
      const nextWorkspaces = currentWorkspaces.filter(
        (ws) => ws.id !== data.workspaceId,
      );
      store.set(workspacesAtom, nextWorkspaces);

      const activeWorkspace = store.get(currentWorkspaceAtom);
      if (activeWorkspace?.id === data.workspaceId) {
        store.set(currentWorkspaceAtom, null);
      }

      // Don't try to reopen a workspace we just unlinked.
      const last = getLastOpenedWorkspace();
      if (last?.workspaceId === data.workspaceId) {
        setLastOpenedWorkspace(null);
      }

      if (this.webContents) {
        ipcSend(this.webContents, "workspace:unlink:success", {
          workspaceId: data.workspaceId,
        });
      }
    } catch (error: any) {
      if (this.webContents) {
        ipcSend(this.webContents, "workspace:unlink:error", {
          message: error?.message || "Failed to unlink workspace",
        });
      }
    }
  }

  private async handleRenameWorkspace(
    data: Channels["workspace:rename"],
  ): Promise<void> {
    const name = data.name.trim();
    try {
      const currentUser = store.get(currentUserAtom);
      if (!currentUser) {
        throw new Error("No user selected");
      }
      if (name === "") {
        throw new Error("Workspace name cannot be empty");
      }

      if (!this.isMocked) {
        const client = await CreateDaemonClient();
        await client.workspaces.ops.rename.mutate({
          daemonId: currentUser.daemonId,
          workspaceId: data.workspaceId,
          name,
        });
      }

      store.set(
        workspacesAtom,
        (store.get(workspacesAtom) || []).map((ws) =>
          ws.id === data.workspaceId ? { ...ws, name } : ws,
        ),
      );

      const activeWorkspace = store.get(currentWorkspaceAtom);
      if (activeWorkspace?.id === data.workspaceId) {
        store.set(currentWorkspaceAtom, { ...activeWorkspace, name });
      }

      if (this.webContents) {
        ipcSend(this.webContents, "workspace:rename:success", {
          workspaceId: data.workspaceId,
          name,
        });
      }
    } catch (error: any) {
      if (this.webContents) {
        ipcSend(this.webContents, "workspace:rename:error", {
          workspaceId: data.workspaceId,
          message: error?.message || "Failed to rename workspace",
        });
      }
    }
  }

  private async refreshDashboard(
    data: Channels["dashboard:refresh"],
  ): Promise<void> {
    if (!this.isMocked) {
      if (!data.daemonId) {
        store.set(dashboardOrgsAtom, []);
        store.set(dashboardReposAtom, []);
        return;
      }

      const client = await CreateDaemonClient();

      const orgs = await client.orgs.list.query({ daemonId: data.daemonId });
      store.set(dashboardOrgsAtom, orgs.orgs);

      if (!data.orgId) {
        store.set(dashboardReposAtom, []);
        return;
      }

      const reposResponse = await client.repos.list.query({
        daemonId: data.daemonId,
        orgId: data.orgId,
      });
      store.set(dashboardReposAtom, reposResponse.repos);

      const workspacesResponse = await client.workspaces.ops.list.local.query({
        daemonId: data.daemonId,
      });

      store.set(workspacesAtom, workspacesResponse.workspaces);
    }
  }

  private async workspaceCreate(
    data: Channels["workspace:create"],
  ): Promise<void> {
    if (!this.isMocked) {
      const currentUser = store.get(currentUserAtom);

      if (!currentUser) {
        store.set(dashboardNewWorkspaceProgressAtom, {
          complete: true,
          error: "User not selected",
        });

        return;
      }

      store.set(dashboardNewWorkspaceProgressAtom, {
        complete: false,
        error: "",
      });

      const client = await CreateDaemonClient();

      const workspaceResponse = await client.workspaces.ops.create.mutate({
        daemonId: currentUser.daemonId,
        ...data,
      });

      await this.refreshDashboard({
        daemonId: currentUser.daemonId,
        orgId: workspaceResponse.workspace.orgId,
      });

      store.set(dashboardNewWorkspaceProgressAtom, {
        complete: true,
        error: "",
      });
    }
  }

  private async selectWorkspace(
    workspace: Workspace,
    options?: { navigate?: boolean },
  ): Promise<void> {
    const navigate = options?.navigate ?? true;

    store.set(currentWorkspaceAtom, workspace);
    store.set(workspaceDirectoriesAtom, {
      [workspace.localPath]: {
        children: [],
        containsChanges: false,
      },
    });

    // Remember this as the workspace to reopen on next launch.
    setLastOpenedWorkspace({
      daemonId: workspace.daemonId,
      workspaceId: workspace.id,
    });

    // Clear previous sync state
    store.set(workspaceSyncStatusAtom, null);
    store.set(workspaceSyncPreviewAtom, null);
    store.set(workspaceConflictsAtom, null);
    store.set(resolveConfirmSuppressedAtom, null);
    store.set(workspaceNestedAtom, []);

    this.workspaceRefresh();

    // Fetch sync status and resolve confirm suppression in background
    this.workspaceSyncStatus(true);
    this.getResolveConfirmSuppressed();

    if (navigate && this.webContents) {
      ipcSend(this.webContents, "set-renderer-url", {
        url: "/workspace",
      });
    }
  }

  private async workspaceHistory(): Promise<void> {
    const currentWorkspace = store.get(currentWorkspaceAtom);

    if (!currentWorkspace) {
      return;
    }

    const client = await CreateDaemonClient();

    const changelists = await client.workspaces.history.get.query({
      daemonId: currentWorkspace.daemonId,
      workspaceId: currentWorkspace.id,
    });

    store.set(workspaceHistoryAtom, changelists);
  }

  private async workspaceHistoryViewChanges(
    data: Channels["workspace:history:view-changes"],
  ): Promise<void> {
    const currentWorkspace = store.get(currentWorkspaceAtom);
    if (!currentWorkspace) return;

    if (this.isMocked) {
      store.set(changelistChangesAtom, {
        changelistNumber: data.changelistNumber,
        message: "Mock changelist",
        user: "mock@user.com",
        date: new Date(),
        files: [],
        selectedFilePath: null,
        diffContent: null,
      });
      return;
    }

    const currentUser = store.get(currentUserAtom);
    if (!currentUser) return;

    try {
      const client = await CreateDaemonClient();

      const files = await client.workspaces.history.changelistFiles.query({
        daemonId: currentUser.daemonId,
        workspaceId: currentWorkspace.id,
        changelistNumber: data.changelistNumber,
      });

      // Find the changelist metadata from history
      const history = store.get(workspaceHistoryAtom);
      const changelist = history?.find(
        (cl) => cl.number === data.changelistNumber,
      );

      store.set(changelistChangesAtom, {
        changelistNumber: data.changelistNumber,
        message: changelist?.message || "",
        user: changelist?.user?.email || "Unknown",
        date: changelist ? new Date(changelist.createdAt) : new Date(),
        files,
        selectedFilePath: null,
        diffContent: null,
      });
    } catch (error) {
      console.error("Failed to fetch changelist files:", error);
      store.set(changelistChangesAtom, {
        changelistNumber: data.changelistNumber,
        message: "",
        user: "Unknown",
        date: new Date(),
        files: [],
        selectedFilePath: null,
        diffContent: null,
      });
    }
  }

  private async workspaceHistorySelectFile(
    data: Channels["workspace:history:select-file"],
  ): Promise<void> {
    const currentWorkspace = store.get(currentWorkspaceAtom);
    const currentChanges = store.get(changelistChangesAtom);
    if (!currentWorkspace || !currentChanges || this.isMocked) return;

    const currentUser = store.get(currentUserAtom);
    if (!currentUser) return;

    try {
      const client = await CreateDaemonClient();

      // Find the parent changelist number from history
      const history = store.get(workspaceHistoryAtom);
      const changelist = history?.find(
        (cl) => cl.number === currentChanges.changelistNumber,
      );
      const previousChangelistNumber = changelist?.parentNumber ?? null;

      const rawResult = await client.workspaces.history.fileDiff.query({
        daemonId: currentUser.daemonId,
        workspaceId: currentWorkspace.id,
        filePath: data.filePath,
        changelistNumber: currentChanges.changelistNumber,
        previousChangelistNumber,
      });

      const diffContent = await readDiffFromPaths(rawResult);

      store.set(changelistChangesAtom, {
        ...currentChanges,
        selectedFilePath: data.filePath,
        diffContent,
      });
    } catch (error) {
      console.error("Failed to get file diff:", error);
    }
  }

  private async fileHistory(data: Channels["file:history"]): Promise<void> {
    const currentWorkspace = store.get(currentWorkspaceAtom);

    if (!currentWorkspace) {
      return;
    }

    if (this.isMocked) {
      // Mock data for testing
      store.set(fileHistoryAtom, {
        filePath: data.path,
        entries: [],
        selectedChangelistNumber: null,
        diffContent: null,
      });
      return;
    }

    const currentUser = store.get(currentUserAtom);
    if (!currentUser) {
      return;
    }

    try {
      const client = await CreateDaemonClient();

      const fileHistoryEntries = await client.workspaces.history.file.query({
        daemonId: currentUser.daemonId,
        workspaceId: currentWorkspace.id,
        filePath: data.path,
        count: 50,
      });

      store.set(fileHistoryAtom, {
        filePath: data.path,
        entries: fileHistoryEntries.map((entry) => ({
          ...entry,
          changelist: {
            ...entry.changelist,
            createdAt: new Date(entry.changelist.createdAt),
            updatedAt: new Date(entry.changelist.updatedAt),
          },
        })),
        selectedChangelistNumber: null,
        diffContent: null,
      });
    } catch (error) {
      console.error("Failed to fetch file history:", error);
      store.set(fileHistoryAtom, {
        filePath: data.path,
        entries: [],
        selectedChangelistNumber: null,
        diffContent: null,
      });
    }
  }

  private async workspaceRefresh(): Promise<void> {
    console.log(
      "workspaceRefresh called, pendingChanges: ",
      store.get(workspacePendingChangesAtom),
    );

    const currentWorkspace = store.get(currentWorkspaceAtom);

    if (!currentWorkspace) {
      console.log("No current workspace, skipping refresh");
      return;
    }

    const client = await CreateDaemonClient();
    const pendingChanges = await client.workspaces.pending.refresh.query({
      daemonId: currentWorkspace.daemonId,
      workspaceId: currentWorkspace.id,
    });

    console.log("Fetched pending changes: ", pendingChanges);

    store.set(workspacePendingChangesAtom, pendingChanges || null);
    // A stage, unstage, or submit changes changelist membership too.
    await this.refreshPendingChangelists();
    await this.refreshNestedWorkspaces(currentWorkspace);

    // Reset workspaceDirectoriesAtom to trigger tree re-initialization
    store.set(workspaceDirectoriesAtom, {
      [currentWorkspace.localPath]: {
        children: [],
        containsChanges: false,
      },
    });
  }

  /**
   * Workspaces nested in this one and their pending change counts, shown
   * beside its pending changes so work there isn't forgotten. An older
   * daemon without the endpoint shows none.
   */
  private async refreshNestedWorkspaces(workspace: Workspace): Promise<void> {
    try {
      const client = await CreateDaemonClient();
      const nested = await client.workspaces.pending.nestedWorkspaces.query({
        daemonId: workspace.daemonId,
        workspaceId: workspace.id,
      });
      // Only for the workspace still selected.
      if (store.get(currentWorkspaceAtom)?.id === workspace.id) {
        store.set(workspaceNestedAtom, nested);
      }
    } catch (error) {
      console.error("Failed to fetch nested workspaces:", error);
      store.set(workspaceNestedAtom, []);
    }
  }

  private async workspaceRefreshIgnores(): Promise<void> {
    const currentWorkspace = store.get(currentWorkspaceAtom);

    if (!currentWorkspace) {
      return;
    }

    const client = await CreateDaemonClient();
    const pendingChanges =
      await client.workspaces.pending.rescanIgnoreFiles.query({
        daemonId: currentWorkspace.daemonId,
        workspaceId: currentWorkspace.id,
      });

    store.set(workspacePendingChangesAtom, pendingChanges || null);

    // Reset workspaceDirectoriesAtom to trigger tree re-initialization
    store.set(workspaceDirectoriesAtom, {
      [currentWorkspace.localPath]: {
        children: [],
        containsChanges: false,
      },
    });
  }

  private async workspacePull(data: Channels["workspace:pull"]): Promise<void> {
    const currentWorkspace = store.get(currentWorkspaceAtom);
    if (!currentWorkspace) {
      return;
    }

    if (this.isMocked) {
      return;
    }

    const currentUser = store.get(currentUserAtom);

    if (!currentUser) {
      throw new Error(
        "Could not find local user account; please try restarting the app",
      );
    }

    try {
      const client = await CreateDaemonClient();
      const { jobId } = await client.workspaces.sync.pull.mutate({
        daemonId: currentUser.daemonId,
        workspaceId: currentWorkspace.id,
        ...data,
      });

      const jobResult = await pollDaemonJob(client, jobId, (job) => {
        store.set(operationProgressAtom, {
          type: "pull",
          currentStep: job.currentStep ?? "",
          done: job.progress?.done ?? 0,
          total: job.progress?.total ?? 0,
          stepStartedAt: job.stepStartedAt,
        });
      });

      store.set(operationProgressAtom, null);

      if (jobResult.status === "failed") {
        throw new Error(jobResult.error ?? "Pull failed");
      }

      const mergeResult = jobResult.result as {
        cleanMerges: string[];
        conflictMerges: string[];
      } | null;

      // Refresh sync status after successful pull
      this.workspaceSyncStatus(true);

      // Notify renderer of merge results (clean + conflict merges)
      if (
        this.webContents &&
        mergeResult &&
        (mergeResult.cleanMerges.length > 0 ||
          mergeResult.conflictMerges.length > 0)
      ) {
        ipcSend(this.webContents, "workspace:pull:merge-result", {
          cleanMerges: mergeResult.cleanMerges,
          conflictMerges: mergeResult.conflictMerges,
        });
      }
    } catch (error: any) {
      store.set(operationProgressAtom, null);
      const message = error?.message || "An unknown error occurred during pull";
      if (message.includes("conflicting file")) {
        // Extract conflict paths from error message
        const pathsMatch = message.match(/: ([^]+)$/);
        const conflictPaths = pathsMatch
          ? pathsMatch[1].split(", ").map((p: string) => p.trim())
          : [];
        if (this.webContents) {
          ipcSend(this.webContents, "workspace:pull:conflict-error", {
            message,
            conflictPaths,
          });
        }
      }
      throw error;
    }
  }

  /**
   * Stage files, optionally into a feature branch's bucket.
   *
   * The daemon also moves each file's claim onto that branch, so staged-ness
   * and destination stay one fact rather than two that can disagree.
   */
  private async workspaceStage(
    data: Channels["workspace:stage"],
  ): Promise<void> {
    const currentWorkspace = store.get(currentWorkspaceAtom);
    const currentUser = store.get(currentUserAtom);
    if (!currentWorkspace || !currentUser || this.isMocked) return;

    try {
      const client = await CreateDaemonClient();
      await client.workspaces.pending.stage.mutate({
        daemonId: currentUser.daemonId,
        workspaceId: currentWorkspace.id,
        paths: data.paths,
        ...(data.branchName ? { branchName: data.branchName } : {}),
        changelistId: data.changelistId ?? null,
      });
      this.workspaceRefresh();
    } catch (error: any) {
      if (this.webContents) {
        ipcSend(this.webContents, "workspace:submit:error", {
          message: error?.message || "Failed to stage files",
        });
      }
    }
  }

  /**
   * The untracked pending rows at or under `rawPath`, for staging from the
   * workspace explorer, which cannot tell a new folder from a tracked one.
   *
   * The daemon reports an untracked folder as one collapsed row, so a path
   * at or inside such a row is returned as is (staging a folder stages its
   * non-ignored contents); otherwise every untracked row below it is. Tracked
   * files are left out: staging one is a decision about a change, not about
   * whether the file belongs in the repo.
   */
  private untrackedPathsAt(rawPath: string): string[] {
    const files = store.get(workspacePendingChangesAtom)?.files ?? {};
    const target = rawPath.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    const isUntrackedRow = (p: string) =>
      files[p]?.status === FileStatus.Local && !files[p]?.staged;

    for (let p = target; p; p = p.slice(0, Math.max(0, p.lastIndexOf("/")))) {
      if (isUntrackedRow(p)) return [target];
    }

    const prefix = `${target}/`;
    return Object.keys(files).filter(
      (p) => (target === "" || p.startsWith(prefix)) && isUntrackedRow(p),
    );
  }

  /** Re-reads the workspace's pending changelists into their atom. */
  private async refreshPendingChangelists(): Promise<void> {
    const currentWorkspace = store.get(currentWorkspaceAtom);
    if (!currentWorkspace || this.isMocked) return;

    try {
      const client = await CreateDaemonClient();
      store.set(
        workspacePendingChangelistsAtom,
        await client.workspaces.pending.listChangelists.query({
          daemonId: currentWorkspace.daemonId,
          workspaceId: currentWorkspace.id,
        }),
      );
    } catch (error) {
      // Not worth failing a refresh over: files just show in their defaults.
      console.error("Failed to load pending changelists:", error);
    }
  }

  /**
   * Runs one pending-changelist edit, then refreshes the list. A failure is
   * shown the way stage and submit failures are.
   */
  private async pendingChangelistCall(
    action: string,
    call: (
      client: Awaited<ReturnType<typeof CreateDaemonClient>>,
      ids: { daemonId: string; workspaceId: string },
    ) => Promise<unknown>,
  ): Promise<void> {
    const currentWorkspace = store.get(currentWorkspaceAtom);
    if (!currentWorkspace || this.isMocked) return;

    try {
      const client = await CreateDaemonClient();
      await call(client, {
        daemonId: currentWorkspace.daemonId,
        workspaceId: currentWorkspace.id,
      });
      await this.refreshPendingChangelists();
    } catch (error: any) {
      if (this.webContents) {
        ipcSend(this.webContents, "workspace:submit:error", {
          message: error?.message || `Failed to ${action} pending changelist`,
        });
      }
    }
  }

  private async workspaceUnstage(
    data: Channels["workspace:unstage"],
  ): Promise<void> {
    const currentWorkspace = store.get(currentWorkspaceAtom);
    const currentUser = store.get(currentUserAtom);
    if (!currentWorkspace || !currentUser || this.isMocked) return;

    try {
      const client = await CreateDaemonClient();
      await client.workspaces.pending.unstage.mutate({
        daemonId: currentUser.daemonId,
        workspaceId: currentWorkspace.id,
        paths: data.paths,
      });
      this.workspaceRefresh();
    } catch (error: any) {
      if (this.webContents) {
        ipcSend(this.webContents, "workspace:submit:error", {
          message: error?.message || "Failed to unstage files",
        });
      }
    }
  }

  private async workspaceSubmit(
    data: Channels["workspace:submit"],
  ): Promise<void> {
    const currentWorkspace = store.get(currentWorkspaceAtom);
    if (!currentWorkspace) {
      return;
    }

    if (this.isMocked) {
      // Simulate success for mock mode
      if (this.webContents) {
        ipcSend(this.webContents, "workspace:submit:success", null);
      }
      return;
    }

    const currentUser = store.get(currentUserAtom);

    if (!currentUser) {
      if (this.webContents) {
        ipcSend(this.webContents, "workspace:submit:error", {
          message:
            "Could not find local user account; please try restarting the app",
        });
      }
      return;
    }

    try {
      const client = await CreateDaemonClient();
      const payload = {
        daemonId: currentUser.daemonId,
        workspaceId: currentWorkspace.id,
        ...data,
      };
      console.log("Submitting with data: ", payload);
      console.log(JSON.stringify(payload, null, 2));
      const { jobId } = await client.workspaces.pending.submit.mutate(payload);

      const jobResult = await pollDaemonJob(client, jobId, (job) => {
        store.set(operationProgressAtom, {
          type: "submit",
          currentStep: job.currentStep ?? "",
          done: job.progress?.done ?? 0,
          total: job.progress?.total ?? 0,
          stepStartedAt: job.stepStartedAt,
        });
      });

      store.set(operationProgressAtom, null);

      if (jobResult.status === "failed") {
        throw new Error(jobResult.error ?? "Submit failed");
      }

      if (this.webContents) {
        ipcSend(this.webContents, "workspace:submit:success", null);
      }
    } catch (error: any) {
      store.set(operationProgressAtom, null);
      const message =
        error?.message || "An unknown error occurred during submit";
      if (this.webContents) {
        if (
          message.includes("conflicting file") ||
          message.includes("merge conflicts")
        ) {
          const pathsMatch = message.match(/: ([^]+)$/);
          const conflictPaths = pathsMatch
            ? pathsMatch[1].split(", ").map((p: string) => p.trim())
            : [];
          ipcSend(this.webContents, "workspace:submit:conflict-error", {
            message,
            conflictPaths,
          });
        }
        ipcSend(this.webContents, "workspace:submit:error", {
          message,
        });
      }
    }
  }

  private async workspaceCreateLabel(
    data: Channels["workspace:create-label"],
  ): Promise<void> {
    const currentWorkspace = store.get(currentWorkspaceAtom);
    if (!currentWorkspace) return;

    const currentUser = store.get(currentUserAtom);
    if (!currentUser) {
      if (this.webContents) {
        ipcSend(this.webContents, "workspace:create-label:error", {
          message:
            "Could not find local user account; please try restarting the app",
        });
      }
      return;
    }

    try {
      const client = await CreateDaemonClient();
      await client.workspaces.labels.create.mutate({
        daemonId: currentUser.daemonId,
        workspaceId: currentWorkspace.id,
        name: data.name,
        changelistNumber: data.changelistNumber,
      });

      if (this.webContents) {
        ipcSend(this.webContents, "workspace:create-label:success", null);
      }
    } catch (error: any) {
      if (this.webContents) {
        ipcSend(this.webContents, "workspace:create-label:error", {
          message:
            error?.message || "An unknown error occurred creating the label",
        });
      }
    }
  }

  private async workspaceGetLabels(): Promise<void> {
    const currentWorkspace = store.get(currentWorkspaceAtom);
    if (!currentWorkspace) return;

    const currentUser = store.get(currentUserAtom);
    if (!currentUser) {
      if (this.webContents) {
        ipcSend(this.webContents, "workspace:labels:error", {
          message:
            "Could not find local user account; please try restarting the app",
        });
      }
      return;
    }

    try {
      const client = await CreateDaemonClient();
      const labels = await client.workspaces.labels.list.query({
        daemonId: currentUser.daemonId,
        workspaceId: currentWorkspace.id,
      });

      store.set(workspaceLabelsAtom, labels as any);

      if (this.webContents) {
        ipcSend(this.webContents, "workspace:labels:data", {
          labels: labels as any,
        });
      }
    } catch (error: any) {
      if (this.webContents) {
        ipcSend(this.webContents, "workspace:labels:error", {
          message:
            error?.message || "An unknown error occurred fetching labels",
        });
      }
    }
  }

  private async workspaceDeleteLabel(
    data: Channels["workspace:delete-label"],
  ): Promise<void> {
    const currentWorkspace = store.get(currentWorkspaceAtom);
    if (!currentWorkspace) return;

    const currentUser = store.get(currentUserAtom);
    if (!currentUser) {
      if (this.webContents) {
        ipcSend(this.webContents, "workspace:delete-label:error", {
          message:
            "Could not find local user account; please try restarting the app",
        });
      }
      return;
    }

    try {
      const client = await CreateDaemonClient();
      await client.workspaces.labels.delete.mutate({
        daemonId: currentUser.daemonId,
        workspaceId: currentWorkspace.id,
        labelId: data.labelId,
      });

      if (this.webContents) {
        ipcSend(this.webContents, "workspace:delete-label:success", null);
      }
    } catch (error: any) {
      if (this.webContents) {
        ipcSend(this.webContents, "workspace:delete-label:error", {
          message:
            error?.message || "An unknown error occurred deleting the label",
        });
      }
    }
  }

  private async workspaceRenameLabel(
    data: Channels["workspace:rename-label"],
  ): Promise<void> {
    const currentWorkspace = store.get(currentWorkspaceAtom);
    if (!currentWorkspace) return;

    const currentUser = store.get(currentUserAtom);
    if (!currentUser) {
      if (this.webContents) {
        ipcSend(this.webContents, "workspace:rename-label:error", {
          message:
            "Could not find local user account; please try restarting the app",
        });
      }
      return;
    }

    try {
      const client = await CreateDaemonClient();
      await client.workspaces.labels.rename.mutate({
        daemonId: currentUser.daemonId,
        workspaceId: currentWorkspace.id,
        labelId: data.labelId,
        name: data.newName,
      });

      if (this.webContents) {
        ipcSend(this.webContents, "workspace:rename-label:success", null);
      }
    } catch (error: any) {
      if (this.webContents) {
        ipcSend(this.webContents, "workspace:rename-label:error", {
          message:
            error?.message || "An unknown error occurred renaming the label",
        });
      }
    }
  }

  private async workspaceChangeLabelChangelist(
    data: Channels["workspace:change-label-changelist"],
  ): Promise<void> {
    const currentWorkspace = store.get(currentWorkspaceAtom);
    if (!currentWorkspace) return;

    const currentUser = store.get(currentUserAtom);
    if (!currentUser) {
      if (this.webContents) {
        ipcSend(this.webContents, "workspace:change-label-changelist:error", {
          message:
            "Could not find local user account; please try restarting the app",
        });
      }
      return;
    }

    try {
      const client = await CreateDaemonClient();
      await client.workspaces.labels.changeChangelist.mutate({
        daemonId: currentUser.daemonId,
        workspaceId: currentWorkspace.id,
        labelId: data.labelId,
        number: data.newNumber,
      });

      if (this.webContents) {
        ipcSend(
          this.webContents,
          "workspace:change-label-changelist:success",
          null,
        );
      }
    } catch (error: any) {
      if (this.webContents) {
        ipcSend(this.webContents, "workspace:change-label-changelist:error", {
          message:
            error?.message ||
            "An unknown error occurred changing the label changelist",
        });
      }
    }
  }

  // ─── Branch Handlers ──────────────────────────────────────────

  private async workspaceGetBranches(): Promise<void> {
    const currentWorkspace = store.get(currentWorkspaceAtom);
    if (!currentWorkspace) return;

    const currentUser = store.get(currentUserAtom);
    if (!currentUser) return;

    try {
      const client = await CreateDaemonClient();
      const result = await client.workspaces.branches.list.query({
        daemonId: currentUser.daemonId,
        workspaceId: currentWorkspace.id,
        includeArchived: true,
      });

      store.set(workspaceBranchesAtom, result as any);

      if (this.webContents) {
        ipcSend(this.webContents, "workspace:branches:data", null);
      }
    } catch (error: any) {
      console.error("Failed to get branches:", error);
    }
  }

  private async workspaceCreateBranch(
    data: Channels["workspace:create-branch"],
  ): Promise<void> {
    const currentWorkspace = store.get(currentWorkspaceAtom);
    if (!currentWorkspace) return;

    const currentUser = store.get(currentUserAtom);
    if (!currentUser) {
      if (this.webContents) {
        ipcSend(this.webContents, "workspace:create-branch:error", {
          message:
            "Could not find local user account; please try restarting the app",
        });
      }
      return;
    }

    try {
      const client = await CreateDaemonClient();
      await client.workspaces.branches.create.mutate({
        daemonId: currentUser.daemonId,
        workspaceId: currentWorkspace.id,
        name: data.name,
        headNumber: data.headNumber,
        type: data.type,
        parentBranchName: data.parentBranchName,
      });

      if (this.webContents) {
        ipcSend(this.webContents, "workspace:create-branch:success", null);
      }
    } catch (error: any) {
      if (this.webContents) {
        ipcSend(this.webContents, "workspace:create-branch:error", {
          message:
            error?.message || "An unknown error occurred creating the branch",
        });
      }
    }
  }

  /**
   * Records the branch state a switch or activation left the workspace in.
   * The daemon decides whether it was a domain switch or an overlay
   * activation and returns the resulting state either way.
   */
  private applyBranchState(result: {
    domainBranchName: string;
    activeBranches: string[];
  }): void {
    const currentWorkspace = store.get(currentWorkspaceAtom);
    if (!currentWorkspace) return;

    const updatedWorkspace = {
      ...currentWorkspace,
      domainBranchName: result.domainBranchName,
      activeBranches: result.activeBranches,
    };
    store.set(currentWorkspaceAtom, updatedWorkspace);

    // Also update in the workspaces list
    const workspaces = store.get(workspacesAtom);
    if (workspaces) {
      store.set(
        workspacesAtom,
        workspaces.map((w) =>
          w.id === currentWorkspace.id ? updatedWorkspace : w,
        ),
      );
    }

    // Clear stale state for the new branch
    store.set(workspaceHistoryAtom, null);
    store.set(workspaceSyncStatusAtom, null);
    store.set(workspaceSyncPreviewAtom, null);
    // Fetched again at once: the status is also what reports a branch that
    // was merged or deleted, and its banner should clear with the switch.
    void this.workspaceSyncStatus(true);
  }

  /**
   * Retargets a numbered changelist at another branch. The branch may be
   * created (off the domain root, at the changelist this workspace is synced
   * to) and activated on the way, so "this work needs its own branch" is one
   * step rather than three.
   */
  private async pendingChangelistSetBranch(
    data: Channels["workspace:pending-cl:set-branch"],
  ): Promise<void> {
    await this.pendingChangelistCall("move", async (client, ids) => {
      const workspace = store.get(currentWorkspaceAtom);
      if (!workspace) return;

      if (data.createBranch) {
        // No head given: the daemon starts it at the changelist this
        // workspace is synced to, so activating it pulls nothing.
        await client.workspaces.branches.create.mutate({
          ...ids,
          name: data.branchName,
          type: "FEATURE",
          parentBranchName: workspace.domainBranchName,
        });
      }

      if (
        data.branchName !== workspace.domainBranchName &&
        !workspace.activeBranches.includes(data.branchName)
      ) {
        this.applyBranchState(
          await client.workspaces.branches.switch.mutate({
            ...ids,
            branchName: data.branchName,
          }),
        );
      }

      await client.workspaces.pending.setChangelistBranch.mutate({
        ...ids,
        changelistId: data.changelistId,
        branchName: data.branchName,
      });
      await this.workspaceRefresh();
    });
  }

  private async workspaceSwitchBranch(
    data: Channels["workspace:select-branch"],
  ): Promise<void> {
    const currentWorkspace = store.get(currentWorkspaceAtom);
    if (!currentWorkspace) return;

    const currentUser = store.get(currentUserAtom);
    if (!currentUser) {
      if (this.webContents) {
        ipcSend(this.webContents, "workspace:select-branch:error", {
          message:
            "Could not find local user account; please try restarting the app",
        });
      }
      return;
    }

    try {
      const client = await CreateDaemonClient();
      const result = await client.workspaces.branches.switch.mutate({
        daemonId: currentUser.daemonId,
        workspaceId: currentWorkspace.id,
        branchName: data.name,
      });
      this.applyBranchState(result);

      if (this.webContents) {
        ipcSend(this.webContents, "workspace:select-branch:success", {
          branchName: result.branchName,
          domainBranchName: result.domainBranchName,
          activeBranches: result.activeBranches,
        });
      }
    } catch (error: any) {
      if (this.webContents) {
        ipcSend(this.webContents, "workspace:select-branch:error", {
          message:
            error?.message || "An unknown error occurred switching branches",
        });
      }
    }
  }

  private async workspaceArchiveBranch(
    data: Channels["workspace:archive-branch"],
  ): Promise<void> {
    const currentWorkspace = store.get(currentWorkspaceAtom);
    if (!currentWorkspace) return;

    const currentUser = store.get(currentUserAtom);
    if (!currentUser) return;

    try {
      const client = await CreateDaemonClient();
      await client.workspaces.branches.archive.mutate({
        daemonId: currentUser.daemonId,
        workspaceId: currentWorkspace.id,
        branchName: data.branchName,
      });

      if (this.webContents) {
        ipcSend(this.webContents, "workspace:archive-branch:success", null);
      }
    } catch (error: any) {
      if (this.webContents) {
        ipcSend(this.webContents, "workspace:archive-branch:error", {
          message:
            error?.message || "An unknown error occurred archiving the branch",
        });
      }
    }
  }

  private async workspaceUnarchiveBranch(
    data: Channels["workspace:unarchive-branch"],
  ): Promise<void> {
    const currentWorkspace = store.get(currentWorkspaceAtom);
    if (!currentWorkspace) return;

    const currentUser = store.get(currentUserAtom);
    if (!currentUser) return;

    try {
      const client = await CreateDaemonClient();
      await client.workspaces.branches.unarchive.mutate({
        daemonId: currentUser.daemonId,
        workspaceId: currentWorkspace.id,
        branchName: data.branchName,
      });

      if (this.webContents) {
        ipcSend(this.webContents, "workspace:unarchive-branch:success", null);
      }
    } catch (error: any) {
      if (this.webContents) {
        ipcSend(this.webContents, "workspace:unarchive-branch:error", {
          message:
            error?.message ||
            "An unknown error occurred unarchiving the branch",
        });
      }
    }
  }

  private async workspaceDeleteBranch(
    data: Channels["workspace:delete-branch"],
  ): Promise<void> {
    const currentWorkspace = store.get(currentWorkspaceAtom);
    if (!currentWorkspace) return;

    const currentUser = store.get(currentUserAtom);
    if (!currentUser) {
      if (this.webContents) {
        ipcSend(this.webContents, "workspace:delete-branch:error", {
          message:
            "Could not find local user account; please try restarting the app",
        });
      }
      return;
    }

    try {
      const client = await CreateDaemonClient();
      await client.workspaces.branches.delete.mutate({
        daemonId: currentUser.daemonId,
        workspaceId: currentWorkspace.id,
        branchName: data.branchName,
        discardUnmerged: data.discardUnmerged ?? false,
      });

      if (this.webContents) {
        ipcSend(this.webContents, "workspace:delete-branch:success", null);
      }
    } catch (error: any) {
      if (this.webContents) {
        ipcSend(this.webContents, "workspace:delete-branch:error", {
          message:
            error?.message || "An unknown error occurred deleting the branch",
        });
      }
    }
  }

  private async workspaceUpdateBranch(
    data: Channels["workspace:update-branch"],
  ): Promise<void> {
    const currentWorkspace = store.get(currentWorkspaceAtom);
    const currentUser = store.get(currentUserAtom);
    if (!currentWorkspace || !currentUser) {
      if (this.webContents) {
        ipcSend(this.webContents, "workspace:update-branch:error", {
          message:
            "Could not find the workspace or local user account; please try restarting the app",
          conflicts: false,
        });
      }
      return;
    }

    try {
      const client = await CreateDaemonClient();
      const result = await client.workspaces.branches.updateFromParent.mutate({
        daemonId: currentUser.daemonId,
        workspaceId: currentWorkspace.id,
        branchName: data.branchName,
        ...(data.resolvedInLatest && { resolvedInLatest: true }),
      });
      if (this.webContents) {
        ipcSend(this.webContents, "workspace:update-branch:success", {
          message:
            result.status === "up-to-date"
              ? `${data.branchName} already has everything its parent has.`
              : `Brought ${result.applied} change(s) from its parent into ${data.branchName} (CL #${result.number}).`,
        });
      }
    } catch (error: any) {
      if (this.webContents) {
        ipcSend(this.webContents, "workspace:update-branch:error", {
          message:
            error?.message || "An unknown error occurred updating the branch",
          conflicts: /changed on both/.test(error?.message ?? ""),
        });
      }
    }
  }

  private async workspaceMergeBranch(
    data: Channels["workspace:merge-branch"],
  ): Promise<void> {
    const currentWorkspace = store.get(currentWorkspaceAtom);
    if (!currentWorkspace) return;

    const currentUser = store.get(currentUserAtom);
    if (!currentUser) {
      if (this.webContents) {
        ipcSend(this.webContents, "workspace:merge-branch:error", {
          message:
            "Could not find local user account; please try restarting the app",
        });
      }
      return;
    }

    try {
      const client = await CreateDaemonClient();
      const result = await client.workspaces.branches.merge.mutate({
        daemonId: currentUser.daemonId,
        workspaceId: currentWorkspace.id,
        incomingBranchName: data.incomingBranchName,
      });

      if (this.webContents) {
        ipcSend(this.webContents, "workspace:merge-branch:success", {
          message: `Merged ${data.incomingBranchName} into ${currentWorkspace.domainBranchName} (CL #${result.mergeChangelist.number})`,
        });
      }
    } catch (error: any) {
      if (this.webContents) {
        ipcSend(this.webContents, "workspace:merge-branch:error", {
          message:
            error?.message || "An unknown error occurred merging the branch",
        });
      }
    }
  }

  private async workspaceGetDirectory(
    data: Channels["workspace:get-directory"],
  ): Promise<void> {
    const currentWorkspace = store.get(currentWorkspaceAtom);
    if (!currentWorkspace || !this.webContents) return;

    const dirPath = data.path;

    if (this.isMocked) {
      const dirEntries = await fs.readdir(
        path.join(currentWorkspace.localPath, dirPath),
        { withFileTypes: true },
      );
      const children = await Promise.all(
        dirEntries.map(async (entry) => {
          const entryPath = path.join(
            currentWorkspace.localPath,
            dirPath,
            entry.name,
          );
          const stats = await fs.stat(entryPath);

          const f: File = {
            path: entry.name,
            type: entry.isDirectory() ? FileType.Directory : FileType.Text, // Simplified for this example
            size: stats.size,
            modifiedAt: stats.mtimeMs,
            status: FileStatus.Unknown,
            id: null,
            changelist: null,
            claims: [],
            staged: false,
          };

          return f;
        }),
      );

      // Send the directory contents back to the renderer process
      ipcSend(this.webContents, "workspace:directory-contents", {
        path: dirPath,
        directory: {
          children,
          containsChanges: false,
        },
      });
    } else {
      const currentUser = store.get(currentUserAtom);

      if (!currentUser) {
        throw new Error(
          "Could not find local user account; please try restarting the app",
        );
      }

      const client = await CreateDaemonClient();
      const directoryResponse =
        await client.workspaces.pending.getDirectory.query({
          daemonId: currentUser.daemonId,
          workspaceId: currentWorkspace.id,
          path: data.path,
        });

      // Send the directory contents back to the renderer process
      ipcSend(this.webContents, "workspace:directory-contents", {
        path: dirPath,
        directory: directoryResponse,
      });
    }
  }

  private async workspaceGetDirectoryPending(
    data: Channels["workspace:get-directory-pending"],
  ): Promise<void> {
    const currentWorkspace = store.get(currentWorkspaceAtom);
    if (!currentWorkspace || !this.webContents) return;

    const dirPath = data.path;

    if (this.isMocked) {
      // Send empty response in mock mode
      ipcSend(this.webContents, "workspace:directory-pending-contents", {
        path: dirPath,
        directory: {
          children: [],
          containsChanges: false,
        },
      });
    } else {
      const currentUser = store.get(currentUserAtom);

      if (!currentUser) {
        throw new Error(
          "Could not find local user account; please try restarting the app",
        );
      }

      const client = await CreateDaemonClient();
      const directoryResponse =
        await client.workspaces.pending.getDirectoryPending.query({
          daemonId: currentUser.daemonId,
          workspaceId: currentWorkspace.id,
          path: data.path,
        });

      ipcSend(this.webContents, "workspace:directory-pending-contents", {
        path: dirPath,
        directory: directoryResponse,
      });
    }
  }

  private async workspaceDiffFile(
    data: Channels["workspace:diff:file"],
  ): Promise<void> {
    const currentWorkspace = store.get(currentWorkspaceAtom);
    if (!currentWorkspace) return;

    if (this.isMocked) {
      store.set(workspaceDiffAtom, {
        left: `hello world`,
        right: `hello checkpoint`,
      });
    } else {
      const currentUser = store.get(currentUserAtom);

      if (!currentUser) {
        throw new Error(
          "Could not find local user account; please try restarting the app",
        );
      }

      const client = await CreateDaemonClient();

      const diffResponse = await client.workspaces.pending.diffFile.query({
        daemonId: currentUser.daemonId,
        workspaceId: currentWorkspace.id,
        path: data.path,
      });

      store.set(workspaceDiffAtom, diffResponse);
    }
  }

  // ─── Sync Status & Preview ───────────────────────────────────────

  private async workspaceSyncStatus(forceRefresh: boolean): Promise<void> {
    const currentWorkspace = store.get(currentWorkspaceAtom);
    if (!currentWorkspace || this.isMocked) return;

    const currentUser = store.get(currentUserAtom);
    if (!currentUser) return;

    try {
      const client = await CreateDaemonClient();
      const syncStatus = await client.workspaces.sync.getSyncStatus.query({
        daemonId: currentUser.daemonId,
        workspaceId: currentWorkspace.id,
        forceRefresh,
      });

      store.set(workspaceSyncStatusAtom, {
        ...syncStatus,
        checkedAt: new Date(syncStatus.checkedAt),
      });
    } catch (error) {
      console.error("Failed to fetch sync status:", error);
    }
  }

  private async workspaceSyncPreview(): Promise<void> {
    const currentWorkspace = store.get(currentWorkspaceAtom);
    if (!currentWorkspace || this.isMocked) return;

    const currentUser = store.get(currentUserAtom);
    if (!currentUser) return;

    try {
      const client = await CreateDaemonClient();
      const preview = await client.workspaces.sync.getSyncPreview.query({
        daemonId: currentUser.daemonId,
        workspaceId: currentWorkspace.id,
      });

      store.set(workspaceSyncPreviewAtom, {
        syncStatus: {
          ...preview.syncStatus,
          checkedAt: new Date(preview.syncStatus.checkedAt),
        },
        changelists: preview.allFileChanges,
        allFileChanges: preview.allFileChanges,
        selectedFilePath: null,
        diffContent: null,
      });

      // Also update the sync status atom
      store.set(workspaceSyncStatusAtom, {
        ...preview.syncStatus,
        checkedAt: new Date(preview.syncStatus.checkedAt),
      });
    } catch (error) {
      console.error("Failed to fetch sync preview:", error);
    }
  }

  private async workspaceSyncPreviewSelectFile(
    data: Channels["workspace:sync-preview:select-file"],
  ): Promise<void> {
    const currentWorkspace = store.get(currentWorkspaceAtom);
    const currentPreview = store.get(workspaceSyncPreviewAtom);
    if (!currentWorkspace || !currentPreview || this.isMocked) return;

    const currentUser = store.get(currentUserAtom);
    if (!currentUser) return;

    try {
      const client = await CreateDaemonClient();

      // Find the latest changelist that modified this file
      let latestCl: number | null = null;
      let previousCl: number | null = null;

      for (const cl of currentPreview.allFileChanges) {
        const fileChange = cl.files.find((f) => f.path === data.filePath);
        if (fileChange) {
          if (latestCl === null || cl.changelistNumber > latestCl) {
            previousCl = latestCl;
            latestCl = cl.changelistNumber;
          }
        }
      }

      // If we didn't find a previous CL from the incoming changes,
      // use the local workspace's CL for this file
      if (previousCl === null && latestCl !== null) {
        const syncStatus = currentPreview.syncStatus;
        previousCl =
          syncStatus.localChangelistNumber > 0
            ? syncStatus.localChangelistNumber
            : null;

        // Check if the file has a specific local CL from outdated files
        const outdated = syncStatus.outdatedFiles?.find(
          (f) => f.path === data.filePath,
        );
        if (outdated) {
          previousCl = outdated.localChangelist;
        }
      }

      if (latestCl === null) {
        return;
      }

      const rawResult = await client.workspaces.history.fileDiff.query({
        daemonId: currentUser.daemonId,
        workspaceId: currentWorkspace.id,
        filePath: data.filePath,
        changelistNumber: latestCl,
        previousChangelistNumber: previousCl,
      });

      const diffContent = await readDiffFromPaths(rawResult);

      store.set(workspaceSyncPreviewAtom, {
        ...currentPreview,
        selectedFilePath: data.filePath,
        diffContent,
      });
    } catch (error) {
      console.error("Failed to get sync preview file diff:", error);
    }
  }

  private async workspaceCheckConflicts(): Promise<void> {
    const currentWorkspace = store.get(currentWorkspaceAtom);
    if (!currentWorkspace || this.isMocked) return;

    const currentUser = store.get(currentUserAtom);
    if (!currentUser) return;

    try {
      const client = await CreateDaemonClient();
      const conflicts = await client.workspaces.conflicts.check.query({
        daemonId: currentUser.daemonId,
        workspaceId: currentWorkspace.id,
      });

      store.set(workspaceConflictsAtom, conflicts);
    } catch (error) {
      console.error("Failed to check conflicts:", error);
    }
  }

  private async resolveConflicts(
    data: Channels["file:resolve-conflict"],
  ): Promise<void> {
    const currentWorkspace = store.get(currentWorkspaceAtom);
    if (!currentWorkspace || this.isMocked) return;

    const currentUser = store.get(currentUserAtom);
    if (!currentUser) return;

    try {
      const client = await CreateDaemonClient();
      const result = await client.workspaces.conflicts.resolve.mutate({
        daemonId: currentUser.daemonId,
        workspaceId: currentWorkspace.id,
        filePaths: data.paths,
      });

      // Notify renderer of success
      if (this.webContents) {
        ipcSend(this.webContents, "file:resolve-conflict:success", {
          resolvedPaths: result.resolvedPaths,
        });
      }

      // Refresh sync status and conflicts
      this.workspaceSyncStatus(true);
      this.workspaceCheckConflicts();

      // Refresh pending changes since file statuses may have changed
      this.workspaceRefresh();
    } catch (error: any) {
      console.error("Failed to resolve conflicts:", error);
      if (this.webContents) {
        ipcSend(this.webContents, "file:resolve-conflict:error", {
          message: error?.message || "Failed to resolve conflicts",
        });
      }
    }
  }

  private async getResolveConfirmSuppressed(): Promise<void> {
    const currentWorkspace = store.get(currentWorkspaceAtom);
    if (!currentWorkspace || this.isMocked) return;

    const currentUser = store.get(currentUserAtom);
    if (!currentUser) return;

    try {
      const client = await CreateDaemonClient();
      const result =
        await client.workspaces.conflicts.getResolveConfirmSuppressed.query({
          daemonId: currentUser.daemonId,
          workspaceId: currentWorkspace.id,
        });

      store.set(resolveConfirmSuppressedAtom, result);
    } catch (error) {
      console.error("Failed to get resolve confirm suppressed:", error);
    }
  }

  private async setResolveConfirmSuppressed(
    data: Channels["workspace:set-resolve-confirm-suppressed"],
  ): Promise<void> {
    const currentWorkspace = store.get(currentWorkspaceAtom);
    if (!currentWorkspace || this.isMocked) return;

    const currentUser = store.get(currentUserAtom);
    if (!currentUser) return;

    try {
      const client = await CreateDaemonClient();
      await client.workspaces.conflicts.setResolveConfirmSuppressed.mutate({
        daemonId: currentUser.daemonId,
        workspaceId: currentWorkspace.id,
        duration: data.duration,
      });

      // Refresh the suppressed state
      store.set(resolveConfirmSuppressedAtom, { suppressed: true });
    } catch (error) {
      console.error("Failed to set resolve confirm suppressed:", error);
    }
  }

  private initFileContextMenuHandlers(): void {
    // Open file with default application
    ipcOn(this.ipcMain, "file:open", async (_event, data) => {
      try {
        await shell.openPath(data.path);
      } catch (error) {
        console.error("Failed to open file:", error);
      }
    });

    // Open with... (shows system open with dialog)
    ipcOn(this.ipcMain, "file:open-with", async (_event, data) => {
      try {
        if (process.platform === "win32") {
          // On Windows, use OpenAs_RunDLL to show "Open with" dialog
          await execAsync(
            `rundll32.exe shell32.dll,OpenAs_RunDLL "${data.path}"`,
          );
        } else if (process.platform === "darwin") {
          // On macOS, use open -a to show application chooser
          await execAsync(`open -a "Choose Application" "${data.path}"`);
        } else {
          // On Linux, try xdg-open or show in file manager
          await shell.openPath(data.path);
        }
      } catch (error) {
        console.error("Failed to open with:", error);
      }
    });

    // Open in explorer/finder
    ipcOn(this.ipcMain, "file:open-in-explorer", async (_event, data) => {
      try {
        shell.showItemInFolder(data.path);
      } catch (error) {
        console.error("Failed to open in explorer:", error);
      }
    });

    // View file history
    ipcOn(this.ipcMain, "file:history", async (_event, data) => {
      this.fileHistory(data);
    });

    // Select a changelist in file history to view the diff
    ipcOn(
      this.ipcMain,
      "file:history:select-changelist",
      async (_event, data) => {
        const currentWorkspace = store.get(currentWorkspaceAtom);
        const currentFileHistory = store.get(fileHistoryAtom);

        if (!currentWorkspace || !currentFileHistory || this.isMocked) {
          return;
        }

        const currentUser = store.get(currentUserAtom);
        if (!currentUser) {
          return;
        }

        try {
          const client = await CreateDaemonClient();

          // Find the selected entry and the previous one
          const entries = currentFileHistory.entries;
          const selectedIndex = entries.findIndex(
            (e) => e.changelistNumber === data.changelistNumber,
          );

          if (selectedIndex === -1) {
            return;
          }

          const previousEntry =
            selectedIndex < entries.length - 1
              ? entries[selectedIndex + 1]
              : null;

          const rawResult = await client.workspaces.history.fileDiff.query({
            daemonId: currentUser.daemonId,
            workspaceId: currentWorkspace.id,
            filePath: currentFileHistory.filePath,
            changelistNumber: data.changelistNumber,
            previousChangelistNumber: previousEntry?.changelistNumber ?? null,
          });

          const diffContent = await readDiffFromPaths(rawResult);

          store.set(fileHistoryAtom, {
            ...currentFileHistory,
            selectedChangelistNumber: data.changelistNumber,
            diffContent,
          });
        } catch (error) {
          console.error("Failed to get file history diff:", error);
        }
      },
    );

    // Close file history view
    ipcOn(this.ipcMain, "file:history:close", async () => {
      store.set(fileHistoryAtom, null);
    });

    // Popout: get diff (used by popout windows with independent state)
    ipcHandle(this.ipcMain, "popout:get-diff", async (_event, data) => {
      const currentWorkspace = store.get(currentWorkspaceAtom);
      if (!currentWorkspace || this.isMocked) {
        return null;
      }

      const currentUser = store.get(currentUserAtom);
      if (!currentUser) {
        return null;
      }

      try {
        const client = await CreateDaemonClient();

        const rawResult = await client.workspaces.history.fileDiff.query({
          daemonId: currentUser.daemonId,
          workspaceId: currentWorkspace.id,
          filePath: data.filePath,
          changelistNumber: data.changelistNumber,
          previousChangelistNumber: data.previousChangelistNumber,
        });

        return await readDiffFromPaths(rawResult);
      } catch (error) {
        console.error("Failed to get popout diff:", error);
        return null;
      }
    });

    // Stage the new (untracked) files at a path, from the workspace explorer.
    // Staging is the only way a new file joins a submit.
    ipcOn(this.ipcMain, "file:stage-new", async (_event, data) => {
      const paths = this.untrackedPathsAt(data.path);
      if (paths.length > 0) {
        await this.workspaceStage({ paths });
      }
    });

    // Make a file executable (or not) in its next submit. On Windows, which
    // has no executable bit, this is the only way to.
    ipcOn(this.ipcMain, "file:set-executable", async (_event, data) => {
      const currentWorkspace = store.get(currentWorkspaceAtom);
      if (!currentWorkspace || this.isMocked) return;

      const currentUser = store.get(currentUserAtom);
      if (!currentUser) return;

      try {
        const client = await CreateDaemonClient();
        await client.workspaces.pending.setExecutable.mutate({
          daemonId: currentUser.daemonId,
          workspaceId: currentWorkspace.id,
          paths: [data.path],
          executable: data.executable,
        });
        this.workspaceRefresh();
      } catch (error) {
        console.error("Failed to set the executable bit:", error);
        if (this.webContents) {
          ipcSend(this.webContents, "file:set-executable:error", {
            message: error instanceof Error ? error.message : String(error),
          });
        }
      }
    });

    // Checkout file
    ipcOn(this.ipcMain, "file:checkout", async (_event, data) => {
      const currentWorkspace = store.get(currentWorkspaceAtom);
      if (!currentWorkspace || this.isMocked) return;

      const currentUser = store.get(currentUserAtom);
      if (!currentUser) return;

      try {
        const client = await CreateDaemonClient();

        // Check if the file is locked by another user
        if (data.checkForClaim) {
          const claims =
            await client.workspaces.pending.getClaimsForFiles.mutate({
              daemonId: currentUser.daemonId,
              workspaceId: currentWorkspace.id,
              filePaths: [data.path],
            });

          const heldByOther = claims.find(
            (c) => c.blocking && c.userId !== currentUser.details?.id,
          );

          if (heldByOther) {
            const displayName =
              heldByOther.user.name ||
              heldByOther.user.username ||
              heldByOther.user.email;
            if (this.webContents) {
              ipcSend(this.webContents, "file:checkout:claimed-warning", {
                path: data.path,
                claimedBy: displayName,
                branchName: heldByOther.branchName,
              });
            }
            return;
          }
        }

        await client.workspaces.pending.checkout.mutate({
          daemonId: currentUser.daemonId,
          workspaceId: currentWorkspace.id,
          path: data.path,
          forceExclusive: data.forceExclusive ?? false,
        });
        this.workspaceRefresh();
      } catch (error: any) {
        console.error("Failed to checkout:", error);
        if (this.webContents) {
          ipcSend(this.webContents, "file:checkout:error", {
            message: error?.message || "Failed to checkout file",
          });
        }
      }
    });

    // Undo checkout
    ipcOn(this.ipcMain, "file:release-claim", async (_event, data) => {
      const currentWorkspace = store.get(currentWorkspaceAtom);
      if (!currentWorkspace || this.isMocked) return;

      const currentUser = store.get(currentUserAtom);
      if (!currentUser) return;

      try {
        const client = await CreateDaemonClient();
        await client.workspaces.pending.releaseClaim.mutate({
          daemonId: currentUser.daemonId,
          workspaceId: currentWorkspace.id,
          path: data.path,
        });
        this.workspaceRefresh();
      } catch (error: any) {
        console.error("Failed to undo checkout:", error);
        if (this.webContents) {
          ipcSend(this.webContents, "file:checkout:error", {
            message: error?.message || "Failed to undo checkout",
          });
        }
      }
    });

    // Revert files (restore head content + undo checkout)
    ipcOn(this.ipcMain, "workspace:revert", async (_event, data) => {
      const currentWorkspace = store.get(currentWorkspaceAtom);
      if (!currentWorkspace || this.isMocked) return;

      const currentUser = store.get(currentUserAtom);
      if (!currentUser) return;

      try {
        const client = await CreateDaemonClient();
        await client.workspaces.pending.revertFiles.mutate({
          daemonId: currentUser.daemonId,
          workspaceId: currentWorkspace.id,
          filePaths: data.filePaths,
        });
        this.workspaceRefresh();
      } catch (error: any) {
        console.error("Failed to revert files:", error);
      }
    });

    // Revert only the files whose content matches their tracked version
    ipcOn(this.ipcMain, "workspace:revert-unchanged", async (_event, data) => {
      const currentWorkspace = store.get(currentWorkspaceAtom);
      if (!currentWorkspace || this.isMocked) return;

      const currentUser = store.get(currentUserAtom);
      if (!currentUser) return;

      try {
        const client = await CreateDaemonClient();
        await client.workspaces.pending.revertUnchanged.mutate({
          daemonId: currentUser.daemonId,
          workspaceId: currentWorkspace.id,
          filePaths: data.filePaths ?? undefined,
        });
        this.workspaceRefresh();
      } catch (error: any) {
        console.error("Failed to revert unchanged files:", error);
        if (this.webContents) {
          ipcSend(this.webContents, "workspace:submit:error", {
            message: error?.message || "Failed to revert unchanged files",
          });
        }
      }
    });

    // Add to ignored list
    ipcOn(this.ipcMain, "file:add-to-ignored", async (_event, data) => {
      const currentWorkspace = store.get(currentWorkspaceAtom);
      if (!currentWorkspace) return;

      try {
        const ignoreFilePath = path.join(
          currentWorkspace.localPath,
          ".chkignore",
        );
        let content = "";
        if (existsSync(ignoreFilePath)) {
          content = await fs.readFile(ignoreFilePath, "utf-8");
        }
        const newContent = content.trim() + "\n" + data.pattern + "\n";
        await fs.writeFile(ignoreFilePath, newContent, "utf-8");

        this.workspaceRefresh();
      } catch (error) {
        console.error("Failed to add to ignored list:", error);
      }
    });

    // Remove from ignored list
    ipcOn(this.ipcMain, "file:remove-from-ignored", async (_event, data) => {
      const currentWorkspace = store.get(currentWorkspaceAtom);
      if (!currentWorkspace) return;

      try {
        const ignoreFilePath = path.join(
          currentWorkspace.localPath,
          ".chkignore",
        );
        if (!existsSync(ignoreFilePath)) return;

        const content = await fs.readFile(ignoreFilePath, "utf-8");
        const lines = content
          .split("\n")
          .filter((line) => line.trim() !== data.pattern);
        await fs.writeFile(ignoreFilePath, lines.join("\n"), "utf-8");
        this.workspaceRefresh();
      } catch (error) {
        console.error("Failed to remove from ignored list:", error);
      }
    });

    // Add to hidden changes list
    ipcOn(this.ipcMain, "file:add-to-hidden", async (_event, data) => {
      const currentWorkspace = store.get(currentWorkspaceAtom);
      if (!currentWorkspace) return;

      try {
        const hiddenFilePath = path.join(
          currentWorkspace.localPath,
          ".chkhidden",
        );
        let content = "";
        if (existsSync(hiddenFilePath)) {
          content = await fs.readFile(hiddenFilePath, "utf-8");
        }
        const newContent = content.trim() + "\n" + data.pattern + "\n";
        await fs.writeFile(hiddenFilePath, newContent, "utf-8");
        this.workspaceRefresh();
      } catch (error) {
        console.error("Failed to add to hidden list:", error);
      }
    });

    // Remove from hidden changes list
    ipcOn(this.ipcMain, "file:remove-from-hidden", async (_event, data) => {
      const currentWorkspace = store.get(currentWorkspaceAtom);
      if (!currentWorkspace) return;

      try {
        const hiddenFilePath = path.join(
          currentWorkspace.localPath,
          ".chkhidden",
        );
        if (!existsSync(hiddenFilePath)) return;

        const content = await fs.readFile(hiddenFilePath, "utf-8");
        const lines = content
          .split("\n")
          .filter((line) => line.trim() !== data.pattern);
        await fs.writeFile(hiddenFilePath, lines.join("\n"), "utf-8");
        this.workspaceRefresh();
      } catch (error) {
        console.error("Failed to remove from hidden list:", error);
      }
    });

    // Copy full path
    ipcOn(this.ipcMain, "file:copy-full-path", async (_event, data) => {
      let pathToCopy = data.path;
      if (data.useBackslashes && process.platform === "win32") {
        pathToCopy = pathToCopy.replace(/\//g, "\\");
      } else if (!data.useBackslashes) {
        pathToCopy = pathToCopy.replace(/\\/g, "/");
      }
      clipboard.writeText(pathToCopy);
    });

    // Copy relative path
    ipcOn(this.ipcMain, "file:copy-relative-path", async (_event, data) => {
      const currentWorkspace = store.get(currentWorkspaceAtom);
      if (!currentWorkspace) return;

      let relativePath = path.relative(currentWorkspace.localPath, data.path);
      if (data.useBackslashes && process.platform === "win32") {
        relativePath = relativePath.replace(/\//g, "\\");
      } else if (!data.useBackslashes) {
        relativePath = relativePath.replace(/\\/g, "/");
      }
      clipboard.writeText(relativePath);
    });

    // Rename file (prompt for new name)
    ipcOn(this.ipcMain, "file:rename:prompt", async (event, data) => {
      // The rename dialog will be handled in the renderer
      // This is just for future reference if we need native dialogs
    });

    // Rename file (execute rename)
    ipcOn(this.ipcMain, "file:rename", async (event, data) => {
      try {
        const dir = path.dirname(data.path);
        const newPath = path.join(dir, data.newName);
        await fs.rename(data.path, newPath);
        if (this.webContents) {
          ipcSend(this.webContents, "file:rename:result", {
            success: true,
            newPath,
          });
        }
        this.workspaceRefresh();
      } catch (error: any) {
        if (this.webContents) {
          ipcSend(this.webContents, "file:rename:result", {
            success: false,
            error: error?.message || "Failed to rename file",
          });
        }
      }
    });

    // Delete to trash
    ipcOn(this.ipcMain, "file:delete-to-trash", async (_event, data) => {
      try {
        await shell.trashItem(data.path);
        this.workspaceRefresh();
      } catch (error) {
        console.error("Failed to move to trash:", error);
      }
    });

    // Force delete
    ipcOn(this.ipcMain, "file:force-delete", async (_event, data) => {
      try {
        const stat = await fs.stat(data.path);
        if (stat.isDirectory()) {
          await fs.rm(data.path, { recursive: true, force: true });
        } else {
          await fs.unlink(data.path);
        }
        this.workspaceRefresh();
      } catch (error) {
        console.error("Failed to delete:", error);
      }
    });
  }

  private initUpdateHandlers(): void {
    // Poll daemon for update status periodically
    const pollUpdateStatus = async (): Promise<void> => {
      try {
        const client = await CreateDaemonClient();
        const status = await client.updater.getStatus.query();

        const current = store.get(updateAtom);
        if (
          current.dismissed &&
          status.latestVersion === current.latestVersion
        ) {
          return; // User dismissed this version, don't re-show
        }

        const newStatus = status.updateAvailable ? "available" : "idle";
        store.set(updateAtom, {
          available: status.updateAvailable,
          currentVersion: status.currentVersion,
          latestVersion: status.latestVersion,
          status: status.downloading
            ? "downloading"
            : status.downloadedInstallerPath
              ? "ready"
              : newStatus,
          downloadProgress: status.downloadProgress,
          errorMessage: status.lastError,
          dismissed: current.dismissed,
          channel: status.channel,
        });
      } catch {
        // Daemon might not be running yet
      }
    };

    // Check every 30 minutes (daemon itself checks GitHub every 6 hours)
    setInterval(() => void pollUpdateStatus(), 30 * 60 * 1000);
    // Initial check after 10 seconds to let daemon start
    setTimeout(() => void pollUpdateStatus(), 10_000);

    ipcOn(this.ipcMain, "update:check", async () => {
      try {
        const client = await CreateDaemonClient();
        const status = await client.updater.checkNow.mutate();
        store.set(updateAtom, {
          available: status.updateAvailable,
          currentVersion: status.currentVersion,
          latestVersion: status.latestVersion,
          status: status.updateAvailable ? "available" : "idle",
          downloadProgress: 0,
          errorMessage: status.lastError,
          dismissed: false,
          channel: status.channel,
        });
      } catch (err: any) {
        const current = store.get(updateAtom);
        store.set(updateAtom, {
          ...current,
          status: "error",
          errorMessage: err?.message ?? "Update check failed",
        });
      }
    });

    ipcOn(this.ipcMain, "update:set-channel", async (_event, { channel }) => {
      try {
        const client = await CreateDaemonClient();
        // The daemon persists the choice and re-checks against the new stream
        // before returning, so this status is already for the new channel.
        const status = await client.updater.setChannel.mutate({ channel });
        store.set(updateAtom, {
          available: status.updateAvailable,
          currentVersion: status.currentVersion,
          latestVersion: status.latestVersion,
          status: status.updateAvailable ? "available" : "idle",
          downloadProgress: 0,
          errorMessage: status.lastError,
          // A different stream is a different offer, so an earlier dismissal
          // should not hide it.
          dismissed: false,
          channel: status.channel,
        });
      } catch (err: any) {
        const current = store.get(updateAtom);
        store.set(updateAtom, {
          ...current,
          status: "error",
          errorMessage: err?.message ?? "Failed to change update channel",
        });
      }
    });

    ipcOn(this.ipcMain, "update:download", async () => {
      try {
        store.set(updateAtom, {
          ...store.get(updateAtom),
          status: "downloading",
          downloadProgress: 0,
        });

        const client = await CreateDaemonClient();

        // Poll download progress
        const progressInterval = setInterval(async () => {
          try {
            const status = await client.updater.getStatus.query();
            const current = store.get(updateAtom);
            store.set(updateAtom, {
              ...current,
              downloadProgress: status.downloadProgress,
            });
          } catch {
            // ignore polling errors
          }
        }, 1000);

        const result = await client.updater.downloadUpdate.mutate();
        clearInterval(progressInterval);

        const current = store.get(updateAtom);
        if (result.success) {
          store.set(updateAtom, {
            ...current,
            status: "ready",
            downloadProgress: 100,
          });
        } else {
          store.set(updateAtom, {
            ...current,
            status: "error",
            errorMessage: "Download failed",
          });
        }
      } catch (err: any) {
        const current = store.get(updateAtom);
        store.set(updateAtom, {
          ...current,
          status: "error",
          errorMessage: err?.message ?? "Download failed",
        });
      }
    });

    ipcOn(this.ipcMain, "update:apply", async () => {
      try {
        const client = await CreateDaemonClient();
        await client.updater.applyUpdate.mutate();
      } catch (err: any) {
        const current = store.get(updateAtom);
        store.set(updateAtom, {
          ...current,
          status: "error",
          errorMessage: err?.message ?? "Failed to apply update",
        });
      }
    });

    ipcOn(this.ipcMain, "update:dismiss", async () => {
      const current = store.get(updateAtom);
      store.set(updateAtom, { ...current, dismissed: true });
    });
  }

  private initVersionCheckHandlers(): void {
    const VERSION_CHECK_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes

    const pollVersionCheck = async (): Promise<void> => {
      try {
        const client = await CreateDaemonClient();
        const versionInfo = await client.version.check.query();

        const result = checkApiVersionCompatibility(DAEMON_API, {
          current: versionInfo.daemonApi,
          minimum: versionInfo.minDaemonApi,
        });

        const current = store.get(versionCheckAtom);
        if (current.dismissed && current.status === result.status) {
          return;
        }

        store.set(versionCheckAtom, {
          status: result.status,
          message: result.status === "compatible" ? null : result.message,
          dismissed: current.dismissed && current.status === result.status,
        });
      } catch {
        // Daemon might not be running yet
      }
    };

    setInterval(() => void pollVersionCheck(), VERSION_CHECK_INTERVAL_MS);
    setTimeout(() => void pollVersionCheck(), 10_000);
  }
}
