#!/usr/bin/env bash
# Checkpoint self-hosted installer: Docker Compose + Caddy with automatic HTTPS.
#
#   curl -fsSL https://checkpointvcs.com/install.sh | sudo bash
#
# Interactive by default. Every prompt can be answered ahead of time with an
# environment variable, so the same script also works from cloud-init:
#
#   CHECKPOINT_HOST     hostname users will reach (checkpoint.mystudio.com), or
#                       an IPv4 address when there is no domain
#   ACME_EMAIL          email for Let's Encrypt expiry and problem notices
#   DNS_PROVIDER        how HTTPS is set up:
#                         <id>    a provider id from provider_def below
#                                 (cloudflare, route53, porkbun, ...)
#                         http    HTTP challenge; public server with a hostname
#                         custom  any other Caddy DNS plugin
#                         ip      no domain: certificate for a public IP
#                         none    no domain, private network: plain HTTP
#                       Defaults to ip or none when CHECKPOINT_HOST is an IP.
#   DNS_*               that provider's credentials, named as in provider_def
#   CHECKPOINT_DIR      install location (default /opt/checkpoint)
#   CHECKPOINT_REF      git ref to take the compose files from (default main)
#   ASSUME_YES=1        never prompt; fail if a required value is missing
#   RECONFIGURE=1       ask the setup questions again on an existing install
#
# Re-running is safe: existing secrets are kept, so sessions, storage tokens,
# and the database password keep working.

set -euo pipefail

CHECKPOINT_DIR="${CHECKPOINT_DIR:-/opt/checkpoint}"
CHECKPOINT_REF="${CHECKPOINT_REF:-main}"
RAW_BASE="https://raw.githubusercontent.com/Incanta/Checkpoint/${CHECKPOINT_REF}/docker-compose"
ASSUME_YES="${ASSUME_YES:-0}"

# Files taken from the repo's quickstart. config/.secrets is deliberately not
# in this list: it holds development defaults, and this script writes its own.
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
# DNS providers
#
# One entry per Caddy DNS plugin (https://github.com/caddy-dns). Syntax checked
# against each plugin's README on 2026-12-05. Adding a provider means adding an
# entry here and its id to PROVIDERS.
#
#   P_LABEL   name shown to the user
#   P_MODULE  Go module for `xcaddy build --with`
#   P_NS      regex matched against the zone's nameservers, for auto-detection
#   P_FIELDS  "VAR|prompt|kind[|default]"; kind is text, secret, or file:<name>
#             (a file is copied to caddy/secrets/<name>, mounted at /secrets)
#   P_TLS     lines inside Caddy's `tls { }` block; credentials come from the
#             environment via {$VAR} (substituted when Caddy loads its config), so the Caddyfile holds no secrets
#   P_HELP    shown before the prompts: where to get credentials, known pitfalls
#   P_PUBLIC  1 if the zone is on public DNS, so Caddy can check propagation
#             through a public resolver (avoids stale office/LAN DNS caches)
# ---------------------------------------------------------------------------
PROVIDERS=(
  cloudflare route53 digitalocean googleclouddns azure linode vultr hetzner
  ovh scaleway namecheap porkbun godaddy gandi ionos namesilo dnsimple
  netlify bunny desec transip duckdns rfc2136 powerdns
)

