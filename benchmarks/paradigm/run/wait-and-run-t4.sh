#!/usr/bin/env bash
# Wait for the GPU peer campaign to truly end, then run the T4 first pass.
# Peer-end = no basalt-bench process AND no 001-bench-decode-depth basalt
# server for 3 consecutive checks (2 min apart) — a respawn gap must not
# trigger a false start.
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(dirname "$HERE")"
LOG=/tmp/paradigm-bench-wait.log
log() { echo "[$(date +%H:%M:%S)] $*" >> "$LOG"; }

clean=0
while [ "$clean" -lt 3 ]; do
  if pgrep -f "basalt-bench" > /dev/null 2>&1 || \
     pgrep -f "001-bench-decode-depth/bin/basalt" > /dev/null 2>&1; then
    clean=0
    log "peer campaign still active"
  else
    clean=$((clean + 1))
    log "peer quiet check $clean/3"
  fi
  [ "$clean" -lt 3 ] && sleep 120
done
log "peer campaign ended — restarting the fleet arm"

systemctl --user start uap-basalt-qwen4-server.service >> "$LOG" 2>&1
for i in $(seq 1 18); do
  sleep 10
  code=$(curl -s -o /dev/null -m 8 -w '%{http_code}' http://127.0.0.1:8080/v1/models 2>/dev/null)
  [ "$code" = "200" ] && break
done
if [ "$code" != "200" ]; then
  log "fleet arm did not come up (last HTTP $code) — aborting"
  exit 1
fi
log "fleet arm up (HTTP 200) — running the T4 first pass"

cd "$(dirname "$ROOT")/../../.." || exit 1
cd .worktrees/090-paradigm-bench || exit 1
for spec in "raw-opencode r1" "raw-opencode r2" "uap-agile r1" "uap-agile r2" "chatdev r1"; do
  set -- $spec
  bash benchmarks/paradigm/run/run-arm.sh "$1" "$2" t4 >> /tmp/paradigm-bench-arms.log 2>&1
  bash benchmarks/paradigm/run/evaluate.sh "$1" "$2" t4 >> /tmp/paradigm-bench-arms.log 2>&1
done
node benchmarks/paradigm/run/collect.mjs >> /tmp/paradigm-bench-arms.log 2>&1
echo WAIT_AND_RUN_COMPLETE >> "$LOG"
log "complete"
