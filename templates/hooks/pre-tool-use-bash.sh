#!/usr/bin/env bash
# UAP Dangerous Command Guard — BLOCKING hook
# Event: PreToolUse (matcher: Bash)
# Exit 2 = BLOCK the command. Exit 0 = allow.
# Enforces: iac-pipeline-enforcement, worktree-enforcement, git safety policies.
#
# Fail-open on the hook's own malfunction: an incidental abort (an unguarded
# command failing under set -e — e.g. the retry loop's bare `sleep` under
# fork pressure) must never masquerade as a block decision. The ERR trap
# converts every such abort into exit 0 BEFORE set -e can make it the
# hook's status; the explicit rule blocks below remain the only exit-2
# paths and propagate untouched (`exit N` does not fire ERR).
(
set -euo pipefail
set -E
# Fail-open ONLY while errexit is armed: inside a deliberate `set +e`
# window a failure is being handled by script logic, not aborting. The
# explicit rule blocks below (`exit 2`) never fire ERR and propagate.
trap '[[ $- == *e* ]] && exit 0' ERR

# --- Loop Protection: track frequency of blocking events ---
HOOK_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ -f "${HOOK_DIR}/loop-protection.sh" ]; then
  source "${HOOK_DIR}/loop-protection.sh"
fi

# Read tool input from stdin (JSON)
INPUT=$(cat)

# Extract command from tool_input, with bounded retries. Under a full
# parallel suite (or a busy box) a jq spawn can fail transiently, and a
# fail-open on that would silently allow exactly the edits this guard
# exists to block — measured as the recurring jq '.version = "9.9.9"'
# semver-suite flake (3 strikes on 2026-11-12: two CI runs, one local).
# Fail-open stays the LAST resort for genuinely unparseable input.
CMD=""
for _attempt in 1 2 3 4 5; do
  CMD=$(echo "$INPUT" | jq -r '.tool_input.command // empty' 2>/dev/null || true)
  [ -n "$CMD" ] && break
  sleep 0.05
done

# If we can't determine the command, fail open
if [ -z "$CMD" ]; then
  exit 0
fi

# ─── Worktree Enforcement Opt-Out ───────────────────────────────
# The worktree guards below (direct master commit/push, destructive git
# outside worktrees) only apply when the project mandates worktrees. Setup
# wizard "Worktree isolation" off → .uap.json worktrees.enforce=false and the
# guards stand down. Unreadable/missing config = enforce (backward
# compatible). UAP_NO_WORKTREE=1 is the per-run escape hatch for the
# commit/push guards (the destructive-git guard keys on the config only — it
# is data-loss prevention, not a workflow mandate).
# (The protocol-tag, infra-protect, IaC, force-push, and version-edit guards
# above/below are independent of the worktree workflow and stay on.)
#
# The config lives at the MAIN checkout root and is typically gitignored, so
# worktree checkouts don't carry it: resolve the main root via git-common-dir
# (a linked worktree's toplevel would miss the file and silently re-arm).
# Probe only for git commands — non-git payloads skip the python3 spawn.
_WT_ENFORCE="on"
_WT_CFG="on"
if echo "$CMD" | grep -qE '\bgit\b'; then
  _WT_CWD=$(echo "$INPUT" | jq -r '.cwd // empty' 2>/dev/null || true)
  _WT_COMMON="$(git -C "${_WT_CWD:-.}" rev-parse --path-format=absolute --git-common-dir 2>/dev/null || true)"
  _WT_ROOT=""
  if [ -n "$_WT_COMMON" ]; then
    _WT_ROOT="$(dirname "$_WT_COMMON" 2>/dev/null || true)"
  fi
  if [ -z "$_WT_ROOT" ] || [ ! -d "$_WT_ROOT" ]; then
    _WT_ROOT="$(cd "$HOOK_DIR/../.." 2>/dev/null && pwd || true)"
  fi
  if [ -n "$_WT_ROOT" ]; then
    _WT_CFG="$(python3 -c '
import json, sys
try:
    cfg = json.load(open(sys.argv[1]))
    print("off" if (cfg.get("worktrees") or {}).get("enforce") is False else "on")
