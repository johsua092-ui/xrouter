#!/usr/bin/env bash
# Behaviour tests for install.sh.
#
# Everything the installer would touch is redirected: PATH stubs node/npm/
# systemctl/curl, XR_SYSTEMD_UNIT_DIR keeps the systemd unit in a sandbox, and
# each case runs in a throwaway fake checkout. Nothing here builds, installs a
# service, or touches the host's .env.
#
# Run: bash tests/install/install-wizard.test.sh
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
INSTALLER="$ROOT/install.sh"
SANDBOX="$(mktemp -d)"
trap 'rm -rf "$SANDBOX"' EXIT

PASS=0
FAIL=0
fail() {
    echo "FAIL: $*" >&2
    FAIL=$((FAIL + 1))
}
pass() {
    echo "PASS: $*"
    PASS=$((PASS + 1))
}

# ── stubs ───────────────────────────────────────────────────────────────────
BIN="$SANDBOX/bin"
mkdir -p "$BIN"

cat > "$BIN/node" <<'EOF'
#!/bin/sh
case "$1" in
  -v|--version) echo "v20.11.0" ;;
  -p) echo "20" ;;
  *) exit 0 ;;
esac
EOF

cat > "$BIN/npm" <<'EOF'
#!/bin/sh
echo "npm $*" >> "$STUB_LOG"
case "$1" in
  ci|install) exit 0 ;;
  run)
    stage="${NEXT_DIST_DIR:-.next}"
    mkdir -p "$stage/standalone/.next/server/pages"
    echo "testbuild" > "$stage/BUILD_ID"
    echo "// standby" > "$stage/standalone/server.js"
    : > "$stage/standalone/.next/server/pages/500.html"
    exit 0 ;;
  *) exit 0 ;;
esac
EOF

cat > "$BIN/systemctl" <<'EOF'
#!/bin/sh
echo "systemctl $*" >> "$STUB_LOG"
exit 0
EOF

cat > "$BIN/curl" <<'EOF'
#!/bin/sh
echo "curl $*" >> "$STUB_LOG"
[ "${HEALTH_OK:-1}" = "1" ] || exit 7
exit 0
EOF

chmod +x "$BIN"/node "$BIN"/npm "$BIN"/systemctl "$BIN"/curl

export STUB_LOG="$SANDBOX/stub.log"
export PATH="$BIN:$PATH"
export XR_SYSTEMD_UNIT_DIR="$SANDBOX/units"
export HOME="$SANDBOX/home"
mkdir -p "$HOME"

# ── helpers ─────────────────────────────────────────────────────────────────
new_repo() { # new_repo <name> [--no-app]
    local dir="$SANDBOX/$1"
    mkdir -p "$dir"
    if [[ "${2:-}" != "--no-app" ]]; then
        echo "// custom server" > "$dir/custom-server.js"
        echo '{"name":"fake","version":"0.0.0"}' > "$dir/package.json"
        echo '{}' > "$dir/package-lock.json"
    fi
    # The installer resolves the checkout from its own location (so a piped run
    # cannot wire a random cwd to a service), exactly as it is shipped.
    cp "$INSTALLER" "$dir/install.sh"
    echo "$dir"
}

run_installer() { # run_installer <repo> [args...] ; stdin from /dev/null unless TTY_MODE=piped
    local repo="$1"
    shift
    echo "installer ${*:-<no args>}" >> "$STUB_LOG"
    ( cd "$repo" && bash ./install.sh "$@" )
}

assert_contains() { # file pattern label
    if grep -q -- "$2" "$1" 2>/dev/null; then pass "$3"; else fail "$3 (missing '$2' in $(basename "$1"))"; fi
}

assert_absent() {
    if grep -q -- "$2" "$1" 2>/dev/null; then fail "$3 ('$2' should be absent)"; else pass "$3"; fi
}

env_value() { sed -n "s/^$2=//p" "$1" | head -n1; }

# ── 1. piped / non-tty, no --yes → refuse before writing anything ───────────
repo="$(new_repo piped)"
out="$(setsid bash -c "cd '$repo' && bash '$INSTALLER'" < /dev/null 2>&1)"
rc=$?
[[ $rc -eq 2 ]] && pass "no TTY and no --yes exits 2" || fail "no TTY without --yes: expected exit 2, got $rc"
grep -q -- "--yes" <<<"$out" && pass "explains the --yes escape hatch" || fail "no --yes hint in output"
[[ ! -f "$repo/.env" ]] && pass "nothing written when the wizard cannot prompt" || fail ".env written without a TTY"

