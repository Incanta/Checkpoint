# Checkpoint JobDriver

## The CI agent bundle must be rebuilt by hand

CI does not build the JobDriver. The Horde integration workflow's lifecycle test downloads a prebuilt Horde agent zip, with this JobDriver inside, from the URL in the `HORDE_AGENT_URL` repo secret (a private DigitalOcean Space, because the zip is built from Epic's source). So a JobDriver change is not tested in CI until the zip is rebuilt and re-uploaded, and the lifecycle test keeps running the old JobDriver without saying so.

When a change you make needs a new zip, tell the user before you finish, in your closing message: say that the agent bundle needs rebuilding, why, and give them the steps below. Do not run the build yourself. They run it and upload the zip.

A new zip is needed after changing any of:

- anything under `jobdriver/`: `src/` (the materializer, `CheckpointCli.cs`), `patches/`, or `build.ps1`
- `scripts/build-agent-bundle.ps1`
- the Horde version: `HORDE_IMAGE` in `.github/workflows/horde-integration.yaml`, or the engine checkout the agent is built from. The agent and JobDriver must match the server's Horde release.

A new zip is not needed for the server plugin (`src/HordeServer.Checkpoint`, `src/Checkpoint.Api`), the CLI, or the daemon: CI builds those from the commit under test and points the agent at the CLI and daemon with `CHECKPOINT_CLI` and `CHECKPOINT_DAEMON_BIN`.

Steps for the user:

1. Build the bundle from the repo root:
   ```powershell
   ./src/clients/horde/scripts/build-agent-bundle.ps1 -EngineDir E:/epic/engine/UE_Incanta
   ```
2. Upload `src/clients/horde/artifacts/horde-agent-checkpoint_horde-<version>.zip` to the Space.
3. If the file name or URL changed (for example, a new Horde version), update the `HORDE_AGENT_URL` secret.

Rerun the Horde integration workflow only after the upload. Otherwise it tests the old JobDriver.
