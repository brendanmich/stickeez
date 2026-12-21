#!/bin/bash
# First install: preflight → signing identity → build → copy to ~/Applications → open the app,
# where the human signs in. Usage: install.sh [--json] [--dry-run]
source "$(dirname "$0")/_lib.sh"
here="$(dirname "$0")"
flags=(); [ "$DRY" = 1 ] && flags+=(--dry-run)

[ -d "$INSTALLED_APP" ] && finish 2 "stickeez is already installed. Use scripts/mac/update.sh."
"$here/preflight.sh" || finish $? "Preflight failed; fix the problem above and run install.sh again."
"$here/create-signing-identity.sh" "${flags[@]+"${flags[@]}"}" || finish $? "Couldn't create the signing identity."
"$here/build.sh" "${flags[@]+"${flags[@]}"}" || finish $? "The build failed."

run mkdir -p "$INSTALL_DIR"
run ditto "$BUILD_DIR/$APP_NAME" "$INSTALLED_APP"
run open "$INSTALLED_APP"
result app "$INSTALLED_APP"
[ "$DRY" = 1 ] && finish 0 "Would install $INSTALLED_APP and open it."
finish 3 "Installed $INSTALLED_APP and opened it. HUMAN: in the stickeez window, enter your server address, sign in or create your account with your invite code, save the recovery key, and allow Full Disk Access when asked. Then run: \"$INSTALLED_APP/Contents/MacOS/Stickeez\" doctor --json"
