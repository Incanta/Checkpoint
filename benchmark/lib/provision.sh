#!/usr/bin/env bash
# provision.sh: create the benchmark infrastructure on DigitalOcean via doctl.
#
# Creates a dedicated VPC, two droplets (server + client) inside it, and a
# block-storage volume attached to the client for the large working set. Waits
# for SSH on both droplets, then appends the resulting identifiers and IPs to
# the file named by $PROVISION_ENV_FILE (defaults to $GITHUB_ENV when run in
# GitHub Actions) as KEY=VALUE lines for later steps.
#
# Required env:
#   RUN_TAG            unique per-run tag, e.g. bench-<runid>-<attempt>-<vcs>
#   REGION             DO region slug (e.g. nyc3)
#   DROPLET_SIZE       DO size slug (e.g. c-8)
#   DATA_VOLUME_GB     size of the client data volume, in GiB
#   SERVER_VOLUME_GB   size of the server data volume, in GiB
#   SSH_FINGERPRINT    fingerprint of the uploaded ephemeral SSH key
#
# doctl must already be authenticated (doctl auth init) before calling this.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=common.sh
source "${SCRIPT_DIR}/common.sh"

: "${RUN_TAG:?}" "${REGION:?}" "${DROPLET_SIZE:?}" "${DATA_VOLUME_GB:?}" "${SERVER_VOLUME_GB:?}" "${SSH_FINGERPRINT:?}"

IMAGE="ubuntu-24-04-x64"
SERVER_NAME="${RUN_TAG}-server"
CLIENT_NAME="${RUN_TAG}-client"
VOLUME_NAME="${RUN_TAG}-data"           # client working set
SERVER_VOLUME_NAME="${RUN_TAG}-srv"     # server-side backend storage
ENV_FILE="${PROVISION_ENV_FILE:-${GITHUB_ENV:-/dev/stdout}}"

emit() { echo "$1=$2" >>"$ENV_FILE"; }

log "creating VPC ${RUN_TAG} in ${REGION}"
# `doctl vpcs` is a top-level command and does not support --format/--no-header
# (unlike the `compute` subcommands), so request JSON and parse the id. The call
# can fail transiently (API rate limits when several matrix jobs provision at
# once) or be refused (VPC quota reached, e.g. leftover VPCs from prior failed
# runs), so retry with backoff and, on persistent failure, surface doctl's
# actual output instead of crashing on an unexpected JSON shape.
VPC_ID=""
for attempt in 1 2 3 4 5; do
  vpc_err="$(mktemp)"
  vpc_json="$(doctl vpcs create --name "$RUN_TAG" --region "$REGION" -o json 2>"$vpc_err")" || true
  VPC_ID="$(printf '%s' "$vpc_json" | node -e '
    let d = "";
    process.stdin.on("data", (c) => (d += c)).on("end", () => {
      try {
        const j = JSON.parse(d);
        if (Array.isArray(j) && j[0] && j[0].id) process.stdout.write(j[0].id);
      } catch (e) {}
    })')"
  if [ -n "$VPC_ID" ]; then rm -f "$vpc_err"; break; fi
  log "  VPC create attempt ${attempt}/5 failed: $(cat "$vpc_err"; printf '%s' "$vpc_json" | head -c 300)"
  rm -f "$vpc_err"
  sleep $(( attempt * 5 ))
done
[ -n "$VPC_ID" ] || die "failed to create VPC after 5 attempts (see errors above; check VPC quota and clean up leaked VPCs from prior failed runs)"
emit VPC_ID "$VPC_ID"

log "creating ${DATA_VOLUME_GB}GiB client data volume ${VOLUME_NAME}"
VOL_ID="$(doctl compute volume create "$VOLUME_NAME" --region "$REGION" \
  --size "${DATA_VOLUME_GB}GiB" --fs-type ext4 --format ID --no-header)"
[ -n "$VOL_ID" ] || die "failed to create client data volume ${VOLUME_NAME}"
emit VOL_ID "$VOL_ID"
emit VOLUME_NAME "$VOLUME_NAME"

log "creating ${SERVER_VOLUME_GB}GiB server data volume ${SERVER_VOLUME_NAME}"
SERVER_VOL_ID="$(doctl compute volume create "$SERVER_VOLUME_NAME" --region "$REGION" \
  --size "${SERVER_VOLUME_GB}GiB" --fs-type ext4 --format ID --no-header)"
