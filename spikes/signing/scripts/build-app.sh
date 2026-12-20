#!/bin/bash
# build-app.sh <stamp> <selfsigned|adhoc> [clt]
# Builds SigningProbe.app into .work/<mode>/ and signs it. "clt" builds with Command Line Tools only.
set -euo pipefail
cd "$(dirname "$0")/.."
STAMP=$1; MODE=$2; TOOLCHAIN=${3:-xcode}
W=.work; KC="$PWD/$W/spike.keychain-db"
[[ "$TOOLCHAIN" == clt ]] && export DEVELOPER_DIR=/Library/Developer/CommandLineTools
sed -i '' "s/^let buildStamp = .*/let buildStamp = \"$STAMP\" \/\/ replaced per build/" Sources/SigningProbe/main.swift
swift build -c release --product SigningProbe 2>&1 | tail -3
APP="$PWD/$W/$MODE/SigningProbe.app"
rm -rf "$APP"; mkdir -p "$APP/Contents/MacOS"
cp "$(swift build -c release --show-bin-path)/SigningProbe" "$APP/Contents/MacOS/"
cat > "$APP/Contents/Info.plist" <<PL
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>org.stickeez.spike.signingprobe</string>
<key>CFBundleExecutable</key><string>SigningProbe</string>
<key>CFBundleName</key><string>SigningProbe</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleShortVersionString</key><string>0.0.1</string>
<key>CFBundleVersion</key><string>$STAMP</string>
<key>LSUIElement</key><true/>
</dict></plist>
PL
if [[ "$MODE" == selfsigned ]]; then
  SHA1=$(security find-certificate -c "stickeez Spike Signing" -Z "$KC" | awk '/SHA-1/{print $3}')
  # codesign only finds identities in keychains on the user search list (--keychain alone is not
  # enough), so add the spike keychain for the duration of the signing and restore afterwards.
  ORIG=$(security list-keychains -d user | tr -d '"' | xargs)
  security list-keychains -d user -s $ORIG "$KC"
  trap 'security list-keychains -d user -s $ORIG' EXIT
  codesign --force --options runtime --timestamp=none --sign "$SHA1" \
    -r="designated => identifier \"org.stickeez.spike.signingprobe\" and certificate leaf = H\"$SHA1\"" "$APP"
else
  codesign --force --options runtime --sign - "$APP"
fi
codesign --verify --strict --verbose=1 "$APP" 2>&1 | tail -1
echo "DR:     $(codesign -d -r- "$APP" 2>&1 | grep designated)"
echo "CDHash: $(codesign -dvvv "$APP" 2>&1 | awk -F= '/^CDHash=/{print $2}')"
