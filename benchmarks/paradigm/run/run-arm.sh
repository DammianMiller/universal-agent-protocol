#!/usr/bin/env bash
# Paradigm-bench arm runner.
#
#   run-arm.sh <arm> <run-id> [task]
#
# Arms: raw-opencode | uap-agile | se-style | chatdev | metagpt | speckit
# Every arm works in its own sandbox under /tmp/paradigm-bench/ and copies its
# artifact to benchmarks/paradigm/results/<arm>-<run-id>/artifact/.
# The model is FIXED across arms (the fleet's local OpenAI-compatible endpoint)
# so the comparison isolates the PARADIGM, not the model.
set -uo pipefail

ARM="${1:?arm required}"
RUN="${2:?run id required}"
TASK="${3:-t4}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"          # benchmarks/paradigm
REPO="$(cd "$ROOT/../.." && pwd)"                 # worktree root
BRIEF="$ROOT/briefs/${TASK}-game.md"
OUT="$ROOT/results/${ARM}-${RUN}"
SANDBOX="/tmp/paradigm-bench/${ARM}-${RUN}"
MODEL_BASE="${PARADIGM_MODEL_BASE:-http://127.0.0.1:8080/v1}"
MODEL_ID="${PARADIGM_MODEL_ID:-Qwen4-35B-A3B}"
TIMEOUT_S="${PARADIGM_TIMEOUT_S:-1800}"
# uap-agile gets its own budget: the deliver launcher may stay in the
# foreground for the WHOLE mission (measured: killed at 1800s, exit 124,
# mission still working at 2702s; second attempt killed at 5400s with the
# mission alive at 5881s, ~20 min/turn), so the governed arm needs headroom
# the raw/se-style arms don't.
UAP_TIMEOUT_S="${PARADIGM_UAP_TIMEOUT_S:-14400}"
# The governed arm runs THIS tree's CLI (UAP_PROXY_ENDPOINT override lives in
# this build), pointed at the benchmark's own proxy instance (:4002) so the
# protected :4000 service is untouched.
UAP_BIN="${UAP_BIN:-node $REPO/dist/bin/cli.js}"
UAP_PROXY_ENDPOINT="${UAP_PROXY_ENDPOINT:-${PARADIGM_PROXY_ENDPOINT:-http://127.0.0.1:4002/v1}}"

# Token instrumentation (preregistered, docs/plans/searchevo-benchmark.md):
# every arm snapshots the SERVER's cumulative /metrics totals before and
# after its run. The deltas are arm-agnostic because runs are sequential and
# every arm's model traffic terminates at this server (uap-agile's proxy
# forwards here too). Amendment 2: the backing engine's totals schema is
# {requests, prompt_tokens, output_tokens, decode_ms} (strata-nvfp4 arm,
# 2026-12-14); the old basalt names {requests, prompt, decode_ms} are kept
# as fallbacks. Nothing here changes an arm's behavior — observation only.
SERVER_BASE="${PARADIGM_SERVER_BASE:-http://127.0.0.1:8080}"
snapshot_totals() {
  curl -s -m 5 "$SERVER_BASE/metrics" 2>/dev/null | node -e '
    let s = "";
    process.stdin.on("data", (d) => (s += d)).on("end", () => {
      try {
        const t = JSON.parse(s).totals ?? {};
        console.log(JSON.stringify({
          requests: t.requests ?? null,
          prompt: t.prompt_tokens ?? t.prompt ?? null,
          output: t.output_tokens ?? null,
          decodeMs: t.decode_ms ?? null,
        }));
      } catch {
        console.log(JSON.stringify({ requests: null, prompt: null, output: null, decodeMs: null }));
      }
    });'
}

BRIEF_TEXT="$(sed -n '/^---$/,/^---$/p' "$BRIEF" | sed '1d;$d')"
mkdir -p "$OUT" "$SANDBOX"
START_S="${EPOCHREALTIME%%.*}"   # bash 5 builtin seconds — date +%s%3N is not honored here

