# Checkpoint Horde Integration

Version control integration for Epic's [Unreal Horde](https://dev.epicgames.com/documentation/en-us/unreal-engine/horde-in-unreal-engine) build server: commit ingestion, build triggering, config-from-repo, and agent workspace sync backed by Checkpoint.

End-user setup docs live at `website/docusaurus/docs/integrations/horde.md`. This README covers development.

## Layout

- `src/Checkpoint.Api`: standalone C# client for the Checkpoint app server's tRPC + superjson API. No NuGet dependencies (it loads into the Horde server's assembly context, so any dependency could collide with server-shipped DLLs). Wire format reference: `src/clients/cli/daemon_client.hpp`.
- `src/HordeServer.Checkpoint`: the Horde server plugin. Registers an `IVersionControlService` named `Checkpoint` (streams opt in with `"vcs": "Checkpoint"`), an `IWorkspaceMessageEnricher` that stamps connection details onto agent workspace messages, the `checkpoint://` `IConfigSource`, a hosted service that keeps the placeholder Perforce cluster healthy for job dispatch, and `CheckpointBadgeService`, which mirrors UGS badges (BuildGraph labels with a UGS name, in templates with `showUgsBadges`) onto Checkpoint build badges so Team Sync shows build progress per changelist.
- `jobdriver`: sources and build script for the Checkpoint-extended JobDriver. Horde's agent-side materializers are compiled into the JobDriver (no plugin loading), so `build.ps1` patches the stock JobDriver source in the engine checkout in place (two anchored edits documented in `patches/`), injects `CheckpointWorkspaceMaterializer`, publishes, and restores the engine tree. Build steps get `CHECKPOINT_ENDPOINT`, `CHECKPOINT_REPO`, `CHECKPOINT_BRANCH`, `CHECKPOINT_CLI`, `CHECKPOINT_DAEMONLESS`, and (when bundled) `CHECKPOINT_DAEMON_BIN`, so a step can run the CLI, for example `checkpoint artifact upload`. The token is deliberately not among them, because JobDriver writes step env vars to the job log unredacted; steps reuse the login the sync stored in the agent user's `~/.checkpoint/auth.json`.
- `scripts`: `repack-agent.ps1` swaps the JobDriver folder inside a stock agent tool zip; `deploy-tool.ps1` uploads the result as a new agent tool deployment; `build-agent-bundle.ps1` builds a whole portable agent from the engine's Horde source with the Checkpoint JobDriver inside (the server image ships no agent), which the CI lifecycle test downloads.
- `tests`: `Checkpoint.Api.Tests` are offline golden-fixture wire tests; `Checkpoint.Integration.Tests` run against a live dev server when `CHECKPOINT_TEST_ENDPOINT`/`CHECKPOINT_TEST_TOKEN` are set; `lifecycle` is the end-to-end Team Sync + Horde test (see below).

## Building

Requires an Unreal Engine checkout containing Horde source (Horde 5.8 era) and a .NET 10 SDK. If no system SDK is installed, the scripts fall back to the engine-bundled one at `Engine/Binaries/ThirdParty/DotNet/10.0`.

```powershell
$env:HORDE_ENGINE_DIR = "E:/epic/engine/UE_Incanta"
./build.ps1              # server plugin -> artifacts/server (2 DLLs)
./jobdriver/build.ps1    # patched JobDriver -> artifacts/jobdriver/JobDriver
```

To build everything in one step, drop the CD-built CLI zip at `artifacts/checkpoint-cli-win32-x64.zip` and run `./scripts/build-release.ps1 -EngineDir E:/epic/engine/UE_Incanta`. It cleans `artifacts/` (keeping `checkpoint-cli-*.zip`), runs both builds, and bundles the CLI into the JobDriver. Copy the two DLLs from `artifacts/server` to the Horde server, and run `repack-agent.ps1` (which reads `artifacts/jobdriver/JobDriver` directly) for agents. Add `-Package` to also produce the distributable release zip via `package-release.ps1`; its Horde version defaults to the engine's `Build.version` Major.Minor (override with `-HordeVersion`).

The server plugin can also build without an engine checkout, against the assemblies of an installed Horde server. Set `HORDE_ASSEMBLIES_DIR` to the server's directory (for example `/app` copied out of the `ghcr.io/epicgames/horde-server` image) and run `./build.sh` or `dotnet build`. This compiles against exactly the binaries the plugin will load into, and it is how CI builds it. The JobDriver still needs the engine checkout.

`Checkpoint.Api` builds standalone (no engine needed):

```powershell
dotnet build src/Checkpoint.Api/Checkpoint.Api.csproj
dotnet test tests/Checkpoint.Api.Tests/Checkpoint.Api.Tests.csproj
```

## Deploying to a Docker Horde server

The recommended path for a containerized (usually Linux) Horde server is to bind-mount the two plugin DLLs into the container. The assemblies are portable .NET, so building them on a Windows workstation is fine. Horde's image runs `dotnet HordeServer.dll` from `/app` and only scans that directory for `HordeServer.*.dll`, so mount each file individually into `/app`. Do not mount a directory over `/app`, which would hide the server itself.

Copy `artifacts/server/*.dll` to the host (for example with `scp` to `/opt/horde/plugins`), then mount them read-only:

```yaml
# docker-compose.yml
services:
  horde-server:
    volumes:
      - /opt/horde/plugins/HordeServer.Checkpoint.dll:/app/HordeServer.Checkpoint.dll:ro
      - /opt/horde/plugins/Checkpoint.Api.dll:/app/Checkpoint.Api.dll:ro
```