except Exception:
    print("on")
' "$_WT_ROOT/.uap.json" 2>/dev/null || echo on)"
    _WT_ENFORCE="$_WT_CFG"
  fi
fi
if [ "${UAP_NO_WORKTREE:-0}" = "1" ]; then
  _WT_ENFORCE="off"
fi

# ─── Protocol Tag Injection Guard ────────────────────────────────
# Reject Bash payloads that still contain standalone protocol tag lines.
# These fragments can appear after malformed tool-call rendering and must
# never reach shell evaluation.
if printf '%s\n' "$CMD" | grep -qE '^\s*</?(tool_call|tool_response|parameter(=[^>]*)?|function(=[^>]*)?|think)\s*>\s*$'; then
  echo "BLOCKED [bash-safety]: Command contains standalone XML/protocol tag lines. Remove tool-call tag artifacts before execution." >&2
  exit 2
fi

# ─── Inference-Infrastructure Protection ────────────────────────
# Observed live (qwen, 2026-07-12): during playtest loops the model ran
# `pkill -9 -f python3` (killed the UAP anthropic proxy) and
# `kill $(lsof -t -i:8080)` (killed llama-server to free the port for its
# own http.server). systemd restarts recover, but each kill = full model
# reload + slot-cache loss. Block kills that can only hit the stack the
# model itself runs on; killing a SPECIFIC process pattern (e.g.
# `pkill -f "python3 -m http.server"`) stays allowed.
INFRA_MSG="BLOCKED [infra-protect]: This command can kill the inference stack you are running on (llama-server :8080 / UAP proxy :4000 / embeddings :8081). Kill only your own processes by SPECIFIC pattern (e.g. pkill -f 'python3 -m http.server 8765') and serve on a port other than 8080/4000/8081."
# 1) Bare-interpreter pkill/killall (pattern matches EVERY python/node proc)
if echo "$CMD" | grep -qE "\b(pkill|killall)\b(\s+-[A-Za-z0-9-]+)*\s+([\"'](python[0-9.]*|node|bun|deno)[\"']|(python[0-9.]*|node|bun|deno)([[:space:]]|;|\||&|$))"; then
  echo "$INFRA_MSG" >&2
  exit 2
fi
# 2) Kill aimed at the inference services by name
if echo "$CMD" | grep -qE "\b(pkill|kill|killall)\b[^|;&]*(llama-server|anthropic_proxy|nomic)"; then
  echo "$INFRA_MSG" >&2
  exit 2
fi
# 3) Kill by critical port (lsof/fuser on 8080/4000/8081)
if echo "$CMD" | grep -qE "\bkill\b[^|;&]*lsof[^|;&]*-i[: ]*(8080|4000|8081)\b|\bfuser\s+(-[A-Za-z]+\s+)*-?k[^|;&]*(8080|4000|8081)/tcp"; then
  echo "$INFRA_MSG" >&2
  exit 2
fi
# 4) Stopping/restarting the inference services via systemctl
if echo "$CMD" | grep -qE "systemctl\s+(--user\s+)?(stop|restart|kill|disable)\s+\S*(uap-llama-server|uap-anthropic-proxy|nomic-embeddings)"; then
  echo "$INFRA_MSG" >&2
  exit 2
fi

# ─── IaC Pipeline Enforcement ───────────────────────────────────
# Block local terraform apply/destroy (policies/iac-pipeline-enforcement.md)
# Allow: terraform fmt, validate, init, plan, output, show, state list, graph
if echo "$CMD" | grep -qiE '\bterraform\s+(apply|destroy)\b'; then
  echo "BLOCKED [iac-pipeline-enforcement]: terraform apply/destroy MUST go through CI/CD pipeline. Local execution is prohibited. Use: terraform fmt, validate, or plan locally. See policies/iac-pipeline-enforcement.md" >&2
  exit 2
fi

