#!/usr/bin/env bash
# UAP Completion Gate + Session Cleanup — Stop hook
# Event: Stop
# Checks completion gates and cleans up session state.
# Exit 2 = BLOCK stop (force agent to continue). Exit 0 = allow stop.
# Enforces: completion-gate, mandatory-testing-deployment policies.
#
# Fail-open on the hook's own malfunction: an incidental abort (an unguarded
# command failing under set -e — transient contention, a missing binary)
# must never block the agent. The ERR trap converts every such abort into
# exit 0 BEFORE set -e can make it the hook's status; the explicit gate
# blocks below remain the only exit-2 paths and propagate untouched
# (`exit N` does not fire ERR).
(
set -euo pipefail
set -E
# Fail-open ONLY while errexit is armed: inside the script's deliberate
# `set +e` windows (the verify gate inspects RCs by hand) a failure is
# being handled, not aborting — the trap must not touch it. `exit N` never
# fires ERR, so the explicit exit-2 gate blocks propagate untouched.
trap '[[ $- == *e* ]] && exit 0' ERR

# Emit a block verdict on BOTH streams. Claude Code takes a Stop block reason
# from stdout; gambit reads it from stderr ONLY ("2 says no and gives the
# reason on stderr"), so a stdout-only block shows the model nothing but
# "The hook gave no reason" and the agent cannot act on the verdict.
_uap_block_reason() {
  printf '%s\n' "$1"
  printf '%s\n' "$1" >&2
}

# --- Re-entrancy guard (canonical Claude Code Stop-hook contract) ---
# Claude Code sets `stop_hook_active: true` on the Stop payload when the session
# is ALREADY continuing *because this hook blocked once*. Blocking again on that
# re-entry forces an unbounded Stop→continue→Stop loop, so we must relent. Read
# the payload from stdin (a pipe under Claude Code) and allow the stop. Tolerate
# absent/other stdin (a TTY or a harness that sends no payload) — never block.
STOP_HOOK_PAYLOAD=""
if [ ! -t 0 ]; then
  STOP_HOOK_PAYLOAD="$(cat 2>/dev/null || true)"
fi
if printf '%s' "$STOP_HOOK_PAYLOAD" | grep -Eq '"stop_hook_active"[[:space:]]*:[[:space:]]*true'; then
  exit 0
fi

# --- Loop Protection ---
HOOK_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ -f "${HOOK_DIR}/loop-protection.sh" ]; then
  source "${HOOK_DIR}/loop-protection.sh"
  if lp_should_suppress "stop"; then
    exit 0
  fi
  # Advance the per-session counter so the circuit-breaker can bound a runaway
  # Stop loop. Without this call the counter stays 0 and the guard is inert.
  lp_record_invocation "stop" 2>/dev/null || true
fi

PROJECT_DIR="${CLAUDE_PROJECT_DIR:-${FACTORY_PROJECT_DIR:-${CURSOR_PROJECT_DIR:-.}}}"
DB_PATH="${PROJECT_DIR}/agents/data/memory/short_term.db"
COORD_DB="${PROJECT_DIR}/agents/data/coordination/coordination.db"

# ─── Detect if code was changed (main repo + linked worktrees) ───
CODE_CHANGED="false"
TS_CHANGED="false"
RENDERED_CHANGED="false"
TEST_FILES_CHANGED="false"
UNCOMMITTED_CHANGES="false"

# Filter out UAP/agent scaffolding paths so read-only sessions with untracked
# hook/policy/agent files never false-trigger code-changed verification.
SCAFFOLD_RE='^(\.factory/|\.claude/|\.codex/|\.cursor/|\.agents/|\.opencode/|\.forge/|\.policy-tools/|\.uap/|agents/|opencode\.json$|\.mcp\.json$|AGENTS\.md$|CLAUDE\.md$)'
SOURCE_EXT_RE='\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|py|go|rs|html|htm|css|scss|vue|svelte|java|kt|c|cc|cpp|h|hpp|rb|php|sh|sql|cs)$'
TEST_FILE_RE='((^|/)(test/|tests/|__tests__/|spec/)|(\.(test|spec)\.|_test\.|test_))'