provider_def() {
  P_LABEL="" P_MODULE="" P_NS="" P_FIELDS=() P_TLS=() P_HELP=() P_PUBLIC=1
  case "$1" in
    cloudflare)
      P_LABEL="Cloudflare"
      P_MODULE=github.com/caddy-dns/cloudflare
      P_NS='\.ns\.cloudflare\.com'
      P_HELP=("Create a token at https://dash.cloudflare.com/profile/api-tokens with the"
              "'Edit zone DNS' template (Zone:Read and DNS:Edit) for this domain's zone.")
      P_FIELDS=("DNS_CF_API_TOKEN|API token|secret")
      P_TLS=('dns cloudflare {$DNS_CF_API_TOKEN}') ;;
    route53)
      P_LABEL="AWS Route 53"
      P_MODULE=github.com/caddy-dns/route53
      P_NS='awsdns-'
      P_HELP=("Create an IAM user whose policy allows route53:ListHostedZonesByName,"
              "route53:ListResourceRecordSets, route53:ChangeResourceRecordSets, and route53:GetChange.")
      P_FIELDS=("DNS_AWS_ACCESS_KEY_ID|Access key ID|text"
                "DNS_AWS_SECRET_ACCESS_KEY|Secret access key|secret")
      P_TLS=("dns route53 {"
             '	access_key_id {$DNS_AWS_ACCESS_KEY_ID}'
             '	secret_access_key {$DNS_AWS_SECRET_ACCESS_KEY}'
             "}") ;;
    digitalocean)
      P_LABEL="DigitalOcean"
      P_MODULE=github.com/caddy-dns/digitalocean
      P_NS='\.digitalocean\.com'
      P_HELP=("Create a token at https://cloud.digitalocean.com/account/api/tokens with"
              "read and write access to 'domain'.")
      P_FIELDS=("DNS_DO_TOKEN|API token|secret")
      P_TLS=('dns digitalocean {$DNS_DO_TOKEN}') ;;
    googleclouddns)
      P_LABEL="Google Cloud DNS"
      P_MODULE=github.com/caddy-dns/googleclouddns
      P_NS='\.googledomains\.com'
      P_HELP=("Create a service account with the 'DNS Administrator' role and download its"
              "JSON key. You'll be asked for the project ID and the key file's path on this machine.")
      P_FIELDS=("DNS_GCP_PROJECT|Project ID|text"
                "DNS_GCP_KEY_FILE|Path to the service account JSON key|file:gcp.json")
      P_TLS=("dns googleclouddns {"
             '	gcp_project {$DNS_GCP_PROJECT}'
             "	gcp_application_default /secrets/gcp.json"
             "}") ;;
    azure)
      P_LABEL="Azure DNS"
      P_MODULE=github.com/caddy-dns/azure
      P_NS='azure-dns\.'
      P_HELP=("Create an app registration (service principal) with a client secret and give it"
              "the 'DNS Zone Contributor' role on the DNS zone's resource group.")
      P_FIELDS=("DNS_AZURE_SUBSCRIPTION_ID|Subscription ID|text"
                "DNS_AZURE_RESOURCE_GROUP|Resource group of the DNS zone|text"
                "DNS_AZURE_TENANT_ID|Tenant ID|text"
                "DNS_AZURE_CLIENT_ID|Client (application) ID|text"
                "DNS_AZURE_CLIENT_SECRET|Client secret|secret")
      P_TLS=("dns azure {"
             '	subscription_id {$DNS_AZURE_SUBSCRIPTION_ID}'
             '	resource_group_name {$DNS_AZURE_RESOURCE_GROUP}'
             '	tenant_id {$DNS_AZURE_TENANT_ID}'
             '	client_id {$DNS_AZURE_CLIENT_ID}'
             '	client_secret {$DNS_AZURE_CLIENT_SECRET}'
             "}") ;;
    linode)
      P_LABEL="Akamai / Linode"
      P_MODULE=github.com/caddy-dns/linode
      P_NS='\.linode\.com'
      P_HELP=("Create a Personal Access Token in Cloud Manager with Read/Write access to Domains.")
      P_FIELDS=("DNS_LINODE_TOKEN|Personal access token|secret")
      # Linode applies a long default TTL to new records; the plugin README
      # recommends these settings so the challenge record is seen in time.
      P_TLS=('dns linode {$DNS_LINODE_TOKEN}'
             "propagation_delay 2m"
             "propagation_timeout -1"
             "dns_ttl 30s") ;;
    vultr)
      P_LABEL="Vultr"
      P_MODULE=github.com/caddy-dns/vultr
      P_NS='\.vultr\.com'
      P_HELP=("Create an API key under Account > API, and allow this server's IP in its access control.")
      P_FIELDS=("DNS_VULTR_TOKEN|API key|secret")
      P_TLS=('dns vultr {$DNS_VULTR_TOKEN}') ;;
    hetzner)
      P_LABEL="Hetzner"
      P_MODULE=github.com/caddy-dns/hetzner/v2
      P_NS='\.ns\.hetzner\.'
      P_HELP=("Create an API token in the Hetzner Console project that holds the DNS zone."
              "Zones still on the old dns.hetzner.com service must be moved to the Console first.")
      P_FIELDS=("DNS_HETZNER_TOKEN|API token|secret")
      P_TLS=('dns hetzner {$DNS_HETZNER_TOKEN}'
             "propagation_delay 30s") ;;
    ovh)
      P_LABEL="OVHcloud"
      P_MODULE=github.com/caddy-dns/ovh
      P_NS='\.ovh\.(net|ca)'
      P_HELP=("Create script credentials with GET/POST/PUT/DELETE rights on /domain/zone/*."
              "Endpoint is ovh-eu, ovh-ca, or ovh-us depending on your account.")
      P_FIELDS=("DNS_OVH_ENDPOINT|Endpoint|text|ovh-eu"
                "DNS_OVH_APPLICATION_KEY|Application key|text"
                "DNS_OVH_APPLICATION_SECRET|Application secret|secret"
                "DNS_OVH_CONSUMER_KEY|Consumer key|secret")
      P_TLS=("dns ovh {"
             '	endpoint {$DNS_OVH_ENDPOINT}'
             '	application_key {$DNS_OVH_APPLICATION_KEY}'
             '	application_secret {$DNS_OVH_APPLICATION_SECRET}'
             '	consumer_key {$DNS_OVH_CONSUMER_KEY}'
             "}") ;;
    scaleway)
      P_LABEL="Scaleway"
      P_MODULE=github.com/caddy-dns/scaleway
      P_NS='\.scw\.cloud'
      P_HELP=("Create an API key with DNS permissions, and note your organization ID.")
      P_FIELDS=("DNS_SCW_SECRET_KEY|Secret key|secret"
                "DNS_SCW_ORGANIZATION_ID|Organization ID|text")
      P_TLS=("dns scaleway {"
             '	secret_key {$DNS_SCW_SECRET_KEY}'
             '	organization_id {$DNS_SCW_ORGANIZATION_ID}'
             "}") ;;
    namecheap)
      P_LABEL="Namecheap"
      P_MODULE=github.com/caddy-dns/namecheap
      P_NS='registrar-servers\.com'
      P_HELP=("Namecheap only enables API access for accounts with 20+ domains, a \$50+ balance,"
              "or \$50+ spent in the last two years. Turn it on under Profile > Tools > API Access,"
              "and add this server's public IPv4 address to the API whitelist.")
      P_FIELDS=("DNS_NAMECHEAP_USER|Namecheap username|text"
                "DNS_NAMECHEAP_API_KEY|API key|secret")
      P_TLS=("dns namecheap {"
             '	user {$DNS_NAMECHEAP_USER}'
             '	api_key {$DNS_NAMECHEAP_API_KEY}'
             "	api_endpoint https://api.namecheap.com/xml.response"
             "}") ;;
    porkbun)
      P_LABEL="Porkbun"
      P_MODULE=github.com/caddy-dns/porkbun
      P_NS='\.porkbun\.com'
      P_HELP=("Create an API key pair at porkbun.com/account/api, then turn on 'API Access'"
              "for this domain in its Domain Management settings.")
      P_FIELDS=("DNS_PORKBUN_API_KEY|API key|secret"
                "DNS_PORKBUN_SECRET_KEY|Secret API key|secret")
      P_TLS=("dns porkbun {"
             '	api_key {$DNS_PORKBUN_API_KEY}'
             '	api_secret_key {$DNS_PORKBUN_SECRET_KEY}'
             "}") ;;
    godaddy)
      P_LABEL="GoDaddy"
      P_MODULE=github.com/caddy-dns/godaddy
      P_NS='domaincontrol\.com'
      P_HELP=("Create a production API key at developer.godaddy.com."
              "Note: GoDaddy is retiring the key type this plugin uses, so it may stop working;"
              "moving the domain's DNS to another provider (Cloudflare is free) is more reliable.")
      P_FIELDS=("DNS_GODADDY_TOKEN|API key and secret, as KEY:SECRET|secret")
      P_TLS=('dns godaddy {$DNS_GODADDY_TOKEN}') ;;
    gandi)
      P_LABEL="Gandi"
      P_MODULE=github.com/caddy-dns/gandi
      P_NS='\.gandi\.net'
      P_HELP=("Create a Personal Access Token (not a legacy API key) with 'Manage domain"
              "technical configurations' permission for this domain.")
      P_FIELDS=("DNS_GANDI_TOKEN|Personal access token|secret")
      P_TLS=('dns gandi {$DNS_GANDI_TOKEN}') ;;
    ionos)
      P_LABEL="IONOS"
      P_MODULE=github.com/caddy-dns/ionos
      P_NS='\.ui-dns\.'
      P_HELP=("Create an API key in the IONOS developer portal. Paste it as prefix.secret.")
      P_FIELDS=("DNS_IONOS_TOKEN|API key (prefix.secret)|secret")
      P_TLS=('dns ionos {$DNS_IONOS_TOKEN}') ;;
    namesilo)
      P_LABEL="NameSilo"
      P_MODULE=github.com/caddy-dns/namesilo
      P_NS='dnsowl\.com'
      P_HELP=("Generate an API key under Account > API Manager.")
      P_FIELDS=("DNS_NAMESILO_KEY|API key|secret")
      P_TLS=('dns namesilo {$DNS_NAMESILO_KEY}') ;;
    dnsimple)
      P_LABEL="DNSimple"
      P_MODULE=github.com/caddy-dns/dnsimple
      P_NS='\.dnsimple\.com'
      P_HELP=("Create an account access token (not a user token) under Account > Access Tokens.")
      P_FIELDS=("DNS_DNSIMPLE_TOKEN|Account access token|secret")
      P_TLS=('dns dnsimple {$DNS_DNSIMPLE_TOKEN}') ;;
    netlify)
      P_LABEL="Netlify DNS"
      P_MODULE=github.com/caddy-dns/netlify
      P_NS='\.nsone\.net'
      P_HELP=("Create a personal access token under User settings > Applications.")
      P_FIELDS=("DNS_NETLIFY_TOKEN|Personal access token|secret")
      P_TLS=('dns netlify {$DNS_NETLIFY_TOKEN}') ;;
    bunny)
      P_LABEL="Bunny DNS"
      P_MODULE=github.com/caddy-dns/bunny
      P_NS='\.bunny\.net'
      P_HELP=("Copy the account API key from Account settings.")
      P_FIELDS=("DNS_BUNNY_KEY|API key|secret")
      P_TLS=('dns bunny {$DNS_BUNNY_KEY}') ;;
    desec)
      P_LABEL="deSEC"
      P_MODULE=github.com/caddy-dns/desec
      P_NS='desec\.(io|org)'
      P_HELP=("Create a token under Token Management.")
      P_FIELDS=("DNS_DESEC_TOKEN|Token|secret")
      P_TLS=('dns desec {$DNS_DESEC_TOKEN}') ;;
    transip)
      P_LABEL="TransIP"
      P_MODULE=github.com/caddy-dns/transip
      P_NS='transip\.(net|nl|eu)'
      P_HELP=("Create a key pair in the control panel (API settings). If you restrict it by IP,"
              "include this server's address. You'll be asked for the private key file's path.")
      P_FIELDS=("DNS_TRANSIP_LOGIN|Account name|text"
                "DNS_TRANSIP_KEY_FILE|Path to the private key file|file:transip.key")
      P_TLS=("dns transip {"
             '	login {$DNS_TRANSIP_LOGIN}'
             "	private_key /secrets/transip.key"
             "}") ;;
    duckdns)
      P_LABEL="Duck DNS"
      P_MODULE=github.com/caddy-dns/duckdns
      P_NS='duckdns\.org'
      P_HELP=("Copy your token from the top of duckdns.org after signing in.")
      P_FIELDS=("DNS_DUCKDNS_TOKEN|Token|secret")
      P_TLS=('dns duckdns {$DNS_DUCKDNS_TOKEN}') ;;
    rfc2136)
      P_LABEL="Your own DNS server (RFC 2136 / TSIG, e.g. BIND)"
      P_MODULE=github.com/caddy-dns/rfc2136
      P_PUBLIC=0
      P_HELP=("The zone must allow dynamic updates signed with this TSIG key.")
      P_FIELDS=("DNS_RFC2136_SERVER|DNS server (host:port)|text"
                "DNS_RFC2136_KEY_NAME|TSIG key name|text"
                "DNS_RFC2136_KEY_ALG|TSIG algorithm|text|hmac-sha256"
                "DNS_RFC2136_KEY|TSIG key (base64)|secret")
      P_TLS=("dns rfc2136 {"
             '	server {$DNS_RFC2136_SERVER}'
             '	key_name {$DNS_RFC2136_KEY_NAME}'
             '	key_alg {$DNS_RFC2136_KEY_ALG}'
             '	key {$DNS_RFC2136_KEY}'
             "}") ;;
    powerdns)
      P_LABEL="PowerDNS"
      P_MODULE=github.com/caddy-dns/powerdns
      P_PUBLIC=0
      P_HELP=("Use the PowerDNS HTTP API URL and an API key allowed to edit this zone.")
      P_FIELDS=("DNS_PDNS_URL|API URL (e.g. https://pdns.example.com)|text"
                "DNS_PDNS_TOKEN|API key|secret")
      P_TLS=('dns powerdns {$DNS_PDNS_URL} {$DNS_PDNS_TOKEN}') ;;
    *) return 1 ;;
  esac
}

