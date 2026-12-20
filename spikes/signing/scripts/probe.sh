#!/bin/bash
# probe.sh <selfsigned|adhoc> <label> [--kc-write]
# Launches the probe through LaunchServices so TCC treats it as its own responsible process.
set -euo pipefail
cd "$(dirname "$0")/.."
W="$PWD/.work"
OUT="$W/result-$1-$2.json"; rm -f "$OUT"
open -n "$W/$1/SigningProbe.app" --args --out "$OUT" ${3:-}
for _ in $(seq 1 30); do [[ -s "$OUT" ]] && break; sleep 1; done
if [[ -s "$OUT" ]]; then cat "$OUT"; echo; else echo '{"timeout": "no result after 30s (probably blocked on a consent prompt)"}'; pkill -f "$W/$1/SigningProbe.app" || true; fi
