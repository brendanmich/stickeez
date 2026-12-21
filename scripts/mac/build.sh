#!/bin/bash
# Builds and signs Stickeez.app into build/ (or --out DIR). Usage: build.sh [--json] [--out DIR]
source "$(dirname "$0")/_lib.sh"
out="$BUILD_DIR"
[ "${1:-}" = "--out" ] && out="$2"

use_toolchain
[ "$DRY" = 1 ] && finish 0 "Would build $out/$APP_NAME and sign it with the stickeez Local Signing identity."
sha=$(signing_identity_sha1) || finish 3 "No signing identity. Run scripts/mac/create-signing-identity.sh first."
pass=$(signing_password) || finish 1 "Can't read the signing keychain's password from the login keychain."

say "Building (this takes a few minutes the first time)…"
(cd "$REPO/apps/mac" && swift build -c release --product Stickeez >&2) || finish 1 "swift build failed."
bin="$(cd "$REPO/apps/mac" && swift build -c release --show-bin-path)/Stickeez"

app="$out/$APP_NAME"
rm -rf "$app"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Library/LaunchAgents" "$app/Contents/Resources"
cp "$bin" "$app/Contents/MacOS/Stickeez"
cp "$REPO/apps/mac/Resources/AppIcon.icns" "$app/Contents/Resources/"
version=$(git -C "$REPO" describe --tags --always --dirty 2>/dev/null || echo dev)
build=$(date -u +%Y%m%d%H%M%S)
sed -e "s/__VERSION__/${version#v}/" -e "s/__BUILD__/$build/" "$REPO/apps/mac/Resources/Info.plist" > "$app/Contents/Info.plist"
cp "$REPO/apps/mac/Resources/$BUNDLE_ID.plist" "$app/Contents/Library/LaunchAgents/"

# Explicit designated requirement: identifier + certificate leaf. It stays the same across
# rebuilds, so macOS permissions survive updates (ADR 0001, finding 3).
security unlock-keychain -p "$pass" "$SIGNING_KEYCHAIN"
codesign --force --options runtime --timestamp=none --sign "$sha" \
  -r="designated => identifier \"$BUNDLE_ID\" and certificate leaf = H\"$sha\"" "$app" >&2 \
  || finish 1 "codesign failed."
codesign --verify --strict "$app" || finish 1 "The signature doesn't verify."

result app "$app"
result version "$version"
result identity "$sha"
finish 0 "Built $app."
