#!/usr/bin/env bash
# run-benchmark.sh: drive a single VCS benchmark against the provisioned
# droplets and write timings.<vcs>.json.
#
# Expects the droplet coordinates in the environment (exported by
# lib/provision.sh): SERVER_PUBLIC_IP, SERVER_PRIVATE_IP, CLIENT_PUBLIC_IP,
# VOLUME_NAME. Plus the run configuration: TARBALL_URL, and (for the Spaces
# download) SPACES_ACCESS_KEY_ID / SPACES_SECRET_ACCESS_KEY.
#
# Usage:
#   run-benchmark.sh --vcs checkpoint --out timings.checkpoint.json
#
# The harness calls a fixed sequence of adapter functions. The operations that
# matter (add / commit / submit / pull, plus the ignore-file submit) are timed
# with whole-second precision; setup steps are not.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/common.sh
source "${SCRIPT_DIR}/lib/common.sh"

VCS=""
OUT=""
while [ $# -gt 0 ]; do
  case "$1" in
    --vcs) VCS="$2"; shift 2 ;;
    --out) OUT="$2"; shift 2 ;;
    *) die "unknown argument: $1" ;;
  esac
done

[ -n "$VCS" ] || die "--vcs is required"
[ -n "$OUT" ] || OUT="timings.${VCS}.json"

ADAPTER="${SCRIPT_DIR}/adapters/${VCS}.sh"
[ -f "$ADAPTER" ] || die "no adapter for vcs '${VCS}' (expected ${ADAPTER})"

# Adapter metadata defaults; an adapter may override before/while sourced.
ADAPTER_SUPPORTS_COMMIT="false"

# Validate the coordinates the adapters depend on.
: "${SERVER_PUBLIC_IP:?provision did not set SERVER_PUBLIC_IP}"
: "${SERVER_PRIVATE_IP:?provision did not set SERVER_PRIVATE_IP}"
: "${CLIENT_PUBLIC_IP:?provision did not set CLIENT_PUBLIC_IP}"
: "${VOLUME_NAME:?provision did not set VOLUME_NAME}"
: "${SERVER_VOLUME_NAME:?provision did not set SERVER_VOLUME_NAME}"
: "${TARBALL_URL:?TARBALL_URL not set}"
export SERVER_PUBLIC_IP SERVER_PRIVATE_IP CLIENT_PUBLIC_IP

# On any non-zero exit (a failed phase aborts under `set -e`), grab droplet-side
# state before the workflow's teardown step destroys the droplets. This tells us
# whether a phase that died with the SSH transport code (rc=255) was actually an
# out-of-memory kill / disk-full on the droplet rather than a connection drop.
# Both droplets are still up here; teardown is a later, separate workflow step.
dump_diagnostics() {
  local rc=$?
  [ "$rc" -eq 0 ] && return 0
  log "!!! benchmark exited rc=${rc}; capturing droplet diagnostics before teardown"
  local entry label host
  for entry in "client:${CLIENT_PUBLIC_IP:-}" "server:${SERVER_PUBLIC_IP:-}"; do
    label="${entry%%:*}"; host="${entry#*:}"
    [ -n "$host" ] || continue
    log "----- diagnostics: ${label} (${host}) -----"
    _ssh "$host" "bash -s" <<'DIAG' 2>&1 || true
echo "== uptime / load =="; uptime
echo "== memory =="; free -h
echo "== disk =="; df -h /data / 2>/dev/null
echo "== OOM / kill events (dmesg) =="; dmesg 2>/dev/null | grep -iE 'out of memory|killed process|oom-kill' | tail -20
echo "== tail dmesg =="; dmesg 2>/dev/null | tail -20
DIAG
  done
  # The generic checks above cannot see a process that died on its own (an
  # uncaught exception, a V8 heap limit): the kernel logs nothing for those.
  # An adapter that keeps its own logs on the droplets can dump them here.
  if declare -F adapter_diagnostics >/dev/null; then
    log "----- diagnostics: ${VCS} -----"
    adapter_diagnostics 2>&1 || true
  fi
}
trap dump_diagnostics EXIT

# Repo root on the coordinator (one level up from benchmark/), and an optional
# version pin, both consumed by adapters.
export REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
export CHECKPOINT_VERSION="${CHECKPOINT_VERSION:-}"