log() { echo "[${ARM}-${RUN}] $*" | tee -a "$OUT/run.log"; }

copy_artifact() {
  # The deliverable is whatever the arm produced as a web artifact: an
  # index.html (at any depth, shallowest wins) or the sandbox root.
  local f
  f="$(find "$SANDBOX" -maxdepth 4 -name index.html -not -path '*/node_modules/*' 2>/dev/null | head -1)"
  if [ -n "$f" ]; then
    mkdir -p "$OUT/artifact"
    cp -r "$(dirname "$f")"/. "$OUT/artifact"/
    log "artifact: $f"
  else
    log "NO ARTIFACT PRODUCED"
    echo '{"error":"no artifact"}' > "$OUT/no-artifact.json"
  fi
}

# Fresh sandbox for EVERY arm: a reused sandbox reruns against stale state —
# a prior clone, a prior agent session, a prior mission lock — which silently
# degrades the run (measured: chatdev r2 reused the stale main-branch clone
# and failed argparse in 1s). One run, one sandbox, from nothing.
rm -rf "$SANDBOX"
mkdir -p "$SANDBOX"
TOTALS_BEFORE="$(snapshot_totals)"

# Optional exact-usage capture for ALL arms (PARADIGM_CAPTURE=1): a capture
# proxy sits in front of $MODEL_BASE so every arm that talks to the model
# endpoint directly is logged per-request. uap-agile keeps its own
# deliver-side accounting. The se-style branch reuses this instance.
if [ "${PARADIGM_CAPTURE:-0}" = "1" ]; then
  CAP_PORT="${PARADIGM_CAPTURE_PORT:-4102}"
  PARADIGM_CAPTURE_LOG="$OUT/capture.jsonl" \
    node "$ROOT/run/capture-proxy.mjs" "$MODEL_BASE" > "$OUT/capture-proxy.log" 2>&1 &
  CAP_ALL_PID=$!
  for _ in $(seq 1 10); do
    curl -s -o /dev/null -m 1 "http://127.0.0.1:${CAP_PORT}/v1/models" 2>/dev/null && break
    sleep 1
  done
  MODEL_BASE="http://127.0.0.1:${CAP_PORT}/v1"
  log "capture proxy :${CAP_PORT} in front of $MODEL_BASE (all-arm usage capture)"
fi

