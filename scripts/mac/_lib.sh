# Shared by scripts/mac/*.sh. Conventions (plan §10.1):
#   --json     print one JSON object on stdout at the end (human text goes to stderr)
#   --dry-run  say what would change, change nothing
#   exit codes: 0 ok · 1 failed · 2 bad usage · 3 needs the human (a checkpoint in LLM_SETUP.md)
# Scripts never touch the Stickies folder and never print secrets.
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
JSON=0; DRY=0; ARGS=()
for a in "$@"; do
  case "$a" in
    --json) JSON=1 ;;
    --dry-run) DRY=1 ;;
    *) ARGS+=("$a") ;;
  esac
done
set -- "${ARGS[@]+"${ARGS[@]}"}"

APP_NAME="Stickeez.app"
INSTALL_DIR="$HOME/Applications"
INSTALLED_APP="$INSTALL_DIR/$APP_NAME"
BUNDLE_ID="org.stickeez.agent"
SIGNING_KEYCHAIN="$HOME/Library/Keychains/stickeez-signing.keychain-db"
SIGNING_PASS_SERVICE="org.stickeez.signing-keychain"
BUILD_DIR="$REPO/build"

_results=()
say() { echo "$*" >&2; }
# result <key> <value>: adds a string field to the JSON output.
result() { _results+=("$(python3 -I -c 'import json,sys; print(json.dumps(sys.argv[1]) + ": " + json.dumps(sys.argv[2]))' "$1" "$2")"); }
finish() { # finish <exit-code> [message]
  local code=$1; shift || true
  [ $# -gt 0 ] && say "$*"
  if [ "$JSON" = 1 ]; then
    local status=ok; [ "$code" = 1 ] && status=failed; [ "$code" = 2 ] && status=usage; [ "$code" = 3 ] && status=needs_human
    local msg; msg=$(python3 -I -c 'import json,sys; print(json.dumps(sys.argv[1]))' "${*:-}")
    local body="\"status\": \"$status\", \"message\": $msg"
    for r in "${_results[@]+"${_results[@]}"}"; do body="$body, $r"; done
    echo "{ $body }"
  fi
  exit "$code"
}
run() { # run <command...>: executes, or only prints it with --dry-run
  if [ "$DRY" = 1 ]; then say "would run: $*"; else "$@"; fi
}

# Command Line Tools are enough (ADR 0001, finding 10); use them when present.
use_toolchain() {
  if [ -d /Library/Developer/CommandLineTools/usr/bin ] && [ -z "${DEVELOPER_DIR:-}" ]; then
    export DEVELOPER_DIR=/Library/Developer/CommandLineTools
  fi
}

signing_password() {
  security find-generic-password -s "$SIGNING_PASS_SERVICE" -a password -w 2>/dev/null
}

signing_identity_sha1() {
  [ -f "$SIGNING_KEYCHAIN" ] || return 1
  security find-certificate -a -c "stickeez Local Signing" -Z "$SIGNING_KEYCHAIN" 2>/dev/null | awk '/SHA-1/{print $3; exit}'
}

agent_pid() {
  python3 -I -c 'import json,os,sys
try:
    s = json.load(open(os.path.expanduser("~/Library/Application Support/stickeez/status.json")))
    os.kill(s["pid"], 0); print(s["pid"])
except Exception: pass'
}