# ---------------------------------------------------------------------------
# Output helpers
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

# ask VAR "Question" [default] [secret]
ask() {
  local var="$1" question="$2" default="${3:-}" secret="${4:-}" answer=""
  if [[ -n "${!var:-}" ]]; then return 0; fi
  if ! have_tty; then
    if [[ -n "$default" ]]; then printf -v "$var" '%s' "$default"; return 0; fi
    die "$var is required (no terminal to ask on). Set it in the environment."
  fi
  while [[ -z "$answer" ]]; do
    if [[ -n "$secret" ]]; then
      read -r -s -p "    $question: " answer </dev/tty; echo
    else
      read -r -p "    $question${default:+ [$default]}: " answer </dev/tty
      answer="${answer:-$default}"
    fi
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

# Nameservers of the zone containing $1: walk up the labels until one has NS records.
zone_nameservers() {
  local name="$1" ns=""
  while [[ "$name" == *.* ]]; do
    if command -v dig >/dev/null; then
      ns="$(dig +short NS "$name" 2>/dev/null | grep -v '^;' || true)"
    elif command -v host >/dev/null; then
      ns="$(host -t NS "$name" 2>/dev/null | awk '/name server/ {print $NF}' || true)"
    else
      return 0
    fi
    if [[ -n "$ns" ]]; then printf '%s\n' "${ns,,}"; return 0; fi
    name="${name#*.}"
  done
}

is_ipv4() { [[ "$1" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]]; }

# RFC 1918, loopback, link-local, and carrier-grade NAT ranges: no public
# certificate authority will issue for these.
is_private_ipv4() {
  [[ "$1" =~ ^(10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.|127\.|169\.254\.|100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\.) ]]
}

# ---------------------------------------------------------------------------
# 1. Preflight
# ---------------------------------------------------------------------------
step "Checking this machine"

[[ "$(uname -s)" == Linux ]] || die "This installer supports Linux only."
[[ $EUID -eq 0 ]] || die "Run as root, for example: curl -fsSL https://checkpointvcs.com/install.sh | sudo bash"
command -v curl >/dev/null || die "curl is required."

if ! command -v docker >/dev/null; then
  warn "Docker is not installed."
  confirm "Install Docker now using Docker's official script (get.docker.com)?" \
    || die "Install Docker, then run this again."
  curl -fsSL https://get.docker.com | sh
fi

docker compose version >/dev/null 2>&1 || die "The Docker Compose plugin is missing ('docker compose')."
compose_version="$(docker compose version --short | sed 's/^v//')"
# The override file uses `!reset`, added in Compose 2.24.
if ! printf '2.24.0\n%s\n' "$compose_version" | sort -V -C; then
  die "Docker Compose $compose_version is too old; 2.24 or newer is required."
fi
info "Docker Compose $compose_version"

# ---------------------------------------------------------------------------
# 2. Questions
# ---------------------------------------------------------------------------
if [[ -f "$CHECKPOINT_DIR/.env" ]]; then
  if [[ "${RECONFIGURE:-0}" == 1 ]]; then
    step "Found an existing install in $CHECKPOINT_DIR; asking for new settings (secrets are kept)"
    POSTGRES_PASSWORD="$(sed -n 's/^POSTGRES_PASSWORD=//p' "$CHECKPOINT_DIR/.env")"
  else
    step "Found an existing install in $CHECKPOINT_DIR; keeping its settings"
    info "(Run with RECONFIGURE=1 to change the hostname or certificate method.)"
    set -a
    # shellcheck disable=SC1091
    source "$CHECKPOINT_DIR/.env"
    # shellcheck disable=SC1091
    [[ -f "$CHECKPOINT_DIR/caddy/dns.env" ]] && source "$CHECKPOINT_DIR/caddy/dns.env"
    set +a
  fi
fi

local_ipv4s=()
for ip in $(hostname -I 2>/dev/null || true); do is_ipv4 "$ip" && local_ipv4s+=("$ip"); done

# A hostname given as an IP address picks the no-domain path on its own.
if [[ -n "${CHECKPOINT_HOST:-}" && -z "${DNS_PROVIDER:-}" ]] && is_ipv4 "$CHECKPOINT_HOST"; then
  if is_private_ipv4 "$CHECKPOINT_HOST"; then DNS_PROVIDER=none; else DNS_PROVIDER=ip; fi
fi

if [[ -z "${CHECKPOINT_HOST:-}" ]]; then
  step "About your server"
  info "Users and the Checkpoint client connect to one address. A domain name"
  info "(e.g. checkpoint.mystudio.com) gives the smoothest HTTPS setup, but isn't required."
  if ! confirm "Do you have a domain name for this server?"; then
    public_ip="" lan_ip=""
    for ip in "${local_ipv4s[@]}"; do
      if is_private_ipv4 "$ip"; then lan_ip="${lan_ip:-$ip}"; else public_ip="${public_ip:-$ip}"; fi
    done

    step "Without a domain"
    info "1) This server has a public IP, reachable from the internet on ports 80 and 443."
    info "   Checkpoint uses HTTPS with a free certificate for the IP itself."
    info "2) This server is only on a private network (office LAN, VPN)."
    info "   Checkpoint runs over plain HTTP; no public certificate can be issued for a private IP."
    ask no_domain_choice "Choose 1-2" "$([[ -n "$public_ip" ]] && echo 1 || echo 2)"
    case "$no_domain_choice" in
      1)
        [[ -z "$public_ip" ]] && info "This machine has no public address on its own network interfaces;" \
          && info "if it's behind a router or cloud NAT, enter the public IP that forwards to it."
        ask server_ip "Public IP address" "$public_ip"
        is_ipv4 "$server_ip" || die "'$server_ip' is not an IPv4 address."
        is_private_ipv4 "$server_ip" && die "$server_ip is a private address; choose option 2 instead."
        info "1) https://$server_ip  (certificate for the IP; renewed automatically every few days)"
        info "2) https://${server_ip//./-}.sslip.io  (a free hostname for your IP from the sslip.io service)"
        ask ip_style "Choose 1-2" "1"
        if [[ "$ip_style" == 2 ]]; then
          CHECKPOINT_HOST="${server_ip//./-}.sslip.io" DNS_PROVIDER=http
        else
          CHECKPOINT_HOST="$server_ip" DNS_PROVIDER=ip
        fi
        ;;
      2)
        ask server_ip "Address your team will use to reach this server" "$lan_ip"
        CHECKPOINT_HOST="$server_ip" DNS_PROVIDER=none
        ;;
      *) die "Unknown choice '$no_domain_choice'." ;;
    esac
  fi
