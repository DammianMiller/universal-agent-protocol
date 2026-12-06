#!/usr/bin/env bash
# Evaluate one arm artifact against the frozen outer manifest.
#
#   evaluate.sh <arm> <run-id> [task]
#
# The FROZEN manifest is copied into the artifact's .uap/interaction/ only
# after the arm finished (arms never see the answer key). The gate runs
# core+accelerated probes via run/gate.mjs against THIS worktree's dist.
set -uo pipefail

ARM="${1:?arm required}"
RUN="${2:?run id required}"
TASK="${3:-t4}"
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(dirname "$HERE")"
ART="$ROOT/results/${ARM}-${RUN}/artifact"
OUT="$ROOT/results/${ARM}-${RUN}"
DIST="$(cd "$ROOT/../.." && pwd)"   # worktree root (contains dist/)

if [ ! -d "$ART" ]; then
  echo "{\"arm\":\"$ARM\",\"run\":\"$RUN\",\"accepted\":false,\"blocked\":true,\"reason\":\"no artifact\"}" > "$OUT/verdict.json"
  echo "no artifact for ${ARM}-${RUN}"
  exit 0
fi

node "$HERE/gate.mjs" "$ART" "$ROOT/${TASK}/manifest.json" \
  > "$OUT/verify-raw.json" 2> "$OUT/verify.log"
echo "{\"arm\":\"$ARM\",\"run\":\"$RUN\"}" > /dev/null # meta.json already has the wall time
echo "evaluated ${ARM}-${RUN}"