# Working tree location on the client's mounted data volume.
export WORK_DIR="/data/work"
export TREE_DIR="${WORK_DIR}/tree"        # extracted payload + repo lives here
export PULL_DIR="${WORK_DIR}/pull"        # fresh workspace for the final pull

# Optional: relative paths (under TREE_DIR) of files to make a ~100-byte change
# to after the initial submit, to measure the server-side storage cost of a tiny
# update (delta/dedup efficiency). Two independent targets are measured:
#   - LARGE: a large binary asset (recorded under update_large_*)
#   - SMALL: a small file            (recorded under update_small_*)
# Each is optional; an empty target skips that variant. SMALL_CHANGE_FILE is the
# back-compat alias for the large target (also the adapter fallback when
# adapter_update is called without an explicit file arg).
export SMALL_CHANGE_FILE_LARGE="${SMALL_CHANGE_FILE_LARGE:-${SMALL_CHANGE_FILE:-}}"
export SMALL_CHANGE_FILE_SMALL="${SMALL_CHANGE_FILE_SMALL:-}"
export SMALL_CHANGE_FILE="${SMALL_CHANGE_FILE_LARGE}"

# shellcheck source=/dev/null
source "$ADAPTER"

log "=== benchmark: ${VCS} ==="
log "server private=${SERVER_PRIVATE_IP} public=${SERVER_PUBLIC_IP}; client=${CLIENT_PUBLIC_IP}"

# ----------------------------------------------------------------------------
# Setup (untimed)
# ----------------------------------------------------------------------------
log "--- mounting data volumes ---"
prepare_client_storage
# Optional client swap (config client_swap_gb) so a memory-hungry client (e.g.
# Lore on a large tree) spills to disk instead of being OOM-killed. 0 = disabled.
ensure_client_swap "${CLIENT_SWAP_GB:-0}"
raise_client_watch_limit
prepare_server_storage

log "--- server setup ---"
adapter_server_setup

log "--- client setup ---"
adapter_client_setup

log "--- prepare payload (download + extract, timed separately) ---"
adapter_prepare_payload

# Remove any VCS metadata the payload tarball carried so every adapter imports
# the same pristine file tree (keeps the comparison fair). A nested `.git` is
# especially harmful for the Gitea adapter: `git add -A` records such a
# subdirectory as a submodule gitlink pointing at the embedded repo's HEAD
# commit, which is not in our object store, so the push fails with
# "missing object: <sha>". Runs on the client (where the tree lives) before any
# adapter creates its own repo metadata.
log "--- stripping stray .git metadata from payload ---"
# Match `.git` whether it is a directory (embedded repo) or a file (submodule
# working-dir pointer); both make `git add -A` record a gitlink.
on_client "TREE_DIR='${TREE_DIR}' bash -seuo pipefail" <<'EOF'
n=$(find "${TREE_DIR}" -name .git | wc -l)
echo "stripping ${n} stray .git entr(ies) (dirs or submodule files) from the payload"
find "${TREE_DIR}" -name .git -prune -exec rm -rf {} +
EOF

log "--- create repo/workspace ---"
adapter_create_repo

# ----------------------------------------------------------------------------
# Benchmark (timed)
# ----------------------------------------------------------------------------
log "--- step: ignore file ---"
time_phase add_ignore -- adapter_add_ignore
time_phase submit_ignore -- adapter_submit_ignore

log "--- step: full tree ---"
# Sample system CPU/RAM on both droplets across the WHOLE full-tree publish
# (add + commit + submit). The heavy work lands in different phases per VCS
# (e.g. Lore does it in commit and then pushes in ~3s), so sampling only the
# submit phase would miss it entirely; spanning the sequence captures it for all.
RES_REMOTE="/tmp/bench-resources.jsonl"
RES_PID="/tmp/bench-sampler.pid"
# Sampling cadence (seconds) for the CPU/RAM resource sampler. Configurable via
# benchmark/config.json (resource_interval_s), passed through as RES_INTERVAL.
RES_INTERVAL="${RES_INTERVAL:-30}"
# Chart x-axis labeling for the resource charts: "minute" (label whole-minute
# marks only) or "sample" (label every sample). config.json chart_label_every.
CHART_LABEL_EVERY="${CHART_LABEL_EVERY:-minute}"
start_resource_sampler "$CLIENT_PUBLIC_IP" "$RES_REMOTE" "$RES_PID" "$RES_INTERVAL"
start_resource_sampler "$SERVER_PUBLIC_IP" "$RES_REMOTE" "$RES_PID" "$RES_INTERVAL"

