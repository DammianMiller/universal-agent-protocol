#!/usr/bin/env bash
# Prove sync-local-agent-configs.sh against SYNTHETIC configs.
#
# Builds a throwaway $HOME, runs the real installer into it, and asserts the
# result. Touches nothing outside the sandbox and depends on nothing about the
# operator's own machine — an earlier version seeded from the real $HOME and
# hardcoded that operator's codex default, so it reported failures on any other
# box and its token assertions passed only by luck.
set -uo pipefail

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# The alias the installer must write, read from the profile the same way the
# installer reads it — reality-derived, never transcribed here.
ALIAS=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["model"])' \
  "$HERE/../config/model-profiles/qwen38.json") \
  || { echo "sandbox: cannot read the profile alias"; exit 1; }
[ -n "$ALIAS" ] || { echo "sandbox: profile alias is empty"; exit 1; }
# Expected rail count likewise: the profile's parallel_rails is the reality the
# proxy env must converge on (2 in the llama.cpp era, 1 in the strata era).
RAILS=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["server_optimization"]["parallel_rails"])' \
  "$HERE/../config/model-profiles/qwen38.json") \
  || { echo "sandbox: cannot read the profile rail count"; exit 1; }
[ -n "$RAILS" ] || { echo "sandbox: profile rail count is empty"; exit 1; }
# Session cap and pool likewise — transcribed numbers here are what left this
# suite red on master through the whole 1-rail era.
CTX=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["context_window"])' \
  "$HERE/../config/model-profiles/qwen38.json") \
  || { echo "sandbox: cannot read the profile session cap"; exit 1; }
POOL=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["server_optimization"]["kv_capacity"])' \
  "$HERE/../config/model-profiles/qwen38.json") \
  || { echo "sandbox: cannot read the profile pool"; exit 1; }
[ -n "$CTX" ] && [ -n "$POOL" ] || { echo "sandbox: profile cap/pool empty"; exit 1; }

# The sandbox root MUST exist before anything derived from it (the lock path)
# is exported — an earlier ordering exported $SANDBOX-based paths while
# $SANDBOX was still empty, so every such assertion passed vacuously against
# "/" paths.
SANDBOX=$(TMPDIR=/tmp mktemp -d)
if [ -n "${KEEP_SANDBOX:-}" ]; then
  trap 'echo "KEEP_SANDBOX: sandbox kept at $SANDBOX"' EXIT INT TERM
else
  trap 'rm -rf "$SANDBOX"' EXIT INT TERM
fi

# The shared Droid sync contract the installer sources. Sourcing it here (in
# the sandbox's own shell, side-effect free) proves the contract file is
# valid bash AND that the installer and these assertions read the same names.
CONTRACT="$HERE/lib/droid-sync-contracts.sh"
[ -r "$CONTRACT" ] || { echo "sandbox: missing shared contract $CONTRACT"; exit 1; }
# Pre-setting a contract variable must win over the lib's default — that is
# how the sandbox (and any hook) redirects the lock away from the operator's
# box. Set AFTER $SANDBOX exists (see the ordering note above).
export DROID_SYNC_LOCK="$SANDBOX/droid-sync.lock"
# A SYNTHETIC machine registry overlay, so the adapter-listing assertions below
# are hermetic. Left unset, the sync reads the OPERATOR's ~/.uap/model-registry.json
# even with a fake HOME (the path is $HOME-derived but the file is real), and
# which adapter lines appear would depend on this box's arms. The overlay adds a
# second family (basalt-qwen4, absent from the repo registry) plus one suffixed
# LoRA id on each of two families, so both the reserved-arm rule and the adapter
# rule have something to act on.
export UAP_MODEL_REGISTRY_LOCAL="$SANDBOX/uap-model-registry.json"
cat > "$UAP_MODEL_REGISTRY_LOCAL" <<'ADVOVERLAY'
{ "models": {
    "basalt-fn": { "advertises": [
        "qwen3.8-flash-next-bf16-engram-basalt",
        "Qwen3.8-Flash-Next NVIDIA-NVFP4",
        "qwen3.8-flash-next-bf16-engram-basalt-multilingual" ] },
    "basalt-qwen4": { "advertises": [
        "Qwen4-35B-A3B", "Qwen4-35B-A3B-langleak-fix" ] } } }
ADVOVERLAY
# shellcheck source=lib/droid-sync-contracts.sh
. "$CONTRACT" || { echo "sandbox: contract $CONTRACT is not sourceable"; exit 1; }
BASE_MODEL="$DROID_ANTHROPIC_BASE_MODEL"
CHAT_BASE_MODEL="$DROID_CHAT_BASE_MODEL"
PIN27="$DROID_LOCAL_27B_PIN"
NAME27="$DROID_LOCAL_27B_DISPLAY"
PING="$DROID_LOCAL_GEMMA_PIN"
NAMEG="$DROID_LOCAL_GEMMA_DISPLAY"
GEMMA_BASE="$DROID_GEMMA_BASE_MODEL"
PINI="$DROID_LOCAL_INKLING2_PIN"
NAMEI="$DROID_LOCAL_INKLING2_DISPLAY"
INK_BASE="$DROID_INKLING2_BASE_MODEL"
# The gemma listing's geometry, read from the installer itself so these
# assertions never transcribe them (the same one-contract rule as the rest
# of the suite).
GCTX=$(grep -oP '^GEMMA_CTX=\K[0-9]+' "$HERE/sync-local-agent-configs.sh")
GOUT=$(grep -oP '^GEMMA_OUT=\K[0-9]+' "$HERE/sync-local-agent-configs.sh")
[ -n "$GCTX" ] && [ -n "$GOUT" ] || { echo "sandbox: cannot read GEMMA_CTX/GEMMA_OUT from the installer"; exit 1; }
# The inkling2 listing's geometry lives in ITS profile (the installer reads
# the same file at runtime) and the proxy tool-turn cap (the installer's
# MAX_OUTPUT, which the listing's output cap pins to) — never transcribed.
ICTX=$(python3 -c "import json,sys; print(json.load(open(sys.argv[1]))['context_window'])" "$HERE/../config/model-profiles/inkling2.json" 2>/dev/null)
IOUT=$(grep -oP '^MAX_OUTPUT=\K[0-9]+' "$HERE/sync-local-agent-configs.sh")
[ -n "$ICTX" ] && [ -n "$IOUT" ] || { echo "sandbox: cannot read the inkling2 geometry (profile ctx / installer MAX_OUTPUT)"; exit 1; }
# The adapter listing's session cap is the RESOLVED profile's context_window:
# the first _model-defaults contains-rule matching the adapter id names the
# profile, and that profile's window is what the proxy applies to a headerless
# request naming the id — the same resolution the sync derives the listing's
# limit from. Derived here the same way, never transcribed.
ADVCAP=$(python3 - "$HERE/../config/model-profiles" <<'PY'
import json, sys
d = sys.argv[1]
adv = "qwen3.8-flash-next-bf16-engram-basalt-multilingual"
md = json.load(open(d + "/_model-defaults.json"))
prof = next(m["profile"] for m in md["matches"]
            if m.get("contains") and m["contains"].lower() in adv.lower())
print(json.load(open(d + "/" + prof + ".json"))["context_window"])
PY
)
[ -n "$ADVCAP" ] || { echo "sandbox: cannot resolve the adapter profile cap"; exit 1; }
export ADVCAP
# The synthetic adapter id the fleet-sheet assertions look for — read from the
# overlay above rather than transcribed (one-contract rule).
ADVID=$(python3 -c "import json,sys; d=json.load(open(sys.argv[1])); ids=[a for f in d['models'].values() for a in f['advertises'] if a.endswith('-multilingual')]; print(ids[0])" "$UAP_MODEL_REGISTRY_LOCAL")
[ -n "$ADVID" ] || { echo "sandbox: cannot derive the synthetic adapter id"; exit 1; }
export ADVID
# Sourcing is side-effect free — snapshot it HERE, before the installer
# run below legitimately creates the (sandbox-redirected) lock file.
CONTRACT_CLEAN=$([ ! -e "$DROID_SYNC_LOCK" ] && echo clean || echo dirty)

# The repo-level project settings file the installer must also converge — a
# sandbox fixture, so the run never touches this checkout's real (gitignored)
# .factory/settings.json. Its env override rides the same contract rule.
PSET="$SANDBOX/project-factory-settings.json"
export PROJECT_FACTORY_SET="$PSET"

FAKE_TOKEN="sk-sandbox-TOKEN-do-not-ship"
CLOUD_KEY="sk-ant-SANDBOX-CLOUD-KEY"

mkdir -p "$SANDBOX/.config/opencode" "$SANDBOX/.config/uap" \
         "$SANDBOX/.factory" "$SANDBOX/.codex" "$SANDBOX/.local/bin"

# --- synthetic fixtures, shaped like the real thing -----------------------
# A CLOUD provider is deliberately placed FIRST, and a cloud-pinned agent is
# included: the installer must capture neither.
cat > "$SANDBOX/.config/opencode/opencode.json" <<EOF
{
  "\$schema": "https://opencode.ai/config.json",
  "theme": "keep-me",
  "provider": {
    "anthropic": { "options": { "apiKey": "$CLOUD_KEY" } },
    "qwen-proxy": { "options": { "apiKey": "$FAKE_TOKEN" } }
  },
  "agent": {
    "build":    { "model": "qwen-proxy/Qwen3.8-27B", "temperature": 0.1 },
    "reviewer": { "model": "anthropic/claude-opus-4-5", "temperature": 0.2 }
  },
  "small_model": "llama.cpp/qwen35-a3b-iq4xs"
}
EOF

cat > "$SANDBOX/.config/uap/anthropic-proxy.env" <<'EOF'
PROXY_PORT=4000
PROXY_CONCURRENCY_LIMIT=1
UAP_MODEL_SLOTS=1
PROXY_SESSION_ADMISSION_LIMIT=2
PROXY_CONTEXT_WINDOW=229376
PROXY_LOG_LEVEL=INFO
EOF

