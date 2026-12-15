#!/usr/bin/env bash
# se-harness evolution loop — the SearchEvo recipe (arXiv 2612.15230) on the
# practice set. Judge-independent execution signals only: each practice
# task's own verifyCmd decides pass/fail; the frozen paradigm-bench outer
# suite is NEVER consulted here. Diagnosis → single-layer candidate edit →
# three-state acceptance gate (accept / reject / retry), all recorded in
# ledger.jsonl. After the loop the layer files are FROZEN — measurement runs
# (run-arm.sh se-style) never evolve. Helpers: evolve-lib.sh.
#
#   evolve.sh [iterations]        (default SEVO_ITERS=3)
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
PARENT="$(cd "$HERE/.." && pwd)"
ROOT="$(cd "$HERE/../../../.." && pwd)"                # worktree root (se-harness is 4 deep)
PRACTICE="$ROOT/benchmarks/suites/real-gate-medium"
LEDGER="$HERE/ledger.jsonl"
SANDBOX_BASE="${SEVO_SANDBOX_BASE:-/tmp/sevo-evolve}"
MODEL_BASE="${PARADIGM_MODEL_BASE:-http://127.0.0.1:8080/v1}"
MODEL_ID="${PARADIGM_MODEL_ID:-Qwen4-35B-A3B}"
ITERS="${1:-${SEVO_ITERS:-3}}"
source "$HERE/evolve-lib.sh"
ROTATION=(loop planning retrieval memory)

log() { echo "[evolve] $*" >&2; }

# run_practice <tag> — one full practice pass with the CURRENT layers; one
# JSON object per task echoed on stdout as a JSON array.
run_practice() {
  local tag="$1" out="" tf name sandbox instruction ato verify rc sig pass
  # read on fd 3: the loop body (opencode/node) would otherwise consume the
  # task stream on stdin — first attempt dropped every task after the first,
  # the fd-3 redirect alone made read hit EOF instantly (both measured).
  while IFS= read -r tf <&3; do
    name="$(basename "$(dirname "$tf")")"
    sandbox="$SANDBOX_BASE/${tag}-${name}"
    rm -rf "$sandbox"; mkdir -p "$sandbox"
    cp -r "$(dirname "$tf")/repo/." "$sandbox"/ 2>/dev/null || true
    (cd "$sandbox" && bash "$HERE/assemble.sh" "$HERE" > AGENTS.md)
    cat > "$sandbox/opencode.json" <<EOF
{"provider":{"paradigm-fleet":{"npm":"@ai-sdk/openai-compatible","name":"se-evolve","options":{"baseURL":"${MODEL_BASE}"},"models":{"${MODEL_ID}":{"name":"${MODEL_ID}"}}}},"model":"paradigm-fleet/${MODEL_ID}"}
EOF
    instruction="$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).instruction)' "$tf")"
    ato="$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).agentTimeoutSec || 1200)' "$tf")"
    verify="$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).verifyCmd || "")' "$tf")"
    ( cd "$sandbox" && timeout "$ato" opencode run "$instruction" > agent.log 2>&1 )
    rc=$?
    pass=false
    if [ "$rc" -eq 0 ]; then
      if [ -n "$verify" ]; then
        ( cd "$sandbox" && bash -c "$verify" >/dev/null 2>&1 ) && pass=true
      else
        pass=true
      fi
    fi
    sig="$(signals "$sandbox/agent.log" "$sandbox")"
    out+="{\"task\":\"$name\",\"pass\":$pass,\"toolCalls\":$(echo "$sig" | cut -d' ' -f1),\"repeatReads\":$(echo "$sig" | cut -d' ' -f2),\"fixLoops\":$(echo "$sig" | cut -d' ' -f3),\"hasPlan\":$(echo "$sig" | cut -d' ' -f4),\"evidenceLines\":$(echo "$sig" | cut -d' ' -f5)},"
    log "practice $tag/$name pass=$pass $(echo "$sig" | cut -d' ' -f1) tool-calls"
    # fd-3 read: pairs with the `<&3` on the read above.
  done 3< <(task_dirs)
  echo "[${out%,}]"
}

mkdir -p "$(dirname "$LEDGER")"; touch "$LEDGER"
rm -rf "$SANDBOX_BASE"; mkdir -p "$SANDBOX_BASE"
log "evolution start: $ITERS iterations, practice=$PRACTICE"

prev_score=""; staged_layer=""; staged_edit=""; staged_backup=""
for i in $(seq 1 "$ITERS"); do
  per="$(run_practice "i$i")"
  score="$(score_of "$per")"
  log "iteration $i score=$score"
  if [ -n "$staged_layer" ]; then
    # Three-state acceptance gate: accept / reject (revert) / retry (no
    # measurement — keep the candidate for the next iteration).
    if [ "$score" -ge "$prev_score" ]; then
      ledger "{\"iter\":$i,\"perTask\":$per,\"score\":$score,\"prevScore\":$prev_score,\"layer\":\"$staged_layer\",\"edit\":\"$(basename "$staged_edit")\",\"decision\":\"accept\"}"
    else
      mv "$staged_backup" "$HERE/layers/$staged_layer.md"
      ledger "{\"iter\":$i,\"perTask\":$per,\"score\":$score,\"prevScore\":$prev_score,\"layer\":\"$staged_layer\",\"edit\":\"$(basename "$staged_edit")\",\"decision\":\"reject\"}"
      log "gate REJECT: reverted $(basename "$staged_edit") from layers/$staged_layer.md"
    fi
    staged_layer=""; staged_edit=""; staged_backup=""
  else
    ledger "{\"iter\":$i,\"perTask\":$per,\"score\":$score,\"decision\":\"baseline\"}"
  fi
  prev_score="$score"
  [ "$i" -eq "$ITERS" ] && break

  layer="$(diagnose "$per" "$i")"
  edit="$(pick_edit "$layer")"
  if [ -z "$edit" ]; then
    for alt in "${ROTATION[@]}"; do
      edit="$(pick_edit "$alt")"
      [ -n "$edit" ] && { layer="$alt"; break; }
    done
  fi
  if [ -z "$edit" ]; then
    log "edit menu exhausted at iteration $i — freezing now"
    break
  fi
  staged_layer="$layer"; staged_edit="$edit"
  staged_backup="$HERE/layers/.staged-$layer.md"
  cp "$HERE/layers/$layer.md" "$staged_backup"
  { echo; echo "## Evolved edit ($(basename "$edit"))"; echo; cat "$edit"; } >> "$HERE/layers/$layer.md"
  log "diagnosis → layer=$layer edit=$(basename "$edit") staged for iteration $((i+1))"
done
log "evolution complete — layers frozen; ledger: $LEDGER"