_collect_filtered_changes() {
  local dir="$1"
  local cf sf uf combined
  cf=$(git -C "$dir" diff --name-only HEAD 2>/dev/null || true)
  sf=$(git -C "$dir" diff --cached --name-only 2>/dev/null || true)
  uf=$(git -C "$dir" ls-files --others --exclude-standard 2>/dev/null || true)
  combined=$(printf '%s\n%s\n%s\n' "$cf" "$sf" "$uf" | sed '/^[[:space:]]*$/d' | grep -Ev "$SCAFFOLD_RE" || true)
  printf '%s' "$combined"
}

CHANGED_FILES=$(git -C "$PROJECT_DIR" diff --name-only HEAD 2>/dev/null | grep -Ev "$SCAFFOLD_RE" || true)
STAGED_FILES=$(git -C "$PROJECT_DIR" diff --cached --name-only 2>/dev/null | grep -Ev "$SCAFFOLD_RE" || true)
UNTRACKED_FILES=$(git -C "$PROJECT_DIR" ls-files --others --exclude-standard 2>/dev/null | grep -Ev "$SCAFFOLD_RE" || true)

ROOT_CHANGES=$(_collect_filtered_changes "$PROJECT_DIR")
ALL_CHANGES="$ROOT_CHANGES"
VERIFY_DIRS=()

if [ -n "$ROOT_CHANGES" ]; then
  UNCOMMITTED_CHANGES="true"
  if printf '%s\n' "$ROOT_CHANGES" | grep -qE "$SOURCE_EXT_RE"; then
    CODE_CHANGED="true"
    VERIFY_DIRS+=("$PROJECT_DIR")
  fi
fi

# Scan linked git worktrees (e.g. .worktrees/*) so worktree sessions are NOT
# invisible to completion & runtime verification gates.
MAIN_REAL="$(cd "$PROJECT_DIR" 2>/dev/null && pwd -P || printf '%s' "$PROJECT_DIR")"
while IFS= read -r wt_line; do
  case "$wt_line" in
    "worktree "*)
      wt_path="${wt_line#worktree }"
      if [ -n "$wt_path" ] && [ -d "$wt_path" ]; then
        wt_real="$(cd "$wt_path" 2>/dev/null && pwd -P || printf '%s' "$wt_path")"
        if [ "$wt_real" != "$MAIN_REAL" ]; then
          wt_changes=$(_collect_filtered_changes "$wt_path")
          if [ -n "$wt_changes" ]; then
            UNCOMMITTED_CHANGES="true"
            ALL_CHANGES=$(printf '%s\n%s\n' "$ALL_CHANGES" "$wt_changes")
            if printf '%s\n' "$wt_changes" | grep -qE "$SOURCE_EXT_RE"; then
              CODE_CHANGED="true"
              VERIFY_DIRS+=("$wt_path")
            fi
          fi
          # Committed-but-unmerged round work: a worktree whose HEAD carries
          # commits absent from the main checkout still holds the active
          # round's artifact. Without this, a client that commits between
          # verify rounds drops out of VERIFY_DIRS entirely and the stop gate
          # grades the bare project root instead — measured as the false
          # "no verifiable gates detected" fail-closed block loop on the
          # voxel-pagoda-basalt-inkling-2 arm (2026-11-29).
          wt_head="$(git -C "$wt_path" rev-parse HEAD 2>/dev/null || true)"
          if [ -n "$wt_head" ] && ! git -C "$PROJECT_DIR" merge-base --is-ancestor "$wt_head" HEAD >/dev/null 2>&1; then
            wt_ahead="$(git -C "$PROJECT_DIR" rev-list --count "HEAD..${wt_head}" 2>/dev/null || echo 0)"
            if [ "${wt_ahead:-0}" -gt 0 ]; then
              wt_base="$(git -C "$PROJECT_DIR" merge-base HEAD "$wt_head" 2>/dev/null || true)"
              wt_committed=""
              if [ -n "$wt_base" ]; then
                wt_committed="$(git -C "$wt_path" diff --name-only "$wt_base" "$wt_head" 2>/dev/null | grep -Ev "$SCAFFOLD_RE" || true)"
              fi
              if [ -n "$wt_committed" ]; then
                ALL_CHANGES=$(printf '%s\n%s\n' "$ALL_CHANGES" "$wt_committed")
                if printf '%s\n' "$wt_committed" | grep -qE "$SOURCE_EXT_RE"; then
                  CODE_CHANGED="true"
                fi
              fi
              case " ${VERIFY_DIRS[*]-} " in
                *" $wt_path "*) ;;
                *) VERIFY_DIRS+=("$wt_path") ;;
              esac
            fi
          fi
        fi
      fi
      ;;
  esac