case "$ARM" in
  raw-opencode)
    cd "$SANDBOX"
    cat > opencode.json <<EOF
{
  "\$schema": "https://opencode.ai/config.json",
  "provider": {
    "paradigm-fleet": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "Paradigm Fleet (raw)",
      "options": { "baseURL": "${MODEL_BASE}" },
      "models": { "${MODEL_ID}": { "name": "${MODEL_ID}" } }
    }
  },
  "model": "paradigm-fleet/${MODEL_ID}"
}
EOF
    log "running opencode headless (raw agent, no UAP)"
    timeout "$TIMEOUT_S" opencode run "$BRIEF_TEXT" > "$OUT/agent.log" 2>&1
    RC=$?
    log "opencode exit: $RC"
    copy_artifact
    ;;

  uap-agile)
    # Fresh sandbox: handled universally above (deliver detaches + locks, so a
    # stale sandbox would refuse the launch or resume an old mission).
    cd "$SANDBOX"
    git init -q 2>/dev/null || true
    log "initializing UAP project (the governed-agile arm)"
    # Hijack pre-flight: a leftover mission from a killed benchmark run makes
    # fresh deliver calls ATTACH to it (global registry) instead of starting
    # their own task — measured overnight: five runs produced no artifact
    # while only following one zombie. Kill missions rooted ONLY in our
    # /tmp/paradigm-bench sandboxes; never touch other projects' missions.
    for p in $(pgrep -f "uap deliver" 2>/dev/null); do
      case "$(readlink /proc/$p/cwd 2>/dev/null)" in
        /tmp/paradigm-bench/*) kill "$p" 2>/dev/null && log "killed stale benchmark mission pid $p" ;;
      esac
    done
    sleep 2
    UAP_PROXY_ENDPOINT="$UAP_PROXY_ENDPOINT" \
      $UAP_BIN init -p all > "$OUT/init.log" 2>&1 || \
      UAP_PROXY_ENDPOINT="$UAP_PROXY_ENDPOINT" $UAP_BIN init > "$OUT/init.log" 2>&1 || true
    log "running uap deliver (model: local-auto via the bench proxy)"
    # UAP_PROXY_ENDPOINT routes local-auto at the bench proxy instance (see
    # header note); the default :4000 service stays untouched.
    UAP_DELIVER_MODEL="${UAP_DELIVER_MODEL:-local-auto}" \
      UAP_PROXY_ENDPOINT="$UAP_PROXY_ENDPOINT" \
      timeout "$UAP_TIMEOUT_S" $UAP_BIN deliver "$BRIEF_TEXT" > "$OUT/agent.log" 2>&1
    RC=$?
    log "deliver launcher exit: $RC (deliver detaches; awaiting the mission)"
    # Await the detached mission to its terminal state, bounded by the same
    # budget: --await-run returns within ~a minute with "still running" as an
    # answer, so poll until it reports the run finished or the budget dies.
    DEADLINE=$(( $(date +%s) + UAP_TIMEOUT_S ))
    # Hijack guard (measured overnight: r2-r5 attached to an older in-flight
    # mission via the global registry and only FOLLOWED it, producing no
    # artifact): record the mission pid this launcher reported, and count the
    # wait as live only while THAT pid exists. A scan that finds NOTHING with
    # this sandbox cwd means the launcher is gone — break, don't spin to the
    # deadline (measured: an empty-scan-continue bug stalled r1's wrap-up for
    # hours after the mission had already finished).
    MISSION_PID=""
    EMPTY_SCANS=0
    while [ "$(date +%s)" -lt "$DEADLINE" ]; do
      FOUND=""
      for p in $(pgrep -f "uap deliver" 2>/dev/null); do
        [ "$(readlink /proc/$p/cwd 2>/dev/null)" = "$SANDBOX" ] && FOUND="$p"
      done
      if [ -z "$FOUND" ]; then
        EMPTY_SCANS=$((EMPTY_SCANS + 1))
        [ "$EMPTY_SCANS" -ge 2 ] && break
        sleep 5
        continue
      fi
      EMPTY_SCANS=0
      MISSION_PID="$FOUND"
      ! kill -0 "$MISSION_PID" 2>/dev/null && break
      sleep 20
    done
    UAP_PROXY_ENDPOINT="$UAP_PROXY_ENDPOINT" $UAP_BIN deliver --await-run >> "$OUT/agent.log" 2>&1 || true
    log "deliver mission awaited (poll loop exited)"
    copy_artifact
    ;;

  se-style)
    # The SearchEvo-recipe arm (preregistration: docs/plans/searchevo-benchmark.md):
    # opencode EXACTLY like raw-opencode — same config shape, same endpoint —
    # plus the frozen evolved AGENTS.md assembled from se-harness/layers. The
    # capture proxy in the request path records exact per-request usage
    # (metric 3a); the treatment delta vs raw is the AGENTS.md and nothing else.
    cd "$SANDBOX"
    # $ROOT is benchmarks/paradigm (see header); se-harness hangs off run/.
    bash "$ROOT/run/se-harness/assemble.sh" \
      "$ROOT/run/se-harness" > "$SANDBOX/AGENTS.md"
    if [ "${PARADIGM_CAPTURE:-0}" != "1" ]; then
      # No global capture instance: start a private one for this arm.
      CAP_PORT="${PARADIGM_CAPTURE_PORT:-4102}"
      PARADIGM_CAPTURE_LOG="$OUT/capture.jsonl" \
        node "$ROOT/run/capture-proxy.mjs" "$SERVER_BASE" > "$OUT/capture-proxy.log" 2>&1 &
      CAP_PID=$!
      for _ in $(seq 1 10); do
        curl -s -o /dev/null -m 1 "http://127.0.0.1:${CAP_PORT}/v1/models" 2>/dev/null && break
        sleep 1
      done
      MODEL_BASE="http://127.0.0.1:${CAP_PORT}/v1"
    fi
    cat > opencode.json <<EOF
{
  "\$schema": "https://opencode.ai/config.json",
  "provider": {
    "paradigm-fleet": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "Paradigm Fleet (se-style)",
      "options": { "baseURL": "${MODEL_BASE}" },
      "models": { "${MODEL_ID}": { "name": "${MODEL_ID}" } }
    }
  },
  "model": "paradigm-fleet/${MODEL_ID}"
}
EOF
    log "running opencode headless (se-style harness, frozen evolved layers; endpoint ${MODEL_BASE})"
    timeout "$TIMEOUT_S" opencode run "$BRIEF_TEXT" > "$OUT/agent.log" 2>&1
    RC=$?
    log "opencode exit: $RC"
    [ -n "${CAP_PID:-}" ] && kill "$CAP_PID" 2>/dev/null
    copy_artifact
    ;;

  chatdev)
    cd "$SANDBOX"
    log "installing ChatDev (native SOP arm, source layout per its README)"
    # Pin to v1.1.1: upstream main rewrote run.py into the ChatDev_new graph-executor CLI
    # (--path/--fn-module, no --task/--org/--config). The v1.1.1 tag is the paper-era SOP
    # chat-chain the benchmark compares against.
    git clone -q --depth 1 --branch v1.1.1 https://github.com/OpenBMB/ChatDev.git chatdev-src > "$OUT/install.log" 2>&1
    # Audit: no post-clone git checkout/pull may override the pinned v1.1.1 state.
    cd chatdev-src || { log "clone failed"; echo '{"blocked":"clone failed"}' > "$OUT/blocked.json"; exit 0; }
    # Upstream packaging bug in the v1.1.1 tag: requirements.txt contains
    # `install==1.3.5` — "install" is not a PyPI package, so a faithful
    # requirements install cannot resolve (measured 2026-12-06, exit 1).
    # Remove that one line; everything else installs per the README.
    sed -i '/^install==/d' requirements.txt
    # Python 3.10, not 3.12: the 2023-era pins (pyyaml 6.0, yarl 1.9.2,
    # multidict 6.0.4) ship no cp312 wheels and their C sources do not build
    # against 3.12 headers (measured 2026-12-06). 3.10 is the era-correct
    # interpreter and has wheels for every pin.
    uv venv .venv --python 3.10 >> "$OUT/install.log" 2>&1
    VIRTUAL_ENV="$SANDBOX/chatdev-src/.venv" uv pip install -r requirements.txt >> "$OUT/install.log" 2>&1
    RC_INSTALL=$?
    if [ $RC_INSTALL -ne 0 ]; then
      log "ChatDev install FAILED (exit $RC_INSTALL) — recording blocked"
      tail -3 "$OUT/install.log" >> "$OUT/run.log" 2>/dev/null || true
      echo '{"blocked":"install failed"}' > "$OUT/blocked.json"
      exit 0
    fi
    export OPENAI_API_KEY="${OPENAI_API_KEY:-paradigm-bench}"
    # openai==0.27.8 reads OPENAI_API_BASE, not OPENAI_BASE_URL (the 1.x name).
    export OPENAI_API_BASE="$MODEL_BASE"
    export OPENAI_BASE_URL="$MODEL_BASE"
    log "running ChatDev chat-chain (model endpoint: $MODEL_BASE)"
    timeout "$TIMEOUT_S" .venv/bin/python run.py \
      --task "$BRIEF_TEXT" --name "flappy_${RUN}" --org "ParadigmBench" \
      --config "Default" > "$OUT/agent.log" 2>&1
    RC=$?
    log "chatdev exit: $RC"
    copy_artifact
    ;;

  metagpt)
    cd "$SANDBOX"
    log "installing MetaGPT (native SOP arm)"
    python3 -m venv .venv 2>/dev/null
    # shellcheck disable=SC1091
    source .venv/bin/activate
    pip install -q metagpt > "$OUT/install.log" 2>&1
    RC_INSTALL=$?
    if [ $RC_INSTALL -ne 0 ]; then
      log "MetaGPT install FAILED (exit $RC_INSTALL) — recording blocked"
      echo '{"blocked":"install failed"}' > "$OUT/blocked.json"
      exit 0
    fi
    cat > config2.yaml <<EOF
llm:
  api_type: "openai"
  base_url: "${MODEL_BASE}"
  api_key: "paradigm-bench"
  model: "${MODEL_ID}"
EOF
    export METAGPT_CONFIG_FILE="$SANDBOX/config2.yaml"
    log "running MetaGPT software company"
    timeout "$TIMEOUT_S" metagpt -i "$BRIEF_TEXT" --project-name "flappy_${RUN}" > "$OUT/agent.log" 2>&1
    RC=$?
    log "metagpt exit: $RC"
    copy_artifact
    ;;

  speckit)
    cd "$SANDBOX"
    log "installing spec-kit (native SDD arm)"
    uv tool install specify-cli --force > "$OUT/install.log" 2>&1
    RC_INSTALL=$?
    if [ $RC_INSTALL -ne 0 ]; then
      log "specify-cli install FAILED (exit $RC_INSTALL) — recording blocked"
      echo '{"blocked":"install failed"}' > "$OUT/blocked.json"
      exit 0
    fi
    export PATH="$HOME/.local/bin:$PATH"
    specify init flappy --integration opencode --ai opencode --force > "$OUT/init.log" 2>&1 || \
      specify init flappy --integration opencode --force > "$OUT/init.log" 2>&1
    cd flappy 2>/dev/null || { log "specify init produced no project"; echo '{"blocked":"init failed"}' > "$OUT/blocked.json"; exit 0; }
    cp -r "$REPO/.opencode" . 2>/dev/null || true
    for CMD in "/speckit.constitution Create principles focused on code quality and testing" \
               "/speckit.specify ${BRIEF_TEXT}" \
               "/speckit.plan Use vanilla JavaScript, keep everything local" \
               "/speckit.tasks" \
               "/speckit.implement"; do
      log "spec-kit phase: ${CMD%% *}"
      timeout "$TIMEOUT_S" opencode run "$CMD" >> "$OUT/agent.log" 2>&1
      log "phase exit: $?"
    done
    copy_artifact
    ;;

  *)
    echo "unknown arm: $ARM" >&2; exit 2 ;;
esac

END_S="${EPOCHREALTIME%%.*}"
# wallS is SECONDS (EPOCHREALTIME integer part). collect.mjs multiplies by 1000
# for its wallMs aggregate — the old wallMs field here actually held seconds,
# which is exactly the unit bug the collector had to paper over.
echo "{\"arm\":\"$ARM\",\"run\":\"$RUN\",\"wallS\":$((END_S - START_S))}" > "$OUT/meta.json"
# Token deltas for THIS run (server-side, arm-agnostic — see snapshot_totals).
TOTALS_AFTER="$(snapshot_totals)"
node -e '
  const [b, a] = process.argv.slice(1).map((x) => JSON.parse(x));
  const d = (k) => (a[k] != null && b[k] != null ? a[k] - b[k] : null);
  console.log(JSON.stringify({ requestsDelta: d("requests"), promptTokensDelta: d("prompt"), outputTokensDelta: d("output"), decodeMsDelta: d("decodeMs") }));
' "$TOTALS_BEFORE" "$TOTALS_AFTER" > "$OUT/tokens.json"
[ -n "${CAP_ALL_PID:-}" ] && kill "$CAP_ALL_PID" 2>/dev/null
log "done in $((END_S - START_S))s"