# The legacy config.json (snake_case). Carries one entry per retired era PLUS
# the current abliterated arm and the 27B-EXL3-era pin, so the migration tuple
# is exercised end to end (the EXL3 pin is the exact drift the operator's own
# config.json carried: a retired arm's id never added to retired_local_aliases,
# so it survived every sync run and re-seeded a dead picker line).
cat > "$SANDBOX/.factory/config.json" <<EOF
{ "custom_models": [
  { "model_display_name": "Qwen3.5", "model": "qwen35-a3b-iq4xs",
    "base_url": "http://localhost:8080/v1", "api_key": "**********", "provider": "openai" },
  { "model_display_name": "Qwen3.8-27B GSQ-RCO (local)", "model": "qwen38-gsq-rco-27b",
    "base_url": "http://127.0.0.1:4000/v1", "api_key": "stale", "provider": "openai" },
  { "model_display_name": "Qwen3.8 IQ2_XS (local)", "model": "abliterated-iq2_xs",
    "base_url": "http://127.0.0.1:4000/v1", "api_key": "stale", "provider": "openai" },
  { "model_display_name": "Qwen3.8-27B EXL3 (UAP local)", "model": "Qwen3.8-27B-EXL3-3.5bpw",
    "base_url": "http://127.0.0.1:4000/v1", "api_key": "stale", "provider": "openai" },
  { "model_display_name": "CC Opus", "model": "claude-opus-4-6",
    "base_url": "http://192.168.1.165:8317", "api_key": "local", "provider": "anthropic" },
  { "model_display_name": "Qwen4 direct", "model": "Qwen4-35B-A3B",
    "base_url": "http://127.0.0.1:8080/v1", "api_key": "own-key", "provider": "openai",
    "max_context_limit": 245760, "max_output_tokens": 65536 },
  { "model_display_name": "Qwen4 langleak fix (direct)", "model": "Qwen4-35B-A3B-langleak-fix",
    "base_url": "http://127.0.0.1:8080/v1", "api_key": "own-key", "provider": "openai",
    "max_context_limit": 262144, "max_output_tokens": 32768,
    "id": "custom:Qwen4-35B-A3B-langleak-fix-UAP-local-adapter-9", "index": 9 }
] }
EOF
# settings.json uses the camelCase spelling and covers all three routes: the
# anthropic Messages shape (baseUrl at the proxy ROOT, no /v1 — exactly the
# real entry that shipped without baseModelId), :4000/v1 chat entries from
# two retired eras plus the 27B-EXL3-era pin (the drift the operator's own
# settings carried) and a LIVE fleet arm pin (edge0_145b — a registry
# advertises id on this box's port, so it converges like a retired pin; the
# arms left retired_local_aliases when they went live again, which is the
# exact drift that left master's sandbox red), a model-less trio: one aimed
# at the retired 8317 host (the shape that used to raise TypeError mid-run
# and must now take ONLY the split-brain host fixup), one LOCAL on :8080
# (must converge onto the direct route), one on ANOTHER LAN host (must
# survive untouched — ports alone don't identify this box), a compat-id
# cloud entry (gpt-5.1-codex — also a FLEET wire id by name, so the
# fleet-id rule must NOT claim it at a cloud base) — and, for the
# dedupe/favorites/default contract, a duplicate CLOUD pair (two copy eras,
# the earlier key rotated), TWO dead modelFavorites pins from retired qwen
# eras, and a sessionDefaultSettings pin on the FIRST chat member (dedupe
# must keep THAT member, not the newest, or the session default dangles) —
# plus a 27B-family MARKER entry (the deliberate second local listing: a
# stale token and no baseModelId, so the sync must MAINTAIN it without
# converging it away) beside the NON-marker Qwen3.8-27B pin above (the
# pre-listing drift, which converges onto the alias via the FLEET rule now
# that the plain id left retired_local_aliases — the regression guard for
# both halves of that registry change).
cat > "$SANDBOX/.factory/settings.json" <<EOF
{ "customModels": [
  { "displayName": "Qwen3.5 Proxy", "model": "qwen35-a3b-iq4xs", "id": "custom:q-27",
    "baseUrl": "http://localhost:4000", "apiKey": "not-needed", "provider": "anthropic",
    "noImageSupport": true },
  { "displayName": "Qwen3.8-27B GSQ-RCO (local)", "model": "qwen38-gsq-rco-27b",
    "baseUrl": "http://127.0.0.1:4000/v1", "apiKey": "stale",
    "id": "custom:Qwen3.8-27B-GSQ-(UAP-local)-0", "index": 25 },
  { "displayName": "Qwen3.8 IQ2_XS (local)", "model": "abliterated-iq2_xs",
    "baseUrl": "http://127.0.0.1:4000/v1", "apiKey": "stale" },
  { "displayName": "Qwen3.8-27B EXL3 (UAP local)", "model": "Qwen3.8-27B",
    "baseUrl": "http://127.0.0.1:4000/v1", "apiKey": "stale",
    "id": "custom:Qwen3.8-27B-EXL3-(UAP-local)-0", "index": 26 },
  { "displayName": "Edge0 145B (UAP local)", "model": "edge0_145b",
    "baseUrl": "http://127.0.0.1:4000/v1", "apiKey": "stale",
    "id": "custom:Edge0-145B-UAP-local-0", "index": 30 },
  { "displayName": "Qwen3.8 27B (UAP local)", "model": "Qwen3.8-27B",
    "baseUrl": "http://127.0.0.1:4000/v1", "apiKey": "stale",
    "id": "custom:Qwen3.8-27B-UAP-local-31", "index": 31,
    "provider": "generic-chat-completion-api" },
  { "displayName": "Inkling 2 Mini Basalt NVFP4-q8 (UAP-local)", "model": "Inkling 2 Mini",
    "baseUrl": "http://127.0.0.1:4000", "provider": "anthropic",
    "apiKeyHelper": "/sandbox/fleet-arm-ensure-basalt-inkling2.sh", "apiKeyHelperTtlMs": 300000,
    "baseModelId": "claude-opus-5-5", "maxOutputTokens": 84000, "maxContextLimit": 1048576,
    "id": "custom:Inkling-helper-0" },
  { "displayName": "Inkling 2 Mini Basalt NVFP4-q8 (UAP-local)", "model": "Inkling 2 Mini",
    "baseUrl": "http://127.0.0.1:4000", "provider": "anthropic",
    "apiKeyHelper": "/sandbox/fleet-arm-ensure-basalt-inkling2-alt.sh", "apiKeyHelperTtlMs": 300000,
    "baseModelId": "claude-opus-5-5", "maxOutputTokens": 84000, "maxContextLimit": 1048576,
    "id": "custom:Inkling-helper-1" },
  { "displayName": "Qwen4 (UAP local)", "model": "Qwen4-35B-A3B",
    "baseUrl": "http://127.0.0.1:4000/v1", "apiKey": "stale",
    "id": "custom:Qwen4-35B-A3B-UAP-local-32", "index": 32,
    "provider": "generic-chat-completion-api",
    "maxContextLimit": 262144, "maxOutputTokens": 32768 },
  { "displayName": "Qwen4 langleak fix (UAP local)", "model": "Qwen4-35B-A3B-langleak-fix",
    "baseUrl": "http://127.0.0.1:4000/v1", "apiKey": "stale",
    "id": "custom:Qwen4-35B-A3B-langleak-fix-UAP-local-adapter-33", "index": 33,
    "provider": "generic-chat-completion-api",
    "maxContextLimit": 262144, "maxOutputTokens": 32768 },
  { "displayName": "Qwen4 Strata upstream direct", "model": "Qwen4-35B-A3B",
    "baseUrl": "http://127.0.0.1:8080/v1", "apiKey": "not-needed",
    "apiKeyHelper": "/sandbox/fleet-arm-ensure-strata-qwen4-direct.sh", "apiKeyHelperTtlMs": 300000,
    "provider": "generic-chat-completion-api",
    "maxContextLimit": 245760, "maxOutputTokens": 65536,
    "id": "custom:Qwen4-direct-helper-34", "index": 34 },
  { "displayName": "GPT-5.1 Codex (router)", "model": "gpt-5.1-codex",
    "baseUrl": "http://localhost:8317/v1", "apiKey": "router-key",
    "id": "custom:GPT-5.1-Codex-0" },
  { "displayName": "Odd entry", "baseUrl": "http://192.168.1.165:8317" },
  { "displayName": "LAN bare 8080", "baseUrl": "http://192.168.1.5:8080/v1", "apiKey": "lan" },
  { "displayName": "Local bare 8080", "baseUrl": "http://127.0.0.1:8080/v1", "apiKey": "bare" },
  { "displayName": "GPT-5.4", "model": "gpt-5.4", "baseUrl": "http://localhost:8317/v1",
    "apiKey": "router-old", "id": "custom:GPT-5.4-28", "index": 28 },
  { "displayName": "GPT-5.4", "model": "gpt-5.4", "baseUrl": "http://localhost:8317/v1",
    "apiKey": "router-new", "id": "custom:GPT-5.4-0", "index": 28 }
],
  "sessionDefaultSettings": { "model": "custom:Qwen3.8-27B-GSQ-(UAP-local)-0" },
  "modelFavorites": ["claude-opus-5", "custom:Qwen3.5-Proxy-27",
                      "custom:Qwen3.8-IQ3_S-(UAP-local)-0", "custom:GPT-5.4-0"] }
EOF
# A project-level settings file with NO local entry at all: after the run it
# must GAIN the canonical proxy entry (add-if-missing) — this is the box-state
# where the user never configured a local model and the hook first lands.
cat > "$PSET" <<'EOF'
{ "customModels": [
  { "displayName": "GPT-5.1 (router)", "model": "gpt-5.1",
    "baseUrl": "http://localhost:8317/v1", "apiKey": "router-key", "id": "custom:GPT-5.1-0" }
] }
EOF

cat > "$SANDBOX/.codex/config.toml" <<'EOF'
model = "some-cloud-model"
[tui]
status_line = ["model-name"]

# --- UAP local stack (added 2026-09-20 by sync-local-agent-configs.sh) ------
# Exactly the block an older run of the installer wrote (chat wire, proxy
# route, retired id). The current run must REPLACE it wholesale — codex 0.120
# refuses to load a config carrying wire_api = "chat" at all.
[model_providers.uap-local]
name = "UAP anthropic-proxy (local Qwen3.8-27B GSQ-RCO)"
base_url = "http://127.0.0.1:4000/v1"
wire_api = "chat"

[model_providers.uap-local.http_headers]
x-uap-model-profile = "qwen38"

[profiles.qwen38]
model = "qwen38-gsq-rco-27b"
model_provider = "uap-local"
EOF

echo "sandbox: $SANDBOX"
echo "=========================== RUN ==========================="
# SKIP_SERVICE_OPS: systemctl --user is per-USER, not per-$HOME, so a fake HOME
# does NOT isolate it — without this the test restarts the operator's proxy.
# DIRECT_URL/PROXY_URL defaults are the installer's own; nothing in a full-mode
# run probes the network before section 6, which SKIP_SERVICE_OPS removes.
# DROID_LIST_FAMILIES: the 2026-12-23 contract gate defaults OFF (the
# operator's fleet prune retired the family pickers) — this run opts back in
# so the legacy family-listing assertions below keep their coverage.
SKIP_SERVICE_OPS=1 HOME="$SANDBOX" DROID_LIST_FAMILIES=27b,gemma,inkling2 \
  bash "$HERE/sync-local-agent-configs.sh" 2>&1 | sed 's/^/  | /'
RUN_RC=${PIPESTATUS[0]}

echo
echo "========================= ASSERTIONS ======================="
fail=0
ok()  { printf '  \033[32mPASS\033[0m %s\n' "$1"; }
bad() { printf '  \033[31mFAIL\033[0m %s\n' "$1"; fail=1; }

[ "$RUN_RC" = "0" ] && ok "installer exited 0" || bad "installer exited $RUN_RC"

# 0. shared Droid sync contract — names + installer structure
bash -n "$CONTRACT" && ok "contract: valid bash" || bad "contract: bash -n failed"
for V in MODELS_ONLY REPO_ROOT PROJECT_FACTORY_SET DROID_ANTHROPIC_BASE_MODEL DROID_CHAT_BASE_MODEL DROID_LOCAL_27B_PIN DROID_LOCAL_27B_DISPLAY DROID_LOCAL_GEMMA_PIN DROID_LOCAL_GEMMA_DISPLAY DROID_LOCAL_INKLING2_PIN DROID_LOCAL_INKLING2_DISPLAY DROID_SYNC_LOCK; do
  [ -n "${!V:-}" ] && ok "contract: $V defined" || bad "contract: $V undefined"
done
# DROID_LIST_FAMILIES must be DEFINED but default EMPTY (families off since
# the 2026-12-23 fleet prune) — definedness without content.
[ "${DROID_LIST_FAMILIES+x}" = x ] && [ -z "$DROID_LIST_FAMILIES" ] \
  && ok "contract: DROID_LIST_FAMILIES defined, default off" \
  || bad "contract: DROID_LIST_FAMILIES missing or defaults on ('$DROID_LIST_FAMILIES')"
# The gemma AND inkling2 base models are DELIBERATELY empty by default (the
# Factory catalog carries neither a Gemma nor an Inkling built-in), so the
# non-empty rule above cannot apply to them — assert they are defined (set),
# and when they ARE set, the registry block below keeps them from ever being
# a local wire id.
[ "${DROID_GEMMA_BASE_MODEL+x}" = x ] \
  && ok "contract: DROID_GEMMA_BASE_MODEL defined (empty by design)" \
  || bad "contract: DROID_GEMMA_BASE_MODEL undefined"
[ "${DROID_INKLING2_BASE_MODEL+x}" = x ] \
  && ok "contract: DROID_INKLING2_BASE_MODEL defined (empty by design)" \
  || bad "contract: DROID_INKLING2_BASE_MODEL undefined"
# Sourcing must be side-effect free: no lock file, no repo config writes.
[ "$CONTRACT_CLEAN" = "clean" ] && ok "contract: sourcing creates no lock file" || bad "contract: sourcing wrote $DROID_SYNC_LOCK"
# REPO_ROOT must resolve to the checkout the script lives in, not $PWD.
[ "$REPO_ROOT" = "$(cd "$HERE/.." && pwd)" ] \
  && ok "contract: REPO_ROOT -> $REPO_ROOT" || bad "contract: REPO_ROOT is '$REPO_ROOT', expected $(cd "$HERE/.." && pwd)"
[ "$PROJECT_FACTORY_SET" = "$PSET" ] \
  && ok "contract: caller preset wins (PROJECT_FACTORY_SET)" || bad "contract: preset lost: '$PROJECT_FACTORY_SET'"
