#!/usr/bin/env bash
# ==============================================================================
# X Router — High-Performance Multi-Tenant AI Gateway Installer
# https://github.com/johsua092-ui/xrouter
#
# Safe to run more than once: an existing .env and systemd unit are backed up
# before anything is written, secrets are preserved unless --rotate-secrets is
# given, and the build goes to a staging dist dir that is swapped in only after
# it verifies.
# ==============================================================================

set -euo pipefail
umask 077

# Terminal colors
CYAN='\033[0;36m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
RED='\033[0;31m'
NC='\033[0m' # No Color
BOLD='\033[1m'

err() { echo -e "${RED}✗ $*${NC}" >&2; }
warn() { echo -e "${YELLOW}⚠  $*${NC}" >&2; }
die() {
    err "$*"
    exit 1
}

# Helper for generating cryptographically secure hex strings
generate_random_hex() {
    local length=${1:-32}
    if command -v openssl >/dev/null 2>&1; then
        openssl rand -hex "$length"
    elif command -v python3 >/dev/null 2>&1; then
        python3 -c "import secrets; print(secrets.token_hex($length))"
    elif command -v node >/dev/null 2>&1; then
        node -e "console.log(require('crypto').randomBytes($length).toString('hex'))"
    else
        die "no openssl, python3 or node available to generate secrets"
    fi
}

# ── Defaults ────────────────────────────────────────────────────────────────
PORT="20128"
PASSWORD=""
JWT_SECRET=""
MACHINE_SALT=""
API_KEY_SECRET=""
DATA_DIR="/var/lib/xrouter"
SERVICE_NAME="xrouter"
NON_INTERACTIVE=false
ROTATE_SECRETS=false
DRY_RUN=false
SKIP_BUILD=false
SKIP_SERVICE=false

BASE_URL=""
CLOUD_URL="https://xrouter.com"

NODE_ENV="production"
ENABLE_REQUEST_LOGS="false"
OBSERVABILITY_ENABLED="true"
AUTH_COOKIE_SECURE="false"

# Where the systemd unit goes; overridable so the install tests never touch the
# host's real unit directory.
UNIT_DIR="${XR_SYSTEMD_UNIT_DIR:-/etc/systemd/system}"

# ── Flags ───────────────────────────────────────────────────────────────────
while [[ "$#" -gt 0 ]]; do
    case "$1" in
        --port) PORT="${2:-}"; shift ;;
        --password) PASSWORD="${2:-}"; shift ;;
        --jwt-secret) JWT_SECRET="${2:-}"; shift ;;
        --salt|--machine-salt) MACHINE_SALT="${2:-}"; shift ;;
        --api-key-secret) API_KEY_SECRET="${2:-}"; shift ;;
        --data-dir) DATA_DIR="${2:-}"; shift ;;
        --base-url) BASE_URL="${2:-}"; shift ;;
        --cloud-url) CLOUD_URL="${2:-}"; shift ;;
        --node-env) NODE_ENV="${2:-}"; shift ;;
        --enable-request-logs) ENABLE_REQUEST_LOGS="${2:-}"; shift ;;
        --observability) OBSERVABILITY_ENABLED="${2:-}"; shift ;;
        --auth-cookie-secure) AUTH_COOKIE_SECURE="${2:-}"; shift ;;
        --require-api-key)
            # Kept so existing scripts do not break, but the router has no such
            # switch: access is enforced per API key (allowedModels, rpm/tpm,
            # ipWhitelist), not through one global toggle.
            warn "--require-api-key is a no-op: X Router enforces access through API key permissions, not a global toggle."
            shift
            ;;
        --rotate-secrets) ROTATE_SECRETS=true ;;
        --skip-build) SKIP_BUILD=true ;;
        --skip-service) SKIP_SERVICE=true ;;
        --dry-run) DRY_RUN=true ;;
        --yes|-y) NON_INTERACTIVE=true ;;
        --help|-h)
            cat <<'USAGE'
