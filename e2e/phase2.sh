#!/bin/bash
# Phase 2 exit criteria, end to end, against a real server and the real agent binary, with a
# temporary Stickies folder (never the user's real one):
#   1. Edits in Stickies produce encrypted blobs on the server within 2 seconds.
#   2. The server database contains no plaintext.
#   3. Changes made while the agent is quit are caught up when it starts again.
# A second "device" (verify-log.ts, TypeScript crypto + JS Automerge) decrypts the log each time.
# The server uses SQLite, or, with E2E_DATABASE_URL set, a fresh database on that Postgres server.
set -euo pipefail
cd "$(dirname "$0")"
ROOT="$(cd .. && pwd)"
T="$(mktemp -d -t stickeez-e2e)"
PORT=18787
SERVER="http://localhost:$PORT"
export STICKEEZ_DEV=1 STICKEEZ_HOME="$T/home" STICKEEZ_STICKIES_DIR="$T/stickies" STICKEEZ_DEV_PASSWORD="e2e-Plum-Orbit-7-lantern"
AGENT="$ROOT/apps/mac/.build/debug/Stickeez"
pids=()
PG_DB=""
if [ -n "${E2E_DATABASE_URL:-}" ]; then
  PG_DB="e2e_$(date +%s)_$$"
  export STICKEEZ_DATABASE_URL="${E2E_DATABASE_URL%/*}/$PG_DB" STICKEEZ_DATABASE_SSL=off
fi
pgq() { (cd "$ROOT/e2e" && npx tsx pg.ts "$@"); }
cleanup() {
  for p in "${pids[@]:-}"; do kill "$p" 2>/dev/null || true; done; wait 2>/dev/null || true; rm -rf "$T"
  [ -z "$PG_DB" ] || pgq drop "$PG_DB" || true
}
trap cleanup EXIT
pass() { echo "ok    $*"; }
fail() {
  echo "FAIL  $*"
  echo "--- blobs on the server: $(blob_count)"
  for f in "$T/agent.log" "$T/server.log" "$STICKEEZ_HOME/status.json"; do [ -f "$f" ] && { echo "--- $f"; tail -30 "$f"; }; done
  exit 1
}

# A sticky: <uuid>.rtfd/TXT.rtf (made with textutil, like Stickies' own RTF) plus its state entry.
note() {
  mkdir -p "$STICKEEZ_STICKIES_DIR/$1.rtfd"
  printf '%s' "$2" | textutil -stdin -format txt -convert rtf -output "$STICKEEZ_STICKIES_DIR/$1.rtfd/TXT.rtf"
}
state() {
  python3 -I - "$STICKEEZ_STICKIES_DIR/.SavedStickiesState" "$@" <<'PY'
import plistlib, sys
path, uuids = sys.argv[1], sys.argv[2:]
plistlib.dump([{"UUID": u, "Frame": "{{%d, 100}, {250, 200}}" % (40 * i), "Floating": False, "Translucent": False,
                "StickyColor": {"Red": 0.996, "Green": 0.957, "Blue": 0.612, "Alpha": 1.0}} for i, u in enumerate(uuids)],
              open(path, "wb"), fmt=plistlib.FMT_XML)
PY
}
blob_count() {
  if [ -n "$PG_DB" ]; then pgq count "$PG_DB"; else sqlite3 "$T/server/stickeez.db" "SELECT COUNT(*) FROM blobs" 2>/dev/null || echo 0; fi
}
outbox() { python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["outbox"])' "$STICKEEZ_HOME/status.json" 2>/dev/null || echo 9; }
verify() { (cd "$ROOT/e2e" && npx tsx --conditions=source verify-log.ts "$SERVER" alice STICKEEZ_DEV_PASSWORD "$STICKEEZ_HOME/dev-recovery-key"); }
# Predicates for wait_for. They must be functions: an argument like "$(blob_count)" would be
# expanded once, when wait_for is called, and never re-read.
blobs_at_least() { [ "$(blob_count)" -ge "$1" ]; }
blobs_above() { [ "$(blob_count)" -gt "$1" ]; }
outbox_empty() { [ "$(outbox)" = 0 ]; }
wait_for() { # wait_for <seconds> <command...>
  local deadline=$((SECONDS + $1)); shift
  until "$@"; do [ $SECONDS -lt $deadline ] || return 1; sleep 0.1; done
}

echo "== building agent and starting server ($T)"
(cd "$ROOT/apps/mac" && swift build >/dev/null)
mkdir -p "$STICKEEZ_STICKIES_DIR" "$T/server"
[ -z "$PG_DB" ] || { pgq create "$PG_DB"; echo "   (Postgres database $PG_DB)"; }
curl -fs "$SERVER/healthz" -o /dev/null && fail "something is already listening on port $PORT"
# exec, so the PID we record is the server itself and cleanup really stops it.
(cd "$ROOT/server" && STICKEEZ_PUBLIC_URL=$SERVER STICKEEZ_PORT=$PORT STICKEEZ_HOST=127.0.0.1 STICKEEZ_DATA_DIR="$T/server" \
  STICKEEZ_LOG_LEVEL=warn exec node --import tsx --conditions=source src/cli.ts serve >"$T/server.log" 2>&1) &