# baseModelId must name a Factory BUILT-IN, never a local qwen id — a qwen id
# there reproduces the 'does not map to a built-in model' warning it exists to
# fix.
case "$BASE_MODEL" in
  qwen*|Qwen*) bad "contract: DROID_ANTHROPIC_BASE_MODEL is a local id ($BASE_MODEL)" ;;
  *)          ok  "contract: DROID_ANTHROPIC_BASE_MODEL is a built-in ($BASE_MODEL)" ;;
esac
# The chat base IS a Qwen-family BUILT-IN (qwen3.8-max — the Factory catalog
# gained Qwen3.8 built-ins after the prefix guard above was written), so a
# prefix ban would false-positive it. The exact local-id check: not the
# served alias, not a retired arm, not any wire id the fleet ADVERTISES.
[ "$CHAT_BASE_MODEL" != "$ALIAS" ] \
  && ok "contract: DROID_CHAT_BASE_MODEL is not the served alias ($CHAT_BASE_MODEL)" \
  || bad "contract: DROID_CHAT_BASE_MODEL is the served alias — a LOCAL id"
python3 - "$REPO_ROOT/config/model-registry.json" "$CHAT_BASE_MODEL" <<'PY' \
  && ok "contract: DROID_CHAT_BASE_MODEL is not a local wire id (retired/fleet)" \
  || bad "contract: DROID_CHAT_BASE_MODEL is a local wire id (retired or fleet-advertised)"
import json, sys
reg = json.load(open(sys.argv[1])); v = sys.argv[2]
assert v not in (reg.get("retired_local_aliases") or []), f"retired id: {v}"
advertised = {a for fam in (reg.get("models") or {}).values()
              for a in (fam.get("advertises") or [])}
assert v not in advertised, f"fleet-advertised id: {v}"
PY
# The 27B listing pin must be an id the registry's qwen3.8-27b family
# advertises — the listing is derived from the registry, and the pin left
# retired_local_aliases when the family became a first-class listing (the
# FLEET rule, not the retired list, now converges stale plain-id pins).
python3 - "$REPO_ROOT/config/model-registry.json" "$PIN27" <<'PY' \
  && ok "contract: DROID_LOCAL_27B_PIN is advertised by the qwen3.8-27b family" \
  || bad "contract: DROID_LOCAL_27B_PIN is not a qwen3.8-27b advertises id"
import json, sys
reg = json.load(open(sys.argv[1])); pin = sys.argv[2]
fam = (reg.get("models") or {}).get("qwen3.8-27b") or {}
adv = [a for a in (fam.get("advertises") or []) if isinstance(a, str)]
assert pin in adv, f"pin {pin} not in the 27B family's advertises: {adv}"
assert pin not in (reg.get("retired_local_aliases") or []), \
    f"pin {pin} is still retired — a listed family id must not be drift"
PY
# The gemma listing pin must be an id the registry's gemma-4-31b family
# advertises (same fail-closed rule as the 27B pin), and the gemma base
# model must never be a local wire id when set — the empty default encodes
# "the Factory catalog has no Gemma built-in".
python3 - "$REPO_ROOT/config/model-registry.json" "$PING" "$GEMMA_BASE" <<'PY' \
  && ok "contract: DROID_LOCAL_GEMMA_PIN is advertised by the gemma-4-31b family" \
  || bad "contract: DROID_LOCAL_GEMMA_PIN is not a gemma-4-31b advertises id"
import json, sys
reg = json.load(open(sys.argv[1])); pin = sys.argv[2]; gbase = sys.argv[3]
fam = (reg.get("models") or {}).get("gemma-4-31b") or {}
adv = [a for a in (fam.get("advertises") or []) if isinstance(a, str)]
assert pin in adv, f"pin {pin} not in the gemma family's advertises: {adv}"
assert pin not in (reg.get("retired_local_aliases") or []), \
    f"pin {pin} is still retired — a listed family id must not be drift"
if gbase:
    advertised = {a for f in (reg.get("models") or {}).values()
                  for a in (f.get("advertises") or [])}
    assert gbase not in advertised and gbase not in (reg.get("retired_local_aliases") or []), \
        f"gemma base model is a local wire id: {gbase}"
PY
# The inkling2 listing pin must be an id the registry's inkling2 family
# advertises (same fail-closed rule as the 27B/gemma pins), the inkling2
# base model must never be a local wire id when set, and the pin must agree
# with the inkling2 model profile's model field — the profile rewrite puts
# the profile model on the wire, so a disagreement would route the family
# listing to the wrong arm.
python3 - "$REPO_ROOT/config/model-registry.json" "$PINI" "$INK_BASE" "$REPO_ROOT/config/model-profiles/inkling2.json" <<'PY' \
  && ok "contract: DROID_LOCAL_INKLING2_PIN is advertised by the inkling2 family (and agrees with the profile)" \
  || bad "contract: DROID_LOCAL_INKLING2_PIN is not an inkling2 advertises id (or disagrees with the profile)"
import json, sys
reg = json.load(open(sys.argv[1])); pin = sys.argv[2]; ibase = sys.argv[3]
prof = json.load(open(sys.argv[4]))
fam = (reg.get("models") or {}).get("inkling2") or {}
adv = [a for a in (fam.get("advertises") or []) if isinstance(a, str)]
assert pin in adv, f"pin {pin} not in the inkling2 family's advertises: {adv}"
assert pin not in (reg.get("retired_local_aliases") or []), \
    f"pin {pin} is still retired — a listed family id must not be drift"
assert prof.get("model") == pin, \
    f"profile model {prof.get('model')!r} != pin {pin!r} — the profile rewrite would misroute"
if ibase:
    advertised = {a for f in (reg.get("models") or {}).values()
                  for a in (f.get("advertises") or [])}
    assert ibase not in advertised and ibase not in (reg.get("retired_local_aliases") or []), \
        f"inkling2 base model is a local wire id: {ibase}"
PY
# The bodies live in the installer (the contract stays stub-free — no dead
# code), so assert them textually against it.
INSTALLER="$HERE/sync-local-agent-configs.sh"
grep -q '^sync_droid_models()'  "$INSTALLER" && ok "installer: defines sync_droid_models()"  || bad "installer: sync_droid_models() missing"
grep -q '^droid_sync_lock()'   "$INSTALLER" && ok "installer: defines droid_sync_lock()"       || bad "installer: droid_sync_lock() missing"
grep -q 'flock -n'             "$INSTALLER" && ok "installer: locks before writing"            || bad "installer: no flock"
grep -q 'os.replace'           "$INSTALLER" && ok "installer: atomic config writes"             || bad "installer: writes are not atomic"

# 1. proxy env
env_f="$SANDBOX/.config/uap/anthropic-proxy.env"
grep -q "^PROXY_CONCURRENCY_LIMIT=$RAILS$"      "$env_f" && ok "proxy: concurrency -> $RAILS"      || bad "proxy: concurrency not $RAILS"
grep -q "^UAP_MODEL_SLOTS=$RAILS$"              "$env_f" && ok "proxy: model slots -> $RAILS"      || bad "proxy: slots not $RAILS"
grep -q "^PROXY_SESSION_ADMISSION_LIMIT=4$" "$env_f" && ok "proxy: admission -> 4 (operator default 2026-11-18)" || bad "proxy: admission limit not 4"
grep -q "^PROXY_CONTEXT_WINDOW=$CTX$"    "$env_f" && ok "proxy: fallback window $CTX (profile cap)" || bad "proxy: fallback window wrong"
grep -q '^PROXY_LOG_LEVEL=INFO$'           "$env_f" && ok "proxy: unrelated keys preserved" || bad "proxy: clobbered other keys"
[ "$(grep -c '^PROXY_CONCURRENCY_LIMIT=' "$env_f")" = "1" ] && ok "proxy: no duplicate keys" || bad "proxy: duplicated key"

# 2. opencode — including what must NOT change
python3 - "$SANDBOX/.config/opencode/opencode.json" "$FAKE_TOKEN" "$CLOUD_KEY" "$ALIAS" "$CTX" "$POOL" "$ICTX" "$IOUT" <<'PY' && ok "opencode: shape, scoping and preservation" || bad "opencode: assertions failed"
import json,sys
d=json.load(open(sys.argv[1])); tok, cloud, alias, ctx, pool = sys.argv[2:7]
ctx, pool = int(ctx), int(pool)
ctx_i, out_i = int(sys.argv[7]), int(sys.argv[8])
p=d["provider"]["qwen-proxy"]
# BOTH local families are listed: the Flash-Next default and the 27B family
# (keyed by the registry family id, not the old default string — that
# collision is what lets legacy pins repoint to the default exactly once).
# The LoRA is NOT here: qwen-proxy sends the qwen38 profile header and the
# profile's model field is what the proxy puts ON THE WIRE, so an adapter
# under qwen-proxy would be silently rerouted to the base id.
assert set(p["models"]) == {"Qwen3.8-Flash-Next", "qwen3.8-27b"}, set(p["models"])
fl = p["models"]["Qwen3.8-Flash-Next"]; m27 = p["models"]["qwen3.8-27b"]
assert p["options"]["baseURL"]=="http://127.0.0.1:4000/v1"
assert p["options"]["headers"]["x-uap-model-profile"]=="qwen38"
for m in (fl, m27):
    assert m["limit"]=={"context":ctx,"output":32768}, m["limit"]
    assert m["reasoning"] is True and m["tool_call"] is True and m["attachment"] is True
assert fl["name"]=="Qwen3.8 Flash-Next (UAP guardrail proxy)", fl.get("name")
assert m27["name"]=="Qwen3.8 27B (UAP guardrail proxy)", m27.get("name")
# The LoRA gets its OWN provider with NO profile header: the proxy's default
# map resolves each adapter id per request — the same resolution droid
# entries get — and the rule that catches this arm's ids (bf16-engram) names
# a profile that carries no model field on purpose, so the requested id
# survives to the engine. The listing's cap is that resolved profile's
# context_window ($ADVCAP, derived above the same way the sync derives it).
import os as _os
ap = d["provider"]["uap-local-adapters"]
ADV = "qwen3.8-flash-next-bf16-engram-basalt-multilingual"
assert set(ap["models"]) == {ADV}, set(ap["models"])
adv = ap["models"][ADV]
assert adv["name"] == ADV + " (UAP local adapter)", adv.get("name")
assert adv["limit"] == {"context": int(_os.environ["ADVCAP"]), "output": 32768}, adv["limit"]
assert adv["reasoning"] is True and adv["tool_call"] is True and adv["attachment"] is True, adv
assert ap["options"]["baseURL"]=="http://127.0.0.1:4000/v1"
assert ap["options"]["apiKey"]==tok
assert ap["options"]["headers"]=={"x-uap-proxy-token": tok}, ap["options"]["headers"]
# The inkling2 family is its OWN provider with its OWN profile header: the
# profile's model field is what the proxy puts ON THE WIRE, so an inkling2
# listing under qwen-proxy would send the qwen38 profile and silently reroute
# every Inkling request to the qwen alias. Own provider, own profile, same
# proxy, same token.
pi = d["provider"]["inkling2-proxy"]
assert pi["options"]["baseURL"]=="http://127.0.0.1:4000/v1"
assert pi["options"]["headers"]["x-uap-model-profile"]=="inkling2", pi["options"]["headers"]
assert pi["options"]["apiKey"]==tok, "inkling2 provider not on the scoped token"
assert set(pi["models"]) == {"Inkling 2 Mini"}, set(pi["models"])
im = pi["models"]["Inkling 2 Mini"]
assert im["name"]=="Inkling 2 Mini (UAP guardrail proxy)", im.get("name")
assert im["limit"]=={"context":ctx_i,"output":out_i}, im["limit"]
assert im["reasoning"] is True and im["tool_call"] is True and im["attachment"] is True, \
    "inkling2 listing lost reasoning/tool_call/attachment"