# ── 2. -y end to end ────────────────────────────────────────────────────────
repo="$(new_repo fresh)"
run_installer "$repo" -y > "$SANDBOX/fresh.out" 2>&1
rc=$?
[[ $rc -eq 0 ]] && pass "-y completes (exit 0)" || { fail "-y exited $rc"; sed -n '1,20p' "$SANDBOX/fresh.out" >&2; }
[[ -f "$repo/.env" ]] && pass ".env created" || fail ".env missing"
assert_contains "$repo/.env" "^PORT=20128$" ".env has default port"
assert_contains "$repo/.env" "^NODE_ENV=production$" ".env has NODE_ENV"
assert_contains "$repo/.env" "^BASE_URL=http://localhost:20128$" ".env has resolved BASE_URL"
assert_contains "$repo/.env" "^ENABLE_REQUEST_LOGS=false$" ".env has normalized boolean"
assert_contains "$repo/.env" "^AUTH_COOKIE_SECURE=false$" "cookie secure false for http"
assert_absent "$repo/.env" "REQUIRE_API_KEY" "dead REQUIRE_API_KEY knob is gone"
jwt="$(env_value "$repo/.env" JWT_SECRET)"
[[ ${#jwt} -eq 64 ]] && pass "JWT_SECRET is 64 hex chars" || fail "JWT_SECRET length ${#jwt}"
perms="$(stat -c '%a' "$repo/.env")"
[[ "$perms" == "600" ]] && pass ".env is mode 600" || fail ".env mode is $perms"
[[ -f "$SANDBOX/units/xrouter.service" ]] && pass "systemd unit written to the sandbox unit dir" || fail "no unit file"
assert_contains "$SANDBOX/units/xrouter.service" "WorkingDirectory=$repo" "unit uses the checkout path"
assert_contains "$SANDBOX/units/xrouter.service" "ExecStart=.*custom-server.js --port 20128" "unit runs the right entrypoint"
assert_contains "$STUB_LOG" "curl -fsS" "health endpoint probed"
[[ -d "$repo/.next" ]] && pass "staged build swapped into .next" || fail ".next missing after build"
[[ -d "$repo/.next-new" ]] && fail ".next-new left behind" || pass "staging dir cleaned up"

# ── 3. re-run preserves secrets and backs up .env ───────────────────────────
run_installer "$repo" -y > /dev/null 2>&1
rc=$?
[[ $rc -eq 0 ]] && pass "re-run completes (exit 0)" || fail "re-run exited $rc"
jwt2="$(env_value "$repo/.env" JWT_SECRET)"
[[ "$jwt" == "$jwt2" ]] && pass "re-run preserves JWT_SECRET" || fail "re-run rotated JWT_SECRET silently"
ls "$repo"/.env.bak-* >/dev/null 2>&1 && pass "previous .env backed up" || fail "no .env backup on re-run"

# ── 4. --rotate-secrets actually rotates ────────────────────────────────────
run_installer "$repo" -y --rotate-secrets > /dev/null 2>&1
jwt3="$(env_value "$repo/.env" JWT_SECRET)"
[[ "$jwt3" != "$jwt2" ]] && pass "--rotate-secrets rotates JWT_SECRET" || fail "--rotate-secrets did not rotate"

# ── 5. invalid port rejected ────────────────────────────────────────────────
out="$(run_installer "$repo" -y --port 99999 2>&1)"
rc=$?
[[ $rc -eq 2 ]] && pass "invalid port exits 2" || fail "invalid port exit $rc"
grep -q "Invalid port" <<<"$out" && pass "invalid port message" || fail "no invalid-port message"

# ── 6. yes/no booleans normalize to true/false ──────────────────────────────
run_installer "$repo" -y --enable-request-logs yes --observability off > /dev/null 2>&1
assert_contains "$repo/.env" "^ENABLE_REQUEST_LOGS=true$" "'yes' normalized to true"
assert_contains "$repo/.env" "^OBSERVABILITY_ENABLED=false$" "'off' normalized to false"

# ── 7. no checkout → refuse ─────────────────────────────────────────────────
repo="$(new_repo notacheckout --no-app)"
out="$(run_installer "$repo" -y 2>&1)"
rc=$?
[[ $rc -eq 2 ]] && pass "missing custom-server.js exits 2" || fail "missing checkout exit $rc"
grep -q "custom-server.js not found" <<<"$out" && pass "missing checkout message" || fail "no missing-checkout message"
[[ ! -f "$repo/.env" ]] && pass "no .env written outside a checkout" || fail ".env written outside a checkout"

# ── 8. --dry-run writes nothing ─────────────────────────────────────────────
repo="$(new_repo dryrun)"
out="$(run_installer "$repo" --dry-run --port 20999 2>&1)"
rc=$?
[[ $rc -eq 0 ]] && pass "--dry-run exits 0" || fail "--dry-run exit $rc"
grep -q "Port            : 20999" <<<"$out" && pass "--dry-run prints the resolved config" || fail "--dry-run summary missing"
[[ ! -f "$repo/.env" ]] && pass "--dry-run wrote no .env" || fail "--dry-run wrote .env"

# ── 9. failed health check fails the install ────────────────────────────────
repo="$(new_repo unhealthy)"
# Seed a previous install so the rollback hints have something to point at.
echo "JWT_SECRET=deadbeef" > "$repo/.env"
mkdir -p "$repo/.next/standalone"
echo "old" > "$repo/.next/BUILD_ID"
out="$(HEALTH_OK=0 run_installer "$repo" -y 2>&1)"
rc=$?
[[ $rc -eq 1 ]] && pass "unhealthy service exits 1" || fail "unhealthy service exit $rc"
grep -q "never answered" <<<"$out" && pass "health failure explained" || fail "no health-failure message"
grep -qi "roll back" <<<"$out" && pass "rollback hint printed" || fail "no rollback hint"

# ── 10. --skip-service leaves the host alone ────────────────────────────────
repo="$(new_repo noservice)"
before="$(cat "$STUB_LOG" 2>/dev/null | grep -c systemctl || true)"
run_installer "$repo" -y --skip-service --skip-build > /dev/null 2>&1
after="$(cat "$STUB_LOG" 2>/dev/null | grep -c systemctl || true)"
[[ "$before" == "$after" ]] && pass "--skip-service does not call systemctl" || fail "--skip-service still called systemctl"

echo
echo "install-wizard tests: $PASS passed, $FAIL failed"
[[ $FAIL -eq 0 ]]