# ─── Git Force Push Protection ──────────────────────────────────
# Block force pushes to any branch
if echo "$CMD" | grep -qE 'git\s+push\s+.*--force|git\s+push\s+-f\b|git\s+push\s+.*--force-with-lease'; then
  echo "BLOCKED [git-safety]: Force push is prohibited. Use standard push and resolve conflicts through PRs. If you believe this is necessary, ask the user for explicit approval first." >&2
  exit 2
fi

# ─── Direct Master/Main Commit Protection ───────────────────────
# Block git commit when on master/main AND not inside a worktree
# (skipped when the project opted out of worktree enforcement)
#
# TARGET-AWARE (fixed 2026-11-29, client-reported on the voxel-pagoda arm):
# the guard used to judge ONLY the harness payload cwd. Two defects fell out:
#   1. False block: `cd .worktrees/NNN-slug && git commit ...` — the commit
#      runs INSIDE a worktree, but the harness cwd is the project root, so
#      the check failed the `.worktrees/` substring and blocked a legitimate
#      commit.
#   2. Silent bypass: `git -C <dir> commit ...` — the old trigger regex
#      (`\bgit\s+commit\b`) requires "git" and "commit" to be adjacent, so
#      the -C form never matched the guard at all. Direct master commits
#      slipped through, which is exactly why clients "worked around" the
#      false blocks with `git -C`.
# Fix: derive the git target dir from the command itself (`git -C <dir>`
# wins, else the last `cd <dir>` in the command), fall back to the harness
# cwd, and match the -C form in the trigger.
if [ "$_WT_ENFORCE" != "off" ] && printf '%s' "$CMD" | grep -qE '\bgit\s+commit( |$)|\bgit\s+-C\s+("[^"]*"|[^ |;&]+)\s+commit( |$)'; then
  PROJECT_DIR="${CLAUDE_PROJECT_DIR:-.}"
  CWD=$(echo "$INPUT" | jq -r '.cwd // empty' 2>/dev/null || true)
  CHECK_DIR="${CWD:-$PROJECT_DIR}"

  # The command's own target wins over the harness cwd. `git -C <dir>` is the
  # precise git target; otherwise the last `cd <dir>` in the command is where
  # a chained `git commit` executes. Relative targets resolve against the
  # harness cwd (the base the payload cwd uses); if realpath fails for a not-
  # yet-existing dir, the raw relative string still carries `.worktrees/`.
  # || true: grep exiting 1 (no match) must not trip the fail-open ERR
  # trap under set -e/pipefail — that silently allowed EVERY guarded commit.
  GIT_TARGET=$( (printf '%s' "$CMD" | grep -oE 'git +-C +("[^"]*"|[^ |;&]+)' | tail -1 | sed -E 's/^git +-C +//; s/^"(.*)"$/\1/') || true )
  if [ -n "$GIT_TARGET" ]; then
    CHECK_DIR=$(realpath -m "$GIT_TARGET" 2>/dev/null || printf '%s' "$GIT_TARGET")
  else
    CD_TARGET=$( (printf '%s' "$CMD" | grep -oE '(^|[;&|[:space:]]+)cd +("[^"]*"|[^ ;;&|]+)' | tail -1 | sed -E 's/.*cd +//; s/^"(.*)"$/\1/') || true )
    if [ -n "$CD_TARGET" ]; then
      CHECK_DIR=$(realpath -m "$CD_TARGET" 2>/dev/null || printf '%s' "$CD_TARGET")
    fi
  fi

  # Only block if NOT inside a worktree directory
  if ! echo "$CHECK_DIR" | grep -q '\.worktrees/'; then
    CURRENT_BRANCH=$(git -C "$CHECK_DIR" rev-parse --abbrev-ref HEAD 2>/dev/null || echo "unknown")
    if [ "$CURRENT_BRANCH" = "main" ] || [ "$CURRENT_BRANCH" = "master" ]; then
      # Allow automated version bump commits (message contains "bump version")
      if echo "$CMD" | grep -qE 'chore: bump version|version:patch|version:minor|version:major|version-bump'; then
        exit 0
      fi
      echo "BLOCKED [worktree-enforcement]: Direct commits to ${CURRENT_BRANCH} are prohibited. Create a worktree first: uap worktree create <slug>. See policies/worktree-enforcement.md" >&2
      exit 2
    fi
  fi