done < <(git -C "$PROJECT_DIR" worktree list --porcelain 2>/dev/null || true)

if [ -n "$ALL_CHANGES" ]; then
  if printf '%s\n' "$ALL_CHANGES" | grep -qE '\.tsx?$'; then
    TS_CHANGED="true"
  fi
  if printf '%s\n' "$ALL_CHANGES" | grep -qE '\.html?$'; then
    RENDERED_CHANGED="true"
  fi
  if printf '%s\n' "$ALL_CHANGES" | grep -qE "$TEST_FILE_RE"; then
    TEST_FILES_CHANGED="true"
  fi
fi

if [ "${#VERIFY_DIRS[@]}" -eq 0 ]; then
  VERIFY_DIRS+=("$PROJECT_DIR")
fi

# ─── Completion Gate Checklist ───────────────────────────────────
output=""
warnings=0

if [ "$CODE_CHANGED" = "true" ]; then
  output+="## COMPLETION GATE CHECKLIST"$'\n'
  output+=""$'\n'

  # npm-shaped gates (tests/dist/version-bump) only apply to npm projects.
  # Web-artifact arms (e.g. single-file three.js rounds in a worktree) have no
  # package.json at the graded root; warning "run npm run build / version:patch"
  # there is noise the client cannot act on.
  HAS_PKG="false"
  if [ -f "$PROJECT_DIR/package.json" ] || [ -f "$(git -C "$PROJECT_DIR" rev-parse --show-toplevel 2>/dev/null)/package.json" ]; then
    HAS_PKG="true"
  fi

  # Gate 1: New tests written (npm projects only)
  if [ "$HAS_PKG" = "false" ]; then
    output+="[INFO] Web-artifact round (no package.json) — npm test/build/version gates not applicable"$'\n'
  elif [ "$TEST_FILES_CHANGED" = "true" ]; then
    output+="[PASS] New test files modified/added"$'\n'
  else
    output+="[WARN] No test files modified — completion-gate requires 2+ new tests for code changes"$'\n'
    warnings=$((warnings + 1))
  fi

  # Gate 2: Build check (heuristic — check if dist/ is newer than last src change)
  if [ "$HAS_PKG" = "true" ]; then
    if [ -d "${PROJECT_DIR}/dist" ]; then
      DIST_TIME=$(stat -c %Y "${PROJECT_DIR}/dist" 2>/dev/null || echo "0")
      SRC_TIME=$(find "${PROJECT_DIR}/src" -name "*.ts" -newer "${PROJECT_DIR}/dist" -print -quit 2>/dev/null)
      if [ -z "$SRC_TIME" ]; then
        output+="[PASS] Build appears up-to-date (dist/ newer than src/)"$'\n'
      else
        output+="[WARN] Build may be stale — run 'npm run build' to verify"$'\n'
        warnings=$((warnings + 1))
      fi
    else
      output+="[WARN] No dist/ directory — run 'npm run build'"$'\n'
      warnings=$((warnings + 1))
    fi
  fi

  # Gate 3: Uncommitted changes
  if [ -n "$STAGED_FILES" ] || [ -n "$CHANGED_FILES" ]; then
    output+="[WARN] Uncommitted changes detected — commit or stash before version bump"$'\n'
    warnings=$((warnings + 1))
  fi

  # Gate 4: Version bump check (was package.json version changed?) (npm only)
  if [ "$HAS_PKG" = "true" ]; then
    VERSION_BUMPED="false"
    if echo "$ALL_CHANGES" | grep -q "package.json"; then
      # Check if version field actually changed
      VERSION_DIFF=$(git -C "$PROJECT_DIR" diff HEAD -- package.json 2>/dev/null | grep -E '^\+.*"version"' || true)
      if [ -n "$VERSION_DIFF" ]; then
        VERSION_BUMPED="true"
      fi
    fi
    if [ "$VERSION_BUMPED" = "true" ]; then
      output+="[PASS] Version bump detected in package.json"$'\n'
    else
      output+="[WARN] No version bump — run 'npm run version:patch/minor/major' before claiming done"$'\n'
      warnings=$((warnings + 1))
    fi
  fi

  output+=""$'\n'

  if [ "$warnings" -gt 0 ]; then
    output+="$warnings completion gate warning(s). Review policies/completion-gate.md before claiming task done."$'\n'
  else
    output+="All completion gates appear satisfied."$'\n'
  fi