# The token must come from qwen-proxy, NOT the cloud provider listed first.
assert p["options"]["apiKey"]==tok, f"expected scoped token, got {p['options']['apiKey']!r}"
assert p["options"]["headers"]["x-uap-proxy-token"]==tok
# The cloud provider keeps its OWN key — the script must not delete the user's
# entry — but that key must never be copied into the local plumbing.
assert d["provider"]["anthropic"]["options"]["apiKey"]==cloud, "clobbered the cloud provider's own key"
assert cloud not in json.dumps(p), "CLOUD KEY copied into the qwen-proxy provider"
assert cloud not in json.dumps(d["provider"]["llama.cpp-direct"]), "CLOUD KEY copied into the direct provider"
assert cloud not in json.dumps(pi), "CLOUD KEY copied into the inkling2 provider"
# cloud-pinned agent must survive; local one must be repointed to the DEFAULT
# (the legacy "qwen-proxy/Qwen3.8-27B" pin predates the two-family menu — it
# meant "the local default", so it follows the default, not the 27B listing)
assert d["agent"]["reviewer"]["model"]=="anthropic/claude-opus-4-5", "clobbered a cloud-pinned agent"
assert d["agent"]["build"]["model"]=="qwen-proxy/Qwen3.8-Flash-Next", d["agent"]["build"]["model"]
# dangling reference to the removed provider must be repaired
assert d["small_model"]=="qwen-proxy/Qwen3.8-Flash-Next", d["small_model"]
assert d.get("model")=="qwen-proxy/Qwen3.8-Flash-Next", d.get("model")
assert d.get("theme")=="keep-me", "unrelated settings lost"
# the direct escape hatch is keyed by the id actually served
assert d["provider"]["llama.cpp-direct"]["models"][alias]["limit"]["context"]==pool, \
    "direct path not keyed by the served alias (or not sized to the pool)"
assert "llama.cpp" not in d["provider"]
PY

# 3. factory — every retired arm migrated, routed by shape, cloud untouched
python3 - "$SANDBOX/.factory/config.json" legacy "$ALIAS" "$FAKE_TOKEN" "$CTX" "$POOL" <<PY && ok "factory/config.json: retired migrated, routes correct" || bad "factory/config.json: assertions failed"
import json, sys
d = json.load(open(sys.argv[1]))
alias, tok, ctx, pool = sys.argv[3], sys.argv[4], int(sys.argv[5]), int(sys.argv[6])
models = d["custom_models"]
# every retired arm converged onto the alias (incl. the 27B-EXL3-era pin)
for r in ("qwen35-a3b-iq4xs", "qwen38-gsq-rco-27b", "abliterated-iq2_xs",
          "Qwen3.8-27B-EXL3-3.5bpw"):
    assert r not in [m.get("model") for m in models], f"retired id survived: {r}"
entries = [m for m in models if m.get("model") == alias]
assert entries, "no entry on the live alias"
# the ex-qwen35 :8080 entry took the DIRECT route (pool-sized, keeps its key)
direct = [m for m in entries if ":8080" in m["base_url"]]
assert len(direct) == 1, f"expected one direct entry, got {len(direct)}"
assert direct[0]["base_url"] == "http://127.0.0.1:8080/v1", direct[0]["base_url"]
assert direct[0]["max_context_limit"] == pool, "direct entry not pool-sized"
assert direct[0]["api_key"] == "**********", "direct entry lost its own api key"
assert direct[0]["model_display_name"] == "Qwen3.8 Flash-Next (direct, no guardrails)"
# the ex-gsq + ex-abliterated + ex-EXL3 :4000/v1 entries converge onto ONE
# picker line: same model+base_url+display name collapses (Droid's copy eras
# are duplicates, not choices)
chat = [m for m in entries if ":4000" in m["base_url"]]
assert len(chat) == 1, f"expected ONE proxy-chat entry after dedupe, got {len(chat)}"
for m in chat:
    assert m["base_url"] == "http://127.0.0.1:4000/v1", m["base_url"]
    assert m["api_key"] == tok, "proxy-chat entry not on the scoped token"
    assert m["max_context_limit"] == ctx, "proxy entry not session-sized"
    assert m["model_display_name"] == "Qwen3.8 Flash-Next (UAP local)"
# A RESERVED arm id (declared by the overlay's basalt-qwen4 family, local-named,
# not a suffixed variant of another declared id) is a deliberate arm choice: the
# fleet rule must NOT converge it onto the alias even though it points at this
# box's :8080. Its caps still track the current geometry, and its suffixed LoRA
# keeps its own id — the pair is the direct-route half of the adapter contract.
q4 = [m for m in models if m.get("model") == "Qwen4-35B-A3B"]
assert len(q4) == 1, f"reserved arm id converged away or duplicated: {len(q4)}"
assert q4[0]["base_url"] == "http://127.0.0.1:8080/v1", q4[0]["base_url"]
# The qwen4 arm's caps are ITS OWN geometry: no qwen4 profile rule exists in
# _model-defaults, so the sync has no authority there — ctx_p/ctx_s are
# qwen38 numbers and must not be stamped onto another family's arm.
assert q4[0]["max_context_limit"] == 245760, "reserved arm's own caps were re-stamped"
assert q4[0]["max_output_tokens"] == 65536, "reserved arm's own output cap was re-stamped"
assert q4[0]["api_key"] == "own-key", "reserved arm lost its own key"
assert q4[0]["model_display_name"] == "Qwen4 direct", q4[0]["model_display_name"]
q4a = [m for m in models if m.get("model") == "Qwen4-35B-A3B-langleak-fix"]
assert len(q4a) == 1, f"adapter entry converged away or duplicated: {len(q4a)}"
assert q4a[0]["max_context_limit"] == 245760 and q4a[0]["max_output_tokens"] == 65536, \
    "adapter entry not tracking its arm's caps"
assert q4a[0]["api_key"] == "own-key", "adapter entry lost its own key"
assert q4a[0]["id"] == "custom:Qwen4-35B-A3B-langleak-fix-UAP-local-adapter-9", q4a[0]["id"]
# The alias family's LoRA is listed HERE too — the scan runs per file — and
# the snake file gains snake-KEYED entries: camelCase literals here were the
# re-run drift (run 2's snake-keyed maintenance then added api_key /
# max_context_limit beside them and the file never converged). One line per
# distinct anchor base, each with its route's geometry and key rule.
ADV = "qwen3.8-flash-next-bf16-engram-basalt-multilingual"
advs = [m for m in models if m.get("model") == ADV]
assert len(advs) == 2, f"expected the adapter on BOTH anchor routes, got {len(advs)}"
for a in advs:
    assert "max_context_limit" in a and "api_key" in a, f"camel-keyed adapter entry in the snake file: {a}"
    assert a["id"].startswith("custom:" + ADV + "-UAP-local-adapter-"), a["id"]
    if ":8080" in a["base_url"]:
        assert a["max_context_limit"] == pool and a["api_key"] == "**********", a
    else:
        assert a["base_url"] == "http://127.0.0.1:4000/v1", a["base_url"]
        assert a["max_context_limit"] == ctx and a["api_key"] == tok, a
# no duplicate picker line survives anywhere in the file
sigs = [(m.get("model"), m.get("base_url"), m.get("model_display_name")) for m in models]
assert len(sigs) == len(set(sigs)), "duplicate picker line survived dedupe"
# the cloud entry survives untouched (except the split-brain host fixup)
cloud = [m for m in models if m.get("model") == "claude-opus-4-6"]
assert len(cloud) == 1, "cloud entry vanished"
assert cloud[0]["base_url"] == "http://localhost:8317", "8317 host not fixed"
assert cloud[0]["api_key"] == "local", "cloud entry key clobbered"
PY
python3 - "$SANDBOX/.factory/settings.json" settings "$ALIAS" "$FAKE_TOKEN" "$CTX" "$POOL" "$BASE_MODEL" "$CHAT_BASE_MODEL" "$PING" "$GCTX" "$GOUT" "$PINI" "$ICTX" "$IOUT" <<PY && ok "factory/settings.json: anthropic route + baseModelId + no force-add" || bad "factory/settings.json: assertions failed"
import json, sys
d = json.load(open(sys.argv[1]))
alias, tok, ctx, pool, base_model, chat_base = sys.argv[3], sys.argv[4], int(sys.argv[5]), int(sys.argv[6]), sys.argv[7], sys.argv[8]
pin_g, ctx_g, out_g = sys.argv[9], int(sys.argv[10]), int(sys.argv[11])
pin_i, ctx_i, out_i = sys.argv[12], int(sys.argv[13]), int(sys.argv[14])
models = d["customModels"]
import re as _re
M27 = _re.compile(r"^custom:Qwen[\d.]+-27B-UAP-local-\d+$")
marker = [m for m in models if isinstance(m.get("id"), str) and M27.match(m["id"])]
nonmarker = [m for m in models if not (isinstance(m.get("id"), str) and M27.match(m["id"]))]
for m in nonmarker:
    assert m.get("model") not in ("qwen35-a3b-iq4xs", "qwen38-gsq-rco-27b", "abliterated-iq2_xs",
                                  "Qwen3.8-27B", "edge0_145b"), \
        f"retired or unconverged local id survived: {m.get('model')}"
    for bk in ("base_url", "baseUrl"):
        v = m.get(bk)
        assert not (isinstance(v, str) and "192.168.1.165:8317" in v), "LAN 8317 split-brain remains"
# the 27B MARKER entry: maintained, never converged — model and display
# survive, the stale token is refreshed, baseModelId is stamped
assert len(marker) == 1, f"expected the one marker entry, got {len(marker)}"
k = marker[0]
assert k["model"] == "Qwen3.8-27B", f"marker entry converged away: {k.get('model')}"
assert k["displayName"] == "Qwen3.8 27B (UAP local)", k.get("displayName")
assert k["baseUrl"] == "http://127.0.0.1:4000/v1", k.get("baseUrl")
assert k["apiKey"] == tok, "marker entry left on the stale token"
assert k.get("baseModelId") == chat_base, \
    f"marker entry baseModelId wrong: {k.get('baseModelId')}"
# the gemma family listing was ADDED (add-if-missing) with the arm's own
# geometry: marker id, no vision (no mmproj), no baseModelId while the
# Factory catalog carries no Gemma built-in
MG = _re.compile(r"^custom:gemma-4[\w.-]*-UAP-local-\d+$")
gmark = [m for m in models if isinstance(m.get("id"), str) and MG.match(m["id"])]
assert len(gmark) == 1, f"expected the one gemma listing, got {len(gmark)}"
g = gmark[0]
assert g["model"] == pin_g, f"gemma listing converged away: {g.get('model')}"
assert g["displayName"] == "Gemma 4 31B (UAP local)", g.get("displayName")
assert g["baseUrl"] == "http://127.0.0.1:4000/v1", g.get("baseUrl")
assert g["apiKey"] == tok, "gemma listing not on the scoped token"
assert g["noImageSupport"] is True, "gemma listing claims vision (arm has no mmproj)"
assert g["maxContextLimit"] == ctx_g, f"gemma listing ctx wrong: {g.get('maxContextLimit')}"
assert g["maxOutputTokens"] == out_g, f"gemma listing output wrong: {g.get('maxOutputTokens')}"
assert "baseModelId" not in g, "gemma listing gained a baseModelId — catalog has no Gemma built-in"
# The LoRA the operator actually asked for: the overlay declares
# qwen3.8-flash-next-bf16-engram-basalt-multilingual as a second wire id of the
# basalt-fn arm, no fixture entry carries it, and the alias is listed on BOTH
# routes — so the sync adds one line per route, each with that route's geometry
# and the anchor's provider.
ADV = "qwen3.8-flash-next-bf16-engram-basalt-multilingual"
adv = [m for m in models if m.get("model") == ADV]
assert len(adv) >= 1, f"no adapter listing added, got {len(adv)}"
# One line per DISTINCT anchor base: the alias is listed on the anthropic
# root (the converged qwen35-era pin), on the /v1 chat shape (the converged
# retired pins, deduped to one), and on the direct route (the model-less
# :8080 entry). Each listing rides its anchor's route SHAPE — root URL +
# anthropic provider, /v1 + generic, :8080/v1 + pool-sized — and carries the
# marker id the maintain rule keys on, or the next run would converge the
# listing onto the alias and re-add it forever.
for av in adv:
    assert _re.match(r"^custom:" + _re.escape(ADV) + r"-UAP-local-adapter-\d+$", av["id"]), av["id"]
    assert av["displayName"] == ADV + " (UAP local adapter)", av["displayName"]
    assert av["maxOutputTokens"] == 32768, av["maxOutputTokens"]
    if av["baseUrl"].endswith(":8080/v1"):
        # the direct route inherits the anchor's own key (here "bare") —
        # the direct route keeps the operator's key, like its anchor does
        assert av["maxContextLimit"] == pool, av.get("maxContextLimit")
    elif av["baseUrl"].endswith("/v1"):
        assert av["baseUrl"] == "http://127.0.0.1:4000/v1", av["baseUrl"]
        assert av["apiKey"] == tok, "proxy-chat adapter not on the scoped token"
        assert av["maxContextLimit"] == ctx, av.get("maxContextLimit")
        assert av["provider"] == "generic-chat-completion-api", av.get("provider")
    else:
        assert av["baseUrl"] == "http://127.0.0.1:4000", av["baseUrl"]
        assert av["apiKey"] == tok, "anthropic-root adapter not on the scoped token"
        assert av["maxContextLimit"] == ctx, av.get("maxContextLimit")
        assert av["provider"] == "anthropic", av.get("provider")
