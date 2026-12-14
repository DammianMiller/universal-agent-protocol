#!/usr/bin/env bash
# Zero-shot transfer measurement (the SearchEvo +15.9 analogue): the FROZEN
# evolved se-harness vs plain opencode (raw) on the full real-gate-heldout
# suite, scored by each task's own verifyCmd — the held-out judge the
# evolution loop never saw. One pass per task per arm. Per-task results land
# in benchmarks/paradigm/results/transfer-<arm>-<run>.json.
#
#   run-transfer.sh <run-id>
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
PARENT="$(cd "$HERE/.." && pwd)"                       # benchmarks/paradigm/run
ROOT="$(cd "$HERE/../../../.." && pwd)"
HELDOUT="$ROOT/benchmarks/suites/real-gate-heldout"
RESULTS="$PARENT/results"
SANDBOX_BASE="${SEVO_SANDBOX_BASE:-/tmp/sevo-transfer}"
MODEL_BASE="${PARADIGM_MODEL_BASE:-http://127.0.0.1:8080/v1}"
MODEL_ID="${PARADIGM_MODEL_ID:-Qwen4-35B-A3B}"
RUN="${1:?run id required}"

log() { echo "[transfer-${RUN}] $*" >&2; }

# run_task <arm> <taskDir> <taskName> <useHarness>
run_task() {
  local arm="$1" dir="$2" name="$3" harness="$4"
  local sandbox="$SANDBOX_BASE/${RUN}-${arm}-${name}"
  rm -rf "$sandbox"; mkdir -p "$sandbox"
  cp -r "$dir/repo/." "$sandbox"/ 2>/dev/null || true
  if [ "$harness" = yes ]; then
    (cd "$sandbox" && bash "$HERE/assemble.sh" "$HERE" > AGENTS.md)
  fi
  cat > "$sandbox/opencode.json" <<EOF
{
  "\$schema": "https://opencode.ai/config.json",
  "provider": { "paradigm-fleet": { "npm": "@ai-sdk/openai-compatible",
    "name": "se-transfer", "options": { "baseURL": "${MODEL_BASE}" } },
    "models": { "${MODEL_ID}": { "name": "${MODEL_ID}" } } },
  "model": "paradigm-fleet/${MODEL_ID}"
}
EOF
  local tf="$dir/task.json"
  local instruction ato verify rc=1 pass=false
  instruction="$(node -e "console.log(JSON.parse(require('fs').readFileSync('$tf','utf8')).instruction)")"
  ato="$(node -e "console.log(JSON.parse(require('fs').readFileSync('$tf','utf8')).agentTimeoutSec || 1200)")"
  verify="$(node -e "console.log(JSON.parse(require('fs').readFileSync('$tf','utf8')).verifyCmd || '')")"
  ( cd "$sandbox" && timeout "$ato" opencode run "$instruction" > agent.log 2>&1 )
  rc=$?
  if [ "$rc" -eq 0 ]; then
    if [ -n "$verify" ]; then
      ( cd "$sandbox" && bash -c "$verify" >/dev/null 2>&1 ) && pass=true
    else
      pass=true
    fi
  fi
  node -e "
    const fs=require('fs');
    const p='$RESULTS/transfer-$arm-$RUN.json';
    const row={task:'$name',pass:$pass,exit:$rc};
    const rows=fs.existsSync(p)?JSON.parse(fs.readFileSync(p,'utf8')):[];
    rows.push(row);
    fs.writeFileSync(p,JSON.stringify(rows,null,2)+'\n');
  "
  log "$arm/$name pass=$pass"
}

mkdir -p "$RESULTS" "$SANDBOX_BASE"
for ARM in se-style raw; do
  rm -f "$RESULTS/transfer-$ARM-$RUN.json"
  while IFS= read -r tf; do
    d="$(dirname "$tf")"
    run_task "$ARM" "$d" "$(basename "$d")" $([ "$ARM" = se-style ] && echo yes || echo no)
    # fd-3 read: same stdin-consumption hazard as evolve.sh's practice loop —
    # node inside run_task would eat the remaining find output on stdin.
  done 3< <(find "$HELDOUT" -mindepth 2 -maxdepth 2 -name task.json | sort)
done
log "transfer complete — results in $RESULTS/transfer-*-{$RUN}.json"
