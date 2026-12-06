#!/usr/bin/env bash
# Validate the frozen outer evaluation BEFORE any arm runs (Jain's rule: the
# answer key must discriminate). Runs the frozen T4 manifest against:
#   reference          -> must PASS
#   broken-no-score    -> must FAIL (P5)
#   broken-no-restart  -> must FAIL (P7)
# Uses the real headless browser. Slow (~3 min); run once when the manifest
# changes, not per run.
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(dirname "$HERE")"
FAIL=0

check() {
  local dir="$1" expect="$2" name
  name="$(basename "$dir")"
  local tmp="/tmp/paradigm-bench/validate-$name"
  rm -rf "$tmp"; mkdir -p "$tmp"
  cp -r "$ROOT/t4/$name"/. "$tmp"/
  DIST="$(cd "$ROOT/../.." && pwd)"
  node "$HERE/gate.mjs" "$tmp" "$ROOT/t4/manifest.json" > "/tmp/paradigm-bench/validate-$name.json" 2>/dev/null
  local passed failedProbes
  passed="$(node -e "const i=require('/tmp/paradigm-bench/validate-$name.json');console.log(Boolean(i.passed)&&!i.skipped)")"
  failedProbes="$(node -e "const i=require('/tmp/paradigm-bench/validate-$name.json');console.log(JSON.stringify((i.results??[]).filter(p=>!p.skipped&&(p.assertions??[]).some(a=>!a.passed)).map(p=>p.probeId)))")"
  echo "$name: interaction passed=$passed failedProbes=$failedProbes"
  if [ "$expect" = "pass" ] && [ "$passed" != "True" ] && [ "$passed" != "true" ]; then
    echo "  !! expected PASS"; FAIL=1
  fi
  if [ "$expect" = "fail" ] && [ "$passed" = "True" -o "$passed" = "true" ]; then
    echo "  !! expected FAIL"; FAIL=1
  fi
}

mkdir -p /tmp/paradigm-bench
check "$ROOT/t4/reference" pass
check "$ROOT/t4/broken-no-score" fail
check "$ROOT/t4/broken-no-restart" fail
exit $FAIL