assert len({a["baseUrl"] for a in adv}) == len(adv), "adapter listed twice on one base"
# The qwen4 reserved arm and its LoRA, on BOTH routes. The proxy-chat line is
# the operator's plain entry: the stale token rides the sync's scoped token,
# but the caps are the arm family's OWN geometry, preserved (the sync's
# qwen38 session window must not shrink another family's arm). The direct
# line is HELPER-managed, which anchors its LoRA too (the operator wants the
# langleak line listed even though the arm is stopped) — but the adapter
# must NOT inherit the helper: a helper boots its arm, and a picker line
# must not resurrect an arm the operator stopped.
q4 = [m for m in models if m.get("model") == "Qwen4-35B-A3B"]
assert len(q4) == 2, f"expected the qwen4 arm on both routes, got {len(q4)}"
q4p = next(m for m in q4 if m["baseUrl"] == "http://127.0.0.1:4000/v1")
assert q4p["maxContextLimit"] == 262144, "qwen4 proxy caps not preserved"
assert q4p["maxOutputTokens"] == 32768, "qwen4 proxy output cap not preserved"
assert q4p["apiKey"] == tok, "qwen4 proxy line left on the stale token"
q4d = next(m for m in q4 if m["baseUrl"] == "http://127.0.0.1:8080/v1")
assert q4d.get("apiKeyHelper") == "/sandbox/fleet-arm-ensure-strata-qwen4-direct.sh", \
    "helper-managed qwen4 line lost its helper"
assert q4d["maxContextLimit"] == 245760, "helper line's caps were touched"
assert q4d["apiKey"] == "not-needed", "helper line's key was touched"
q4a = [m for m in models if m.get("model") == "Qwen4-35B-A3B-langleak-fix"]
assert len(q4a) == 2, f"expected the LoRA on both routes, got {len(q4a)}"
q4ap = next(m for m in q4a if m["baseUrl"] == "http://127.0.0.1:4000/v1")
# The proxy-route LoRA's caps track its family's anchor at the same base
# (the qwen4 arm's own 262144), not the qwen38 session window.
assert q4ap["maxContextLimit"] == 262144, "qwen4 LoRA not tracking its arm's caps"
assert q4ap["apiKey"] == tok, "qwen4 LoRA left on the stale token"
assert q4ap["id"] == "custom:Qwen4-35B-A3B-langleak-fix-UAP-local-adapter-33", q4ap["id"]
q4ad = next(m for m in q4a if m["baseUrl"] == "http://127.0.0.1:8080/v1")
assert q4ad["maxContextLimit"] == 245760 and q4ad["maxOutputTokens"] == 65536, \
    "helper-anchored LoRA did not inherit the arm's own caps"
assert q4ad["apiKey"] == "not-needed", "helper-anchored LoRA lost the arm's key"
assert not q4ad.get("apiKeyHelper"), "LoRA line must not boot the arm (no helper)"
assert _re.search(r"-UAP-local-adapter-\d+$", q4ad.get("id", "")), q4ad.get("id")
# The inkling2 family in THIS file is the operator's SELF-MANAGED entry
# (apiKeyHelper set: the fleet-arm-ensure class, where the helper switches
# the panel arm and prints the token). The sync treats such entries as
# deliberate by construction — never converged (a model rewrite would pair
# the qwen alias with an inkling arm-ensure), never re-capped, never
# deduped — and because the family is already listed through it, the sync's
# own marker listing is NOT added here (the add-if-missing guard keys on
# the model).
MI = _re.compile(r"^custom:Inkling-2-Mini-UAP-local-\d+$")
imark = [m for m in models if isinstance(m.get("id"), str) and MI.match(m["id"])]
assert len(imark) == 0, f"marker listing added although the family is already listed: {len(imark)}"
ih = [m for m in models if m.get("apiKeyHelper")]
# ALL THREE self-managed entries survive — including the ones that share
# their (model, baseUrl, displayName) group with another entry: the dedupe
# drop loop skips helper members (a group's "keep" member would not carry
# the helper's own model/route pairing). One helper + one non-helper in the
# same group would drop the helper without the guard; two helpers prove it
# holds even when the group's keep preference lands on the other member.
assert len(ih) == 3, f"expected the three self-managed entries, got {len(ih)}"
assert {m["id"] for m in ih} == {"custom:Inkling-helper-0", "custom:Inkling-helper-1",
                                 "custom:Qwen4-direct-helper-34"}, \
    f"a self-managed entry was deduped away: {[m.get('id') for m in ih]}"
im = ih[0]
assert im["model"] == pin_i, f"self-managed entry converged away: {im.get('model')}"
assert im["displayName"] == "Inkling 2 Mini Basalt NVFP4-q8 (UAP-local)", im.get("displayName")
assert im["baseUrl"] == "http://127.0.0.1:4000", im.get("baseUrl")
assert im["apiKeyHelper"] == "/sandbox/fleet-arm-ensure-basalt-inkling2.sh", "helper entry's helper touched"
assert im["maxContextLimit"] == 1048576, "self-managed entry re-capped (operator calibration)"
assert im["maxOutputTokens"] == 84000, "self-managed entry output re-capped"
assert "apiKey" not in im, "self-managed entry gained an apiKey (helper owns the token)"
assert im.get("baseModelId") == "claude-opus-5-5", "self-managed baseModelId touched"
im1 = ih[1]
assert im1["apiKeyHelper"] == "/sandbox/fleet-arm-ensure-basalt-inkling2-alt.sh", \
    "duplicate-group helper entry's helper touched"
entries = [m for m in models if m.get("model") == alias]
# the ex-qwen35 anthropic-shape entry keeps the Messages ROOT (no /v1), gains
# baseModelId, keeps its own apiKey, and is session-sized
anth = [m for m in entries if ":4000" in m.get("baseUrl", "") and not m.get("baseUrl", "").rstrip("/").endswith("/v1")]
assert len(anth) == 1, f"expected one anthropic entry, got {len(anth)}"
a = anth[0]
assert a["baseUrl"] == "http://127.0.0.1:4000", a["baseUrl"]
assert a["apiKey"] == "not-needed", "anthropic entry apiKey was overwritten"
assert a.get("baseModelId") == base_model, f"baseModelId wrong: {a.get('baseModelId')}"
assert a["maxContextLimit"] == ctx, "anthropic entry not session-sized"
assert a["displayName"] == "Qwen3.8 Flash-Next (UAP proxy)"
assert not a.get("noImageSupport"), "vision still disabled"
# the three :4000/v1 chat entries (two retired eras + the 27B-EXL3 pin)
# converge onto ONE picker line: the member the SESSION DEFAULT pins wins the
# group (outranking even the newest copy era — otherwise the default
# dangles), and the default stays live (the direct :8080/v1 entry also ends
# in /v1 — filter on the port, not the suffix)
chat = [m for m in entries if ":4000" in m.get("baseUrl", "") and m.get("baseUrl", "").endswith("/v1")]
assert len(chat) == 1, f"expected ONE proxy-chat entry after dedupe, got {len(chat)}"
assert chat[0]["id"] == "custom:Qwen3.8-27B-GSQ-(UAP-local)-0", chat[0].get("id")
assert chat[0]["apiKey"] == tok, "chat entry not on the scoped token"
assert chat[0]["maxContextLimit"] == ctx, "chat entry not session-sized"
assert chat[0].get("baseModelId") == chat_base, \
    f"chat entry baseModelId wrong: {chat[0].get('baseModelId')}"
# the LIVE fleet arm pin (edge0_145b) joined the group and collapsed with it:
# one alias picker line, no per-arm residue
assert not any(m.get("model") == "edge0_145b" for m in models), "fleet arm pin survived"
sd = (d.get("sessionDefaultSettings") or {}).get("model")
ids = {m.get("id") for m in models}
assert sd == "custom:Qwen3.8-27B-GSQ-(UAP-local)-0" and sd in ids, \
    f"session default dangling after dedupe: {sd}"
# the model-less Odd entry took ONLY the split-brain fixup — no model forced on it
odd = [m for m in models if m.get("displayName") == "Odd entry"]
assert len(odd) == 1 and "model" not in odd[0], "model-less entry was force-migrated"
assert odd[0]["baseUrl"] == "http://localhost:8317", "8317 host not fixed"
# the model-less LOCAL :8080 entry converged onto the direct route (pool-sized)
dire = [m for m in entries if ":8080" in m.get("baseUrl", "")]
assert len(dire) == 1, f"expected the model-less local entry on direct, got {len(dire)}"
assert dire[0]["maxContextLimit"] == pool, "direct entry not pool-sized"
assert dire[0].get("baseModelId") == chat_base, \
    f"direct entry baseModelId wrong: {dire[0].get('baseModelId')}"
# the compat-id cloud entry (gpt-5.1-codex IS a fleet wire id by name) must
# SURVIVE untouched at its cloud base: the fleet rule is gated on local ports
compat = [m for m in models if m.get("model") == "gpt-5.1-codex"]
assert len(compat) == 1, f"compat cloud entry count wrong: {len(compat)}"
assert compat[0]["baseUrl"] == "http://localhost:8317/v1", "compat cloud entry repointed"
assert compat[0]["apiKey"] == "router-key", "compat cloud entry key clobbered"
assert "baseModelId" not in compat[0], "compat cloud entry gained a baseModelId"
# the model-less entry on ANOTHER LAN host survived untouched
lan = [m for m in models if m.get("displayName") == "LAN bare 8080"]
assert len(lan) == 1, "LAN model-less entry vanished"
assert "model" not in lan[0], "LAN model-less entry was force-migrated"
assert lan[0]["baseUrl"] == "http://192.168.1.5:8080/v1", "LAN model-less entry was repointed"
assert lan[0]["apiKey"] == "lan", "LAN entry key clobbered"
# the duplicate cloud pair (two copy eras of GPT-5.4, earlier key rotated)
# collapses onto the LAST member — the era carrying the current key
g = [m for m in models if m.get("model") == "gpt-5.4"]
assert len(g) == 1, f"expected the duplicate cloud pair collapsed, got {len(g)}"
assert g[0]["id"] == "custom:GPT-5.4-0" and g[0]["apiKey"] == "router-new", g[0]
# no duplicate picker line survives anywhere in the file — EXCEPT the
# self-managed class (apiKeyHelper set): the sync never dedupes those by
# contract (the helper owns the model/route pairing), so they are exempt
# from the picker-line invariant exactly as they are from the drop loop.
sigs = [(m.get("model"), m.get("baseUrl"), m.get("displayName"))
        for m in models if not m.get("apiKeyHelper")]
assert len(sigs) == len(set(sigs)), "duplicate picker line survived dedupe"
# dead favorites: BOTH qwen-era pins repoint onto the surviving local entry
# (here the session-default-pinned chat survivor, the only proxy-route entry
# with an id) and the duplicate the double repoint produces collapses; the
# live cloud favorite and the built-in favorite are untouched
assert d.get("modelFavorites") == [
    "claude-opus-5", "custom:Qwen3.8-27B-GSQ-(UAP-local)-0", "custom:GPT-5.4-0"
], d.get("modelFavorites")
# add-if-missing must NOT fire: a local entry already exists
assert not any(str(m.get("id", "")).startswith("custom:Qwen3.8-UAP-local-") for m in models), \
    "canonical entry added although local entries exist"
