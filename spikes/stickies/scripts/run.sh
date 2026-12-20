#!/bin/bash
# Launches the probe as its own app and waits (max 5 min) for a final status.
set -euo pipefail
cd "$(dirname "$0")/.."
OUT="$PWD/.work/result-$(date +%H%M%S).json"
open -n "$PWD/.work/StickiesProbe.app" --args --out "$OUT" "$@"
for _ in $(seq 1 300); do
  if [[ -s "$OUT" ]] && ! grep -q '"status" : "running"' "$OUT"; then break; fi
  sleep 1
done
cat "$OUT"