fi

if [[ -z "${CHECKPOINT_HOST:-}" ]]; then
  ask CHECKPOINT_HOST "Hostname (e.g. checkpoint.mystudio.com)"
  info "Point a DNS record for it at this machine (a LAN IP is fine when using a DNS provider below)."
fi
CHECKPOINT_HOST="${CHECKPOINT_HOST,,}"
if ! is_ipv4 "$CHECKPOINT_HOST"; then
  [[ "$CHECKPOINT_HOST" =~ ^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$ && "$CHECKPOINT_HOST" == *.* ]] \
    || die "'$CHECKPOINT_HOST' is not a valid hostname."
fi

if [[ -z "${DNS_PROVIDER:-}" ]]; then
  step "Where is the DNS for $CHECKPOINT_HOST hosted?"
  info "The certificate is issued by briefly adding a DNS record through your DNS"
  info "provider's API, so it works even if this server isn't reachable from the internet."

  nameservers="$(zone_nameservers "$CHECKPOINT_HOST")"
  detected=""
  if [[ -n "$nameservers" ]]; then
    for id in "${PROVIDERS[@]}"; do
      provider_def "$id"
      if [[ -n "$P_NS" ]] && grep -Eq "$P_NS" <<<"$nameservers"; then detected="$id"; break; fi
    done
  fi

  if [[ -n "$detected" ]]; then
    provider_def "$detected"
    info "This domain's nameservers belong to ${BOLD}$P_LABEL${RESET}."
    if confirm "Use $P_LABEL?"; then DNS_PROVIDER="$detected"; fi
  elif [[ -n "$nameservers" ]]; then
    info "Couldn't match this domain's nameservers ($(head -n1 <<<"$nameservers"), ...) to a provider."
  fi

  if [[ -z "${DNS_PROVIDER:-}" ]]; then
    have_tty || die "Set DNS_PROVIDER (could not detect it)."
    i=1
    for id in "${PROVIDERS[@]}"; do
      provider_def "$id"
      printf '    %2d) %s\n' "$i" "$P_LABEL"
      i=$((i + 1))
    done
    http_choice=$i custom_choice=$((i + 1))
    printf '    %2d) %s\n' "$http_choice" "Not listed, and this server is reachable from the internet on port 80"
    printf '    %2d) %s\n' "$custom_choice" "Not listed: I'll name another Caddy DNS plugin (advanced)"
    ask provider_choice "Choose 1-$custom_choice"
    if [[ "$provider_choice" =~ ^[0-9]+$ ]] && (( provider_choice >= 1 && provider_choice < http_choice )); then
      DNS_PROVIDER="${PROVIDERS[provider_choice - 1]}"
    elif [[ "$provider_choice" == "$http_choice" ]]; then
      DNS_PROVIDER=http
    elif [[ "$provider_choice" == "$custom_choice" ]]; then
      DNS_PROVIDER=custom
    else
      die "Unknown choice '$provider_choice'."
    fi
  fi
