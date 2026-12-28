#!/usr/bin/env bash
# Launch the UAP embedding server (nomic-embed-text-v2-moe on llama.cpp).
#
# Resolves the binary and GGUF at runtime — env file (systemd EnvironmentFile)
# -> exported env -> discovery — so the unit survives llama.cpp upgrades,
# model moves, and fresh machines. Exits non-zero with a named cause when
# unresolvable; systemd's Restart=on-failure + RestartSec keeps the retry
# bounded (an unmounted model volume must not hot-loop).
set -euo pipefail

ENV_FILE="${UAP_EMBED_ENV_FILE:-${HOME}/.config/uap/embed-server.env}"
if [[ -r "${ENV_FILE}" ]]; then
  # shellcheck disable=SC1090
  . "${ENV_FILE}"
fi

UAP_EMBED_PORT="${UAP_EMBED_PORT:-8081}"
UAP_EMBED_THREADS="${UAP_EMBED_THREADS:-8}"
UAP_EMBED_CTX="${UAP_EMBED_CTX:-1024}"
UAP_EMBED_BATCH="${UAP_EMBED_BATCH:-2048}"
UAP_EMBED_UBATCH="${UAP_EMBED_UBATCH:-512}"
# CPU-only by default: the fleet's VRAM belongs to the LLM arms.
UAP_EMBED_NGL="${UAP_EMBED_NGL:-0}"

if [[ -z "${UAP_EMBED_BIN:-}" || ! -x "${UAP_EMBED_BIN:-}" ]]; then
  best=""
  best_mtime=0
  for cand in "${HOME}"/.local/share/llama-embed-server/*/llama-server; do
    [[ -x "${cand}" ]] || continue
    mtime=$(stat -c %Y "${cand}" 2>/dev/null || echo 0)
    if (( mtime > best_mtime )); then best="${cand}"; best_mtime=${mtime}; fi
  done
  if [[ -n "${best}" ]]; then
    UAP_EMBED_BIN="${best}"
  elif command -v llama-server >/dev/null 2>&1; then
    UAP_EMBED_BIN="$(command -v llama-server)"
  else
    echo "ERROR: no llama-server binary. Set UAP_EMBED_BIN in ${ENV_FILE}." >&2
    exit 1
  fi
fi

if [[ -z "${UAP_EMBED_MODEL:-}" || ! -f "${UAP_EMBED_MODEL:-}" ]]; then
  model=""
  for dir in "${HOME}/models/embeddings" /run/media/*/*/models/embeddings; do
    [[ -d "${dir}" ]] || continue
    for gguf in "${dir}"/*nomic-embed*.gguf; do
      [[ -f "${gguf}" ]] && { model="${gguf}"; break; }
    done
    [[ -z "${model}" ]] || break
  done
  if [[ -z "${model}" ]]; then
    for dir in "${HOME}/models/embeddings" /run/media/*/*/models/embeddings; do
      [[ -d "${dir}" ]] || continue
      for gguf in "${dir}"/*.gguf; do
        [[ -f "${gguf}" ]] && { model="${gguf}"; break; }
      done
      [[ -z "${model}" ]] || break
    done
  fi
  if [[ -z "${model}" ]]; then
    echo "ERROR: no embedding GGUF found. Set UAP_EMBED_MODEL in ${ENV_FILE}." >&2
    exit 1
  fi
  UAP_EMBED_MODEL="${model}"
fi

exec "${UAP_EMBED_BIN}" \
  --model "${UAP_EMBED_MODEL}" \
  --alias nomic-embed-text-v2-moe \
  --embeddings --pooling mean \
  --ctx-size "${UAP_EMBED_CTX}" \
  --batch-size "${UAP_EMBED_BATCH}" \
  --ubatch-size "${UAP_EMBED_UBATCH}" \
  --threads "${UAP_EMBED_THREADS}" \
  --host 127.0.0.1 --port "${UAP_EMBED_PORT}" \
  -ngl "${UAP_EMBED_NGL}"
