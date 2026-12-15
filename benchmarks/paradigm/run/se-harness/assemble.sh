#!/usr/bin/env bash
# Compose the se-style AGENTS.md from the current (possibly evolved) layers.
#   assemble.sh [layers-dir]         — AGENTS.md text on stdout
# Layer order P→R→M→L is FIXED (preregistered); evolution edits layer file
# CONTENTS, never this order.
set -uo pipefail
DIR="${1:-$(cd "$(dirname "$0")" && pwd)}"
PREAMBLE='You are a coding agent working inside this directory. Follow these operating layers exactly; they exist to make your work verifiable and cheap, not to slow it down. When a layer conflicts with finishing the task, finish the task and record the conflict in evidence.md.'
{
  echo "$PREAMBLE"
  echo
  for f in planning retrieval memory loop; do
    cat "$DIR/layers/$f.md"
    echo
  done
}