fi

# Resolve the chosen method into: a Caddy plugin to build, the lines of the
# tls block, and the credential variables to store in caddy/dns.env.
#   use_caddy=0 only for plain HTTP on a private network.
caddy_module="" tls_lines=() dns_vars=() public_dns=1 use_caddy=1
mkdir -p "$CHECKPOINT_DIR/caddy/secrets"
chmod 700 "$CHECKPOINT_DIR/caddy/secrets"
case "$DNS_PROVIDER" in
  none)
    use_caddy=0
    warn "Plain HTTP: passwords and access tokens cross the network unencrypted."
    warn "Use this only on a network you trust. To switch to HTTPS later, get a domain"
    warn "(DNS hosting can be free) and re-run this installer with RECONFIGURE=1."
    ;;
  ip)
    is_ipv4 "$CHECKPOINT_HOST" || die "DNS_PROVIDER=ip needs CHECKPOINT_HOST to be an IPv4 address."
    # Caddy uses its own internal CA for IP addresses unless told otherwise.
    # Let's Encrypt issues IP certificates only with the short-lived profile.
    tls_lines=('issuer acme {' '	email {$ACME_EMAIL}' '	profile shortlived' '}')
    ;;
  http)
    info "Port 80 must be reachable from the internet for the certificate to be issued."
    ;;
  custom)
    info "Find plugins at https://github.com/caddy-dns. You'll need its Go module path and"
    info "the 'dns ...' config that goes inside Caddy's tls block, as its README shows."
    info "Type \\n where the README starts a new line, e.g.:"
    info "  dns inwx {\\n username myuser\\n password mypass\\n}"
    info "Credentials typed here are stored in caddy/Caddyfile (readable by root only)."
    ask DNS_CUSTOM_MODULE "Go module (e.g. github.com/caddy-dns/inwx)"
    ask DNS_CUSTOM_DIRECTIVE "dns config"
    caddy_module="$DNS_CUSTOM_MODULE"
    escaped_newline='\n' newline=$'\n'
    mapfile -t tls_lines <<<"${DNS_CUSTOM_DIRECTIVE//"$escaped_newline"/$newline}"
    dns_vars=(DNS_CUSTOM_MODULE DNS_CUSTOM_DIRECTIVE)
    ;;
  *)
    provider_def "$DNS_PROVIDER" || die "Unknown DNS_PROVIDER '$DNS_PROVIDER'."
    step "$P_LABEL credentials"
    for line in "${P_HELP[@]}"; do info "$line"; done
    for field in "${P_FIELDS[@]}"; do
      IFS='|' read -r var prompt kind default <<<"$field"
      case "$kind" in
        secret) ask "$var" "$prompt" "" secret ;;
        file:*)
          target="$CHECKPOINT_DIR/caddy/secrets/${kind#file:}"
          if [[ ! -f "$target" ]]; then
            ask "$var" "$prompt"
            [[ -f "${!var}" ]] || die "No file at '${!var}'."
            install -m 600 "${!var}" "$target"
          fi
          continue ;; # the file is mounted; nothing to put in dns.env
        *) ask "$var" "$prompt" "${default:-}" ;;
      esac
      dns_vars+=("$var")
    done
    caddy_module="$P_MODULE"
    tls_lines=("${P_TLS[@]}")
    public_dns="$P_PUBLIC"
    ;;
