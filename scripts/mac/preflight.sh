#!/bin/bash
# Checks this Mac can build stickeez. Changes nothing. Usage: preflight.sh [--json]
source "$(dirname "$0")/_lib.sh"

fails=()
os=$(sw_vers -productVersion); result macos "$os"
[ "${os%%.*}" -ge 14 ] || fails+=("macOS 14 or later is required (this Mac has $os)")
arch=$(uname -m); result arch "$arch"

if ! xcode-select -p >/dev/null 2>&1; then
  result toolchain missing
  finish 3 "Install the Command Line Tools: run 'xcode-select --install' and click Install (no Apple account needed)."
fi
use_toolchain
swift_version=$(swift --version 2>&1 | head -1); result swift "$swift_version"

free_gb=$(df -g "$HOME" | awk 'NR==2{print $4}'); result free_gb "$free_gb"
[ "$free_gb" -ge 2 ] || fails+=("at least 2 GB of free disk space is needed")

# Don't trust version numbers: build a tiny package (ADR 0001, finding 10).
probe=$(mktemp -d -t stickeez-preflight)
trap 'rm -rf "$probe"' EXIT
mkdir -p "$probe/Sources/Probe"
printf '// swift-tools-version:5.9\nimport PackageDescription\nlet package = Package(name: "Probe", targets: [.executableTarget(name: "Probe")])\n' > "$probe/Package.swift"
echo 'print("ok")' > "$probe/Sources/Probe/main.swift"
if out=$(cd "$probe" && swift build 2>&1); then
  result test_build ok
else
  result test_build failed
  # Known breakage: orphaned PackageDescription interfaces from an old Swift install.
  api=/Library/Developer/CommandLineTools/usr/lib/swift/pm/ManifestAPI/PackageDescription.swiftmodule
  orphans=()
  for f in "$api"/*; do [ -e "$f" ] && ! pkgutil --file-info "$f" 2>/dev/null | grep -q '^pkgid:' && orphans+=("$f"); done
  if [ ${#orphans[@]} -gt 0 ]; then
    finish 3 "The Swift toolchain has files no installed package owns, which break every build. Ask the human to run this in their own Terminal:
  mkdir -p ~/stale-swift-backup && sudo mv ${orphans[*]} ~/stale-swift-backup/"
  fi
  fails+=("a test Swift build failed: $(echo "$out" | grep -m1 error || echo "$out" | tail -1)")
fi

if [ -d "$REPO/.git" ]; then
  ref=$(git -C "$REPO" describe --tags --always --dirty 2>/dev/null || echo unknown); result checkout "$ref"
fi

[ ${#fails[@]} -eq 0 ] && finish 0 "This Mac can build stickeez." || finish 1 "$(printf '%s\n' "${fails[@]}")"
