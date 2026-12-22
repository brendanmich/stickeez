#!/bin/bash
# Removes stickeez. Never touches your Stickies notes.
# Usage: uninstall.sh [--json] [--dry-run] [--purge-data] [--remove-signing-identity]
#   --purge-data               also delete local sync state and the keychain items
#   --remove-signing-identity  also delete the local signing keychain
source "$(dirname "$0")/_lib.sh"
purge=0; identity=0
for a in "$@"; do
  case "$a" in
    --purge-data) purge=1 ;;
    --remove-signing-identity) identity=1 ;;
    *) finish 2 "Unknown option $a" ;;
  esac
done
bin="$INSTALLED_APP/Contents/MacOS/Stickeez"
if [ -x "$bin" ]; then
  run "$bin" quit-running || true
  run "$bin" unregister-login-item >/dev/null || true
  [ "$purge" = 1 ] && run "$bin" handoff-clear --yes
fi
run rm -rf "$INSTALLED_APP"
[ "$purge" = 1 ] && run rm -rf "$HOME/Library/Application Support/stickeez"
if [ "$identity" = 1 ]; then
  run security delete-keychain "$SIGNING_KEYCHAIN" 2>/dev/null || true
  run security delete-generic-password -s "$SIGNING_PASS_SERVICE" -a password >/dev/null 2>&1 || true
fi
finish 0 "Stickeez was removed.$([ "$purge" = 1 ] || echo ' Local sync state is kept; pass --purge-data to delete it.') Your Stickies notes were not touched."