Usage: bash install.sh [OPTIONS]

Options:
  --port <port>                 Listen port (default: 20128)
  --password <pw>               Initial admin password (only seeds a fresh DATA_DIR)
  --jwt-secret <secret>         JWT session secret (or 'auto')
  --salt <salt>                 Machine ID salt (or 'auto')
  --api-key-secret <secret>     API key HMAC secret (or 'auto')
  --data-dir <path>             Database directory (default: /var/lib/xrouter)
  --base-url <url>              Custom Base URL (e.g. https://your-domain.com)
  --cloud-url <url>             Cloud URL (default: https://xrouter.com)
  --node-env <env>              Node environment: production | development
  --enable-request-logs <bool>  Enable request logs (default: false)
  --observability <bool>        Enable telemetry/observability (default: true)
  --auth-cookie-secure <bool>   Require HTTPS for auth cookie (default: false)
  --rotate-secrets              Regenerate JWT / API key / machine secrets
                                (invalidates sessions and issued API keys)
  --skip-build                  Do not run npm install/build
  --skip-service                Do not install or restart the systemd unit
  --dry-run                     Show the resolved configuration and exit
  -y, --yes                     Non-interactive mode (accept defaults)
  -h, --help                    Show this help
USAGE
            exit 0
            ;;
        *)
            err "Unknown option: $1"
            exit 2
            ;;
    esac
    shift
done

# ── Locate the checkout ─────────────────────────────────────────────────────
# BASH_SOURCE is empty when this script is piped into bash, so fall back to PWD
# and refuse to continue when neither is a checkout: writing a systemd unit and
# a .env into an arbitrary directory produced a crash-looping service that still
# announced success.
SELF_DIR=""
if [[ -n "${BASH_SOURCE[0]:-}" && -f "${BASH_SOURCE[0]}" ]]; then
    SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
fi
if [[ -n "$SELF_DIR" && -f "$SELF_DIR/custom-server.js" ]]; then
    REPO_DIR="$SELF_DIR"
else
    REPO_DIR="$(pwd)"
fi

echo -e "${CYAN}${BOLD}"
# Rendered verbatim (quoted heredoc): every backslash here is one character on
# screen, so this art must stay byte-for-byte the shape the installer has always
# printed — '\_\\' or a trailing '\' on the last row is a visible defect.
cat <<'BANNER'
  __  __   ____   ____   _   _  _____  ______  ____
  \ \/ /  |  _ \ / __ \ | | | ||_   _||  ____||  _ \
   \  /   | |_) | |  | || | | |  | |  | |__   | |_) |
   /  \   |  _ <| |  | || | | |  | |  |  __|  |  _ <
  /_/\_\  |_| \_\ \__/ /| |_| |  | |  | |____ |_| \_\
                   \____/  \___/   |_|  |______||_|
BANNER
echo -e "${NC}"
echo -e "${GREEN}${BOLD}Welcome to X Router Production Installer & Setup Wizard${NC}\n"

if [[ ! -f "$REPO_DIR/custom-server.js" ]]; then
    err "custom-server.js not found in $REPO_DIR"
    err "Run this script from an X Router checkout (git clone ..., then bash install.sh)."
    err "A piped install from \$HOME has no application to wire to a service."
    exit 2
fi
cd "$REPO_DIR"
echo -e "Installing from: ${BOLD}$REPO_DIR${NC}"

# ── Input validation ────────────────────────────────────────────────────────
validate_port() {
    [[ "$1" =~ ^[0-9]{1,5}$ ]] && (( $1 >= 1 && $1 <= 65535 ))
}

# Accepts true/false/yes/no/1/0/on/off (any case) and prints true|false.
normalize_bool() {
    case "$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]')" in
        true|yes|y|1|on) echo true ;;
        false|no|n|0|off) echo false ;;
        *) return 1 ;;
    esac
}