pids+=($!)
wait_for 30 curl -fs "$SERVER/healthz" -o /dev/null || fail "server didn't start"
INVITE=$(cd "$ROOT/server" && STICKEEZ_PUBLIC_URL=$SERVER STICKEEZ_DATA_DIR="$T/server" npx tsx --conditions=source src/cli.ts user invite --json | python3 -I -c 'import json,sys; print(json.load(sys.stdin)["code"])')

echo "== account and first sync"
note A1 "Buy milk"$'\n'"Call mom"
note B2 "Ideas for the weekend"
state A1 B2
"$AGENT" dev create-account --server "$SERVER" --invite "$INVITE" --username alice || fail "dev create-account failed"
"$AGENT" dev run >"$T/agent.log" 2>&1 &
pids+=($!); AGENT_PID=$!
wait_for 20 blobs_at_least 3 || fail "initial sync didn't reach the server"
wait_for 10 outbox_empty || fail "outbox didn't drain"
OUT=$(verify)
echo "$OUT" | grep -q '"A1":"Buy milk\\nCall mom"' && echo "$OUT" | grep -q '"B2":"Ideas for the weekend"' \
  && pass "a second device decrypts both notes from the server" || fail "verifier saw: $OUT"

echo "== 1. latency: an edit reaches the server within 2 s"
before=$(blob_count)
start=$(python3 -c 'import time; print(time.time())')
note A1 "Buy milk"$'\n'"Call mom"$'\n'"MARKER-zq81 pick up parcel"
wait_for 5 blobs_above "$before" || fail "edit never reached the server"
ms=$(python3 -c "import time; print(int((time.time() - $start) * 1000))")
[ "$ms" -le 2000 ] && pass "edit stored as a blob after $ms ms" || fail "edit took $ms ms"

echo "== 2. no plaintext in the server database"
words=("MARKER-zq81" "Buy milk" "weekend" "pick up parcel")
if [ -n "$PG_DB" ]; then
  pgq contains "$PG_DB" "${words[@]}" || fail "found note text in the server database"
else
  sqlite3 "$T/server/stickeez.db" "PRAGMA wal_checkpoint(TRUNCATE)" >/dev/null
  for word in "${words[@]}"; do
    if LC_ALL=C grep -a -q "$word" "$T/server"/stickeez.db*; then fail "found '$word' in the server database"; fi
  done
fi
pass "none of the note text appears in the database files"

echo "== 3. catch-up after the agent was quit"
kill "$AGENT_PID"; wait "$AGENT_PID" 2>/dev/null || true
note B2 "Ideas for the weekend: hike"
note C3 "Written while the agent was off"
state A1 B2 C3
before=$(blob_count)
"$AGENT" dev run >>"$T/agent.log" 2>&1 &
pids+=($!); AGENT_PID=$!
wait_for 20 blobs_above "$before" || fail "nothing was pushed after restart"
wait_for 10 outbox_empty || fail "outbox didn't drain after restart"
OUT=$(verify)
echo "$OUT" | grep -q '"B2":"Ideas for the weekend: hike"' && echo "$OUT" | grep -q '"C3":"Written while the agent was off"' \
  && echo "$OUT" | grep -q 'MARKER-zq81' && pass "edits and a new note made while quit are on the server" || fail "verifier saw: $OUT"

echo "== 4. a phone pairs with this Mac (Phase 3), by QR code and by typed code"
# `dev pair` uses the agent's session from the same files, so the agent stops first.
kill "$AGENT_PID"; wait "$AGENT_PID" 2>/dev/null || true
for mode in qr code; do
  rm -f "$T/pairing.json"
  "$AGENT" dev pair --out "$T/pairing.json" >"$T/pair.log" 2>&1 &
  PAIR_PID=$!; pids+=($PAIR_PID)
  OUT=$(cd "$ROOT/e2e" && npx tsx --conditions=source pair-phone.ts "$SERVER" "$T/pairing.json" "$mode" "$STICKEEZ_HOME/dev-recovery-key") \
    || { cat "$T/pair.log"; fail "phone couldn't pair by $mode"; }
  wait "$PAIR_PID" || { cat "$T/pair.log"; fail "the Mac didn't approve the $mode pairing"; }
  echo "$OUT" | grep -q '"akMatches":true' && pass "paired by $mode; the phone holds the account key" || fail "pairing gave: $OUT"
done

echo "== all checks passed"
