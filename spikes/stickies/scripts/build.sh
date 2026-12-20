#!/bin/bash
# Builds StickiesProbe.app with Command Line Tools and signs it with the spike identity from ../signing.
set -euo pipefail
cd "$(dirname "$0")/.."
export DEVELOPER_DIR=/Library/Developer/CommandLineTools
KC="$(cd ../signing && pwd)/.work/spike.keychain-db"
security unlock-keychain -p "$(cat ../signing/.work/kcpass)" "$KC"
swift build -c release 2>&1 | tail -2
APP="$PWD/.work/StickiesProbe.app"
rm -rf "$APP"; mkdir -p "$APP/Contents/MacOS"
cp "$(swift build -c release --show-bin-path)/StickiesProbe" "$APP/Contents/MacOS/"
cat > "$APP/Contents/Info.plist" <<PL
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>org.stickeez.spike.stickiesprobe</string>
<key>CFBundleExecutable</key><string>StickiesProbe</string>
<key>CFBundleName</key><string>StickiesProbe</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleShortVersionString</key><string>0.0.1</string>
<key>LSUIElement</key><true/>
</dict></plist>
PL
SHA1=$(security find-certificate -c "stickeez Spike Signing" -Z "$KC" | awk '/SHA-1/{print $3}')
ORIG=$(security list-keychains -d user | tr -d '"' | xargs)
security list-keychains -d user -s $ORIG "$KC"
trap 'security list-keychains -d user -s $ORIG' EXIT
codesign --force --options runtime --timestamp=none --sign "$SHA1" \
  -r="designated => identifier \"org.stickeez.spike.stickiesprobe\" and certificate leaf = H\"$SHA1\"" "$APP"
codesign --verify --strict "$APP" && echo "built + signed: $APP"