fi

# ─── Direct Push to Master/Main Protection ──────────────────────
# Block git push targeting main/master directly (not through PR)
# (skipped when the project opted out of worktree enforcement)
if [ "$_WT_ENFORCE" != "off" ] && echo "$CMD" | grep -qE '\bgit\s+push\b'; then
  # Block explicit pushes to main/master
  if echo "$CMD" | grep -qE '\bgit\s+push\s+(origin\s+)?(main|master)\b'; then
    # Allow push after version bump (git push && git push --tags pattern)
    if echo "$CMD" | grep -qE 'git\s+push\s+--tags|git\s+push\s*&&\s*git\s+push\s+--tags'; then
      exit 0
    fi
    echo "BLOCKED [worktree-enforcement]: Direct push to main/master is prohibited. Use: uap worktree pr <id> to create a PR instead. See policies/worktree-enforcement.md" >&2
    exit 2
  fi
fi

# ─── Destructive Git Operations ─────────────────────────────────
# Block git reset --hard and git clean -f outside worktrees
# (keys on the project config only — data-loss prevention, not a per-run
# workflow choice, so UAP_NO_WORKTREE does not stand it down)
if [ "$_WT_CFG" != "off" ] && echo "$CMD" | grep -qE '\bgit\s+reset\s+--hard\b|\bgit\s+clean\s+-[a-z]*f'; then
  CWD=$(echo "$INPUT" | jq -r '.cwd // empty' 2>/dev/null || true)
  if ! echo "${CWD:-.}" | grep -q '\.worktrees/'; then
    echo "BLOCKED [git-safety]: Destructive git operations (reset --hard, clean -f) are prohibited outside worktrees. These can destroy uncommitted work in the project root." >&2
    exit 2
  fi
fi

# ─── Manual Version Edit Protection ─────────────────────────────
# Block direct edits to package.json version field via sed/awk/jq.
#
# Scoped to a single shell STATEMENT. Matching across the whole command line
# meant any sed/awk anywhere plus `package.json` and `version` anywhere later
# tripped it, so reading the version alongside unrelated text munging was
# refused:  `curl ... | sed 's/^/x/'; node -p "require('./package.json').version"`
# That is a READ. Splitting on ; && || | and newline keeps every real edit
# (each has sed/awk/jq and package.json inside one statement) and drops the
# cross-statement coincidence. Verified against both corpora before and after.
#
# Evaluated with BUILT-INS ONLY: parameter expansion for the statement split,
# [[ =~ ]] for the match. An earlier `printf | tr | grep -qE` pipeline looked
# equivalent but had a load-shaped hole: in an `if` condition a grep that fails
# to spawn (exit 2/126/127 under fork pressure) is indistinguishable from a
# no-match (exit 1), so the rule silently failed OPEN under the full parallel
# suite — the canary still refused, so it looked like a genuine allow. That was
# the recurring semver-suite flake (3 strikes on 2026-11-12: two CI runs, one
# local version-bump gate). Zero forks here means no spawn can hiccup, and no
# pipeline stage can mask a match.
_semv_split="${CMD//[;|&]/$'\n'}"
_semv_a='(sed|awk).*package\.json.*version'
_semv_b='(sed|awk).*version.*package\.json'
_semv_c='jq.*\.version.*package\.json'
_semv_hit=""
while IFS= read -r _semv_stmt; do
  if [[ "$_semv_stmt" =~ $_semv_a || "$_semv_stmt" =~ $_semv_b || "$_semv_stmt" =~ $_semv_c ]]; then
    _semv_hit="yes"
    break
  fi
done <<< "$_semv_split"
if [ -n "$_semv_hit" ]; then
  echo "BLOCKED [semver-versioning]: Manual package.json version edits are prohibited. Use: npm run version:patch, version:minor, or version:major. See policies/semver-versioning.md" >&2
  exit 2
fi

# Command allowed
exit 0
)

# Propagate the subshell's decision: 0 (allow, or fail-open abort) or 2
# (explicit rule block). Any other status is impossible by construction.
exit $?