fi

# ─── Session Cleanup ─────────────────────────────────────────────
# Store session marker in memory DB
if [ -f "$DB_PATH" ]; then
  TIMESTAMP=$(date -u +"%Y-%m-%dT%H:%M:%SZ")
  sqlite3 "$DB_PATH" "
    INSERT OR IGNORE INTO memories (timestamp, type, content)
    VALUES ('$TIMESTAMP', 'action', '[session-end] Agent stopping at $TIMESTAMP. Code changed: $CODE_CHANGED, Tests: $TEST_FILES_CHANGED, Warnings: $warnings');
  " 2>/dev/null || true
fi

# Mark agent as completed in coordination DB
if [ -f "$COORD_DB" ]; then
  # Complete all active announcements for agents from this session
  sqlite3 "$COORD_DB" "
    UPDATE work_announcements SET completed_at = datetime('now')
    WHERE completed_at IS NULL AND agent_id IN (
      SELECT id FROM agent_registry
      WHERE status = 'active' AND last_heartbeat >= datetime('now', '-5 minutes')
    );
    DELETE FROM work_claims WHERE agent_id IN (
      SELECT id FROM agent_registry
      WHERE status = 'active' AND last_heartbeat >= datetime('now', '-5 minutes')
    );
    UPDATE agent_registry SET status = 'completed'
    WHERE status = 'active' AND last_heartbeat >= datetime('now', '-5 minutes');
  " 2>/dev/null || true
fi

# Output the checklist (informational — shown to model)
if [ -n "$output" ]; then
  echo "$output"
fi