[ -n "$SERVER_VOL_ID" ] || die "failed to create server data volume ${SERVER_VOLUME_NAME}"
emit SERVER_VOL_ID "$SERVER_VOL_ID"
emit SERVER_VOLUME_NAME "$SERVER_VOLUME_NAME"

log "creating droplets ${SERVER_NAME} and ${CLIENT_NAME} (size=${DROPLET_SIZE})"
# Create both droplets in one call; --wait blocks until they are active. A VPC
# created moments ago can still be refused ("subnet status is not available",
# 404), so retry with backoff, but only while no droplet of this run exists:
# a failure after one was created (e.g. --wait timing out) must not create a
# second pair. Teardown removes whatever a failed run leaves, by tag.
for attempt in 1 2 3 4 5; do
  create_err="$(mktemp)"
  if doctl compute droplet create "$SERVER_NAME" "$CLIENT_NAME" \
    --region "$REGION" --size "$DROPLET_SIZE" --image "$IMAGE" \
    --vpc-uuid "$VPC_ID" --ssh-keys "$SSH_FINGERPRINT" \
    --tag-name "$RUN_TAG" --wait \
    --format ID,Name --no-header >/dev/null 2>"$create_err"; then
    rm -f "$create_err"
    break
  fi
  log "  droplet create attempt ${attempt}/5 failed: $(head -c 500 "$create_err")"
  rm -f "$create_err"
  existing="$(doctl compute droplet list --tag-name "$RUN_TAG" --format ID --no-header || echo "unknown")"
  if [ -n "$existing" ]; then
    die "droplet create failed after creating droplets for ${RUN_TAG} (${existing//$'\n'/ }); not retrying"
  fi
  [ "$attempt" -lt 5 ] || die "failed to create droplets after 5 attempts (see errors above)"
  sleep $(( attempt * 10 ))
done

# Resolve IDs and IPs per droplet by name (avoids parsing the create output).
get_field() { # name field
  doctl compute droplet list --tag-name "$RUN_TAG" \
    --format "Name,$2" --no-header | awk -v n="$1" '$1==n {print $2}'
}

SERVER_ID="$(get_field "$SERVER_NAME" ID)"
CLIENT_ID="$(get_field "$CLIENT_NAME" ID)"
SERVER_PUBLIC_IP="$(get_field "$SERVER_NAME" PublicIPv4)"
SERVER_PRIVATE_IP="$(get_field "$SERVER_NAME" PrivateIPv4)"
CLIENT_PUBLIC_IP="$(get_field "$CLIENT_NAME" PublicIPv4)"

[ -n "$SERVER_PUBLIC_IP" ] || die "could not resolve server public IP"
[ -n "$SERVER_PRIVATE_IP" ] || die "could not resolve server private IP"
[ -n "$CLIENT_PUBLIC_IP" ] || die "could not resolve client public IP"

emit SERVER_ID "$SERVER_ID"
emit CLIENT_ID "$CLIENT_ID"
emit SERVER_PUBLIC_IP "$SERVER_PUBLIC_IP"
emit SERVER_PRIVATE_IP "$SERVER_PRIVATE_IP"
emit CLIENT_PUBLIC_IP "$CLIENT_PUBLIC_IP"

log "attaching volume ${VOLUME_NAME} to client (${CLIENT_ID})"
doctl compute volume-action attach "$VOL_ID" "$CLIENT_ID" --wait >/dev/null

log "attaching volume ${SERVER_VOLUME_NAME} to server (${SERVER_ID})"
doctl compute volume-action attach "$SERVER_VOL_ID" "$SERVER_ID" --wait >/dev/null

# Export for wait_for_ssh in this process.
export SERVER_PUBLIC_IP CLIENT_PUBLIC_IP
wait_for_ssh "$SERVER_PUBLIC_IP"
wait_for_ssh "$CLIENT_PUBLIC_IP"

# Let cloud-init / unattended-upgrades finish so later apt use does not race the
# boot-time apt lock.
wait_for_apt "$SERVER_PUBLIC_IP"
wait_for_apt "$CLIENT_PUBLIC_IP"

log "provisioning complete"
log "  server: public=${SERVER_PUBLIC_IP} private=${SERVER_PRIVATE_IP}"
log "  client: public=${CLIENT_PUBLIC_IP}"
