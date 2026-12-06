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
REPO="$(cd "$ROOT/../../.." && pwd)"              # worktree root
BRIEF="$ROOT/briefs/${TASK}-game.md"
OUT="$ROOT/results/${ARM}-${RUN}"
SANDBOX="/tmp/paradigm-bench/${ARM}-${RUN}"
MODEL_BASE="${PARADIGM_MODEL_BASE:-http://127.0.0.1:8080/v1}"
MODEL_ID="${PARADIGM_MODEL_ID:-Qwen4-35B-A3B}"
TIMEOUT_S="${PARADIGM_TIMEOUT_S:-1800}"

BRIEF_TEXT="$(sed -n '/^---$/,/^---$/p' "$BRIEF" | sed '1d;$d')"
mkdir -p "$OUT" "$SANDBOX"
START_MS=$(date +%s)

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
    cd "$SANDBOX"
    git init -q 2>/dev/null || true
    log "initializing UAP project (the governed-agile arm)"
    uap init -p all > "$OUT/init.log" 2>&1 || uap init > "$OUT/init.log" 2>&1 || true
    log "running uap deliver (model: local-auto via fleet endpoint)"
    UAP_DELIVER_MODEL="${UAP_DELIVER_MODEL:-local-auto}" \
      timeout "$TIMEOUT_S" uap deliver "$BRIEF_TEXT" > "$OUT/agent.log" 2>&1
    RC=$?
    log "deliver exit: $RC"
    copy_artifact
    ;;

  chatdev)
    cd "$SANDBOX"
    log "installing ChatDev (native SOP arm, source layout per its README)"
    git clone -q --depth 1 https://github.com/OpenBMB/ChatDev.git chatdev-src > "$OUT/install.log" 2>&1
    cd chatdev-src || { log "clone failed"; echo '{"blocked":"clone failed"}' > "$OUT/blocked.json"; exit 0; }
    uv venv .venv --python 3.12 >> "$OUT/install.log" 2>&1
    VIRTUAL_ENV="$SANDBOX/chatdev-src/.venv" uv pip install -r requirements.txt >> "$OUT/install.log" 2>&1
    RC_INSTALL=$?
    if [ $RC_INSTALL -ne 0 ]; then
      log "ChatDev install FAILED (exit $RC_INSTALL) — recording blocked"
      tail -3 "$OUT/install.log" >> "$OUT/run.log" 2>/dev/null || true
      echo '{"blocked":"install failed"}' > "$OUT/blocked.json"
      exit 0
    fi
    export OPENAI_API_KEY="${OPENAI_API_KEY:-paradigm-bench}"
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

END_MS=$(date +%s)
echo "{\"arm\":\"$ARM\",\"run\":\"$RUN\",\"wallMs\":$((END_MS - START_MS))}" > "$OUT/meta.json"
log "done in $((END_MS - START_MS))ms"