# ─── Runtime execution gate (HARD block) ─────────────────────────
# The checklist above is advisory. This is the one hard gate: when code changed,
# prove the artifact actually RUNS before the session may finish. Catches the
# crash-class bugs (TDZ ReferenceError, undefined globals, import throws) that
# static checks miss — exactly the failure that shipped in agentic sessions that
# bypass `uap deliver`. Cheap by design (--runtime-only runs just the execution
# gate, not the full test suite). Fails OPEN on any infra problem so it can only
# ever block on a genuine runtime failure, never on its own malfunction.
# Opt out with UAP_VERIFY_ON_STOP=0.
if [ "$CODE_CHANGED" = "true" ] && [ "${UAP_VERIFY_ON_STOP:-1}" != "0" ] && command -v uap >/dev/null 2>&1; then
  set +e
  # Version-skew guard: an older global `uap` without the `verify` subcommand
  # would exit non-zero (looking like a gate failure). Only proceed if `verify`
  # actually exists, so a stale CLI fails OPEN instead of false-blocking.
  uap verify --help >/dev/null 2>&1
  VERIFY_SUPPORTED=$?
  VERIFY_RC=0
  if [ "$VERIFY_SUPPORTED" = "0" ]; then
    # Portable timeout wrapper: GNU coreutils ships `timeout` (Linux), macOS
    # ships it as `gtimeout`, and minimal shells may lack both. Default 45s
    # (+ 5s kill grace = 50s max) so verification always completes cleanly
    # inside a 60s harness Stop-hook budget instead of being SIGKILLed mid-run.
    # Override via UAP_STOP_VERIFY_TIMEOUT.
    STOP_VERIFY_TIMEOUT="${UAP_STOP_VERIFY_TIMEOUT:-45}"
    case "$STOP_VERIFY_TIMEOUT" in ''|*[!0-9]*) STOP_VERIFY_TIMEOUT=45 ;; esac
    if [ "$STOP_VERIFY_TIMEOUT" -le 0 ]; then
      STOP_VERIFY_TIMEOUT=45
    fi
    if command -v timeout >/dev/null 2>&1; then
      TIMEOUT_WRAP="timeout -k 5 ${STOP_VERIFY_TIMEOUT}"
    elif command -v gtimeout >/dev/null 2>&1; then
      TIMEOUT_WRAP="gtimeout -k 5 ${STOP_VERIFY_TIMEOUT}"
    else
      TIMEOUT_WRAP=""
    fi
    # set +e: a failing command substitution under `set -e` would abort the hook
    # (allowing stop) before we can inspect the code and decide to block.
    # NOT --strict: strict upgrades "no runnable artifact detected" (a vacuous,
    # nothing-to-run project — every fresh/empty install) from a SKIP (RC 0) into
    # a hard failure (RC 1), which would exit 2 forever. Non-strict returns RC 1
    # ONLY on a genuine runtime failure, which is the sole case we want to block.
    # User-path gate (P3): when delivery.userValidation is on and the last
    # validation report is missing/stale/failed for the CURRENT tree, the
    # done-claim must re-prove the critical user journeys through the real
    # client. Fresh-pass reports skip the cost entirely. Version-skew guard:
    # only pass the flag when this uap build knows it, so an older CLI fails
    # OPEN instead of erroring on an unknown option.
    UV_AUTO=""
    if uap verify --help 2>/dev/null | grep -q 'user-paths-auto'; then
      UV_AUTO="--user-paths-auto"
    fi
    # --acceptance-auto: also judge requirements-completeness against the agent's
    # plan of record (fails open with no spec/model; blocks under max/strict
    # fidelity), so a DONE claim from ANY agent — not just deliver — must meet the
    # declared requirements. Version-skew guarded like UV_AUTO above.
    ACC_AUTO=""
    if uap verify --help 2>/dev/null | grep -q 'acceptance-auto'; then
      ACC_AUTO="--acceptance-auto"
    fi
    VERIFY_OUT=""
    VERIFY_RC=0
    # Visual-inclusive verify for rendered-deliverable builds: when the
    # changed set is rendered pages (html) with NO buildable TS/JS, the
    # default verify set is execution + VISUAL — headless Chromium renders
    # the entry pages (WebGL2/SwiftShader), flags blank/static/error frames,
    # and under fidelity max measures the tier axes (the same visual gate
    # `uap verify` exposes manually). Seconds, well inside the budget.
    # Code builds keep --runtime-only: their default verify runs the
    # build/test rungs — minutes, beyond the 45s Stop-hook budget. Measured
    # need (2026-11-28, voxel-pagoda arms): the stop seam proved "it runs"
    # but never "it renders" — arms could end rounds with a broken render
    # while the visual gate existed unused at the stop seam.
    RUNTIME_ONLY_FLAG="--runtime-only"
    if [ "$RENDERED_CHANGED" = "true" ] && [ "$TS_CHANGED" = "false" ]; then
      RUNTIME_ONLY_FLAG=""
    fi
    for target_dir in "${VERIFY_DIRS[@]}"; do
      ONE_OUT="$(cd "$target_dir" && $TIMEOUT_WRAP uap verify $RUNTIME_ONLY_FLAG $UV_AUTO $ACC_AUTO --dir "$target_dir" 2>&1)"
      ONE_RC=$?
      if [ -n "$ONE_OUT" ]; then
        if [ -n "$VERIFY_OUT" ]; then
          VERIFY_OUT="${VERIFY_OUT}"$'\n'"--- verify (${target_dir}) ---"$'\n'"${ONE_OUT}"
        else
          VERIFY_OUT="$ONE_OUT"
        fi
      fi
      if [ "$ONE_RC" = "1" ]; then
        VERIFY_RC=1
        break
      elif [ "$ONE_RC" != "0" ] && [ "$VERIFY_RC" = "0" ]; then
        VERIFY_RC=$ONE_RC
      fi
    done
    # Evidence for the `escalate` delivery mode: a red verify counts toward the
    # "escalate to deliver" threshold, a green one clears it. Best-effort.
    TRACKER="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/escalation_tracker.py"
    if [ -f "$TRACKER" ]; then
      if [ "$VERIFY_RC" = "1" ]; then
        (cd "$PROJECT_DIR" && UAP_MAIN_ROOT="$PROJECT_DIR" python3 "$TRACKER" fail --source stop --detail "$(printf '%s' "$VERIFY_OUT" | tail -c 1200)" >/dev/null 2>&1) || true
      elif [ "$VERIFY_RC" = "0" ]; then
        (cd "$PROJECT_DIR" && UAP_MAIN_ROOT="$PROJECT_DIR" python3 "$TRACKER" pass --source stop >/dev/null 2>&1) || true
      fi
    fi
  fi
  set -e
  # A green verify (or a gate that never ran) resets the consecutive-block
  # counter below — a fresh red streak starts from zero.
  if [ "$VERIFY_RC" = "0" ]; then
    rm -f "${PROJECT_DIR}/.uap/stop-gate/blocks" 2>/dev/null || true
  fi
  # RC 1 = a REAL gate failure (code is broken) → block. Everything else fails
  # OPEN: RC 3 = infra (gate timed out / couldn't spawn), 124 = outer timeout,
  # 127 = missing, any other = internal — none should ever wedge a session.
  if [ "$VERIFY_RC" = "1" ]; then
    # Bounded consecutive-block relief. The re-entrancy guard at the top
    # relents only when the harness sends stop_hook_active:true (the Claude
    # Code contract). Harnesses that send no Stop payload (observed: Factory
    # Droid on pay2u, 2026-10-18) never trip that guard, so a persistently-red
    # gate — e.g. max-fidelity interaction fail-closed on a repo with entry
    # pages but no manifest — became an unbounded Stop→continue→Stop loop:
    # exactly the wedge this hook's fail-open design promises cannot happen.
    # Count consecutive RC-1 blocks per project; relent (allow the stop, with
    # the red verdict still on record) after UAP_STOP_BLOCK_LIMIT (default 3).
    # A block older than an hour starts a fresh count: the counter tracks a
    # LOOP, not history — a new session gets a fresh budget.
    mkdir -p "${PROJECT_DIR}/.uap/stop-gate" 2>/dev/null || true
    BLOCK_FILE="${PROJECT_DIR}/.uap/stop-gate/blocks"
    BLOCK_COUNT=0
    BLOCK_TS=0
    if [ -f "$BLOCK_FILE" ]; then
      BLOCK_COUNT="$(head -1 "$BLOCK_FILE" 2>/dev/null || echo 0)"
      BLOCK_TS="$(tail -1 "$BLOCK_FILE" 2>/dev/null || echo 0)"
    fi
    case "$BLOCK_COUNT" in ''|*[!0-9]*) BLOCK_COUNT=0 ;; esac
    case "$BLOCK_TS" in ''|*[!0-9]*) BLOCK_TS=0 ;; esac
    NOW="$(date +%s 2>/dev/null || echo 0)"
    case "$NOW" in ''|*[!0-9]*) NOW=0 ;; esac
    if [ "$NOW" -gt 0 ] && [ "$((NOW - BLOCK_TS))" -gt 3600 ]; then
      BLOCK_COUNT=0
    fi
    BLOCK_LIMIT="${UAP_STOP_BLOCK_LIMIT:-3}"
    case "$BLOCK_LIMIT" in ''|*[!0-9]*) BLOCK_LIMIT=3 ;; esac
    if [ "$BLOCK_COUNT" -ge "$BLOCK_LIMIT" ]; then
      echo ""
      echo "## RUNTIME/USER-PATH GATE still red after $BLOCK_COUNT consecutive blocks — allowing stop so the session cannot wedge. The verdict above stays on record; fix the failure in a follow-up session. (Bound: UAP_STOP_BLOCK_LIMIT=$BLOCK_LIMIT; full bypass: UAP_VERIFY_ON_STOP=0.)"
      exit 0
    fi
    printf '%s\n%s\n' "$((BLOCK_COUNT + 1))" "$NOW" > "$BLOCK_FILE" 2>/dev/null || true
    # The block reason goes to BOTH streams. Claude Code reads a Stop block off
    # stdout; gambit reads it ONLY off stderr ("2 says no and gives the reason on
    # stderr") and otherwise shows the model the useless "The hook gave no
    # reason." — live 2026-12-30, where the agent could not act on the verdict
    # and gambit's stop_hook_active guard let the second stop end the session.
    _uap_block_reason "$(
      echo ""
      echo "## RUNTIME/USER-PATH GATE FAILED — the code does not run or does not work for a real user"
      echo "$VERIFY_OUT"
      echo ""
      echo "Fix the runtime error above before finishing. (Set UAP_VERIFY_ON_STOP=0 to bypass.)"
    )"
    exit 2
  fi
