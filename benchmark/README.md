# VCS benchmark harness

Compares version-control systems on a large-asset workload by provisioning two
DigitalOcean droplets (a **server** and a **client**), driving a fixed sequence
of operations over SSH, and recording the durations (whole seconds) of the
operations that matter: staging, committing (where applicable), submitting, and
pulling into a fresh workspace.

The GitHub Actions runner is only a **coordinator**: it provisions, orchestrates
over SSH, collects timings, and tears the droplets down. The 50GB workload lives
on the droplets, never on the runner.

Scope today: five adapters are implemented end-to-end: **Checkpoint**, **Lore**
(Epic Games' Lore VCS), **Gitea** (git + Git LFS), **Perforce** (Helix Core),
and **Ark** (Ark VCS). See `adapters/*.sh`.

## How to run

1. Edit a config **profile**. Each profile is a version-controlled file named `config.<profile>.json` (e.g. `config.lyra.json`), and the run's methodology comes from the selected profile, not from free-form dispatch inputs. Copy an existing profile to `config.<name>.json` to make a new one. There is no special "default" file: the default profile is whichever name the workflow's `profile` input declares as its `default` (currently `lyra`). At run time the workflow copies the chosen profile to `config.json` (which is git-ignored, since it is a generated copy). Profile shape:

   ```json
   {
     "tarball_url": "https://<bucket>.<region>.digitaloceanspaces.com/<key>",
     "region": "sfo3",
     "droplet_size": "c-8",
     "data_volume_gb": 400,
     "server_volume_gb": 200,
     "resource_interval_s": 30,
     "chart_label_every": "minute",
     "small_change_file_large": "",
     "small_change_file_small": "",
     "vcs": ["checkpoint"],
     "checkpoint_version": "",
     "keep_droplets": false
   }
   ```

   - `tarball_url`: a **private** DigitalOcean Spaces object (virtual-hosted or path style). The client authenticates with the Spaces keys to download it.
   - `data_volume_gb`: size of the **client** volume (working copy plus per-VCS caches; LFS roughly doubles it for Gitea, and the fresh pull doubles it again).
   - `server_volume_gb`: size of the **server** volume mounted at `/data`, where every adapter keeps its backend storage (the submitted payload, stored once).
   - `client_swap_gb`: size (GiB) of a swap file enabled on the client before the run; `0` (default) disables it. Use this when a client process is OOM-killed on a large tree (notably the Lore CLI, whose peak memory scales with tree size and exposes no memory/concurrency tuning): swap lets it spill to disk and complete instead of being killed. The swap file lives on the `/data` volume. **Caveat:** swap is much slower than RAM, so any phase that actually touches it reports inflated timings, this keeps a run alive, it does not give a clean measurement. Prefer a larger `droplet_size` when you want accurate numbers.
   - `resource_interval_s`: how often (seconds) the CPU/RAM sampler polls both droplets across the full-tree publish (add + commit + submit). Default 30. Smaller values give finer-grained resource charts at the cost of more samples; values larger than the full-submit duration may yield no samples. Omitted = 30.
   - `chart_label_every`: x-axis labeling for the resource charts. `"minute"` (default) uses a continuous numeric time axis that Mermaid labels at round-minute marks (sample points are still plotted at their true times, but without a tick per sample); `"sample"` uses a categorical axis with a labeled tick at every sample (minutes, trailing zeros trimmed), denser but useful for short runs. Any other value falls back to `"minute"`.
   - `small_change_file_large` / `small_change_file_small`: relative paths (under the payload tree) of two files to make a ~100-byte change to after the initial submit, measured independently. For each, the run submits that change and records how many bytes the **server** store grew (delta/dedup efficiency). `small_change_file_large` should point at a **large** binary asset and `small_change_file_small` at a **small** file, so you can compare how each VCS handles a tiny edit to a big object vs a small one. Either may be empty to skip that variant. Metrics are namespaced per variant (`update_large_*` and `update_small_*`), and the submit of each is timed on its own phase (`update_large_submit` / `update_small_submit`). These stages do not affect the primary timing metrics. (The old single `small_change_file` key is still accepted as a fallback for `small_change_file_large`.)
   - `vcs`: list; each entry runs as an isolated matrix job with its own droplet pair.
   - `checkpoint_version`: empty builds the app + server images from the `HEAD` source on the server droplet (so the server matches the `HEAD` client; the daemon and app are version-coupled); set it to a released tag to pull the pinned GHCR server images instead.
   - `client_env`: optional object of extra environment variables for the Checkpoint client daemon, such as `{ "CHECKPOINT_PULL_PREFETCH_THREADS": "16" }` (the `titan-checkpoint-threads16` profile). Names must start with `CHECKPOINT_`, and values may hold only letters, digits, `.`, `_`, and `-`, since they reach a shell on the client. They are recorded in the timings' `meta.client_env` and listed under "Run metadata" in the summary. Other adapters ignore it.
   - `keep_droplets`: `true` skips teardown (for debugging). **This leaves both droplets, both volumes, and the VPC running and billing until you delete them manually.**

2. Commit the profile change (so the run is reproducible from history). To add a
   brand-new profile, also add its `<name>` to the `profile` input's `options`
   list in `.github/workflows/benchmark.yaml` so it appears in the dropdown.

3. Run the **VCS Benchmark** workflow (Actions tab, "Run workflow") and pick a
   profile from the **profile** dropdown (defaults to `lyra`). The only dispatch
   input is this profile selector; all run parameters still come from the
   committed profile file.

## Required repository secrets

| Secret                      | Purpose                                                                            |
| --------------------------- | ---------------------------------------------------------------------------------- |
| `DIGITALOCEAN_ACCESS_TOKEN` | doctl provisioning (droplets, volume, VPC, SSH key).                               |
| `SPACES_ACCESS_KEY_ID`      | DigitalOcean Spaces key (distinct from the API token) to read the private tarball. |
| `SPACES_SECRET_ACCESS_KEY`  | Spaces secret for the above.                                                       |

GHCR images (`ghcr.io/incanta/checkpoint-*`) are public, so no registry login is
needed.

## What the run does

1. **Provision** (`lib/provision.sh`): a VPC, two `ubuntu-24-04-x64` droplets in it, and two block-storage volumes, one attached to the client and one to the server, each mounted at `/data` on its droplet. All resources are tagged `bench-<run_id>-<attempt>-<vcs>`.
2. **Server setup** (Checkpoint): install Docker, point its `data-root` at the
   server volume (`/data/docker`) so the named volumes land there, then deploy
   the repo's `docker-compose/` bundle (app `:13000`, server `:13001`, Postgres)
   with the private IP templated in, secrets generated, and dev-login enabled.
   With no pinned `checkpoint_version`, the app + server images are built from
   the `HEAD` source on the droplet (so they match the `HEAD` client); a pinned
   version pulls the released GHCR images instead. Storage uses the default
   filer-stub mode.
3. **Client setup** (Checkpoint): build the CLI (CMake) and daemon (Node) from
   the repo source shipped via `git archive` of `HEAD`, start the daemon, then
   authenticate headlessly (devLogin to an API token, written to
   `~/.checkpoint/auth.json`) and create the org/repo. This mirrors
   `.github/workflows/test.yaml`.
4. **Payload**: download the Spaces tarball to `/data` and extract into the work
   tree (both timed, reported separately from the VCS operations).
5. **Benchmark** (timed): `add` + submit the ignore file, then `add` the full
   tree, `submit` it, run `status` on the clean tree (its own phase, not part of
   the submit total), and `pull` it into a fresh workspace. Across the whole
   full-tree publish (add + commit + submit), a lightweight sampler records
   whole-system CPU% and used RAM (GB) on both droplets every 30s (from `/proc`)
   for the resource charts. It spans all three phases because the heavy work
   lands in different phases per VCS (e.g. Lore commits locally then pushes in
   seconds). The pull is sampled again on its own (`pull_resources`).
6. **Pull verification** (right after the pull, untimed): a cheap deterministic
   fingerprint of the pulled tree, the sha256 of a sorted `path\tsize` manifest
   of every payload file (VCS metadata and per-VCS ignore/config files
   excluded). The same payload yields the same hash across all VCS, so a
   mismatch or a smaller file count flags a VCS that did not materialize the
   full content. Metadata only (no byte reads), so it is cheap; it catches
   missing/truncated/extra files. Step 8 checks the bytes.
7. **Small updates** (each variant only if its target is set): run up to two
   independent small-update measurements, one against `small_change_file_large`
   (label `large`) and one against `small_change_file_small` (label `small`). For
   each: measure the server store size, make a ~100-byte change to that file, then
   submit it. The submit is timed on its own (`update_large_submit` /
   `update_small_submit`). The server store is then measured again and the byte
   delta recorded (`update_large_delta_bytes` / `update_small_delta_bytes`). The
   storage measurement and settle wait stay outside the timer, so only the submit
   itself is timed and no other metric is affected. The `*_delta_bytes` value is a
   `du` of the whole server data-root, so it also catches Docker container logs,
   the app DB, and overlay churn, not just Checkpoint's content store. An adapter
   may additionally implement `adapter_storage_components` to break the delta into
   parts; the Checkpoint adapter does, recording
   `update_<label>_delta_content_store_total` (a clean number for just the backend
   content-store volume, excluding logs, the DB, and overlay) plus one
   `update_<label>_delta_<component>` per part of the repo's store: the Longtail
   content blocks, `versions` (the per-CL `.lvi` indexes), `tree` (the
   content-addressed state-tree blocks), and `store.lsi` (the global store index,
   rewritten in full each submit but overwritten in place, so its delta is ~0 on
   the local-FS stub). This attributes a small change's storage cost to content vs
   metadata instead of one opaque number, and comparing the `large` vs `small`
   variants shows whether a VCS's overhead scales with the edited file's size.
8. **Content verification** (after every timed phase, untimed): every payload file in the source tree and in the pulled tree is hashed with sha256 (in parallel, both trees at once), and the sorted `path\tsha256` lists are compared. Both sides skip VCS metadata, the per-VCS ignore/config files, the directories every adapter's ignore file excludes (`Binaries`, `Intermediate`, `DerivedDataCache`, `Saved`), and the two small-update targets (those steps edited them in the source after the pull). It runs last so its reads never warm the page cache for a timed phase. It costs one full read of each tree, a few minutes on the 50 GB payload. A mismatch, or a check that could not run, fails the run after the results are written, and the log lists the first differing entries (`<` source only, `>` pull only).
9. **Report**: Markdown tables in the job summary (including the pull-verification
   table, which should show identical hashes across VCS and a content match for each), plus Mermaid `xychart`
   resource graphs. Per VCS: CPU% and RAM, two line series each (blue = client,
   green = server; x-axis in minutes). In the **combined** summary (more than one
   VCS): four cross-VCS comparison charts (client CPU, client RAM, server CPU,
   server RAM), each overlaying one line per VCS against "% of task complete"
   (the full-submit window resampled 0-100%), so runs of different durations line
   up; a color/emoji legend maps each line to its VCS. Artifacts:
   `timings.<vcs>.json` (timings + embedded resource samples + verification) and
   `resources.<vcs>.json` (raw CPU/RAM samples).
10. **Teardown** (`lib/teardown.sh`): destroys everything by ID with a tag sweep
   backstop. Runs even on failure unless `keep_droplets` is true.

## Output schema (`timings.<vcs>.json`)

```json
{
  "vcs": "checkpoint",
  "phases": {
    "add_ignore": 1,
    "submit_ignore": 3,
    "add_all": 1240,
    "commit_all": null,
    "submit_all": 5102,
    "status": 30,
    "pull_elsewhere": 4310,
    "update_large_submit": 8,
    "update_small_submit": 2
  },
  "payload": { "payload_download": 600, "payload_extract": 120 },
  "storage": {
    "update_large_delta_bytes": 6291456,
    "update_large_delta_content_store_total": 870400,
    "update_large_delta_chunks": 65536,
    "update_large_delta_versions": 399000,
    "update_large_delta_tree": 393216,
    "update_large_delta_store.lsi": 0,
    "update_small_delta_bytes": 1048576,
    "update_small_delta_content_store_total": 12288,
    "update_small_delta_chunks": 4096,
    "update_small_delta_versions": 4096,
    "update_small_delta_tree": 4096,
    "update_small_delta_store.lsi": 0
  },
  "submit_stages": {
    "Indexing version": 312,
    "Writing blocks": 469,
    "Flushing uploads": 21,
    "Uploading to server": 1,
    "server: createChangelist": 46.5,
    "app: fileChange": 19.6
  },
  "pull_stages": {
    "native": 300.2,
    "nativeSteps: Downloading files": 290.4,
    "nativeResult: download": 290.1,
    "state": 4.1
  },
  "pull_counts": {
    "blocks": 5553,
    "jobThreads": 4,
    "prefetchPlanned": 9518,
    "prefetched": 9400,
    "prefetchHits": 9490,
    "prefetchDirect": 28
  },
  "resources": {
    "interval_s": 30,
    "client": [{ "t": 0, "cpu_pct": 80, "ram_gb": 3.1 }],
    "server": [{ "t": 0, "cpu_pct": 20, "ram_gb": 1.2 }]
  },
  "pull_resources": {
    "interval_s": 30,
    "client": [{ "t": 30, "cpu_pct": 95, "ram_gb": 3.0 }],
    "server": [{ "t": 30, "cpu_pct": 30, "ram_gb": 1.0 }]
  },
  "verify": {
    "pull_manifest_sha256": "…",
    "pull_file_count": 193925,
    "pull_bytes": 52821000000,
    "content_status": "MATCH",
    "content_source_sha256": "…",
    "content_pull_sha256": "…",
    "content_file_count": 193923,
    "content_differing_entries": 0
  },
  "meta": {
    "run_tag": "...",
    "region": "...",
    "droplet_size": "...",
    "recorded_at": "..."
  }
}
```

`commit_all` is `null` for Checkpoint because it has no separate local commit (`add` stages, `submit` publishes). **Lore** records `commit_all` as a real phase: `add` is `lore stage --scan .`, `commit_all` is `lore commit`, and `submit_all` is `lore push`.

`storage.update_delta_bytes` is the server store growth (bytes) from the ~100-byte change to `small_change_file`, measured as a `du` of the whole server data-root (so it also includes Docker logs, the app DB, and overlay churn). It is a storage measurement only (untimed), and is rendered as its own "Server storage delta" table with the Checkpoint comparison. The `storage` object is absent when `small_change_file` is empty. The other `update_delta_*` keys are the optional per-component breakdown described in step 7: `update_delta_content_store_total` is a clean total for just the backend content-store volume, and the remaining keys split that into content blocks, `versions` (`.lvi`), `tree` (state-tree blocks), and `store.lsi`. They are absent for adapters that do not implement `adapter_storage_components`; the summary table shows a blank cell for any VCS missing a given row.

`submit_stages` is a per-stage wall-clock breakdown (whole seconds) of the full-tree submit, so you can see where a large submit spends its time (indexing/hashing vs writing, compressing, and uploading blocks vs finalizing). For Checkpoint, the Checkpoint daemon emits a `[submit-timing]` line with the native submit's per-step durations; the harness reads it from the daemon log right after `submit_all` (so it reflects that submit, not the later small ones) via `adapter_record_submit_stages`, and the summary renders a "Submit stage breakdown" table with the most expensive stage first. Stage names come from the native layer and are dynamic. The object is absent for adapters that do not report it. Pair it with the resource charts to tell a CPU-bound submit (client CPU pegged during the long stage) from an I/O- or network-bound one. For Checkpoint it also holds the server's side of the final step: `server: ...` rows come from the core server's `[submit-server-timing]` line (version index check, block map check, index segment, and the call to the app) and `app: ...` rows from the app's `[submit-app-timing]` line (the steps of `createChangelist`), both read from the containers' logs, to 0.1s.

`pull_stages` is the same kind of breakdown for the pull into a fresh workspace, from the Checkpoint daemon's `[pull-timing]` line (to 0.1s): the daemon's own stages, `nativeSteps: ...` (how long each native step took, timed from polling), and `nativeResult: ...` (the native pass's own phase timings). The whole line is also printed in the job log. `pull_counts` holds that line's counts from the native pass, shown in a "Pull counts" table: `blocks`, `jobThreads` (Longtail's job threads, `CHECKPOINT_PULL_JOB_THREADS`, one per CPU by default), and the download read-ahead's settings and counters: `prefetchPlanned` (reads Longtail planned, one per job that reads a block, so above `blocks` when files share blocks), `prefetched` (blocks it downloaded ahead), `prefetchHits` and `prefetchDirect` (requests served from memory, and loaded by the job itself), `prefetchWaits`, `prefetchRefetched` (blocks downloaded again), `prefetchEvicted` (blocks taken out of memory before their last read), `prefetchSpilled` and `prefetchSpillLoads` (of those, blocks written to `.checkpoint/pull-spill` in the workspace and read back from there instead of downloaded again; `CHECKPOINT_PULL_PREFETCH_SPILL=0` turns this off; the budget is `CHECKPOINT_PULL_PREFETCH_MIB`, or `CHECKPOINT_PULL_PREFETCH_KIB` when set), `prefetchSpillFailed`, `prefetchSpillPeakMiB`, `prefetchUnused`, `prefetchStreams`, and `prefetchPeakMiB` (decompressed bytes in memory). `pull_resources` holds the CPU/RAM samples taken during the pull, charted under "Resource usage during pull".

## Lore adapter notes

- **Install**: prebuilt `lore` CLI and `loreserver` binaries from the public EpicGames/lore GitHub releases (the official `install.sh`), no build step.
- **Server**: `loreserver` runs non-demo from a small TOML config (cert + a node-local store under `/data/lore-store` on the server volume). QUIC and gRPC share `:41337`; HTTP health is `:41339/health_check`.
- **TLS**: the client URL uses the plain `lore://` scheme. Lore only verifies the server certificate when the scheme ends in `s` (`lores://`), so `lore://` skips verification, the same trust model the official quickstart uses. That avoids distributing a CA to reach the server over the private VPC IP. The server still presents a self-signed cert (private IP in the SAN).
- **Ignore file**: `.loreignore`, gitignore-style patterns.

## Gitea adapter notes

- **Install**: server is the official `gitea/gitea` Docker image (SQLite, LFS server on, install lock set); client uses `git` + `git-lfs` from apt.
- **Auth**: HTTP basic, stored once in `/root/.git-credentials` so neither `git` nor `git-lfs` prompts. The benchmark user is created with `gitea admin user create`; the repo is created over the API.
- **LFS**: large binary asset types (a representative Unreal set: `*.uasset`, `*.umap`, textures, audio, models, etc.) are routed through Git LFS via a committed `.gitattributes`. Source/config files stay as normal git objects, matching a real Unreal-on-git workflow. Files whose extensions are not in that list go through plain git, so adjust `.gitattributes` in the adapter if a payload has other large types.
- **Phases**: git separates local commit from network push, so all three are timed: `add_all` = `git add -A` (runs the LFS clean filter), `commit_all` = `git commit`, `submit_all` = `git push` (LFS objects upload here).
- **Disk**: git-lfs keeps a local object cache (`.git/lfs/objects`) on top of the working copy, so a tracked tree costs roughly 2x its size on the client, and the fresh pull doubles that again. Budget a larger `data_volume_gb` for Gitea than for Checkpoint/Lore at the same payload size. The server's repo + LFS storage (`/data/gitea`) lives on the server volume.

## Perforce adapter notes

- **Install**: server is the `helix-p4d` package from Perforce's APT repo, configured headless via `configure-helix-p4d.sh` (plaintext `:1666`, a superuser); client is the `helix-cli` package (`p4`). A fresh p4d auto-creates the default `//depot`.
- **Auth**: connection settings persist in `~/.p4enviro` (`p4 set P4PORT/P4USER`), and a login ticket in `~/.p4tickets` is obtained from the superuser password so commands never prompt. Plaintext (no SSL/`p4 trust`) over the private VPC IP.
- **Phases**: Perforce has no separate local commit, so `commit_all` is `null` (same as Checkpoint). `add_all` = `p4 reconcile -a` (opens every new, non-ignored file for add, honoring `P4IGNORE`), `submit_all` = `p4 submit` (upload + server archive in one step).
- **Ignore file**: `.p4ignore` (set via `P4IGNORE`), gitignore-style patterns.
- **Pull**: a second client workspace rooted at a fresh directory, then `p4 sync` to materialize the head revision. `P4ROOT` (db + depot archives) lives under `/data/perforce` on the server volume.

## Ark adapter notes

- **Install**: server and client are the same `ark` binary from the published Linux zip. The server runs `ark server -path /data/ark -port 9000 -allow_dv_upgrade true -allow_non_empty_path true` (data on the server volume); the client uses `ark init`/`changes`/`commit`/`get-latest`.
- **Model**: centralized with a shelve-then-commit flow. `ark commit` uploads (shelves) the changelist and marks it committed in one step, so `commit_all` is `null` (like Checkpoint/Perforce). Change detection is automatic, so `add` maps to `ark changes` (workspace scan) and `submit` to `ark commit` (the upload).
- **Ignore file**: `.ark_ignore` (`*` globs, `!` negation, `#` comments).
- **Caveats (may need a CI iteration)**: the CLI prompts for a password with no flag/env, so the adapter feeds it over a pseudo-tty via `script`; `ark commit` needs a `-ws_cl` id which the adapter parses from `ark changes` (best-effort, adjust to the real output if needed); and the server's auto-generated self-signed cert is assumed to be trusted on connect. These are documented inline in `adapters/ark.sh`.

## Notes, costs, and caveats

- **Client is built from source**, not installed from a `.deb`: the installer
  releases are GitHub _drafts_ with non-anonymous asset URLs, so building from
  the repo `HEAD` (as `test.yaml` does) is the reliable path. The **server**
  (app + core images) is likewise built from `HEAD` on the default (unpinned)
  path, because the daemon and app are version-coupled (the daemon calls app
  tRPC procedures that only exist at `HEAD`); a released `latest` server would
  fail with "No procedure found". Set `checkpoint_version` to pull released
  GHCR server images instead.
- **Disk sizing**: the droplet base disk is small (a `c-8` ships ~25GB), so all bulk storage is on the attached volumes. The **client** volume (`data_volume_gb`) holds the download, the extracted tree, per-VCS caches, and the fresh pull, so size it well above the payload (the committed default is 400GiB for a ~50GB payload). The **server** volume (`server_volume_gb`) holds the submitted payload once; 150-200GiB is comfortable. Every adapter mounts its volume at `/data` and keeps its backend there.
- **Cost**: each matrix job runs two droplets plus two volumes for the duration of the build + benchmark. Pick `droplet_size`, `data_volume_gb`, and `server_volume_gb` accordingly, and remember `keep_droplets: true` keeps billing until manual cleanup.

## Verifying before a full run

- Lint: `bash -n` the scripts and `node --check benchmark/summarize.js`.
- Smoke run: set `vcs` to the adapter under test with a **small** `tarball_url` to validate the whole path (provision, server up, client setup, ignore + full submit, pull, summary, teardown) cheaply before pointing it at the real 50GB object. All four adapters are implemented, so there is no longer a fast-fail stub path.
- After any run, confirm no leaks:
  `doctl compute droplet list --tag-name bench-<run_id>-<attempt>-checkpoint`
  (and the same for volumes / the SSH key) should be empty.
