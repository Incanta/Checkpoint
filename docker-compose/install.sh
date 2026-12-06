#!/usr/bin/env bash
# Checkpoint self-hosted installer (Docker Compose).
#
#   curl -fsSL https://checkpointvcs.com/install.sh | sudo bash
#
# Sets up the release's Docker Compose bundle in /opt/checkpoint: installs
# Docker if needed, generates secrets and a database password, sets the server
# address, starts everything, and waits for it to come up.
#
# Checkpoint is served over plain HTTP on ports 13000 (web app and API) and
# 13001 (storage server). HTTPS is up to you: put your own reverse proxy in
# front, as described at
# https://checkpointvcs.com/docs/self-hosting/deploy-docker-compose#https-and-reverse-proxies
#
# Interactive by default. Every prompt can be answered ahead of time with an
# environment variable, so the same script also works from cloud-init:
#
#   CHECKPOINT_HOST          hostname or IP address clients use to reach this server
#   CHECKPOINT_URL           public URL of the web app, if it differs from
#                            http://CHECKPOINT_HOST:13000 (e.g. behind your proxy)
#   CHECKPOINT_STORAGE_URL   public URL of the storage server, if it differs from
#                            http://CHECKPOINT_HOST:13001
#   CHECKPOINT_DIR           install location (default /opt/checkpoint)
#   CHECKPOINT_REF           take the compose files from this git ref instead of the
#                            latest release's Compose bundle (for testing)
#   ASSUME_YES=1             never prompt; fail if a required value is missing
#   RECONFIGURE=1            ask the setup questions again on an existing install
#
# Re-running is safe: existing secrets, the database password, and config files
# you edited are kept.

set -euo pipefail

CHECKPOINT_DIR="${CHECKPOINT_DIR:-/opt/checkpoint}"
CHECKPOINT_REF="${CHECKPOINT_REF:-}"
RELEASE_BUNDLE="https://github.com/Incanta/Checkpoint/releases/latest/download/checkpoint-docker-compose.tar.gz"
RAW_BASE="https://raw.githubusercontent.com/Incanta/Checkpoint/${CHECKPOINT_REF:-main}/docker-compose"
DOCS_HTTPS="https://checkpointvcs.com/docs/self-hosting/deploy-docker-compose#https-and-reverse-proxies"
ASSUME_YES="${ASSUME_YES:-0}"
RECONFIGURE="${RECONFIGURE:-0}"

# Files taken from the Compose bundle. config/.secrets is deliberately not in
# this list: it holds development defaults, and this script writes its own.
REPO_FILES=(
  docker-compose.yaml
  config/app/auth.yaml
  config/app/db.yaml
  config/app/email.yaml
  config/app/logging.yaml
  config/app/secrets.yaml
  config/app/server.yaml
  config/app/state-tree.yaml
  config/app/storage.yaml
  config/server/checkpoint.yaml
  config/server/secrets.yaml
  config/server/server.yaml
  config/server/storage.yaml
)

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------
if [[ -t 1 ]]; then
  BOLD=$'\e[1m' DIM=$'\e[2m' RED=$'\e[31m' GREEN=$'\e[32m' YELLOW=$'\e[33m' RESET=$'\e[0m'
else
  BOLD="" DIM="" RED="" GREEN="" YELLOW="" RESET=""
fi
step() { printf '\n%s==>%s %s%s%s\n' "$GREEN" "$RESET" "$BOLD" "$*" "$RESET"; }
info() { printf '    %s\n' "$*"; }
warn() { printf '%s  ! %s%s\n' "$YELLOW" "$*" "$RESET" >&2; }
die()  { printf '%s  x %s%s\n' "$RED" "$*" "$RESET" >&2; exit 1; }

# Prompts read from the terminal, so `curl ... | bash` can still ask questions.
have_tty() { [[ "$ASSUME_YES" != 1 ]] && { : </dev/tty; } 2>/dev/null; }

# ask VAR "Question" [default]
ask() {
  local var="$1" question="$2" default="${3:-}" answer=""
  if [[ -n "${!var:-}" ]]; then return 0; fi
  if ! have_tty; then
    if [[ -n "$default" ]]; then printf -v "$var" '%s' "$default"; return 0; fi
    die "$var is required (no terminal to ask on). Set it in the environment."
  fi
  while [[ -z "$answer" ]]; do
    read -r -p "    $question${default:+ [$default]}: " answer </dev/tty
    answer="${answer:-$default}"
  done
  printf -v "$var" '%s' "$answer"
}

