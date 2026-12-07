#!/usr/bin/env bash
# Paradigm-bench arm runner.
#
#   run-arm.sh <arm> <run-id> [task]
#
# Arms: raw-opencode | uap-agile | chatdev | metagpt | speckit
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
# The governed arm runs THIS tree's CLI (UAP_PROXY_ENDPOINT override lives in
# this build), pointed at the benchmark's own proxy instance (:4002) so the
# protected :4000 service is untouched.
UAP_BIN="${UAP_BIN:-node $REPO/dist/bin/cli.js}"
UAP_PROXY_ENDPOINT="${UAP_PROXY_ENDPOINT:-${PARADIGM_PROXY_ENDPOINT:-http://127.0.0.1:4002/v1}}"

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
    UAP_PROXY_ENDPOINT="$UAP_PROXY_ENDPOINT" \
      $UAP_BIN init -p all > "$OUT/init.log" 2>&1 || \
      UAP_PROXY_ENDPOINT="$UAP_PROXY_ENDPOINT" $UAP_BIN init > "$OUT/init.log" 2>&1 || true
    # The project-default .uap.json sets deliver.escalateModel=qwen38-27b — an
    # arm that is NOT RUNNING during the benchmark. resolveJudgePlan trusts the
    # config and marks the judge "distinct" on that alone, which SKIPS the
    # self-gate while the acceptance judge cannot answer (measured fn1-fn6:
    # missions hit 100% inner gates via a fallback journey and never authored
    # a behavioral check). project-preflight RE-SEEDS the key when absent, so
    # removing it does not stick — instead point it at a non-preset sentinel:
    # resolveJudgePlan's hasPreset check fails on it and the pipeline falls to
    # the honest offline-local path, where the self-gate script gets authored.
    python3 - <<'PYEOF'
import json
try:
    p = '.uap.json'
    d = json.load(open(p))
    d.setdefault('deliver', {})['escalateModel'] = 'none-live'
    json.dump(d, open(p, 'w'), indent=2)
    print('escalateModel -> none-live')
except Exception as e:
    print('strip failed:', e)
PYEOF
    # The authored self-gate drives the page over raw CDP and needs the 'ws'
    # npm module; the agent cannot npm-install inside the sandbox (forbidden
    # shell command). The harness provisions it so the behavioral gate can
    # actually RUN — measured fn7-fn9: gates capped at 75% on "no CDP
    # websocket client (node 'ws' module) available" while the artifact
    # shipped on unverifiable belief.
    ( cd "$SANDBOX" && npm install --no-save --silent ws > "$OUT/ws-install.log" 2>&1 ) || true
    log "running uap deliver (model: local-auto via the bench proxy)"
    # UAP_PROXY_ENDPOINT routes local-auto at the bench proxy instance (see
    # header note); the default :4000 service stays untouched.
    UAP_DELIVER_MODEL="${UAP_DELIVER_MODEL:-local-auto}" \
      UAP_PROXY_ENDPOINT="$UAP_PROXY_ENDPOINT" \
      timeout "$TIMEOUT_S" $UAP_BIN deliver "$BRIEF_TEXT" > "$OUT/agent.log" 2>&1
    RC=$?
    log "deliver launcher exit: $RC (deliver detaches; awaiting the mission)"
    # Await the detached mission to its terminal state, bounded by the same
    # budget: --await-run returns within ~a minute with "still running" as an
    # answer, so poll until it reports the run finished or the budget dies.
    DEADLINE=$(( $(date +%s) + TIMEOUT_S ))
    while [ "$(date +%s)" -lt "$DEADLINE" ]; do
      # Only THIS project's mission counts: match live `uap deliver` processes
      # whose cwd is the sandbox (other concurrent missions must not end our wait).
      live=""
      for p in $(pgrep -f "uap deliver" 2>/dev/null); do
        [ "$(readlink /proc/$p/cwd 2>/dev/null)" = "$SANDBOX" ] && live="$p"
      done
      [ -z "$live" ] && break
      sleep 20
    done
    UAP_PROXY_ENDPOINT="$UAP_PROXY_ENDPOINT" $UAP_BIN deliver --await-run >> "$OUT/agent.log" 2>&1 || true
    log "deliver mission awaited (poll loop exited)"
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
log "done in $((END_S - START_S))s"