PY
# the project settings had NO local entry — it must have GAINED the canonical
python3 - "$PSET" project "$ALIAS" "$FAKE_TOKEN" "$CTX" "$POOL" "$CHAT_BASE_MODEL" "$PIN27" "$PING" "$GCTX" "$GOUT" "$PINI" "$ICTX" "$IOUT" <<PY && ok "project settings: gained the canonical entry (add-if-missing)" || bad "project settings: add-if-missing failed"
import json, sys
d = json.load(open(sys.argv[1]))
alias, tok, ctx, pool, chat_base, pin27 = sys.argv[3], sys.argv[4], int(sys.argv[5]), int(sys.argv[6]), sys.argv[7], sys.argv[8]
pin_g, ctx_g, out_g = sys.argv[9], int(sys.argv[10]), int(sys.argv[11])
pin_i, ctx_i, out_i = sys.argv[12], int(sys.argv[13]), int(sys.argv[14])
models = d["customModels"]
# the cloud router entry is untouched
assert models[0]["model"] == "gpt-5.1" and models[0]["apiKey"] == "router-key", "cloud entry clobbered"
ours = [m for m in models if m.get("model") == alias]
assert len(ours) == 1, f"expected exactly one canonical entry, got {len(ours)}"
e = ours[0]
assert e["id"] == "custom:Qwen3.8-UAP-local-1" and e["index"] == 1, (e.get("id"), e.get("index"))
assert e["baseUrl"] == "http://127.0.0.1:4000/v1", e["baseUrl"]
assert e["apiKey"] == tok, "canonical entry not on the scoped token"
assert e["maxContextLimit"] == ctx, "canonical entry not session-sized"
assert e["provider"] == "generic-chat-completion-api"
assert e.get("baseModelId") == chat_base, \
    f"canonical entry baseModelId wrong: {e.get('baseModelId')}"
assert e.get("noImageSupport") is False
# the 27B family listing rides along (both local families in every picker)
import re as _re
f27 = [m for m in models if m.get("model") == pin27]
assert len(f27) == 1, f"expected exactly one 27B family entry, got {len(f27)}"
f = f27[0]
assert f["id"] == "custom:Qwen3.8-27B-UAP-local-2" and f["index"] == 2, (f.get("id"), f.get("index"))
assert _re.match(r"^custom:Qwen[\d.]+-27B-UAP-local-\d+$", f["id"]), f["id"]
assert f["baseUrl"] == "http://127.0.0.1:4000/v1", f["baseUrl"]
assert f["apiKey"] == tok, "27B entry not on the scoped token"
assert f["maxContextLimit"] == ctx, "27B entry not session-sized"
assert f.get("baseModelId") == chat_base, \
    f"27B entry baseModelId wrong: {f.get('baseModelId')}"
assert f["displayName"] == "Qwen3.8 27B (UAP local)", f.get("displayName")
# the gemma family listing rides along too (three families in every picker)
import re as _re2
g27 = [m for m in models if m.get("model") == pin_g]
assert len(g27) == 1, f"expected exactly one gemma family entry, got {len(g27)}"
ge = g27[0]
assert _re2.match(r"^custom:gemma-4[\w.-]*-UAP-local-\d+$", ge["id"]), ge["id"]
assert ge["id"] == f"custom:{pin_g}-UAP-local-3" and ge["index"] == 3, (ge.get("id"), ge.get("index"))
assert ge["baseUrl"] == "http://127.0.0.1:4000/v1", ge["baseUrl"]
assert ge["apiKey"] == tok, "gemma entry not on the scoped token"
assert ge["maxContextLimit"] == ctx_g, "gemma entry not sized to the arm's window"
assert ge["maxOutputTokens"] == out_g, "gemma entry output cap wrong"
assert ge["noImageSupport"] is True, "gemma entry claims vision (arm has no mmproj)"
assert "baseModelId" not in ge, "gemma entry gained a baseModelId — catalog has no Gemma built-in"
assert ge["displayName"] == "Gemma 4 31B (UAP local)", ge.get("displayName")
# ...and the FOURTH family: the inkling2 listing, added after the other
# three (index 4 here — the entry id is hyphenated while the model field
# keeps the spaced wire id both arms serve)
fi2 = [m for m in models if m.get("model") == pin_i]
assert len(fi2) == 1, f"expected exactly one inkling2 family entry, got {len(fi2)}"
ie = fi2[0]
assert ie["id"] == "custom:Inkling-2-Mini-UAP-local-4" and ie["index"] == 4, (ie.get("id"), ie.get("index"))
assert _re2.match(r"^custom:Inkling-2-Mini-UAP-local-\d+$", ie["id"]), ie["id"]
assert ie["baseUrl"] == "http://127.0.0.1:4000/v1", ie["baseUrl"]
assert ie["apiKey"] == tok, "inkling2 entry not on the scoped token"
assert ie["maxContextLimit"] == ctx_i, "inkling2 entry not sized to the family profile"
assert ie["maxOutputTokens"] == out_i, "inkling2 entry output cap wrong"
assert ie["noImageSupport"] is False, "inkling2 entry lost vision (family is dynamic)"
assert "baseModelId" not in ie, "inkling2 entry gained a baseModelId — catalog has no Inkling built-in"
assert ie["displayName"] == "Inkling 2 Mini (UAP local)", ie.get("displayName")
PY

# 4. codex — additive, converging, loadable, idempotent
c="$SANDBOX/.codex/config.toml"
grep -q '^\[model_providers.uap-local\]'        "$c" && ok "codex: local provider present" || bad "codex: provider missing"
grep -q '^\[profiles.qwen38\]'                  "$c" && ok "codex: qwen38 profile present"  || bad "codex: profile missing"
grep -q '^wire_api = "responses"$'              "$c" && ok "codex: speaks the Responses API (0.120 requirement)" || bad "codex: wire_api not responses — config will not load"
grep -q '^base_url = "http://127.0.0.1:8080/v1"$' "$c" && ok "codex: direct strata route (proxy has no /v1/responses)" || bad "codex: not on the direct responses route"
grep -Fq "model = \"$ALIAS\""                   "$c" && ok "codex: profile model is the served alias" || bad "codex: profile model is not the served alias"
grep -q "^model_context_window = $CTX$"         "$c" && ok "codex: per-session cap carried client-side ($CTX)" || bad "codex: no client-side context cap"
grep -q '^model = "some-cloud-model"'           "$c" && ok "codex: existing default untouched" || bad "codex: default model changed!"
grep -q 'qwen38-gsq-rco-27b'                    "$c" && bad "codex: retired id still present" || ok "codex: retired id gone"
[ "$(grep -c '^\[profiles.qwen38\]' "$c")" = "1" ] && ok "codex: single profile block (no duplicates)" || bad "codex: duplicated the block"
grep -Fq "[profiles.qwen3-8-flash-next-bf16-engram-basalt-multilingual]" "$c" \
  && ok "codex: alias-family LoRA profile section present" || bad "codex: LoRA profile missing"
grep -Fq "model = \"qwen3.8-flash-next-bf16-engram-basalt-multilingual\"" "$c" \
  && ok "codex: LoRA profile names the adapter wire id" || bad "codex: LoRA profile model wrong"

# 5. claude-local: mode, no embedded secret, header — BOTH wrappers
w="$SANDBOX/.local/bin/claude-local"
[ -x "$w" ] && ok "claude-local: created and executable" || bad "claude-local: missing/not executable"
mode=$(stat -c '%a' "$w" 2>/dev/null || echo "?")
[ "$mode" = "700" ] && ok "claude-local: mode 700 (not group-writable on PATH)" || bad "claude-local: mode $mode, expected 700"
grep -q "$FAKE_TOKEN" "$w" && bad "claude-local: TOKEN IS EMBEDDED in the wrapper" || ok "claude-local: no embedded secret"
grep -q 'ANTHROPIC_CUSTOM_HEADERS' "$w" && ok "claude-local: sends the profile header (cap applies)" || bad "claude-local: no profile header -> uncapped"
grep -Fq "ANTHROPIC_MODEL=\"\${ANTHROPIC_MODEL:-$ALIAS}\"" "$w" && ok "claude-local: ANTHROPIC_MODEL is the served alias" || bad "claude-local: ANTHROPIC_MODEL is not the served alias"
wi="$SANDBOX/.local/bin/claude-local-inkling2"
[ -x "$wi" ] && ok "claude-local-inkling2: created and executable" || bad "claude-local-inkling2: missing/not executable"
modei=$(stat -c '%a' "$wi" 2>/dev/null || echo "?")
[ "$modei" = "700" ] && ok "claude-local-inkling2: mode 700" || bad "claude-local-inkling2: mode $modei, expected 700"
grep -q "$FAKE_TOKEN" "$wi" && bad "claude-local-inkling2: TOKEN IS EMBEDDED" || ok "claude-local-inkling2: no embedded secret"
grep -Fq "x-uap-model-profile: inkling2" "$wi" && ok "claude-local-inkling2: pins the inkling2 profile (own cap + wire model)" || bad "claude-local-inkling2: wrong profile header"
grep -Fq "ANTHROPIC_MODEL=\"\${ANTHROPIC_MODEL:-$PINI}\"" "$wi" && ok "claude-local-inkling2: ANTHROPIC_MODEL is the inkling2 wire id" || bad "claude-local-inkling2: ANTHROPIC_MODEL is not the wire id"
grep -Fq "CLAUDE_CODE_MAX_CONTEXT_TOKENS=\"\${CLAUDE_CODE_MAX_CONTEXT_TOKENS:-$ICTX}\"" "$wi" && ok "claude-local-inkling2: client-side cap matches the profile" || bad "claude-local-inkling2: cap does not match the inkling2 profile"

# 6. idempotence — a second run must leave all three droid files BYTE-identical
cp "$SANDBOX/.factory/config.json"   "$SANDBOX/.sb-1.json"
cp "$SANDBOX/.factory/settings.json" "$SANDBOX/.sb-2.json"
cp "$PSET"                           "$SANDBOX/.sb-3.json"
SKIP_SERVICE_OPS=1 HOME="$SANDBOX" DROID_LIST_FAMILIES=27b,gemma,inkling2 \
  bash "$HERE/sync-local-agent-configs.sh" >/dev/null 2>&1
rc2=$?
[ "$rc2" = "0" ] && ok "second run also exits 0" || bad "second run exited $rc2"
cmp -s "$SANDBOX/.sb-1.json" "$SANDBOX/.factory/config.json"   && ok "droid: config.json byte-identical on re-run"    || bad "droid: config.json drifted on re-run"
cmp -s "$SANDBOX/.sb-2.json" "$SANDBOX/.factory/settings.json" && ok "droid: settings.json byte-identical on re-run"  || bad "droid: settings.json drifted on re-run"
cmp -s "$SANDBOX/.sb-3.json" "$PSET"                           && ok "droid: project settings byte-identical on re-run" || bad "droid: project settings drifted on re-run"

# 6b. families-off no-resurrection: with DROID_LIST_FAMILIES unset (the new
# default), a re-run over settings that already CARRY the family marker
# entries must leave them byte-identical — the markers are maintained, never
# converged away, and no family entry is re-added anywhere. This is the
# regression guard for the prune-doctrine gate: the next sync after the
# operator's 2026-12-23 prune must not resurrect the retired pickers.
cp "$SANDBOX/.factory/settings.json" "$SANDBOX/.sb-4.json"
SKIP_SERVICE_OPS=1 HOME="$SANDBOX" bash "$HERE/sync-local-agent-configs.sh" >/dev/null 2>&1
rc2b=$?
[ "$rc2b" = "0" ] && ok "families-off re-run exits 0" || bad "families-off re-run exited $rc2b"
cmp -s "$SANDBOX/.sb-4.json" "$SANDBOX/.factory/settings.json" \
  && ok "families-off: settings byte-identical (markers maintained, nothing re-added)" \
  || bad "families-off: settings drifted (resurrection or convergence of family markers)"
[ "$(grep -c '^\[profiles.qwen38\]' "$c")" = "1" ] && ok "codex: idempotent (no duplicate append)" || bad "codex: duplicated on re-run"
[ "$(grep -c '^\[profiles.qwen3-8-flash-next-bf16-engram' "$c")" = "1" ] \
  && ok "codex: LoRA profile idempotent" || bad "codex: LoRA profile duplicated on re-run"