validate_url() {
    [[ "$1" =~ ^https?://[^[:space:]]+$ ]]
}

# Prompts read from the controlling terminal, never from stdin: `curl ... | bash`
# puts the script itself on stdin, and `read` then consumes the remaining script
# lines as answers — that is exactly how the admin password used to become a
# comment line lifted out of this file.
# `[[ -r /dev/tty ]]` is not enough: the device node is always readable, so it
# reports "yes" even without a controlling terminal (cron, CI, setsid). Try to
# actually open it.
TTY_OK=false
if { : < /dev/tty; } 2>/dev/null; then
    TTY_OK=true
fi

ask() {
    local prompt="$1" var="$2" default="${3:-}" answer=""
    if [[ "$TTY_OK" == true ]]; then
        read -r -p "$prompt" answer < /dev/tty || answer=""
    fi
    if [[ -z "$answer" ]]; then
        answer="$default"
    fi
    printf -v "$var" '%s' "$answer"
}

if [[ "$NON_INTERACTIVE" != true && "$DRY_RUN" != true ]]; then
    if [[ "$TTY_OK" != true ]]; then
        err "stdin is not a terminal and /dev/tty is unavailable, so the wizard cannot ask questions."
        err "Re-run with --yes to accept the defaults, or run it interactively."
        exit 2
    fi
    echo -e "\n${YELLOW}Please configure your X Router instance:${NC}\n"

    ask "Port to run on [${PORT}]: " PORT_IN
    PORT="${PORT_IN:-$PORT}"

    ask "Dashboard initial password (empty = generate a strong one): " INPUT_PW
    PASSWORD="${INPUT_PW:-$PASSWORD}"

    echo -e "\n${BOLD}Deployment & Base URL Configuration:${NC}"
    echo "1) Local only (http://localhost:${PORT}) [Default]"
    echo "2) Public / Custom Domain (e.g. https://your-domain.com)"
    ask "Select deployment mode [1]: " DEPLOY_CHOICE
    if [[ "${DEPLOY_CHOICE:-}" == "2" ]]; then
        ask "Enter public BASE_URL (e.g. https://xrouter.example.com): " INPUT_BASE_URL
        BASE_URL="${INPUT_BASE_URL:-$BASE_URL}"
    fi

    ask "Cloud URL [${CLOUD_URL}]: " INPUT_CLOUD_URL
    CLOUD_URL="${INPUT_CLOUD_URL:-$CLOUD_URL}"

    echo -e "\n${BOLD}Environment Mode:${NC}"
    echo "1) Production [Default]"
    echo "2) Development"
    ask "Select environment [1]: " ENV_CHOICE
    if [[ "${ENV_CHOICE:-}" == "2" ]]; then NODE_ENV="development"; else NODE_ENV="production"; fi

    echo -e "\n${BOLD}Feature Toggles (true/false):${NC}"
    ask "Enable request logs? [${ENABLE_REQUEST_LOGS}]: " INPUT_LOGS
    ENABLE_REQUEST_LOGS="${INPUT_LOGS:-$ENABLE_REQUEST_LOGS}"
    ask "Enable observability telemetry? [${OBSERVABILITY_ENABLED}]: " INPUT_OBS
    OBSERVABILITY_ENABLED="${INPUT_OBS:-$OBSERVABILITY_ENABLED}"
fi

# Validate (and normalize) everything before a single byte is written.
if ! validate_port "$PORT"; then
    err "Invalid port: '$PORT' (expected 1-65535)"
    exit 2
fi

if [[ -n "$BASE_URL" ]]; then
    BASE_URL="${BASE_URL%/}"
    if ! validate_url "$BASE_URL"; then
        err "Invalid BASE_URL: '$BASE_URL' (expected an http:// or https:// URL)"
        exit 2
    fi
fi
if ! validate_url "${CLOUD_URL%/}"; then
    err "Invalid CLOUD_URL: '$CLOUD_URL' (expected an http:// or https:// URL)"
    exit 2
fi
CLOUD_URL="${CLOUD_URL%/}"

for pair in ENABLE_REQUEST_LOGS OBSERVABILITY_ENABLED AUTH_COOKIE_SECURE; do
    raw="${!pair}"
    if ! normalized="$(normalize_bool "$raw")"; then
        err "Invalid boolean for ${pair}: '$raw' (expected true/false)"
        exit 2
    fi
    printf -v "$pair" '%s' "$normalized"
done

if [[ -z "$BASE_URL" ]]; then
    BASE_URL="http://localhost:${PORT}"
fi
if [[ "$BASE_URL" == https://* ]]; then
    AUTH_COOKIE_SECURE="true"
fi
NEXT_PUBLIC_BASE_URL="$BASE_URL"
NEXT_PUBLIC_CLOUD_URL="$CLOUD_URL"

# ── Preflight ───────────────────────────────────────────────────────────────
command -v node >/dev/null 2>&1 || die "node is required (>= 20) and was not found on PATH"
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
if [[ "$NODE_MAJOR" =~ ^[0-9]+$ ]] && (( NODE_MAJOR < 20 )); then
    die "node $(node -v 2>/dev/null || echo unknown) is too old; X Router needs Node >= 20"
fi
if [[ "$SKIP_BUILD" != true ]]; then
    command -v npm >/dev/null 2>&1 || die "npm is required to build the app (or pass --skip-build)"
fi

# ── Configuration summary (--dry-run stops here) ────────────────────────────
echo -e "\n${CYAN}Resolved configuration:${NC}"
cat <<SUMMARY
  Repository      : $REPO_DIR
  Port            : $PORT
  Environment     : $NODE_ENV
  Data directory  : $DATA_DIR
  Base URL        : $BASE_URL
  Cloud URL       : $CLOUD_URL
  Request logs    : $ENABLE_REQUEST_LOGS
  Observability   : $OBSERVABILITY_ENABLED
  Cookie secure   : $AUTH_COOKIE_SECURE
SUMMARY

if [[ "$DRY_RUN" == true ]]; then
    echo -e "\n${YELLOW}--dry-run: nothing written, service untouched.${NC}"
    exit 0
fi

# ── Secrets: reuse existing values unless asked to rotate ───────────────────
ENV_FILE=".env"
existing_value() {
    [[ -f "$ENV_FILE" ]] || return 0
    sed -n "s/^$1=//p" "$ENV_FILE" | head -n1
}

reuse_or_generate() {
    local var="$1" key="$2" len="$3" current="${!1:-}"
    if [[ -z "$current" || "$current" == "auto" ]]; then
        if [[ "$ROTATE_SECRETS" != true ]]; then
            current="$(existing_value "$key")"
        fi
    fi
    if [[ -z "$current" || "$current" == "auto" ]]; then
        current="$(generate_random_hex "$len")"
    fi
    printf -v "$var" '%s' "$current"
}

reuse_or_generate JWT_SECRET JWT_SECRET 32
reuse_or_generate MACHINE_SALT MACHINE_ID_SALT 16
reuse_or_generate API_KEY_SECRET API_KEY_SECRET 16

PASSWORD_GENERATED=false
if [[ -z "$PASSWORD" ]]; then
    PASSWORD="$(generate_random_hex 8)"
    PASSWORD_GENERATED=true
fi

# ── .env: back up, then write atomically ────────────────────────────────────
BACKUP_ENV=""
if [[ -f "$ENV_FILE" ]]; then
    BACKUP_ENV="${ENV_FILE}.bak-$(date -u +%Y%m%dT%H%M%SZ)"
    cp -p "$ENV_FILE" "$BACKUP_ENV"
    chmod 600 "$BACKUP_ENV"
    echo -e "\n${YELLOW}Existing .env backed up to ${BACKUP_ENV}${NC}"
    if [[ "$ROTATE_SECRETS" == true ]]; then
        echo -e "${YELLOW}Secrets rotated on request: existing sessions and issued API keys stop working.${NC}"
    else
        echo -e "${YELLOW}Secrets preserved (pass --rotate-secrets to regenerate them).${NC}"
    fi
fi

echo -e "\n${CYAN}Writing .env configuration...${NC}"
TMP_ENV="${ENV_FILE}.tmp.$$"
cat > "$TMP_ENV" <<EOF
# X Router environment configuration
# Generated at $(date -u +"%Y-%m-%dT%H:%M:%SZ") via install.sh

# Authentication & Security
JWT_SECRET=${JWT_SECRET}
INITIAL_PASSWORD=${PASSWORD}
API_KEY_SECRET=${API_KEY_SECRET}
MACHINE_ID_SALT=${MACHINE_SALT}

# Runtime & Server
PORT=${PORT}
NODE_ENV=${NODE_ENV}
DATA_DIR=${DATA_DIR}
ENABLE_REQUEST_LOGS=${ENABLE_REQUEST_LOGS}
OBSERVABILITY_ENABLED=${OBSERVABILITY_ENABLED}
AUTH_COOKIE_SECURE=${AUTH_COOKIE_SECURE}

# URLs
BASE_URL=${BASE_URL}
NEXT_PUBLIC_BASE_URL=${NEXT_PUBLIC_BASE_URL}
CLOUD_URL=${CLOUD_URL}
NEXT_PUBLIC_CLOUD_URL=${NEXT_PUBLIC_CLOUD_URL}
EOF
chmod 600 "$TMP_ENV"
mv "$TMP_ENV" "$ENV_FILE"
echo -e "${GREEN}✓ .env written (mode 600)${NC}"

# ── Data directory ──────────────────────────────────────────────────────────
if [[ "$EUID" -eq 0 ]]; then
    mkdir -p "$DATA_DIR"
    chmod 700 "$DATA_DIR"
    echo -e "${GREEN}✓ Data directory ready: ${DATA_DIR} (mode 700)${NC}"
else
    warn "Not running as root: $DATA_DIR is neither created nor permission-tightened here."
fi

# ── Build (staged, never in place) ──────────────────────────────────────────
PREV_BUILD=""
if [[ "$SKIP_BUILD" != true && -f package.json ]]; then
    echo -e "\n${CYAN}Installing dependencies and building into a staging dist dir...${NC}"
    STAGE=".next-new"
    rm -rf "$STAGE"
    if [[ -f package-lock.json ]]; then
        npm ci --no-audit --no-fund
    else
        npm install --no-audit --no-fund
    fi
    NEXT_DIST_DIR="$STAGE" npm run build
    [[ -f "$STAGE/BUILD_ID" ]] || die "build finished without $STAGE/BUILD_ID"
    [[ -f "$STAGE/standalone/server.js" ]] || die "build produced no standalone server"
    if [[ -d .next ]]; then
        PREV_BUILD=".next-old-$(date -u +%Y%m%dT%H%M%SZ)"
        mv .next "$PREV_BUILD"
    fi
    mv "$STAGE" .next
    echo -e "${GREEN}✓ Build installed${NC}${PREV_BUILD:+ (previous build kept at ${PREV_BUILD})}"
fi

# ── systemd unit (backup before overwrite) ──────────────────────────────────
SERVICE_MANAGED=false
if [[ "$EUID" -eq 0 && "$SKIP_SERVICE" != true ]] && command -v systemctl >/dev/null 2>&1; then
    echo -e "\n${CYAN}Configuring systemd service (${SERVICE_NAME}.service)...${NC}"
    UNIT_FILE="${UNIT_DIR}/${SERVICE_NAME}.service"
    NODE_BIN="$(command -v node || echo /usr/bin/node)"
    mkdir -p "$UNIT_DIR"
    if [[ -f "$UNIT_FILE" ]]; then
        UNIT_BACKUP="${UNIT_FILE}.bak-$(date -u +%Y%m%dT%H%M%SZ)"
        cp -p "$UNIT_FILE" "$UNIT_BACKUP"
        echo -e "${YELLOW}Existing unit backed up to ${UNIT_BACKUP}${NC}"
    fi
    cat > "$UNIT_FILE" <<EOF
[Unit]
Description=X Router High-Performance Multi-Tenant AI Gateway
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=root
WorkingDirectory=${REPO_DIR}
ExecStart=${NODE_BIN} custom-server.js --port ${PORT}
Restart=always
RestartSec=5
Environment=NODE_ENV=${NODE_ENV}
LimitNOFILE=65536

[Install]
WantedBy=multi-user.target
EOF
    systemctl daemon-reload
    systemctl enable "$SERVICE_NAME.service" >/dev/null 2>&1 || warn "could not enable ${SERVICE_NAME}.service"
    systemctl restart "$SERVICE_NAME.service"
    SERVICE_MANAGED=true
    echo -e "${GREEN}✓ ${SERVICE_NAME}.service enabled and restarted${NC}"
fi

# ── Health check ────────────────────────────────────────────────────────────
HEALTH_URL="http://127.0.0.1:${PORT}/api/health"
if [[ "$SERVICE_MANAGED" == true ]]; then
    if ! command -v curl >/dev/null 2>&1; then
        warn "curl not found — skipping the health check; verify with: ${HEALTH_URL}"
    else
        healthy=false
        for _ in $(seq 1 40); do
            if curl -fsS --max-time 3 "$HEALTH_URL" >/dev/null 2>&1; then healthy=true; break; fi
            sleep 0.5
        done
        if [[ "$healthy" != true ]]; then
            err "Service is running but ${HEALTH_URL} never answered."
            err "Inspect: journalctl -u ${SERVICE_NAME} -n 50"
            [[ -n "$PREV_BUILD" ]] && err "Roll back the build: mv .next .next-bad && mv ${PREV_BUILD} .next && systemctl restart ${SERVICE_NAME}"
            [[ -n "$BACKUP_ENV" ]] && err "Roll back the config: cp ${BACKUP_ENV} .env && systemctl restart ${SERVICE_NAME}"
            exit 1
        fi
        echo -e "${GREEN}✓ Health check passed (${HEALTH_URL})${NC}"
    fi
fi

# ── Summary ─────────────────────────────────────────────────────────────────
echo -e "\n${GREEN}${BOLD}================================================================${NC}"
if [[ "$SERVICE_MANAGED" == true ]]; then
    echo -e "${GREEN}${BOLD}              X ROUTER SETUP COMPLETE 🎉                        ${NC}"
else
    echo -e "${GREEN}${BOLD}        X ROUTER CONFIGURED (systemd service not installed)     ${NC}"
fi
echo -e "${GREEN}${BOLD}================================================================${NC}"
echo -e "Dashboard URL   : ${BOLD}${BASE_URL}/dashboard${NC}"
echo -e "API Base URL    : ${BOLD}${BASE_URL}/v1${NC}"
echo -e "Environment     : ${BOLD}${NODE_ENV}${NC}"
if [[ "$PASSWORD_GENERATED" == true ]]; then
    echo -e "Admin Password  : ${BOLD}${PASSWORD}${NC}"
    echo -e "${YELLOW}⚠  Save this password. It only seeds a fresh DATA_DIR — on an existing${NC}"
    echo -e "${YELLOW}   installation the dashboard keeps its current password.${NC}"
fi
echo -e "Configuration   : ${BOLD}${REPO_DIR}/.env${NC}"
echo -e "Data Directory  : ${BOLD}${DATA_DIR}${NC}"
[[ -n "$BACKUP_ENV" ]] && echo -e "Previous .env   : ${BOLD}${BACKUP_ENV}${NC}"
if [[ "$SERVICE_MANAGED" != true ]]; then
    echo -e "\nStart it with: ${BOLD}node custom-server.js${NC} (or re-run as root to install the service)"
fi
echo -e "${GREEN}${BOLD}================================================================${NC}\n"