time_phase add_all -- adapter_add_all
if [ "$ADAPTER_SUPPORTS_COMMIT" = "true" ]; then
  time_phase commit_all -- adapter_commit_all
else
  record_null_phase commit_all
fi
time_phase submit_all -- adapter_submit_all

# Optional per-stage breakdown of the full-tree submit (adapters that can report
# it, e.g. Checkpoint reads its daemon's [submit-timing] line). Captured right
# after submit_all so it reflects that submit, not the later small ones. Records
# under the submit_stages group; non-fatal.
if declare -F adapter_record_submit_stages >/dev/null; then
  adapter_record_submit_stages \
    || log "!!! submit-stage breakdown capture failed (non-fatal)"
fi

stop_resource_sampler "$CLIENT_PUBLIC_IP" "$RES_PID"
stop_resource_sampler "$SERVER_PUBLIC_IP" "$RES_PID"
copy_from_host "$CLIENT_PUBLIC_IP" "$RES_REMOTE" "resources.${VCS}.client.jsonl" || true
copy_from_host "$SERVER_PUBLIC_IP" "$RES_REMOTE" "resources.${VCS}.server.jsonl" || true

# Status of the (now clean) workspace, timed on its own. This measures how long
# each VCS takes to compute "what changed" over the full tree; it is a separate
# phase and is NOT part of the submit total.
log "--- step: status ---"
time_phase status -- adapter_status

log "--- step: pull into a fresh workspace ---"
# Sampled on its own, so the pull's CPU and RAM can be read apart from the
# submit's (pull_resources in the timings JSON).
start_resource_sampler "$CLIENT_PUBLIC_IP" "$RES_REMOTE" "$RES_PID" "$RES_INTERVAL"
start_resource_sampler "$SERVER_PUBLIC_IP" "$RES_REMOTE" "$RES_PID" "$RES_INTERVAL"
time_phase pull_elsewhere -- adapter_pull_elsewhere
stop_resource_sampler "$CLIENT_PUBLIC_IP" "$RES_PID"
stop_resource_sampler "$SERVER_PUBLIC_IP" "$RES_PID"
copy_from_host "$CLIENT_PUBLIC_IP" "$RES_REMOTE" "resources.${VCS}.pull.client.jsonl" || true
copy_from_host "$SERVER_PUBLIC_IP" "$RES_REMOTE" "resources.${VCS}.pull.server.jsonl" || true

# Optional per-stage breakdown of that pull (Checkpoint reads its daemon's
# [pull-timing] line). Records under the pull_stages group; non-fatal.
if declare -F adapter_record_pull_stages >/dev/null; then
  adapter_record_pull_stages \
    || log "!!! pull-stage breakdown capture failed (non-fatal)"
fi

# Verify the pull actually materialized the full payload (and the same payload
# as every other VCS) with a cheap deterministic manifest hash. Non-fatal: a
# hiccup here must not discard the run's results.
log "--- verifying pulled contents (manifest hash) ---"
PULL_VERIFY="$(compute_pull_manifest "$PULL_DIR" 2>/dev/null || echo "ERROR 0 0")"
read -r PULL_HASH PULL_COUNT PULL_BYTES <<< "$PULL_VERIFY"
log "pulled content: sha256=${PULL_HASH} files=${PULL_COUNT} bytes=${PULL_BYTES}"