[ "$(grep -c '^PROXY_CONCURRENCY_LIMIT=' "$env_f")" = "1" ] && ok "proxy: idempotent" || bad "proxy: duplicated on re-run"
tok2=$(python3 -c "
import json;d=json.load(open('$SANDBOX/.config/opencode/opencode.json'))
print(d['provider']['qwen-proxy']['options']['apiKey'])")
[ "$tok2" = "$FAKE_TOKEN" ] && ok "token stable across runs (no drift to a placeholder)" || bad "token drifted to '$tok2'"

# 7. MODELS_ONLY — a session-start hook's exact environment: a fresh $HOME
# with ONLY a settings.json (no proxy env, no opencode, no codex), a DEAD
# direct port (the alias probe must fall back to the profile, keeping the run
# hermetic), and a project settings file with no local entry.
S3=$(TMPDIR=/tmp mktemp -d)
mkdir -p "$S3/.factory"
cat > "$S3/.factory/settings.json" <<EOF
{ "customModels": [
  { "displayName": "Qwen3.5 Proxy", "model": "qwen35-a3b-iq4xs", "id": "custom:q-27",
    "baseUrl": "http://localhost:4000", "apiKey": "not-needed", "provider": "anthropic" },
  { "displayName": "Qwen3.8 Flash-Next (UAP local)", "model": "qwen3.8-flash-next-gsq-rco-iq3_s", "id": "custom:q-28",
    "baseUrl": "http://127.0.0.1:4000/v1", "apiKey": "not-needed", "provider": "generic-chat-completion-api",
    "maxContextLimit": 180224, "maxOutputTokens": 32768 }
] }
EOF
PSET3="$S3/project-factory-settings.json"
cat > "$PSET3" <<'EOF'
{ "customModels": [] }
EOF
if MODELS_ONLY=1 DIRECT_URL=http://127.0.0.1:9 PROJECT_FACTORY_SET="$PSET3" \
     DROID_SYNC_LOCK="$S3/droid-sync.lock" HOME="$S3" \
     bash "$HERE/sync-local-agent-configs.sh" >/dev/null 2>&1; then
  ok "MODELS_ONLY: exits 0 with no proxy env and a dead backend"
else
  rc3=$?
  bad "MODELS_ONLY: run failed (rc $rc3)"
fi
python3 - "$S3/.factory/settings.json" "$PSET3" "$ALIAS" "$CTX" "$BASE_MODEL" "$CHAT_BASE_MODEL" "$PIN27" "$PING" "$GCTX" "$GOUT" "$PINI" "$ICTX" "$IOUT" <<PY && ok "MODELS_ONLY: converged user + project settings" || bad "MODELS_ONLY: assertions failed"
import json, sys
alias, ctx, base_model, chat_base, pin27 = sys.argv[3], int(sys.argv[4]), sys.argv[5], sys.argv[6], sys.argv[7]
pin_g, ctx_g, out_g = sys.argv[8], int(sys.argv[9]), int(sys.argv[10])
pin_i, ctx_i, out_i = sys.argv[11], int(sys.argv[12]), int(sys.argv[13])
u = json.load(open(sys.argv[1]))["customModels"]
assert any(m.get("model") == alias for m in u), "user settings not migrated"
a = [m for m in u if m.get("model") == alias][0]
assert a["baseUrl"] == "http://127.0.0.1:4000", a["baseUrl"]
assert a.get("baseModelId") == base_model, "anthropic entry missing baseModelId"
assert a["maxContextLimit"] == ctx, "not session-sized"
# CAPS ARE GEOMETRY (2026-11-19): the seeded gsq-rco-era pin is a
# switchable arm's id (deliberately NOT in retired_local_aliases and NOT
# advertised by the live pair — the placement suite pins both) — its id
# must SURVIVE (the operator's arm choice), but the retired-era 180224
# window must converge onto the current session size: a stale ctx belief
# is a correctness bug no matter which arm the line names, and droid
# entries cannot send the profile header, so maxContextLimit IS the cap.
stale = [m for m in u if m.get("model") == "qwen3.8-flash-next-gsq-rco-iq3_s"]
assert len(stale) == 1, "switchable-era pin vanished (id must stay the operator's choice)"
assert stale[0].get("maxContextLimit") == ctx, \
    f"stale 180224-era ctx survived: {stale[0].get('maxContextLimit')}"
assert stale[0].get("maxOutputTokens") == 32768, "stale output cap survived"
# FAMILIES OFF in MODELS_ONLY (the hook's exact env, the contract default):
# the family pickers are retired — no 27B/gemma/inkling2 entry may be added
# here. The gate-ON adds are covered by the main run above.
u27 = [m for m in u if m.get("model") == pin27]
assert len(u27) == 0, f"families-off run re-added the 27B listing ({len(u27)})"
ug = [m for m in u if m.get("model") == pin_g]
assert len(ug) == 0, f"families-off run re-added the gemma listing ({len(ug)})"
ui = [m for m in u if m.get("model") == pin_i]
assert len(ui) == 0, f"families-off run re-added the inkling2 listing ({len(ui)})"
# Adapter listings are NOT family listings: they hang off the alias entry the
# hook always converges, so the families-off prune gate must not suppress them.
ADV = "qwen3.8-flash-next-bf16-engram-basalt-multilingual"
adv = [m for m in u if m.get("model") == ADV]
assert len(adv) == 1, f"families-off run failed to add the adapter listing ({len(adv)})"
# The anchor is the CONVERGED qwen35-era pin — an ANTHROPIC-Messages entry at
# the proxy root (the seeded switchable-arm pin's id is in no registry
# family, so it anchors nothing) — and the adapter rides that shape: root
# URL, the anchor's anthropic provider, session-sized, on the scoped token.
assert adv[0]["baseUrl"] == "http://127.0.0.1:4000", adv[0]["baseUrl"]
assert adv[0]["provider"] == "anthropic", adv[0].get("provider")
assert adv[0]["maxContextLimit"] == ctx, "adapter not session-sized on the proxy route"
p = json.load(open(sys.argv[2]))["customModels"]
assert any(m.get("model") == alias for m in p), "project settings did not gain the canonical entry"
assert len([m for m in p if m.get("model") == ADV]) == 1, \
    "families-off run failed to add the adapter listing to project settings"
p27 = [m for m in p if m.get("model") == pin27]
pg = [m for m in p if m.get("model") == pin_g]
pi = [m for m in p if m.get("model") == pin_i]
# Two entries, not one: the canonical alias line and the adapter that hangs off
# it. Adapter listings are not family listings, so the prune gate does not
# suppress them; no FAMILY entry may appear here.
assert len(p) == 2 and len(p27) == 0 and len(pg) == 0 and len(pi) == 0, \
    f"families-off project settings must gain the canonical entry + its adapter, got {len(p)} " \
    f"(27B={len(p27)} gemma={len(pg)} inkling2={len(pi)})"
PY
[ ! -e "$S3/.config/uap/anthropic-proxy.env" ] && ok "MODELS_ONLY: no proxy env created" || bad "MODELS_ONLY: created the proxy env"
[ ! -e "$S3/.codex/config.toml" ]              && ok "MODELS_ONLY: no codex config created" || bad "MODELS_ONLY: wrote codex config"
[ ! -e "$S3/.config/opencode" ]                && ok "MODELS_ONLY: no opencode config created" || bad "MODELS_ONLY: wrote opencode config"
# Backup-on-change-only: the run above CHANGED both files, so it owes exactly
# one backup dir; a no-op re-run must not add another (the session hook fires
# this constantly — unbounded per-fire backups were the review finding).
BKS="$S3/.uap-backups"
NB=$(find "$BKS" -maxdepth 1 -mindepth 1 -type d 2>/dev/null | wc -l)
[ "$NB" = "1" ] && ok "MODELS_ONLY: one backup dir for the run that changed files" || bad "MODELS_ONLY: expected 1 backup dir, found $NB"
if MODELS_ONLY=1 DIRECT_URL=http://127.0.0.1:9 PROJECT_FACTORY_SET="$PSET3" \
     DROID_SYNC_LOCK="$S3/droid-sync.lock" HOME="$S3" \
     bash "$HERE/sync-local-agent-configs.sh" >/dev/null 2>&1; then
  NB2=$(find "$BKS" -maxdepth 1 -mindepth 1 -type d 2>/dev/null | wc -l)
  [ "$NB2" = "$NB" ] && ok "MODELS_ONLY: no-op re-run adds NO backup dir (hook-safe)" \
    || bad "MODELS_ONLY: no-op re-run created $((NB2 - NB)) extra backup dir(s)"
else
  bad "MODELS_ONLY: no-op re-run exited nonzero"
fi
rm -rf "$S3"

# 7b. MODELS_ONLY live-alias override — the mode's stated reason to exist: a
# backend ACTUALLY serving a different alias than the profile pins must win
# (live reality over a stale profile). A local /props stub stands in for the
# engine; the probe's 3s curl bound keeps the run hermetic either way.
S4=$(TMPDIR=/tmp mktemp -d)
mkdir -p "$S4/.factory"
cat > "$S4/.factory/settings.json" <<EOF
{ "customModels": [
  { "displayName": "Qwen3.5 Proxy", "model": "qwen35-a3b-iq4xs", "id": "custom:q-27",
    "baseUrl": "http://localhost:4000", "apiKey": "not-needed", "provider": "anthropic" }
] }
EOF
STUB_ALIAS="stub-arm-live-alias"
STUB_PORT_FILE="$S4/port"
python3 - "$STUB_PORT_FILE" "$STUB_ALIAS" <<'STUBPY' &
import json, sys
from http.server import BaseHTTPRequestHandler, HTTPServer
pf, alias = sys.argv[1], sys.argv[2]
class H(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == "/props":
            body = json.dumps({"model_alias": alias,
                               "default_generation_model": {"id": alias}}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        else:
            self.send_response(404)
            self.end_headers()
    def log_message(self, *a):
        pass
srv = HTTPServer(("127.0.0.1", 0), H)
with open(pf, "w") as fh:
    fh.write(str(srv.server_port))
srv.serve_forever()
STUBPY
STUB_PID=$!
for _i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
  [ -s "$STUB_PORT_FILE" ] && break
  sleep 0.1
done
STUB_PORT=$(cat "$STUB_PORT_FILE" 2>/dev/null || echo 0)
if [ "$STUB_PORT" != "0" ] && MODELS_ONLY=1 DIRECT_URL="http://127.0.0.1:$STUB_PORT" \
     DROID_SYNC_LOCK="$S4/droid-sync.lock" HOME="$S4" \
     bash "$HERE/sync-local-agent-configs.sh" >/dev/null 2>&1; then
  ok "MODELS_ONLY live-override: run exited 0 against the /props stub"
else
  bad "MODELS_ONLY live-override: run failed (stub port $STUB_PORT)"
fi
python3 - "$S4/.factory/settings.json" "$STUB_ALIAS" <<PY && ok "MODELS_ONLY live-override: converged onto the alias the backend SERVES" || bad "MODELS_ONLY live-override: assertions failed"
import json, sys
alias = sys.argv[2]
u = json.load(open(sys.argv[1]))["customModels"]
hits = [m for m in u if m.get("model") == alias]
assert hits, "entries not converged onto the alias the backend SERVES"
assert not any(m.get("model") == "qwen35-a3b-iq4xs" for m in u), "retired id survived"
# The stub's alias is not a registry id, so no declared adapter has an anchor
# here and NOTHING is added: the adapter rule follows a listed family, it does
# not list every adapter the registry mentions.
assert not any(m.get("model") == "qwen3.8-flash-next-bf16-engram-basalt-multilingual"
               for m in u), "adapter added with no anchor on this box"
for m in hits:
    assert m["baseUrl"] == "http://127.0.0.1:4000", m["baseUrl"]
    assert m.get("baseModelId"), "anthropic entry missing baseModelId"
PY
kill "$STUB_PID" 2>/dev/null || true
rm -rf "$S4"

# 7c. MODELS_ONLY live-alias override via /v1/models — the vLLM-class arms
# (hyperqwen, live since 2026-11-19) have NO /props: the probe must fall
# back to the OpenAI-shaped model list and converge onto the single served
# id. This is the exact blindness that read the 2026-11-19 arm swap as
# "backend probe unreachable" and kept a dead flash-next alias in every
# client config while direct-route requests 404'd.
S5=$(TMPDIR=/tmp mktemp -d)
mkdir -p "$S5/.factory"
cat > "$S5/.factory/settings.json" <<EOF
{ "customModels": [
  { "displayName": "Qwen3.5 Proxy", "model": "qwen35-a3b-iq4xs", "id": "custom:q-27",
    "baseUrl": "http://localhost:4000", "apiKey": "not-needed", "provider": "anthropic" }
] }
EOF
VLLM_ALIAS="stub-vllm-live-alias"
VPORT_FILE="$S5/port"
python3 - "$VPORT_FILE" "$VLLM_ALIAS" <<'STUBPY' &
import json, sys
from http.server import BaseHTTPRequestHandler, HTTPServer
pf, alias = sys.argv[1], sys.argv[2]
class H(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == "/v1/models":
            body = json.dumps({"object": "list",
                               "data": [{"id": alias, "object": "model"}]}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        else:
            self.send_response(404)   # /props absent — the vLLM shape
            self.end_headers()
    def log_message(self, *a):
        pass
srv = HTTPServer(("127.0.0.1", 0), H)
with open(pf, "w") as fh:
    fh.write(str(srv.server_port))
srv.serve_forever()
STUBPY
VSTUB_PID=$!
for _i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
  [ -s "$VPORT_FILE" ] && break
  sleep 0.1
done
VPORT=$(cat "$VPORT_FILE" 2>/dev/null || echo 0)
if [ "$VPORT" != "0" ] && MODELS_ONLY=1 DIRECT_URL="http://127.0.0.1:$VPORT" \
     DROID_SYNC_LOCK="$S5/droid-sync.lock" HOME="$S5" \
     bash "$HERE/sync-local-agent-configs.sh" >/dev/null 2>&1; then
  ok "MODELS_ONLY /v1/models fallback: run exited 0 against the vLLM-shaped stub"
else
  bad "MODELS_ONLY /v1/models fallback: run failed (stub port $VPORT)"
fi
python3 - "$S5/.factory/settings.json" "$VLLM_ALIAS" <<PY && ok "MODELS_ONLY /v1/models fallback: converged onto the id the backend SERVES" || bad "MODELS_ONLY /v1/models fallback: assertions failed"
import json, sys
alias = sys.argv[2]
u = json.load(open(sys.argv[1]))["customModels"]
hits = [m for m in u if m.get("model") == alias]
assert hits, "entries not converged onto the vLLM-served alias"
assert not any(m.get("model") == "qwen35-a3b-iq4xs" for m in u), "retired id survived"
assert not any(m.get("model") == "qwen3.8-flash-next-bf16-engram-basalt-multilingual"
               for m in u), "adapter added with no anchor on this box"
PY
kill "$VSTUB_PID" 2>/dev/null || true
rm -rf "$S5"

# 8. refuses to report success with no proxy env (FULL mode keeps the guard)
S2=$(TMPDIR=/tmp mktemp -d); mkdir -p "$S2/.config/opencode"
if SKIP_SERVICE_OPS=1 HOME="$S2" bash "$HERE/sync-local-agent-configs.sh" >/dev/null 2>&1; then
  bad "missing proxy env: exited 0 (would report success having skipped the whole point)"
else
  ok "missing proxy env: fails loudly instead of reporting success"
fi
rm -rf "$S2"

# 9. gambit — probe-and-pick lane convergence (stubbed binary, real writer)
# The sync must NOT reach the operator's real ~/.gambit or the real binary: each
# scenario gets its own $HOME, a GAMBIT_BIN stub that records the probe order and
# fails the lanes the scenario names, and the dead proxy URL for speed.
GH=$(TMPDIR=/tmp mktemp -d)
cat > "$GH/gambit-stub" <<'STUBEOF'
#!/usr/bin/env bash
# Fake gambit: records the probed model id, fails the lane the scenario kills.
model="" prev=""
for a in "$@"; do
  [ "$prev" = "--model" ] && model="$a"
  prev="$a"
done
[ -n "${GAMBIT_STUB_LOG:-}" ] && printf '%s\n' "$model" >> "$GAMBIT_STUB_LOG"
case "${GAMBIT_STUB_FAIL:-}" in
  local)     case "$model" in lmstudio:*) exit 1 ;; esac ;;
  anthropic) case "$model" in anthropic:*) exit 1 ;; esac ;;
  both)      exit 1 ;;
