#!/bin/bash
# probe.sh <selfsigned|adhoc> <label> [--kc-write]
# Launches the probe through LaunchServices so TCC treats it as its own responsible process.
set -euo pipefail
cd "$(dirname "$0")/.."
W="$PWD/.work"
OUT="$W/result-$1-$2.json"; rm -f "$OUT"
open -W -n "$W/$1/SigningProbe.app" --args --out "$OUT" ${3:-}
cat "$OUT"; echo