esac

# Check propagation through a public resolver: an office DNS server or a
# split-horizon setup can hide the challenge record from Caddy otherwise.
if [[ -n "$caddy_module" && "$public_dns" == 1 && "$DNS_PROVIDER" != custom ]]; then
  tls_lines+=("resolvers 1.1.1.1 8.8.8.8")
fi

if [[ $use_caddy == 1 ]]; then
  ask ACME_EMAIL "Email for certificate notices"
fi

# Ports this setup publishes. Containers from a previous run of this
# installer may hold them already, which is fine.
if [[ $use_caddy == 1 ]]; then ports=(80 443 13001); else ports=(13000 13001); fi
for port in "${ports[@]}"; do
  if ss -ltnH "sport = :$port" 2>/dev/null | grep -q .; then
    docker ps --filter "publish=$port" --format '{{.Names}}' | grep -q '^checkpoint-' \
      || die "Port $port is already in use. Stop whatever is listening on it and run this again."
  fi
done

# ---------------------------------------------------------------------------
# 3. DNS check (hostnames only)
# ---------------------------------------------------------------------------
resolved=""
if ! is_ipv4 "$CHECKPOINT_HOST"; then
  step "Checking DNS for $CHECKPOINT_HOST"
  resolved="$(getent ahostsv4 "$CHECKPOINT_HOST" 2>/dev/null | awk '{print $1; exit}' || true)"
  if [[ -z "$resolved" ]]; then
    warn "$CHECKPOINT_HOST does not resolve yet. Create its DNS record (an A record pointing at this machine)."
    [[ "$DNS_PROVIDER" == http ]] && warn "Certificates cannot be issued over HTTP until it does."
    confirm "Continue anyway?" || exit 1
  elif [[ " ${local_ipv4s[*]} " == *" $resolved "* ]]; then
    info "Resolves to $resolved (this machine)."
  else
    info "Resolves to $resolved, which is not one of this machine's addresses (${local_ipv4s[*]})."
    info "That is expected behind NAT or a load balancer, as long as it forwards to this machine."
  fi