confirm() {
  local answer
  have_tty || return 0
  read -r -p "    $1 [Y/n]: " answer </dev/tty
  [[ -z "$answer" || "$answer" =~ ^[Yy] ]]
}

rand_hex() { openssl rand -hex "${1:-32}" 2>/dev/null || head -c "${1:-32}" /dev/urandom | od -An -tx1 | tr -d ' \n'; }

is_ipv4() { [[ "$1" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]]; }

is_private_ipv4() {
  [[ "$1" =~ ^(10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.|127\.|169\.254\.|100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\.) ]]
}

# ---------------------------------------------------------------------------
# 1. Preflight
# ---------------------------------------------------------------------------
step "Checking this machine"

[[ "$(uname -s)" == Linux ]] || die "This installer supports Linux only."
[[ "$(uname -m)" == x86_64 ]] || die "Checkpoint's server image is published for x86-64 (amd64) only."
[[ $EUID -eq 0 ]] || die "Run as root, for example: curl -fsSL https://checkpointvcs.com/install.sh | sudo bash"
command -v curl >/dev/null || die "curl is required."

if ! command -v docker >/dev/null; then
  warn "Docker is not installed."
  confirm "Install Docker now using Docker's official script (get.docker.com)?" \
    || die "Install Docker, then run this again."
  curl -fsSL https://get.docker.com | sh
fi
docker compose version >/dev/null 2>&1 || die "The Docker Compose plugin is missing ('docker compose')."
info "$(docker compose version)"

# ---------------------------------------------------------------------------
# 2. Questions
# ---------------------------------------------------------------------------
fresh_install=1
if [[ -f "$CHECKPOINT_DIR/.env" ]]; then
  fresh_install=0
  if [[ "$RECONFIGURE" == 1 ]]; then
    step "Found an existing install in $CHECKPOINT_DIR; asking for new settings (secrets are kept)"
    POSTGRES_PASSWORD="$(sed -n 's/^POSTGRES_PASSWORD=//p' "$CHECKPOINT_DIR/.env")"
  else
    step "Found an existing install in $CHECKPOINT_DIR; keeping its settings"
    info "(Run with RECONFIGURE=1 to change the server address.)"
    set -a
    # shellcheck disable=SC1091
    source "$CHECKPOINT_DIR/.env"
    set +a
  fi
fi

if [[ -z "${CHECKPOINT_HOST:-}" ]]; then
  default_host=""
  for ip in $(hostname -I 2>/dev/null || true); do
    if is_ipv4 "$ip" && [[ "$ip" != 127.* && "$ip" != 172.1[7-9].* ]]; then default_host="$ip"; break; fi
  done
  step "Server address"
  info "The hostname or IP address your team's browsers and Checkpoint clients"
  info "will use to reach this server, e.g. checkpoint.mystudio.lan or 192.168.1.10."
  ask CHECKPOINT_HOST "Address" "$default_host"
fi
CHECKPOINT_HOST="${CHECKPOINT_HOST,,}"
if ! is_ipv4 "$CHECKPOINT_HOST"; then
  [[ "$CHECKPOINT_HOST" =~ ^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$ ]] \
    || die "'$CHECKPOINT_HOST' is not a valid hostname or IPv4 address."
fi
CHECKPOINT_URL="${CHECKPOINT_URL:-http://$CHECKPOINT_HOST:13000}"
CHECKPOINT_STORAGE_URL="${CHECKPOINT_STORAGE_URL:-http://$CHECKPOINT_HOST:13001}"

# Ports this setup publishes. Containers from a previous run may hold them.
for port in 13000 13001; do
  if ss -ltnH "sport = :$port" 2>/dev/null | grep -q .; then
    docker ps --filter "publish=$port" --format '{{.Names}}' | grep -q '^checkpoint-' \
      || die "Port $port is already in use. Stop whatever is listening on it and run this again."
  fi
done

# ---------------------------------------------------------------------------
# 3. Files
# ---------------------------------------------------------------------------
step "Writing files to $CHECKPOINT_DIR"
mkdir -p "$CHECKPOINT_DIR/config/app" "$CHECKPOINT_DIR/config/server"
cd "$CHECKPOINT_DIR"

# The compose files come from the latest release's bundle, or from a git ref
# when CHECKPOINT_REF is set.
src="$(mktemp -d)"
trap 'rm -rf "$src"' EXIT
if [[ -n "$CHECKPOINT_REF" ]]; then
  for f in "${REPO_FILES[@]}"; do
    mkdir -p "$src/$(dirname "$f")"
    curl -fsSL "$RAW_BASE/$f" -o "$src/$f" || die "Could not download $f from $RAW_BASE"
  done
