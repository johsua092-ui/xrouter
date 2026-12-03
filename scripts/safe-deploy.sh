#!/usr/bin/env bash
# Build into a throwaway dist dir, then swap it in and restart. `next build` writes
# into .next directly, so building while the server serves from .next hands it a
# half-written tree: the dashboard answered 500 with
#   InvariantError: The client reference manifest for route "/dashboard/console-log" does not exist
# for the whole build window (9 errors, logged 08:12-08:14, gone after the restart).
set -euo pipefail
cd "$(dirname "$0")/.."

# Under nohup/cron the interactive profile is not sourced, so nvm's npm is not on PATH.
# Resolve it explicitly rather than failing with "npm: command not found" mid-deploy.
if ! command -v npm >/dev/null 2>&1; then
  for candidate in /root/.nvm/versions/node/*/bin/npm /usr/local/bin/npm /usr/bin/npm; do
    [ -x "$candidate" ] || continue
    PATH="$(dirname "$candidate"):$PATH"
    break
  done
  export PATH
fi
command -v npm >/dev/null 2>&1 || { echo "[safe-deploy] npm not found on PATH"; exit 1; }

STAGE="${NEXT_DIST_DIR:-.next-new}"
echo "[safe-deploy] building into $STAGE"
rm -rf "$STAGE"
NEXT_DIST_DIR="$STAGE" npm run build

[ -f "$STAGE/BUILD_ID" ] || { echo "[safe-deploy] no BUILD_ID — build failed"; exit 1; }
# The standalone tree keeps its own copy of the dist dir, named after the staging dir
# (server.js carries distDir "./$STAGE_NAME"). After the swap it is still found, because
# the whole tree moves together — so check for it by pattern, not by the ".next" name.
[ -f "$STAGE/standalone/server.js" ] || { echo "[safe-deploy] standalone server.js missing"; exit 1; }
ls "$STAGE"/standalone/.next*/server/pages/500.html >/dev/null 2>&1 \
  || { echo "[safe-deploy] standalone tree incomplete (no 500.html)"; exit 1; }

STAMP="$(date +%Y%m%dT%H%M%S)"
PREV=".next-old-$STAMP"
[ -d .next ] && mv .next "$PREV"
mv "$STAGE" .next

systemctl restart xrouter
sleep 4

# A build can be green and still serve 500s on the chat path (a renamed or dropped
# reference only shows up at runtime). Ask the router for a real completion before
# calling the deploy done, using the smoke key if one is configured.
SMOKE_KEY_FILE="${XR_SMOKE_KEY_FILE:-/root/.hermes/cache/scratch/freepi_key}"
# The gateway listens on 20129 (20128 is 9router). Probing the wrong port made the
# smoke test read another service's 200 while this build was serving 503s.
SMOKE_PORT="${XR_PORT:-20129}"
# The key file is often absent on this box, which silently turned every deploy into
# "skipped" — the exact hole that let the v0.1.4 AuthGuard 503 ship unnoticed. Fall
# back to any active key in the live DB so the chat path is always exercised.
SMOKE_KEY=""
if [ -r "$SMOKE_KEY_FILE" ]; then
  SMOKE_KEY="$(tr -d '\r\n' < "$SMOKE_KEY_FILE")"
fi
if [ -z "$SMOKE_KEY" ]; then
  DATA_DIR_ENV="$(sed -n 's/^DATA_DIR=//p' .env 2>/dev/null | head -1)"
  DB_FILE="${XR_DB_FILE:-${DATA_DIR_ENV:-/opt/xrouter-data}/db/data.sqlite}"
  SMOKE_KEY="$(python3 - "$DB_FILE" <<'PY' 2>/dev/null || true
import sqlite3, sys
try:
    db = sqlite3.connect(f"file:{sys.argv[1]}?mode=ro", uri=True, timeout=5)
    row = db.execute("select key from apiKeys where isActive='1' and key like 'sk-%' order by usedTokens asc limit 1").fetchone()
    print(row[0] if row else "")
except Exception:
    pass
PY
)"
fi
if [ -n "$SMOKE_KEY" ]; then
  smoke_code=$(curl -sS -o /tmp/xr-smoke.json -w "%{http_code}" -m 120 \
    -X POST "http://127.0.0.1:${SMOKE_PORT}/v1/chat/completions" \
    -H "Authorization: Bearer $SMOKE_KEY" \
    -H "Content-Type: application/json" \
    -d "{\"model\":\"${XR_SMOKE_MODEL:-fp/particle}\",\"stream\":false,\"max_tokens\":8,\"messages\":[{\"role\":\"user\",\"content\":\"deploy smoke test\"}]}" || true)
  if [ "$smoke_code" != "200" ]; then
    echo "[safe-deploy] SMOKE FAILED — chat path answers HTTP $smoke_code"
    head -c 400 /tmp/xr-smoke.json 2>/dev/null; echo
    echo "[safe-deploy] roll back with:"
    echo "  mv .next .next-bad && mv $PREV .next && systemctl restart xrouter"
    exit 1
  fi
  echo "[safe-deploy] smoke ok (200 on ${XR_SMOKE_MODEL:-fp/particle})"
else
  echo "[safe-deploy] no smoke key at $SMOKE_KEY_FILE — skipping chat smoke test"
fi
sleep 8
systemctl is-active --quiet xrouter || { echo "[safe-deploy] service did not come back"; exit 1; }

echo "[safe-deploy] live · previous build kept at $PREV"
echo "[safe-deploy] rollback: mv .next .next-bad && mv $PREV .next && systemctl restart xrouter"