# ----------------------------------------------------------------------------
# Small-update server-storage deltas (untimed: storage only, never timing)
#
# Make a ~100-byte change to one file, submit it, and record how many bytes the
# server's backend store grew. This measures delta/dedup efficiency (chunk-level
# dedup vs whole-file re-store) and must not perturb the timing metrics, so the
# update runs outside any time_phase. Two independent variants are measured:
# a large binary asset (label "large") and a small file (label "small"), each
# under its own update_<label>_* metric keys.
# ----------------------------------------------------------------------------
# Best-effort: a failure in this secondary metric (e.g. a VCS choking on a tiny
# change against a very large version) must NOT discard the primary timing
# results, which are already collected. Run it guarded; on any failure record
# n/a and continue to the JSON write. Called via `if !` so set -e is suspended
# inside and the explicit `|| return 1` controls the flow.
#
# measure_update_delta <label> <target_file>
measure_update_delta() {
  local label="$1" target="$2" before after comp_before comp_after
  before="$(server_storage_bytes)" || return 1
  # Optional per-component snapshot, for adapters that implement it (e.g.
  # Checkpoint splits the store into content blocks / version index / state-tree
  # blocks / global store index, plus a clean content-store total that excludes
  # Docker logs, the app DB, and overlay churn that `server_storage_bytes` of
  # the whole data-root would also count). Snapshot before the change.
  comp_before=""
  if declare -F adapter_storage_components >/dev/null; then
    comp_before="$(adapter_storage_components || true)"
  fi
  log "server storage before ${label} update: ${before} bytes"
  # Time only the submit of the small change (its own phase). The storage
  # measurement and settle sleep stay outside the timer so they never affect it.
  time_phase "update_${label}_submit" -- adapter_update "$target" || return 1
  # Let the server flush async writes (e.g. Lore's flush_delay) before measuring.
  on_server "sync" || true
  sleep "${STORAGE_SETTLE_SECONDS:-20}"
  after="$(server_storage_bytes)" || return 1
  log "server storage after ${label} update:  ${after} bytes"
  record_storage "update_${label}_delta_bytes" "$(( after - before ))"
  # Per-component breakdown (after - before per component), if snapshotted.
  if [ -n "$comp_before" ]; then
    comp_after="$(adapter_storage_components || true)"
    record_storage_breakdown "update_${label}_delta_" "$comp_before" "$comp_after"
    log "recorded per-component storage breakdown for ${label} update"
  fi
}

# run_small_update <label> <target_file>: guarded wrapper. Skips cleanly when the
# target is empty; on failure records n/a for that variant and continues.
run_small_update() {
  local label="$1" target="$2"
  if [ -z "$target" ]; then
    log "--- skipping ${label}-file small update (config target is empty) ---"
    return 0
  fi
  log "--- step: ${label}-file small update + server storage delta (${target}) ---"
  if ! measure_update_delta "$label" "$target"; then
    log "!!! ${label}-file small-update storage delta failed (non-fatal); recording n/a and continuing"
    record_storage "update_${label}_delta_bytes" null
  fi
}

run_small_update large "${SMALL_CHANGE_FILE_LARGE}"
run_small_update small "${SMALL_CHANGE_FILE_SMALL}"

# ----------------------------------------------------------------------------
# Content verification (untimed)
#
# Hash every byte of the source tree and the pulled tree and compare them. It
# runs after every timed phase, so its reads never warm the page cache for one.
# The small-update targets are skipped: those steps edited them in the source
# after the pull. A mismatch, or a check that could not run, fails the run
# after the results are written (see the end of this script).
# ----------------------------------------------------------------------------
log "--- verifying pulled contents (sha256 of every file vs the source) ---"
CONTENT_EXCLUDES=()
[ -n "${SMALL_CHANGE_FILE_LARGE}" ] && CONTENT_EXCLUDES+=("${SMALL_CHANGE_FILE_LARGE}")
[ -n "${SMALL_CHANGE_FILE_SMALL}" ] && CONTENT_EXCLUDES+=("${SMALL_CHANGE_FILE_SMALL}")
CONTENT_VERIFY="$(compute_content_check "$TREE_DIR" "$PULL_DIR" "${CONTENT_EXCLUDES[@]}" || echo "ERROR - - 0 0")"
read -r CONTENT_STATUS CONTENT_SRC_FP CONTENT_PULL_FP CONTENT_FILES CONTENT_NDIFF <<< "$CONTENT_VERIFY"
log "content check: ${CONTENT_STATUS} files=${CONTENT_FILES} differing=${CONTENT_NDIFF} source=${CONTENT_SRC_FP} pull=${CONTENT_PULL_FP}"

# ----------------------------------------------------------------------------
# Emit results
# ----------------------------------------------------------------------------
write_timings_json "$OUT" "$VCS"
finalize_resources "$OUT" "$VCS" "${RES_INTERVAL:-30}" "${CHART_LABEL_EVERY:-minute}"
finalize_verify "$OUT" "${PULL_HASH:-}" "${PULL_COUNT:-0}" "${PULL_BYTES:-0}" \
  "${CONTENT_STATUS}" "${CONTENT_SRC_FP}" "${CONTENT_PULL_FP}" "${CONTENT_FILES}" "${CONTENT_NDIFF}"

if [ "$CONTENT_STATUS" != "MATCH" ]; then
  die "content check ${CONTENT_STATUS}: the pulled tree does not hold the submitted bytes (results were still written)"
fi
log "=== benchmark complete: ${VCS} ==="
