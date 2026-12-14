#!/usr/bin/env bash
# sevo-bench measurement campaign — executes the preregistered runs in order:
#   1. T4: raw-opencode, uap-agile, se-style x <runs> runs each, each run
#      evaluated by the frozen outer gate immediately after it finishes.
#   2. collect.mjs once at the end (aggregates all arms into report.md/json).
#   3. Transfer suite: frozen evolved se-harness vs raw on real-gate-heldout.
# The model endpoint and id come from the environment (Amendment 1: the
# fleet gateway :4000, qwen3.8-flash-next-nvidia-nvfp4-bf16ple) and are the
# SAME for every arm. Runs are sequential — server-side deltas and capture
# attribution both assume it.
#
#   campaign-sevo.sh <run-id> [runs-per-arm]   (default 5)
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"                  # benchmarks/paradigm/run
RUN="${1:?run id required}"
N="${2:-5}"
export PARADIGM_CAPTURE="${PARADIGM_CAPTURE:-1}"
# Amendment 3: every arm shares the raw :8080 endpoint. uap-agile's deliver
# routes its model through UAP_PROXY_ENDPOINT; the MODEL must be the PRESET
# 'local-auto' (resolves the served model from the endpoint at call time) —
# a raw model id is not a preset and deliver exits 2 (measured: all five
# uap-agile sevo1 runs died in ~2s with "Unknown model preset").
export UAP_PROXY_ENDPOINT="${UAP_PROXY_ENDPOINT:-${PARADIGM_MODEL_BASE:-http://127.0.0.1:8080/v1}}"
export UAP_DELIVER_MODEL="${UAP_DELIVER_MODEL:-local-auto}"

log() { echo "[campaign-${RUN}] $*"; }

for ARM in raw-opencode uap-agile se-style; do
  for i in $(seq 1 "$N"); do
    OUT="$HERE/../results/${ARM}-${RUN}-r${i}"
    # Skip-if-done: a run that already produced meta.json + verify-raw.json
    # is complete and evaluated — resume after a pause continues here instead
    # of redoing GPU-hours (added when the operator paused mid-campaign).
    if [ -f "$OUT/meta.json" ] && [ -f "$OUT/verify-raw.json" ]; then
      log "T4 ${ARM} r${i} — already done, skipping"
      continue
    fi
    log "T4 ${ARM} r${i}"
    bash "$HERE/run-arm.sh" "$ARM" "${RUN}-r${i}" t4 || log "run-arm ${ARM} r${i} exited nonzero"
    bash "$HERE/evaluate.sh" "$ARM" "${RUN}-r${i}" t4 || log "evaluate ${ARM} r${i} exited nonzero"
  done
done
node "$HERE/collect.mjs" "${RUN}-" || log "collect exited nonzero"
log "T4 campaign complete — running transfer"
bash "$HERE/se-harness/run-transfer.sh" "${RUN}-transfer" || log "transfer exited nonzero"
log "campaign complete"