fi

# ---------------------------------------------------------------------------
# 4. Files
# ---------------------------------------------------------------------------
write_files() {
  local app_url storage_url f var line import_line caddy_image_lines

  if [[ $use_caddy == 1 ]]; then
    # The storage server shares the hostname (and so the certificate) on port
    # 13001, so only one DNS record is needed.
    app_url="https://$CHECKPOINT_HOST" storage_url="https://$CHECKPOINT_HOST:13001"
  else
    app_url="http://$CHECKPOINT_HOST:13000" storage_url="http://$CHECKPOINT_HOST:13001"
  fi

  step "Writing files to $CHECKPOINT_DIR"
  mkdir -p "$CHECKPOINT_DIR/config/app" "$CHECKPOINT_DIR/config/server"
  cd "$CHECKPOINT_DIR"

  for f in "${REPO_FILES[@]}"; do
    # Keep a config file the admin may have edited; always refresh the base compose file.
    if [[ -f "$f" && "$f" != docker-compose.yaml ]]; then continue; fi
    curl -fsSL "$RAW_BASE/$f" -o "$f.tmp" || die "Could not download $f from $RAW_BASE"
    mv "$f.tmp" "$f"
  done

  sed -i -E "s#^external-url:.*#external-url: \"$app_url\"#" config/app/server.yaml
  sed -i -E "s#^(  external:).*#\1 \"$storage_url\"#" config/app/storage.yaml
  grep -qF "\"$app_url\"" config/app/server.yaml || die "Could not set external-url in config/app/server.yaml"
  grep -qF "\"$storage_url\"" config/app/storage.yaml || die "Could not set backend-url.external in config/app/storage.yaml"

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

  # .env: settings Compose interpolates. caddy/dns.env: DNS credentials, passed
  # to the Caddy container only.
  cat > .env <<EOF
CHECKPOINT_HOST=$CHECKPOINT_HOST
ACME_EMAIL=${ACME_EMAIL:-}
DNS_PROVIDER=$DNS_PROVIDER
POSTGRES_PASSWORD=$POSTGRES_PASSWORD
EOF
  : > caddy/dns.env
  for var in "${dns_vars[@]}"; do printf '%s=%s\n' "$var" "${!var}" >> caddy/dns.env; done
  umask 022
  chmod 600 config/.secrets .env caddy/dns.env

  if [[ $use_caddy == 0 ]]; then
    rm -f caddy/Dockerfile caddy/Caddyfile
    cat > docker-compose.override.yaml <<EOF
# Written by install.sh. Re-running the installer rewrites this file.
# Plain HTTP on a private network: the app and server publish their own ports.
services:
  postgres:
    environment:
      POSTGRES_PASSWORD: \${POSTGRES_PASSWORD}
EOF
    return 0
  fi

  # Caddy image: stock unless a DNS plugin is needed.
  if [[ -n "$caddy_module" ]]; then
    cat > caddy/Dockerfile <<EOF
FROM caddy:2-builder AS builder
RUN xcaddy build --with $caddy_module
FROM caddy:2
COPY --from=builder /usr/bin/caddy /usr/bin/caddy
EOF
    caddy_image_lines=$'    build: ./caddy\n    image: checkpoint-caddy:local'
  else
    rm -f caddy/Dockerfile
    caddy_image_lines='    image: caddy:2'
  fi

  {
    printf '{\n\temail {$ACME_EMAIL}\n}\n\n'
    if (( ${#tls_lines[@]} )); then
      printf '(checkpoint_tls) {\n\ttls {\n'
      for line in "${tls_lines[@]}"; do printf '\t\t%s\n' "$line"; done
      printf '\t}\n}\n\n'
      import_line=$'\timport checkpoint_tls\n'
    else
      import_line=""
    fi
    printf '# Web UI and API\n{$CHECKPOINT_HOST} {\n%s\treverse_proxy app:13000\n}\n\n' "$import_line"
    printf '# Storage server: same address and certificate, port 13001\n{$CHECKPOINT_HOST}:13001 {\n%s\treverse_proxy server:13001\n}\n' "$import_line"
  } > caddy/Caddyfile
  chmod 600 caddy/Caddyfile

  # Layered on the repo's docker-compose.yaml, which stays unmodified so a
  # re-run can refresh it.
  cat > docker-compose.override.yaml <<EOF
# Written by install.sh. Re-running the installer rewrites this file.
services:
  caddy:
    container_name: checkpoint-caddy
$caddy_image_lines
    restart: unless-stopped
    networks: [checkpoint]
    ports:
      - "80:80"
      - "443:443"
      - "443:443/udp"
      - "13001:13001"
    environment:
      CHECKPOINT_HOST: \${CHECKPOINT_HOST}
      ACME_EMAIL: \${ACME_EMAIL}
    env_file: ./caddy/dns.env
    volumes:
      - ./caddy/Caddyfile:/etc/caddy/Caddyfile:ro
      - ./caddy/secrets:/secrets:ro
      # Certificates and the ACME account. Losing this means re-issuing, and
      # Let's Encrypt rate-limits repeated issuance.
      - caddy-data:/data
      - caddy-config:/config
    depends_on: [app, server]

  postgres:
    environment:
      POSTGRES_PASSWORD: \${POSTGRES_PASSWORD}

  # Only Caddy is reachable from outside.
  app:
    ports: !reset []
  server:
    ports: !reset []

volumes:
  caddy-data:
  caddy-config:
EOF
}

# ---------------------------------------------------------------------------
# 5. Start
# ---------------------------------------------------------------------------
start_stack() {
  step "Starting Checkpoint"
  [[ -n "$caddy_module" ]] && info "Building Caddy with the DNS plugin (first run takes a minute or two)..."
  docker compose up -d --build --remove-orphans
  # Compose doesn't notice a changed Caddyfile (same mount), so recreate Caddy
  # to load it. This also gives the certificate check below a fresh log.
  if [[ $use_caddy == 1 ]]; then docker compose up -d --no-deps --force-recreate caddy; fi
}

# Sets cert_ok=1 once Caddy reports an issued certificate.
wait_for_cert() {
  cert_ok=0
  step "Waiting for the certificate"
  for _ in $(seq 1 60); do
    if docker compose logs caddy 2>&1 | grep -q "certificate obtained successfully"; then cert_ok=1; break; fi
    if docker compose logs caddy 2>&1 | grep -qi "could not get certificate"; then break; fi
    sleep 5
  done
  if [[ $cert_ok == 1 ]]; then info "Certificate issued for $CHECKPOINT_HOST."; fi
}

write_files
start_stack
cert_ok=1
if [[ $use_caddy == 1 ]]; then
  wait_for_cert

  # IP certificates are new; if one can't be issued, fall back to an sslip.io
  # hostname for the same IP, which uses the long-established HTTP challenge.
  if [[ $cert_ok == 0 && "$DNS_PROVIDER" == ip ]]; then
    sslip_host="${CHECKPOINT_HOST//./-}.sslip.io"
    warn "Couldn't get a certificate for the IP address."
    if confirm "Switch to https://$sslip_host instead?"; then
      CHECKPOINT_HOST="$sslip_host" DNS_PROVIDER=http tls_lines=()
      write_files
      start_stack
      wait_for_cert
    fi
  fi

  if [[ $cert_ok == 0 ]]; then
    warn "No certificate yet (Caddy keeps retrying in the background). Check: cd $CHECKPOINT_DIR && docker compose logs caddy"
    case "$DNS_PROVIDER" in
      http|ip)
        warn "Common causes: ports 80 and 443 are blocked by a firewall or security group,"
        warn "or the address doesn't route to this server from the internet." ;;
      *)
        warn "Common causes: the credentials can't edit this domain's DNS zone, or (for providers"
        warn "with IP allowlists) this server's public IP isn't allowed. Fix caddy/dns.env, then:"
        warn "cd $CHECKPOINT_DIR && docker compose up -d --force-recreate caddy" ;;
    esac
  fi
fi

step "Waiting for the app (the first start downloads Checkpoint)"
if [[ $use_caddy == 1 ]]; then
  check_url="https://$CHECKPOINT_HOST/" check_args=(--connect-to "$CHECKPOINT_HOST:443:127.0.0.1:443")
else
  check_url="http://127.0.0.1:13000/" check_args=()
fi
app_ok=0
for _ in $(seq 1 120); do
  if curl -fsS -o /dev/null "${check_args[@]}" "$check_url" 2>/dev/null; then app_ok=1; break; fi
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

if [[ $use_caddy == 1 ]]; then
  info "Open:          ${BOLD}https://$CHECKPOINT_HOST${RESET}"
else
  info "Open:          ${BOLD}http://$CHECKPOINT_HOST:13000${RESET}"
fi
info "Installed in:  $CHECKPOINT_DIR"
case "$DNS_PROVIDER" in
  none)    info "Firewall:      allow TCP 13000 and 13001 from your team's network." ;;
  ip|http) info "Firewall:      allow TCP 80, 443, and 13001 from the internet (80 is needed for renewals)." ;;
  *)       info "Firewall:      allow TCP 443 and 13001 from your team's network (80 is optional)." ;;
esac
info "Back up:       config/.secrets, .env, caddy/, and the postgres-data and storage-data volumes."

if [[ "$DNS_PROVIDER" == ip || "$CHECKPOINT_HOST" == *.sslip.io ]]; then
  echo
  warn "This address is tied to the server's IP. Use a static (reserved) IP: if it changes,"
  warn "everyone has to reconnect to the new address. Re-run with RECONFIGURE=1 to update it."
fi
if [[ "$DNS_PROVIDER" != none && "$DNS_PROVIDER" != ip && "$DNS_PROVIDER" != http ]] \
  && [[ -n "$resolved" ]] && is_private_ipv4 "$resolved"; then
  echo
  warn "$CHECKPOINT_HOST points at a private address. Some routers block public names"
  warn "that resolve to private IPs (\"DNS rebinding protection\"). If clients can't resolve"
  warn "it, allow the domain in your router or local DNS settings."
fi
printf '%s\n' "$DIM    Re-run this installer any time to repair it; secrets are kept.$RESET"