esac
echo "UAP-PROBE-OK"
exit 0
STUBEOF
chmod +x "$GH/gambit-stub"
mkdir -p "$GH/.config/uap" "$GH/.config/opencode" "$GH/.gambit"
cat > "$GH/.config/uap/anthropic-proxy.env" <<'EOF'
PROXY_PORT=4000
PROXY_CONCURRENCY_LIMIT=1
UAP_MODEL_SLOTS=1
PROXY_SESSION_ADMISSION_LIMIT=2
PROXY_CONTEXT_WINDOW=131072
EOF
cat > "$GH/.config/opencode/opencode.json" <<EOF
{ "provider": { "qwen-proxy": { "options": { "apiKey": "$FAKE_TOKEN" } } } }
EOF
# A foreign provider and an operator's own model choice, both of which the sync
# must leave exactly as found.
cat > "$GH/.gambit/config.json" <<EOF
{ "theme": "dark", "providers": { "openrouter": { "apiKey": "sk-or-SANDBOX-KEEP", "baseURL": null } } }
EOF
cat > "$GH/.gambit/model-selection.json" <<'EOF'
{ "modelId": "openrouter/anthropic/keep-me", "reasoningEffort": "high" }
EOF
GLOG="$GH/probes.log"
SKIP_SERVICE_OPS=1 HOME="$GH" GAMBIT_BIN="$GH/gambit-stub" GAMBIT_STUB_LOG="$GLOG" \
  PROXY_URL=http://127.0.0.1:9 DIRECT_URL=http://127.0.0.1:9 \
  DROID_SYNC_LOCK="$GH/droid-sync.lock" \
  bash "$HERE/sync-local-agent-configs.sh" >/dev/null 2>&1 \
  && ok "gambit: run exited 0 with the stub binary" || bad "gambit: run failed"

head -1 "$GLOG" 2>/dev/null | grep -q "^lmstudio:" \
  && ok "gambit: the keyless local lane is probed FIRST" || bad "gambit: local lane not probed first (log: $(head -1 "$GLOG" 2>/dev/null))"
python3 - "$GH/.gambit/config.json" "$GH/.gambit/model-selection.json" "$GH/.gambit/prompts/uap-fleet.md" \
    "$ALIAS" "$ADVID" "$FAKE_TOKEN" <<'PY' && ok "gambit: local lane converged (provider, pin, fleet sheet, foreign config preserved)" \
  || bad "gambit: local-lane assertions failed"
import json, sys
cfg_p, sel_p, prompt_p, alias, adv, token = sys.argv[1:7]
cfg = json.load(open(cfg_p))
lm = cfg["providers"]["lmstudio"]
assert lm["baseURL"] == "http://127.0.0.1:9/v1", lm
assert lm["apiKey"] == token, "proxy token not carried"
assert cfg.get("theme") == "dark", "unrelated settings lost"
orout = cfg["providers"].get("openrouter") or {}
assert orout.get("apiKey") == "sk-or-SANDBOX-KEEP", "foreign provider key clobbered"
assert orout.get("baseURL") is None, "foreign provider baseURL clobbered"
# operator's /model choice is never clobbered
assert json.load(open(sel_p))["modelId"] == "openrouter/anthropic/keep-me", "operator model choice overwritten"
sheet = open(prompt_p).read()
assert alias in sheet, "fleet sheet missing the default lane id"
assert adv in sheet, "fleet sheet missing the registry adapter id"
PY
CFG1=$(cat "$GH/.gambit/config.json")
SKIP_SERVICE_OPS=1 HOME="$GH" GAMBIT_BIN="$GH/gambit-stub" GAMBIT_STUB_LOG="$GLOG" \
  PROXY_URL=http://127.0.0.1:9 DIRECT_URL=http://127.0.0.1:9 \
  DROID_SYNC_LOCK="$GH/droid-sync.lock" \
  bash "$HERE/sync-local-agent-configs.sh" >/dev/null 2>&1 || true
[ "$CFG1" = "$(cat "$GH/.gambit/config.json")" ] \
  && ok "gambit: second run is idempotent (config byte-identical)" || bad "gambit: config drifted on the second run"

# anthropic fallback: the local lane is dead, and the operator owns an lmstudio
# provider of their own — it must survive untouched while the Messages lane lands.
GH2=$(TMPDIR=/tmp mktemp -d)
mkdir -p "$GH2/.config/uap" "$GH2/.config/opencode" "$GH2/.gambit"
cp "$GH/gambit-stub" "$GH2/gambit-stub"
cp "$GH/.config/uap/anthropic-proxy.env" "$GH2/.config/uap/"
cp "$GH/.config/opencode/opencode.json" "$GH2/.config/opencode/"
cat > "$GH2/.gambit/config.json" <<'EOF'
{ "providers": { "lmstudio": { "apiKey": null, "baseURL": "http://127.0.0.1:1234/v1" } } }
EOF
GLOG2="$GH2/probes.log"
SKIP_SERVICE_OPS=1 HOME="$GH2" GAMBIT_BIN="$GH2/gambit-stub" GAMBIT_STUB_LOG="$GLOG2" GAMBIT_STUB_FAIL=local \
  PROXY_URL=http://127.0.0.1:9 DIRECT_URL=http://127.0.0.1:9 \
  DROID_SYNC_LOCK="$GH2/droid-sync.lock" \
  bash "$HERE/sync-local-agent-configs.sh" >/dev/null 2>&1 || true
python3 - "$GH2/.gambit/config.json" "$GH2/.gambit/model-selection.json" "$ALIAS" "$FAKE_TOKEN" <<'PY' \
  && ok "gambit: anthropic lane fallback (own lmstudio untouched, pin + token correct)" \
  || bad "gambit: anthropic-fallback assertions failed"
import json, sys
cfg_p, sel_p, alias, token = sys.argv[1:5]
prov = json.load(open(cfg_p))["providers"]
an = prov["anthropic"]
assert an["baseURL"] == "http://127.0.0.1:9/v1", an
assert an["apiKey"] == token, "anthropic lane lost the proxy token"
assert prov["lmstudio"]["baseURL"] == "http://127.0.0.1:1234/v1", "operator's own lmstudio provider was modified"
assert json.load(open(sel_p))["modelId"] == "anthropic:" + alias
PY
[ "$(head -1 "$GLOG2")" = "lmstudio:$ALIAS" ] && [ "$(sed -n 2p "$GLOG2")" = "anthropic:$ALIAS" ] \
  && ok "gambit: probe order local -> anthropic on the fallback path" || bad "gambit: probe order wrong ($(tr '\n' ',' < "$GLOG2"))"

# both lanes dead: fail-open, nothing written
GH3=$(TMPDIR=/tmp mktemp -d)
mkdir -p "$GH3/.config/uap" "$GH3/.config/opencode" "$GH3/.gambit"
cp "$GH/gambit-stub" "$GH3/gambit-stub"; cp "$GH/.config/uap/anthropic-proxy.env" "$GH3/.config/uap/"
cp "$GH/.config/opencode/opencode.json" "$GH3/.config/opencode/"
printf '{ "providers": {} }\n' > "$GH3/.gambit/config.json"
before=$(cat "$GH3/.gambit/config.json")
SKIP_SERVICE_OPS=1 HOME="$GH3" GAMBIT_BIN="$GH3/gambit-stub" GAMBIT_STUB_LOG="$GH3/probes.log" GAMBIT_STUB_FAIL=both \
  PROXY_URL=http://127.0.0.1:9 DIRECT_URL=http://127.0.0.1:9 \
  DROID_SYNC_LOCK="$GH3/droid-sync.lock" \
  bash "$HERE/sync-local-agent-configs.sh" >/dev/null 2>&1 || true
[ "$before" = "$(cat "$GH3/.gambit/config.json")" ] && [ ! -e "$GH3/.gambit/model-selection.json" ] \
  && [ ! -e "$GH3/.gambit/prompts/uap-fleet.md" ] \
  && ok "gambit: both lanes dead leaves every gambit file untouched" || bad "gambit: wrote config despite both lanes failing"

# no gambit on the box: section skips with nothing written
GH4=$(TMPDIR=/tmp mktemp -d)
mkdir -p "$GH4/.config/uap" "$GH4/.config/opencode"
cp "$GH/.config/uap/anthropic-proxy.env" "$GH4/.config/uap/"; cp "$GH/.config/opencode/opencode.json" "$GH4/.config/opencode/"
SKIP_SERVICE_OPS=1 HOME="$GH4" GAMBIT_BIN="" PROXY_URL=http://127.0.0.1:9 DIRECT_URL=http://127.0.0.1:9 \
  DROID_SYNC_LOCK="$GH4/droid-sync.lock" \
  bash "$HERE/sync-local-agent-configs.sh" >/dev/null 2>&1 || true
[ ! -e "$GH4/.gambit" ] && ok "gambit: absent binary leaves the section fully skipped" || bad "gambit: created .gambit without a binary"
rm -rf "$GH" "$GH2" "$GH3" "$GH4"

echo
[ "$fail" = "0" ] && echo "ALL ASSERTIONS PASSED" || { echo "SOME ASSERTIONS FAILED"; exit 1; }
