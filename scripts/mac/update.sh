#!/bin/bash
# Rebuilds stickeez and replaces the installed app, keeping its keychain secrets (ADR 0001,
# decision 3). Usage: update.sh [--json] [--dry-run] [--ref <tag>] [--allow-unsigned]
#   --ref <tag>        check out this release tag after verifying its signature
#   --allow-unsigned   build the current checkout without a signed tag (development)
source "$(dirname "$0")/_lib.sh"
here="$(dirname "$0")"
ref=""; allow_unsigned=0
while [ $# -gt 0 ]; do
  case "$1" in
    --ref) ref="$2"; shift 2 ;;
    --allow-unsigned) allow_unsigned=1; shift ;;
    *) finish 2 "Unknown option $1" ;;
  esac
done
[ -d "$INSTALLED_APP" ] || finish 2 "stickeez isn't installed. Use scripts/mac/install.sh."
old="$INSTALLED_APP/Contents/MacOS/Stickeez"

# 1. Source: a release tag signed by a maintainer, or (explicitly) the current checkout.
signers="$REPO/docs/setup/maintainers.allowed_signers"
if [ -n "$ref" ]; then
  run git -C "$REPO" fetch --tags --quiet
  [ -s "$signers" ] || finish 1 "No maintainer keys in docs/setup/maintainers.allowed_signers; can't verify $ref."
  git -C "$REPO" -c gpg.format=ssh -c gpg.ssh.allowedSignersFile="$signers" verify-tag "$ref" >/dev/null 2>&1 \
    || finish 1 "The signature on $ref doesn't verify. Not updating."
  run git -C "$REPO" checkout --quiet --detach "$ref"
elif [ "$allow_unsigned" != 1 ]; then
  finish 2 "Pass --ref <release tag> (verified), or --allow-unsigned to build the current checkout."
fi

# 2. Build into staging; nothing installed is touched until this succeeds.
staging=$(mktemp -d -t stickeez-update)
trap 'rm -rf "$staging"' EXIT
flags=(--out "$staging"); [ "$DRY" = 1 ] && flags+=(--dry-run)
"$here/build.sh" "${flags[@]}" || finish 1 "The build failed; the installed app is unchanged."
[ "$DRY" = 1 ] && finish 0 "Would stop the agent, hand its secrets to the new build, replace the app and restart it."
new="$staging/$APP_NAME/Contents/MacOS/Stickeez"

# 3. Stop the running agent cleanly (exit 0, so launchd doesn't restart it).
"$old" quit-running || finish 1 "The running agent didn't quit."

# 4. Secret handoff. Keychain items are bound to the build that made them, so the old build
#    exports and deletes its items, and the new build re-creates them. The secrets stay in this
#    shell's memory: never on disk, never printed. If the import fails, the old build restores them.
secrets=$("$old" handoff-export) || finish 1 "The installed build couldn't export its secrets (it may itself be a fresh rebuild; sign in again after updating)."
"$old" handoff-clear --yes
if ! printf '%s' "$secrets" | "$new" handoff-import >/dev/null; then
  printf '%s' "$secrets" | "$old" handoff-import >/dev/null || true
  unset secrets
  finish 1 "The new build couldn't take over the secrets; the installed app was restored."
fi
unset secrets

# 5. Replace the app and start it again. launchd keeps the LaunchAgent as it was registered, for
#    the old build: after the app is replaced, the job fails to start (exit 78, EX_CONFIG) until it's
#    registered again, and re-registering only takes once the new build has been opened through
#    LaunchServices. So: open it first (the launcher then adopts it), then register again.
was_registered=0
launchctl print "gui/$(id -u)/$BUNDLE_ID" >/dev/null 2>&1 && was_registered=1
rm -rf "$INSTALLED_APP"
ditto "$staging/$APP_NAME" "$INSTALLED_APP"
open -g "$INSTALLED_APP"
for _ in $(seq 1 20); do "$INSTALLED_APP/Contents/MacOS/Stickeez" status >/dev/null 2>&1 && break; sleep 1; done
job_started() { # the launcher is running (it stays up while it watches the app opened above)
  for _ in $(seq 1 10); do
    launchctl print "gui/$(id -u)/$BUNDLE_ID" 2>/dev/null | grep -q $'^\tpid = ' && return 0
    sleep 0.5
  done
  return 1
}
if [ "$was_registered" = 1 ]; then
  # Registering right after the copy can still yield EX_CONFIG (macOS takes a few seconds to accept
  # the new bundle), so check that the job starts and register again if it doesn't.
  for attempt in 1 2 3 4 5; do
    [ "$attempt" = 1 ] || sleep $((attempt * 2))
    "$INSTALLED_APP/Contents/MacOS/Stickeez" unregister-login-item >/dev/null
    # Unregistering finishes asynchronously; until the job is gone the item still reads as enabled
    # and register-login-item would skip it.
    for _ in $(seq 1 20); do launchctl print "gui/$(id -u)/$BUNDLE_ID" >/dev/null 2>&1 || break; sleep 0.5; done
    "$INSTALLED_APP/Contents/MacOS/Stickeez" register-login-item >/dev/null || finish 1 "The login item couldn't be registered again; open Stickeez and finish setup."
    job_started && { [ "$attempt" = 1 ] || echo "The login item started on attempt $attempt." >&2; break; }
    [ "$attempt" = 5 ] && finish 1 "The login item doesn't start after the update (launchd exit 78). Open Stickeez and finish setup."
  done
fi
version=$("$INSTALLED_APP/Contents/MacOS/Stickeez" version); result version "$version"
"$INSTALLED_APP/Contents/MacOS/Stickeez" doctor >&2 || finish 1 "Updated to $version, but doctor reports a problem (above)."
finish 0 "Updated to $version."
