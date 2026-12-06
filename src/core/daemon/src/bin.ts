import { InitApi } from "./api/index.js";
import { getInFlight, getLastActivityMs } from "./api/activity.js";
import { DaemonManager } from "./daemon-manager.js";
import { DaemonConfig } from "./daemon-config.js";
import { getUpdater } from "./updater.js";
import { ApiVersionChecker } from "./api-version-checker.js";
import { McpManager } from "./mcp-server.js";

interface CliArgs {
  ephemeral: boolean;
  workspace: string | null;
  port: number;
  idleTimeoutMs: number;
  handshakePath: string | null;
}

function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = {
    ephemeral: false,
    workspace: null,
    port: 0,
    idleTimeoutMs: 45_000,
    handshakePath: null,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const takeValue = (): string => {
      const value = argv[i + 1];
      if (value === undefined) {
        throw new Error(`Missing value for ${arg}`);
      }
      i++;
      return value;
    };

    switch (arg) {
      case "--ephemeral":
        args.ephemeral = true;
        break;
      case "--workspace":
        args.workspace = takeValue();
        break;
      case "--port":
        args.port = parseInt(takeValue(), 10);
        break;
      case "--idle-timeout":
        args.idleTimeoutMs = parseInt(takeValue(), 10);
        break;
      case "--handshake":
        args.handshakePath = takeValue();
        break;
      default:
        // Ignore unknown args (e.g. the bundle path passed by the launcher).
        break;
    }
  }

  return args;
}

(async (): Promise<void> => {
  const args = parseArgs(process.argv.slice(2));
  const manager = DaemonManager.Get();

  // On Linux, Node's recursive fs.watch throws from its own event handler when
  // it cannot watch a new folder (ENOSPC past the inotify watch limit), where
  // no try/catch or "error" listener can see it. The manager restarts the
  // watcher instead of losing the daemon. Anything else still ends the process
  // the way an unhandled exception would.
  process.on("uncaughtException", (err) => {
    if (manager.handleUncaughtWatchError(err)) return;
    console.error(err);
    process.exit(1);
  });

  // A pull or submit still running gets a moment to finish. One cut off
  // anyway is recovered on the next start (see interrupted-pull.ts).
  const SHUTDOWN_GRACE_MS = 20_000;

  const shutdown = async (): Promise<void> => {
    await manager.waitForVcsIdle(SHUTDOWN_GRACE_MS);
    await manager.shutdown();
    process.exit(0);
  };

  if (args.ephemeral) {
    // --workspace is optional: auth/version-only invocations (login, accounts)
    // run a workspace-less ephemeral daemon.
    await manager.initEphemeral(args.workspace);
    await InitApi({
      ephemeral: true,
      port: args.port,
      handshakePath: args.handshakePath ?? undefined,
    });

    // Self-terminate once idle: no in-flight requests and no activity within
    // the idle window. This gives warm reuse for back-to-back CLI commands
    // while guaranteeing the process eventually exits.
    const checkIntervalMs = Math.max(
      1_000,
      Math.min(5_000, Math.floor(args.idleTimeoutMs / 3)),
    );
    const idleTimer = setInterval(() => {
      if (getInFlight() > 0) return;
      if (Date.now() - getLastActivityMs() >= args.idleTimeoutMs) {
        clearInterval(idleTimer);
        void shutdown();
      }
    }, checkIntervalMs);
    idleTimer.unref?.();

    process.on("SIGINT", () => void shutdown());
    process.on("SIGTERM", () => void shutdown());
    return;
  }

  await manager.init();
  await InitApi();

  // Start the opt-in MCP server if enabled in daemon.json. A failure here
  // (e.g. port in use) is reported via mcp.getStatus and must not take the
  // daemon down.
  if ((await DaemonConfig.Get()).mcp?.enabled) {
    try {
      await McpManager.Get().start();
    } catch (e) {
      console.error("Failed to start MCP server:", e);
    }
  }

  // Start the auto-update checker after the API is ready. The channel is a
  // persisted user choice (daemon.json), overridable per-process with
  // CHECKPOINT_UPDATE_CHANNEL for testing a stream without rewriting config.
  const configuredChannel =
    process.env["CHECKPOINT_UPDATE_CHANNEL"] ??
    (await DaemonConfig.Get()).updates?.channel;
  const updater = getUpdater(
    configuredChannel === "nightly" || configuredChannel === "release"
      ? { channel: configuredChannel }
      : undefined,
  );
  updater.start();

  // Start the API version compatibility checker
  const versionChecker = ApiVersionChecker.Get();
  versionChecker.start();

  // Clean up updater on shutdown
  const residentShutdown = async (): Promise<void> => {
    updater.stop();
    versionChecker.stop();
    await McpManager.Get().stop();
    await manager.waitForVcsIdle(SHUTDOWN_GRACE_MS);
    await manager.shutdown();
    process.exit(0);
  };

  process.on("SIGINT", () => void residentShutdown());
  process.on("SIGTERM", () => void residentShutdown());
})();
