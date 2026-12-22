#!/bin/bash
# Regenerates AppIcon.icns and the PWA icons (web/public) from icon-source.png (square artwork,
# ideally 1024 px). Only needed when the icon changes; the outputs are committed so builds don't
# depend on it.
set -euo pipefail
cd "$(dirname "$0")"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
swift make-icon.swift icon-source.png "$work/icon.png"
set_dir="$work/AppIcon.iconset"
mkdir "$set_dir"
for s in 16 32 128 256 512; do
  sips -z $s $s "$work/icon.png" --out "$set_dir/icon_${s}x${s}.png" >/dev/null
  sips -z $((s * 2)) $((s * 2)) "$work/icon.png" --out "$set_dir/icon_${s}x${s}@2x.png" >/dev/null
done
iconutil -c icns "$set_dir" -o AppIcon.icns
echo "Wrote $(pwd)/AppIcon.icns"

# The PWA: iOS shows transparency as black and rounds the corners itself, so these are full-bleed.
web=../../../web/public
swift make-icon.swift icon-source.png "$work/opaque.png" --opaque
sips -z 180 180 "$work/opaque.png" --out "$web/apple-touch-icon.png" >/dev/null
sips -z 192 192 "$work/opaque.png" --out "$web/icon-192.png" >/dev/null
sips -z 512 512 "$work/opaque.png" --out "$web/icon-512.png" >/dev/null
echo "Wrote the PWA icons in web/public"