or with `docker run`:

```sh
docker run ... \
  -v /opt/horde/plugins/HordeServer.Checkpoint.dll:/app/HordeServer.Checkpoint.dll:ro \
  -v /opt/horde/plugins/Checkpoint.Api.dll:/app/Checkpoint.Api.dll:ro \
  <horde-server-image>
```

Then enable the plugin in the server config and set `CHECKPOINT_API_TOKEN` in the container environment (see `website/docusaurus/docs/integrations/horde.md`), and recreate the container. The plugin binds Horde's assemblies exactly, so when you upgrade the Horde image, rebuild the DLLs against the matching engine checkout and replace the files on the host before restarting.

## Integration tests

`Checkpoint.Integration.Tests` has two suites:

- `LiveServerTests`: the API client against a live Checkpoint app.
- `HordeServerTests`: the plugin inside a real Horde server. They read a Checkpoint stream through Horde's `/api/v1/streams/{id}/changes` endpoints, which go through the plugin's commit collection, and compare history, descriptions, authors, files, and code/content tags with what the Checkpoint API reports.

Each test skips when its environment variables are unset. With `CHECKPOINT_TEST_REQUIRE_LIVE=1` a missing variable fails the test instead, which is what CI uses.

### In CI

`.github/workflows/horde-integration.yaml` runs both suites, plus `Checkpoint.Api.Tests`. It pulls `ghcr.io/epicgames/horde-server` (pinned in the workflow's `HORDE_IMAGE`), builds the plugin against the image's `/app`, starts the Checkpoint services, and seeds `horde-ci-org/horde-ci-repo` with `scripts/ci/seed-horde-repo.mjs`. Then it starts Horde with MongoDB, Redis, the plugin DLLs mounted, and the config in `tests/ci/horde-data`. Pulling Epic's image needs the `HORDE_IMAGE_TOKEN` secret (a `read:packages` PAT from a GitHub account linked to Epic) and the `HORDE_IMAGE_USER` variable (that account's username).

### Locally

Start a dev server at the repo root (`node dev.js`), create an org/repo with some submitted changelists, mint an API token, then:

```powershell
$env:CHECKPOINT_TEST_ENDPOINT = "http://localhost:13000"
$env:CHECKPOINT_TEST_TOKEN = "<api token>"
$env:CHECKPOINT_TEST_REPO_ID = "<repo id>"
dotnet test tests/Checkpoint.Integration.Tests/Checkpoint.Integration.Tests.csproj
```

For `HordeServerTests`, also run a Horde server with the plugin and a Checkpoint stream for that repo, and set `HORDE_TEST_ENDPOINT` (for example `http://localhost:13340`) and `HORDE_TEST_STREAM_ID`. `ChangeDetailsMatchCheckpoint` and `CommitTagsFollowChangedFiles` look for the changelists that `scripts/ci/seed-horde-repo.mjs` creates, so seed the repo with that script.

## Lifecycle test

`tests/lifecycle/lifecycle-test.mjs` walks a typical Unreal workflow end to end with the engine simulated: three clients (A, a content creator; B, QA; C, a programmer who builds their own binaries) on Team Sync, a real Horde agent building a changelist that A submits, build badges appearing in Team Sync as the build starts and finishes, the build's binaries attached to the changelist and pulled by A and B but not C, B adding screenshots by hand that everyone gets, and A's good vote reaching B. The script's header lists the twelve steps.

`tests/lifecycle/repo` is the simulated project. Its `Engine/Build/BatchFiles/RunUAT.sh` stands in for UAT: it answers the JobDriver's BuildGraph export with a one-node graph (`Compile Game`, with a `Compile` badge over it), and when that node runs it writes fake binaries and uploads them with `checkpoint artifact upload <CL> --type binaries`. The node holds twice: before compiling until the file named by the agent's `LIFECYCLE_GATE_FILE` exists, so the test can see a build that has started but not finished, and after uploading until `<that file>.finish` exists, so the test can check that Team Sync withholds binaries whose `Compile` badge is still STARTING (the `binaries` channel's `requiredBadges`). `tests/ci/horde-data/checkpoint-ci-lifecycle.stream.json` is its Horde stream.

The script runs in two phases, `seed` (before Horde starts, so the stream's repo exists) and `run`, against the dev services, a Horde server with the plugin, and an agent enrolled in the `linux-ue5` pool with `LIFECYCLE_GATE_FILE` set.

## Versioning

`Version.g.cs` is generated from the repo-root `versions.json` by `scripts/set-version.js`. Release artifacts are built per supported Horde release (the plugin binds engine assemblies exactly): `checkpoint-horde-<clientVersion>_horde-<hordeVersion>.zip`.

## Horde version compatibility notes

Things to re-verify when moving to a new Horde release:

- The plugin scan pattern (`HordeServer.*.dll`) and `IPluginStartup`/`PluginAttribute` contracts.
- `IVersionControlService`/`ICommitCollection` signatures and `StreamConfig.VCS`/`RepositoryName`/`DefaultBranchName`.
- The `IWorkspaceMessageEnricher` hook in `JobTaskSource`.
- The BSON shape of the `perforce-server-list` singleton (used by `CheckpointClusterHealthService`); this is private to `PerforceLoadBalancer` and the highest-risk coupling.
- The two JobDriver patch anchors in `jobdriver/build.ps1` (`DriverApp.cs` DI registrations and `ConformExecutor.cs` workspace routing).
- Perforce-typed call sites that bypass the VCS abstraction (for example `JobService` chained jobs with `useDefaultChangeForTemplate`).