else
  curl -fsSL "$RELEASE_BUNDLE" | tar -xz -C "$src" --strip-components=1 \
    || die "Could not download the Compose bundle from $RELEASE_BUNDLE"
fi
for f in "${REPO_FILES[@]}"; do
  [[ -f "$src/$f" ]] || die "The Compose bundle is missing $f."
  # Keep config files the admin may have edited; always refresh the base compose file.
  if [[ -f "$f" && "$f" != docker-compose.yaml ]]; then continue; fi
  cp "$src/$f" "$f"
done

# Set the public addresses on a fresh install or when reconfiguring. Otherwise
# leave them alone, so addresses changed by hand (for example to HTTPS URLs
# after adding a reverse proxy) survive a re-run.
if [[ $fresh_install == 1 || "$RECONFIGURE" == 1 ]] \
  || grep -qE '^(external-url:|  external:).*IP_ADDRESS' config/app/server.yaml config/app/storage.yaml; then
  sed -i -E "s#^external-url:.*#external-url: \"$CHECKPOINT_URL\"#" config/app/server.yaml
  sed -i -E "s#^(  external:).*#\1 \"$CHECKPOINT_STORAGE_URL\"#" config/app/storage.yaml
  grep -qF "\"$CHECKPOINT_URL\"" config/app/server.yaml || die "Could not set external-url in config/app/server.yaml"
  grep -qF "\"$CHECKPOINT_STORAGE_URL\"" config/app/storage.yaml || die "Could not set backend-url.external in config/app/storage.yaml"
  info "Web app address:     $CHECKPOINT_URL"
  info "Storage server:      $CHECKPOINT_STORAGE_URL"
else
  CHECKPOINT_URL="$(sed -n -E 's/^external-url: *"?([^"]*)"?.*/\1/p' config/app/server.yaml)"
  info "Kept the addresses in config/app/server.yaml and config/app/storage.yaml."
fi

# Secrets: generated once, then kept.
: "${POSTGRES_PASSWORD:=$(rand_hex 24)}"
umask 077
if [[ ! -f config/.secrets ]]; then
  cat > config/.secrets <<EOF
betterauth_secret=$(rand_hex 32)
storage_signing_key=$(rand_hex 32)
database_url=postgresql://checkpoint:${POSTGRES_PASSWORD}@postgres:5432/checkpoint
EOF
  info "Generated config/.secrets (back this file up with your data)."
fi
cat > .env <<EOF
CHECKPOINT_HOST=$CHECKPOINT_HOST
POSTGRES_PASSWORD=$POSTGRES_PASSWORD
EOF
umask 022
chmod 600 config/.secrets .env

# Layered on the bundle's docker-compose.yaml, which stays unmodified so a
# re-run can refresh it.
cat > docker-compose.override.yaml <<'EOF'
# Written by install.sh. Re-running the installer rewrites this file; put your
# own changes in another file (see `docker compose -f`) or edit docker-compose.yaml.
services:
  postgres:
    environment:
      POSTGRES_PASSWORD: ${POSTGRES_PASSWORD}
EOF

# ---------------------------------------------------------------------------
# 4. Start
# ---------------------------------------------------------------------------
step "Starting Checkpoint"
docker compose up -d --remove-orphans

step "Waiting for the app (the first start downloads Checkpoint)"
app_ok=0
for _ in $(seq 1 120); do
  if curl -fsS -o /dev/null "http://127.0.0.1:13000/" 2>/dev/null; then app_ok=1; break; fi
  sleep 5
done

echo
if [[ $app_ok == 1 ]]; then
  printf '%s%sCheckpoint is running.%s\n\n' "$GREEN" "$BOLD" "$RESET"
else
  warn "The app is not answering yet; it may still be downloading. Follow along with:"
  info "cd $CHECKPOINT_DIR && docker compose logs -f app"
  echo
fi
info "Open:          ${BOLD}$CHECKPOINT_URL${RESET}"
info "Installed in:  $CHECKPOINT_DIR"
info "Firewall:      allow TCP 13000 and 13001 from your team's network."
info "Back up:       config/.secrets, .env, and the postgres-data and storage-data volumes."
if [[ "$CHECKPOINT_URL" == http://* ]]; then
  echo
  warn "Checkpoint is running over plain HTTP: passwords and access tokens cross the"
  warn "network unencrypted, and passkeys won't work. To use HTTPS, put your own reverse"
  warn "proxy in front of both ports and update the addresses. See:"
  warn "$DOCS_HTTPS"
fi
printf '%s\n' "$DIM    Re-run this installer any time to repair it; secrets and edited config are kept.$RESET"