fi

# ─── Hands-free completion gate (HARD block) ─────────────────────
# `uap handsfree stop-check` is the ledger-backed Stop enforcement lever
# (handsfree.ts "Option A"): block while the completion ledger has remaining
# items, so a hands-free build cannot end its session mid-build. It was fully
# implemented and unit-tested but never wired into any hook (fixed 2026-11-28,
# PR #988; measured on the voxel-pagoda-basalt-inkling-1 fleet arm: rounds
# stopped after one build pass with the artifact's quality gates unconverged).
# Runs AFTER the runtime/visual verify gate, deliberately: the measured
# artifact verdict is the higher-priority guidance — a mid-build stop with a
# failing render must show the FAILING AXES, not plan advice — and the
# completion gate must never mask the verify gate on the initial stop.
# The stop-check decision is already bounded (stop_hook_active respected —
# also by this hook's own guard above; block caps + stagnation give-up +
# pre-ledger nudge cap inside), so this wiring cannot wedge a session.
# RC 2 = block (message on stderr); EVERY other RC — including 1 from an
# older CLI without the subcommand — fails OPEN.
if command -v uap >/dev/null 2>&1; then
  set +e
  HF_OUT="$( cd "$PROJECT_DIR" 2>/dev/null && printf '%s' "$STOP_HOOK_PAYLOAD" | timeout 10 uap handsfree stop-check 2>&1 )"
  HF_RC=$?
  set -e
  if [ -n "$HF_OUT" ] && [ "$HF_RC" != "2" ]; then
    # Allow-path messages (e.g. the bounded give-up notice) — informational.
    printf '%s\n' "$HF_OUT"
  fi
  if [ "$HF_RC" = "2" ]; then
    _uap_block_reason "$(
      echo ""
      echo "## BUILD-COMPLETION GATE — the hands-free build is not done"
      echo "$HF_OUT"
      echo ""
      echo "Finish the remaining ledger items before stopping. (Bounded: block caps + stagnation give-up; the hook relents rather than wedges.)"
    )"
    exit 2
  fi
fi

# Allow stop (exit 0) — completion-gate checklist uses warnings, not hard blocks;
# the runtime execution gate above is the sole hard block.
exit 0
)

# Propagate the subshell's decision: 0 (allow, or fail-open abort) or 2
# (explicit gate block). Any other status is impossible by construction.
exit $?
