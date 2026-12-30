#!/usr/bin/env bash
# uap-policy-gate: invoke executable UAP policy enforcers for the current tool call.
# Reads hook payload on stdin (JSON). Exit 0 = allow, 2 = block (stderr becomes feedback).
set -euo pipefail

PAYLOAD="$(cat)"
HOOK_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# Resolve two roots:
#   CHECKOUT_ROOT — the current working tree (a worktree under .worktrees/, or the
#                   main checkout). git-based enforcers run their `git diff` here.
#   MAIN_ROOT     — the main checkout that holds RUNTIME data. policies.db and the
#                   .policy-tools/ enforcers live ONLY here (policies.db is gitignored
#                   and is never copied into worktrees).
# Previously the DB path was resolved against the checkout root, so when a tool ran
# from inside a worktree the gate found no policies.db and silently skipped ALL
# policy enforcement. Anchor DB + enforcer paths to MAIN_ROOT to fix that, while
# keeping the enforcer working directory on the actual working tree.
# Resolve the working tree the operation TARGETS, not just the hook's own cwd.
# For a Bash op the command usually `cd`s into a worktree before running git, but
# this hook fires BEFORE that cd — so using the hook's cwd yielded the MAIN
# checkout and made git-diff enforcers (expert-review, local-build) reason about
# the wrong branch on compound `cd worktree && git ...` commands. Prefer, in
# order: a leading `cd <path>` in the command, the payload's invocation cwd, then
# git-toplevel from the hook's cwd.
_CD_TARGET="$(UAP_PAYLOAD="$PAYLOAD" python3 - <<'PYEOF'
import json, os, re
try:
    d = json.loads(os.environ.get("UAP_PAYLOAD") or "{}")
    ti = d.get("tool_input") or d.get("args") or {}
    cmd = ti.get("command") or ""
    m = re.match(r'\s*cd\s+(?:"([^"]+)"|\x27([^\x27]+)\x27|([^\s;&|]+))', cmd)
    print((m.group(1) or m.group(2) or m.group(3)) if m else "")
except Exception:
    print("")
PYEOF
)"
_PAYLOAD_CWD="$(UAP_PAYLOAD="$PAYLOAD" python3 - <<'PYEOF'
import json, os
try:
    print(json.loads(os.environ.get("UAP_PAYLOAD") or "{}").get("cwd") or "")
except Exception:
    print("")
PYEOF
)"
# F4 (deliver-hardening 2026-07-13): a path-carrying op (Edit/Write/Read/…)
# must be judged by the TARGET file's repo, not by the hook's cwd. Before this,
# MAIN_ROOT came only from cwd, so a cross-repo edit applied THIS repo's
# posture and recorded compliance state in the wrong .uap — the target repo's
# policies never ran at all. Prefer the file_path's git toplevel; the cwd
# chain below remains the fallback for path-less ops (Bash, Task, …).
_FP_TARGET="$(UAP_PAYLOAD="$PAYLOAD" python3 - <<'PYEOF'
import json, os
try:
    d = json.loads(os.environ.get("UAP_PAYLOAD") or "{}")
    ti = d.get("tool_input") or d.get("args") or {}
    # Same key set as the self-protect extractor below: harnesses differ
    # (file_path vs filePath vs target/…), and an op whose path key this list
    # misses anchors on cwd — the exact cross-repo mis-attribution F4 fixes.
    for k in ("file_path", "path", "filePath", "target", "filename", "file"):
        v = ti.get(k)
        if isinstance(v, str) and v:
            print(v)
            break
    else:
        print("")
except Exception:
    print("")
PYEOF
)"
CHECKOUT_ROOT=""
if [[ -n "$_FP_TARGET" ]]; then
  _fp="$_FP_TARGET"
  # A relative file_path resolves against the agent's cwd, not the hook's.
  [[ "$_fp" != /* ]] && _fp="${_PAYLOAD_CWD:-$PWD}/$_fp"
  # Walk to the nearest EXISTING ancestor: a Write into a not-yet-created
  # directory (other-repo/newdir/file.ts) fails `[[ -d ]]` at dirname and
  # would otherwise fall through to the cwd chain — re-introducing the
  # cross-repo mis-attribution for exactly the "new file in another repo"
  # case (review fix).
  _fp_dir="$(dirname -- "$_fp")"
  while [[ ! -d "$_fp_dir" && "$_fp_dir" != "/" ]]; do
    _fp_dir="$(dirname -- "$_fp_dir")"
  done
  if [[ -d "$_fp_dir" ]]; then
    _top="$(git -C "$_fp_dir" rev-parse --show-toplevel 2>/dev/null || true)"
    [[ -n "$_top" ]] && CHECKOUT_ROOT="$_top"
  fi
fi
if [[ -z "$CHECKOUT_ROOT" ]]; then
  for _cand in "$_CD_TARGET" "$_PAYLOAD_CWD"; do
    [[ -z "$_cand" || ! -d "$_cand" ]] && continue
    _top="$(git -C "$_cand" rev-parse --show-toplevel 2>/dev/null || true)"
    [[ -n "$_top" ]] && { CHECKOUT_ROOT="$_top"; break; }
  done
fi
[[ -z "$CHECKOUT_ROOT" ]] && CHECKOUT_ROOT="$(git rev-parse --show-toplevel 2>/dev/null || true)"
[[ -z "$CHECKOUT_ROOT" ]] && CHECKOUT_ROOT="$(cd "$HOOK_DIR/../.." 2>/dev/null && pwd || pwd)"
MAIN_ROOT="${CHECKOUT_ROOT%%/.worktrees/*}"

# Anchor enforcers to MAIN_ROOT via _common.repo_root(). This is the project root
# that *contains* the worktrees, so path-relative enforcers reason correctly from
# any cwd — e.g. worktree-required sees an edit as ".worktrees/NNN/..." (allow)
# instead of, when run from inside a worktree, resolving repo_root to the worktree
# itself and mis-flagging a legitimate worktree edit as a root edit (false block).
export UAP_REPO_ROOT="$MAIN_ROOT"
# git-diff enforcers (test-gate, schema-diff, iac-parity) must run git against the
# actual WORKING TREE, not the (possibly bare) MAIN_ROOT. Expose the current checkout
# so _common.worktree_root() targets the worktree when an op runs from inside one.
export UAP_WORKTREE_ROOT="$CHECKOUT_ROOT"
# Enforcer state (.uap) belongs to the TARGET repo this operation anchored to —
# never a bare relative path that drifts with the caller's cwd (F4: enforcers
# honor UAP_STATE_DIR; the hook now DERIVES it instead of leaving it ambient).
export UAP_STATE_DIR="$MAIN_ROOT/.uap"

# F3 (deliver-hardening 2026-07-13): operator overrides via a SIGNED FILE, not
# env only. Env does not reliably reach hook subprocesses in every harness, so
# the documented escape hatches were effectively unreachable mid-session. The
# file is `$MAIN_ROOT/.uap/operator-overrides.json` carrying
# {deliverBypass, workdirAllow[], selfProtectOff, expiresAt}. Verified before
# ANY field is honored: regular file (no symlink), owned by ROOT, not
# group/world-writable, and expiresAt in the future — so an override cannot
# rot open and a planted one is inert. Root ownership is the load-bearing
# check (deliver-hardening security review, 2026-07-13): the agent runs as the
# USER's uid, so any user-owned file is agent-mintable (a uid==euid check is
# vacuous against a same-uid agent, and an interpreter-mediated write like
# `python3 -c 'open(...)'` walks past the self-protect text scan). Requiring
# uid 0 makes the override genuinely out-of-band: the operator plants it with
# sudo, the agent cannot. (When the agent itself runs as root no local check
# can help — enforcement is already theater at that point.)
# Verified fields are exported as the SAME env vars enforcers already honor
# (and only when unset — an explicit env still wins), so every downstream
# consumer picks the file up unchanged.
# Early-out on the common case: no file, no python spawn on the hot path.
_OVERRIDES=""
if [[ -e "$MAIN_ROOT/.uap/operator-overrides.json" || -L "$MAIN_ROOT/.uap/operator-overrides.json" ]]; then
_OVERRIDES="$(python3 - "$MAIN_ROOT" <<'PYEOF'
import json, os, stat, sys
from datetime import datetime, timezone
import errno as errnomod
path = os.path.join(sys.argv[1], ".uap", "operator-overrides.json")
try:
    # O_NOFOLLOW + fstat on the OPENED fd: a lstat-then-open sequence leaves a
    # swap race (replace the file between check and read); the fd pins the
    # inode that was verified. O_NOFOLLOW absent on some platforms → 0.
    fd = os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
except OSError as e:
    if e.errno == errnomod.ELOOP:
        print("[UAP policy gate] operator-overrides.json IGNORED: symlink", file=sys.stderr)
    sys.exit(0)  # no override file (or a refused symlink) — the common case
try:
    st = os.fstat(fd)
    if not stat.S_ISREG(st.st_mode):
        raise ValueError("not a regular file")
    # Root-owned ONLY — see the block comment above. A same-uid check cannot
    # constrain a same-uid agent.
    if st.st_uid != 0:
        raise ValueError("not root-owned (agent-mintable — refusing)")
    if st.st_mode & (stat.S_IWGRP | stat.S_IWOTH):
        raise ValueError("group/world-writable")
    d = json.load(os.fdopen(fd))
    exp = d.get("expiresAt")
    if not exp:
        raise ValueError("missing expiresAt")
    exp_dt = datetime.fromisoformat(str(exp).replace("Z", "+00:00"))
    if exp_dt.tzinfo is None:
        exp_dt = exp_dt.replace(tzinfo=timezone.utc)
    if exp_dt <= datetime.now(timezone.utc):
        raise ValueError("expired")
    if d.get("deliverBypass") is True:
        print("UAP_DELIVER_BYPASS=1")
    wa = d.get("workdirAllow")
    if isinstance(wa, list) and wa and all(isinstance(x, str) and x for x in wa):
        # The values are joined with ':' and re-parsed line-wise below, so a
        # value carrying a newline would INJECT extra KEY=VALUE lines into the
        # export loop (a "\nUAP_SELF_PROTECT_OFF=1" payload would escalate a
        # workdirAllow grant into a self-protect kill), and a ':' would corrupt
        # the list. Reject both outright.
        if any(("\n" in x or "\r" in x or ":" in x) for x in wa):
            raise ValueError("workdirAllow contains a newline/colon — refusing")
        print("UAP_WORKDIR_ALLOW=" + ":".join(wa))
    if d.get("selfProtectOff") is True:
        print("UAP_SELF_PROTECT_OFF=1")
except Exception as e:
    # An override that fails verification is INERT, never an error that wedges
    # the gate — but say so loudly; a silently ignored override reads as a
    # broken gate.
    print("[UAP policy gate] operator-overrides.json IGNORED: %s" % e, file=sys.stderr)
PYEOF
)"
fi
if [[ -n "$_OVERRIDES" ]]; then
  while IFS='=' read -r _okey _oval; do
    [[ -z "$_okey" ]] && continue
    case "$_okey" in
      UAP_DELIVER_BYPASS|UAP_WORKDIR_ALLOW|UAP_SELF_PROTECT_OFF)
        # Only fill what the environment did not already set explicitly.
        if [[ -z "${!_okey:-}" ]]; then export "$_okey=$_oval"; fi
        ;;
    esac
  done <<< "$_OVERRIDES"
fi
# Delivery enforcement posture. Precedence (highest first):
#   1. .uap.json `delivery.enforcement` — the project's DECLARED posture is
#      AUTHORITATIVE (deliberate, reproducible IaC), so a stale ambient
#      UAP_ENFORCE_DELIVERY=advisory (leaked into a launching shell/session env,
#      e.g. an opencode session started months ago when an env export was still
#      in .bashrc) can NOT silently downgrade a project configured to `block`
#      and let the agent bypass deliver. `delivery.localMode` is read the same
#      authoritative way and selects how a local-model session resolves block
#      (advisory|deliver|block|escalate — see delivery_enforcement.py).
#   2. ambient UAP_ENFORCE_DELIVERY (operator/CI per-run override) when the
#      project declares nothing.
#   3. default: block.
# Escape hatches always apply and are honored by the enforcer BEFORE mode:
# UAP_DELIVER_ACTIVE=1 (inside a deliver run) / UAP_DELIVER_BYPASS=1 (sanctioned
# manual edit) — so config-authoritative block never re-routes deliver's own edits.
_DLV_CFG="$(python3 -c '
import json, sys
try:
    d = (json.load(open(sys.argv[1])).get("delivery") or {})
    e = str(d.get("enforcement", "")).lower()
    print("%s|%s" % (e if e in ("block", "advisory", "off", "escalate") else "", str(d.get("localMode", "")).lower()))
except Exception:
    print("|")
' "$MAIN_ROOT/.uap.json" 2>/dev/null || echo "|")"
_DLV_MODE="${_DLV_CFG%%|*}"; _DLV_LOCAL="${_DLV_CFG##*|}"
if [[ -n "$_DLV_MODE" ]]; then
  export UAP_ENFORCE_DELIVERY="$_DLV_MODE"          # config-authoritative: overrides stale ambient
else
  export UAP_ENFORCE_DELIVERY="${UAP_ENFORCE_DELIVERY:-block}"
fi
[[ -n "$_DLV_LOCAL" ]] && export UAP_DELIVER_LOCAL_MODE="$_DLV_LOCAL"
cd "$MAIN_ROOT"

TOOL="$(printf '%s' "$PAYLOAD" | python3 -c 'import json,sys; d=json.load(sys.stdin); print(d.get("tool_name") or d.get("tool") or "")' 2>/dev/null || true)"
ARGS="$(printf '%s' "$PAYLOAD" | python3 -c 'import json,sys; d=json.load(sys.stdin); print(json.dumps(d.get("tool_input") or d.get("args") or {}))' 2>/dev/null || echo '{}')"

[[ -z "$TOOL" ]] && exit 0

# FAIL-CLOSED for the enforcement control surface. The gate is fail-SOFT by
# design (a broken/absent enforcer must not wedge ALL work) — but that same
# fail-open makes anything that BREAKS the enforcer a silent bypass of the
# self-protect control. So: if THIS operation touches the enforcement surface
# (policy DB/enforcers, .uap.json, proxy env, hook scripts) or sets a
# bypass/relax flag, the gate fails CLOSED (exit 2) whenever the self-protect
# enforcer cannot actually run and make the call. Normal ops keep failing open.
SEC_SENSITIVE="$(printf '%s' "$ARGS" | TOOL="$TOOL" python3 -c '
import json, os, re, sys
try: a = json.loads(sys.stdin.read() or "{}")
except Exception: a = {}
markers = ("/.policy-tools/", "/src/policies/", "/policies/", "/.uap.json",
           ".uap.json", "/.uap/", "anthropic-proxy.env", "uap-policy-gate.sh",
           "uap-reactor-prompt.sh", "pre-tool-use")
# Key list matches the one at the top of this script (worktree resolution):
# harnesses disagree on the arg name (file_path vs filePath vs target/…), and
# an op whose path key this list misses scores SEC_SENSITIVE=0 — arming
# neither the fail-closed net nor the fastpath skip. Observed live: opencode
# sends filePath (camelCase), so a trivial agent edit to .uap.json was
# fast-pathed around the self-protect enforcer. Widening only TIGHTENS.
target = (a.get("file_path") or a.get("filePath") or a.get("path")
          or a.get("target") or a.get("filename") or a.get("file") or "")
cmd = a.get("command") or ""
# Scan the COMMAND as well as file_path. Only file_path was checked, so for
# every Bash call SEC_SENSITIVE was 0 unless the command set a bypass var --
# leaving the fail-closed branch below blind to the entire shell surface. A
# shell deletion under .policy-tools/ then fell through to fail-OPEN the moment
# the enforcer could not run. Observed live: deleting .policy-tools/_common.py
# broke every enforcer at import, and the next `>> .uap/evidence/...` was
# allowed. Widening this only ever TIGHTENS: SEC_SENSITIVE gates the fail-
# closed path and the fastpath skip, never an allow.
#
# Each token gets a leading "/" for the same reason the target does: the markers
# are slash-anchored ("/.policy-tools/"), so a bare relative path in a command
# ("rm .policy-tools/x") would not match without it. Concatenating the raw
# command silently missed exactly the deletions this fix is about -- caught by
# measuring old-vs-new, not by reading the diff.
low = ("/" + str(target)).lower()
hit = any(m in low for m in markers)
# The command side needs its own pass. Markers are slash-terminated
# ("/.policy-tools/"), so a plain substring test missed the DIRECTORY forms --
# `rm -rf .policy-tools` scored 0, i.e. the single most destructive command
# against the surface did not arm the fail-closed net. Quoted paths missed too.
# Match on a path-segment boundary instead, per token, quotes stripped.
if not hit and cmd:
    words = str(cmd).lower().replace("./", "/").split()
    lead = ""
    for w in words:
        if "=" in w and not w.startswith("/"):
            continue
        lead = w.rsplit("/", 1)[-1]
        break
    # A read-only command cannot weaken anything, and arming fail-closed for it
    # turns `cat .uap.json` into a hard block on any checkout where self-protect
    # is not attached -- a state this repo has actually been in.
    readonly = ("cat", "ls", "grep", "rg", "head", "tail", "wc", "jq", "less",
                "stat", "file", "which", "wc")
    if lead not in readonly:
        for w in words:
            u = "/" + w.strip("\"" + chr(39) + "").lstrip("/")
            for mk in markers:
                base = mk.rstrip("/")
                start = u.find(base)
                while start != -1:
                    tail = u[start + len(base):start + len(base) + 1]
                    if tail in ("", "/", ".", "*"):
                        hit = True
                        break
                    start = u.find(base, start + 1)
                if hit:
                    break
            if hit:
                break
bypass = re.search(
    r"UAP_DELIVER_BYPASS\s*=\s*[\x27\"]?1|UAP_ENFORCE_DELIVERY\s*=\s*[\x27\"]?(advisory|off|escalate|0|false|no)"
    r"|UAP_SELF_PROTECT_OFF\s*=\s*[\x27\"]?1|UAP_NO_WORKTREE\s*=\s*[\x27\"]?1"
    r"|UAP_WORKDIR_SCOPE_OFF\s*=\s*[\x27\"]?1|UAP_USER_VALIDATION\s*=\s*[\x27\"]?0"
    r"|UAP_DELIVER_NO_LOCK\s*=\s*[\x27\"]?1|UAP_NO_REVIEW\s*=\s*[\x27\"]?1"
    r"|UAP_INFRA_PROTECT_OFF\s*=\s*[\x27\"]?1|UAP_ALLOW_GATELESS_ROOT\s*=\s*[\x27\"]?1"
    r"|UAP_SCHEMA_DIFF_INLINE\s*=\s*[\x27\"]?1|UAP_ORACLE_CONSISTENCY\s*=\s*[\x27\"]?0",
    cmd, re.I)
print("1" if (hit or bypass) else "0")
' 2>/dev/null || echo 1)"

# Operator out-of-band override disables the fail-closed guard too.
[[ "${UAP_SELF_PROTECT_OFF:-}" == "1" ]] && SEC_SENSITIVE=0

# ── Edit fast-path (A) ───────────────────────────────────────────────────────
# Test files and TRIVIAL edits (a one-liner, a constant, a typo) are the fast
# feedback loop; routing each through the full worktree/task/deliver workflow
# gates costs a ~10+ min deliver cycle on a slow local executor. Allow them
# directly — BEFORE the workflow-gate loop — so iteration stays fast. This never
# bypasses SAFETY: a sensitive control-surface path (SEC_SENSITIVE) is excluded,
# and self/infra-protect gate bash, not these edits. UAP_DELIVER_FASTPATH=off
# disables; UAP_DELIVER_TRIVIAL_EDIT_CHARS tunes the trivial threshold.
if [[ "${UAP_DELIVER_FASTPATH:-on}" != "off" && "$SEC_SENSITIVE" != "1" ]]; then
  case " Edit Write MultiEdit edit write multiedit patchFile patchfile " in
    *" $TOOL "*)
      # Prefer the cumulative-aware decider (fastpath_gate.py): it bounds how
      # much un-routed trivial change can accumulate per file (CUM_CHARS/
      # CUM_EDITS) so a weak model can't assemble a whole broken feature out of
      # sub-threshold edits that never route to deliver. Fall back to the inline
      # per-edit trivial check when the helper isn't deployed.
      _fp_ok=0
      if [[ -f "$HOOK_DIR/fastpath_gate.py" ]]; then
        # `if <pipeline>; then` (not `<pipeline> && x=1`): a route verdict (exit 1)
        # is a CONDITION here, so `set -e` doesn't abort — it just falls through
        # to the enforcer loop, which blocks+routes.
        if printf '%s' "$ARGS" | TRIVIAL="${UAP_DELIVER_TRIVIAL_EDIT_CHARS:-240}" \
          CUM_CHARS="${UAP_DELIVER_CUMULATIVE_CHARS:-800}" \
          CUM_EDITS="${UAP_DELIVER_CUMULATIVE_EDITS:-6}" \
          UAP_MAIN_ROOT="$MAIN_ROOT" \
          python3 "$HOOK_DIR/fastpath_gate.py" 2>/dev/null; then
          _fp_ok=1
        fi
      elif printf '%s' "$ARGS" | TRIVIAL="${UAP_DELIVER_TRIVIAL_EDIT_CHARS:-240}" python3 -c '
import json, os, sys
try: a = json.loads(sys.stdin.read() or "{}")
except Exception: sys.exit(1)
target = (a.get("file_path") or a.get("filePath") or a.get("path") or a.get("target") or a.get("filename") or a.get("file") or "").lower()
base = target.rsplit("/", 1)[-1]; stem = base.rsplit(".", 1)[0]
markers = (".test.", ".spec.", "_test.", "test_", "/test/", "/tests/", "/__tests__/", "/spec/", "/specs/")
is_test = any(m in "/" + target for m in markers) or stem in ("test","tests","spec","specs","conftest") or stem.startswith("test") or stem.endswith("test") or stem.endswith("spec")
def changed(a):
    if isinstance(a.get("edits"), list):
        return sum(len(str(e.get("old_string") or e.get("oldString") or "")) + len(str(e.get("new_string") or e.get("newString") or "")) for e in a["edits"] if isinstance(e, dict))
    o=a.get("old_string") or a.get("oldString"); n=a.get("new_string") or a.get("newString")
    return (len(str(o or ""))+len(str(n or ""))) if (o is not None or n is not None) else None
c = changed(a)
trivial = c is not None and c <= int(os.environ.get("TRIVIAL","240"))
sys.exit(0 if (is_test or trivial) else 1)
' 2>/dev/null; then
        _fp_ok=1
      fi
      if [[ "$_fp_ok" == "1" ]]; then
        echo "[UAP policy gate] fast-path: test-file or trivial edit (within cumulative budget) — allowed directly (accumulated/substantive source changes route through deliver)." >&2
        exit 0
      fi
      # The cumulative decider chose to ROUTE this edit (budget crossed, or
      # non-trivial). Signal the delivery-enforcement enforcer to skip its OWN
      # trivial allowance so it actually blocks+routes instead of re-approving.
      export UAP_FASTPATH_ROUTED=1
      ;;
  esac
fi

# $1 = short reason, $2 = the enforcer that could not run.
# The message has to name the RIGHT enforcer and an override that actually
# works. Routing schema_diff_gate through the self-protect wording told the
# operator the wrong thing had failed and pointed at UAP_SELF_PROTECT_OFF=1,
# which cleared SEC_SENSITIVE and not COMMIT_OP. A refusal that describes the
# wrong thing and offers no alternative is how a loop survives a guard.
fail_closed() {
  local why="${1:-machinery unavailable}"
  local who="${2:-enforcement_self_protect}"
  # Record before exiting. This is the most serious verdict the gate can
  # reach and it was the one that left no trace: measured, policy_executions
  # was unchanged across a fail-closed block while ordinary blocks recorded,
  # so the compliance view showed zero blocks for exactly this failure mode.
  # Guarded with declare -F because the earliest call sites (policies.db
  # missing, no sqlite3) fire before record_execution is defined -- and in
  # those states there is nothing to write to anyway.
  declare -F record_execution >/dev/null \
    && record_execution 0 "$who" "FAIL-CLOSED: $why"
  case "$who" in
    schema_diff_gate)
      echo "[UAP policy gate] FAIL-CLOSED: this commit touches watched schema paths but the schema-diff enforcer could not run (${why}). Blocked so a broken/absent gate can't become a bypass. Restore it with: uap policy verify --repair (or uap policy install schema-diff-gate if the manifest is gone; npm run build if dist/ is missing). Operator override: UAP_SELF_PROTECT_OFF=1 in the environment." >&2
      ;;
    plane_admin_protect)
      echo "[UAP policy gate] FAIL-CLOSED: this shell command can mutate the plane-admin control surface but the plane_admin_protect enforcer could not run (${why}). Blocked so a broken/absent gate can't become a bypass. Restore it with: uap policy verify --repair (or uap policy install plane-admin-protect if the manifest is gone). Operator override: UAP_SELF_PROTECT_OFF=1 in the environment." >&2
      ;;
    *)
      echo "[UAP policy gate] FAIL-CLOSED: this operation touches the enforcement control surface but the self-protect enforcer could not run (${why}). Blocked so a broken/absent gate can't become a bypass. (Operator override: UAP_SELF_PROTECT_OFF=1.)" >&2
      ;;
  esac
  exit 2
}

DB="$MAIN_ROOT/agents/data/memory/policies.db"
if [[ ! -f "$DB" ]]; then
  [[ "$SEC_SENSITIVE" == "1" ]] && fail_closed "policies.db not found"
  exit 0
fi
if ! command -v sqlite3 >/dev/null 2>&1; then
  [[ "$SEC_SENSITIVE" == "1" ]] && fail_closed "sqlite3 not on PATH"
  exit 0
fi

# ─── Compliance execution logging ───────────────────────────────────────────
# Record one row per tool call into policy_executions so the dashboard's
# compliance section shows REAL check/block counts. The live enforcement path
# is this shell hook → Python enforcers, which never touched the table before
# (only the in-process TS policy manager did), so the dashboard read 0 checks
# forever. Fail-soft and bounded (prune ~1% of the time), and never on the hot
# path more than a single INSERT. Opt out with UAP_POLICY_LOG_EXEC=0.
record_execution() {
  # $1=allowed(0|1) $2=policyId $3=reason
  [[ "${UAP_POLICY_LOG_EXEC:-1}" == "0" ]] && return 0
  local allowed="$1" pid="${2:-gate}" reason="$3"
  # CWE-89 hardening (pentest 2026-12-27): the sed quote-doubling escaped only
  # one hazard and depended on every future editor keeping it. Hex-encode every
  # interpolated value instead — a hex payload cannot contain a quote, so no
  # escaping scheme can be skipped or half-applied. CAST(x'…' AS TEXT) decodes.
  local hex_args hex_reason hex_pid hex_tool
  hex_args="$(printf '%s' "$ARGS" | od -An -v -tx1 | tr -d ' \n')"
  hex_reason="$(printf '%s' "$reason" | cut -c1-500 | od -An -v -tx1 | tr -d ' \n')"
  hex_pid="$(printf '%s' "$pid" | od -An -v -tx1 | tr -d ' \n')"
  hex_tool="$(printf '%s' "$TOOL" | od -An -v -tx1 | tr -d ' \n')"
  sqlite3 -cmd ".timeout 5000" "$DB" "INSERT INTO policy_executions
    (policyId, toolName, operation, args, result, allowed, reason, executedAt)
    VALUES (CAST(x'$hex_pid' AS TEXT), CAST(x'$hex_tool' AS TEXT), CAST(x'$hex_tool' AS TEXT), CAST(x'$hex_args' AS TEXT),
            '{}', $allowed, CAST(x'$hex_reason' AS TEXT), strftime('%Y-%m-%dT%H:%M:%fZ','now'));
    DELETE FROM policy_executions WHERE id < (SELECT MAX(id)-2000 FROM policy_executions)
      AND (SELECT COUNT(*) FROM policy_executions) > 2000;" 2>/dev/null || true
}

# INTEGRITY: the gate runs COPIES in .policy-tools/. Verify them against the
# manifest written at materialization and restore anything changed or missing,
# BEFORE any enforcer runs. This is the durable control: a text scan over shell
# commands cannot stop `python3 -c` from rewriting an enforcer (that is allowed
# by design), but it does not need to if the surface repairs itself on the next
# call. Covers the two observed failures — a stale copy leaving a merged fix
# inert, and deleting _common.py to kill all 29 enforcers at import.
#
# Cost is one hash pass over ~30 small files. `sha256sum` on Linux, `shasum` on
# macOS; with neither, verification is skipped rather than blocking work.
_PT="$MAIN_ROOT/.policy-tools"
if [[ -f "$_PT/.integrity.sha256" ]]; then
  _SUM=""
  command -v sha256sum >/dev/null 2>&1 && _SUM="sha256sum"
  [[ -z "$_SUM" ]] && command -v shasum >/dev/null 2>&1 && _SUM="shasum -a 256"
  if [[ -n "$_SUM" ]]; then
    # `|| true` is load-bearing: sha256sum exits non-zero when a check fails,
    # and under `set -euo pipefail` that status propagates out of the command
    # substitution and kills the gate — turning a repairable drift into a dead
    # hook. Match only the FAILED lines: they cover BOTH a changed file
    # ("x.py: FAILED") and a missing one ("x.py: FAILED open or read"), while
    # sha256sum's own stderr ("sha256sum: x.py: No such file...") would
    # otherwise be captured with its prefix and restore a file called
    # "sha256sum: x.py".
    _BAD="$( cd "$_PT" && { $_SUM --quiet -c .integrity.sha256 2>/dev/null \
             | sed -n 's/^\(.*\): FAILED.*$/\1/p'; } || true )"
    if [[ -n "$_BAD" ]]; then
      _SRC=""
      [[ -f "$_PT/.integrity.source" ]] && _SRC="$(cat "$_PT/.integrity.source" 2>/dev/null)"
      [[ -d "$_SRC" ]] || _SRC="$MAIN_ROOT/src/policies/enforcers"
      while IFS= read -r _f; do
        [[ -z "$_f" ]] && continue
        # copies are <uuid>_<tool>.py; sources are <tool>.py
        _base="${_f#*_}"; [[ "$_f" == "_common.py" ]] && _base="_common.py"
        [[ -f "$_SRC/$_base" ]] && cp "$_SRC/$_base" "$_PT/$_f" 2>/dev/null || true
      done <<< "$_BAD"
      printf '%s\t%s\n' "$(date +%s)" "restored: $(echo "$_BAD" | tr '\n' ' ')" \
        >> "$MAIN_ROOT/.uap/evidence/integrity.log" 2>/dev/null || true
    fi
  fi
fi
# Helper fallback for surfaces that predate the manifest.
if [[ ! -f "$_PT/_common.py" \
      && -f "$MAIN_ROOT/src/policies/enforcers/_common.py" ]]; then
  cp "$MAIN_ROOT/src/policies/enforcers/_common.py" \
     "$_PT/_common.py" 2>/dev/null || true
fi
if [[ ! -f "$MAIN_ROOT/.policy-tools/_common.py" && -d "$MAIN_ROOT/.policy-tools" ]]; then
  [[ "$SEC_SENSITIVE" == "1" ]] && fail_closed "enforcer helper _common.py missing"
fi

# Did the self-protect enforcer actually run and make a decision this call?
sec_enforcer_ran=0

# Is this a commit or a push? schema_diff_gate is the only control standing
# between a breaking schema change and history, and like self-protect its
# failure must not be read as consent -- the loop below otherwise maps an
# errored or missing enforcer to ALLOW for everything except self-protect.
# Scoped to commit/push so a broken schema enforcer cannot block every shell
# command in the session; it mirrors the enforcer's own activation test.
COMMIT_OP="$(printf '%s' "$ARGS" | python3 -c '
import json, re, sys
try: a = json.loads(sys.stdin.read() or "{}")
except Exception: a = {}
cmd = str(a.get("command") or "")
# Quoted text is prose, not an invocation. While the enforcer was broken,
# echo "next step: git commit" and grep -rn "git push" docs/ were hard blocks.
# The enforcer over-matches the same way, but when IT over-matches it runs,
# finds no watched paths and allows -- so the fail-closed net has to be
# STRICTER than the thing it protects, not looser.
bare = re.sub(r"\x27[^\x27]*\x27|\"[^\"]*\"", " ", cmd).lower()
inv = re.search(r"(?:^|[;&|]|\bthen\b|\bdo\b)\s*git\b[^;&|]*\b(?:commit|push)\b", bare)
# --help and --dry-run store nothing, so refusing them is pure friction. The
# match itself ends at the verb, so the flags are searched in the rest of the
# command SEGMENT -- searching inv.group(0) found nothing and blocked them.
seg = re.split(r"[;&|]", bare[inv.start():])[0] if inv else ""
inert = inv and re.search(r"--help|--dry-run|(?:^|\s)-h(?:\s|$)", seg)
print("1" if (inv and not inert) else "0")
' 2>/dev/null || echo 1)"

# The operator hatch clears the whole net. It already zeroed SEC_SENSITIVE
# further up; leaving COMMIT_OP armed made the override named in the refusal a
# no-op for exactly the case that prints it -- so a stale .policy-tools copy
# refused every commit and push in the session with no working remedy.
[[ "${UAP_SELF_PROTECT_OFF:-}" == "1" ]] && COMMIT_OP=0

# Is this a SHELL-EXECUTION tool call? plane_admin_protect guards the plane-admin
# control surface (policy registration, the plane-admin rows the gate reads out of
# policies.db, the .policy-tools/ enforcer copies), and that surface is reachable
# almost exclusively through the shell: `uap policy install/verify`, `sqlite3
# agents/data/memory/policies.db ...`, `rm -rf .policy-tools/...`. An Edit/Write
# of an ordinary source file never invokes it, so arming the fail-closed net there
# would turn a broken plane-admin enforcer into a blanket block on every edit in
# the session -- the same over-reach the COMMIT_OP scoping exists to avoid for
# schema_diff_gate. Keyed on the TOOL name rather than command text because the
# enforcer's own activation test is tool-based: a shell tool is the only one it is
# ever asked about.
SHELL_OP=0
case " $TOOL " in
  *" Bash "*|*" bash "*|*" run_bash "*|*" BashTool "*|*" Shell "*|*" shell "*|*" Terminal "*|*" terminal "*|*" execute_command "*|*" run_command "*|*" exec "*|*" local_shell "*|*" command "*)
    SHELL_OP=1
    ;;
esac
# Same operator hatch as SEC_SENSITIVE/COMMIT_OP: UAP_SELF_PROTECT_OFF is
# documented as clearing the whole fail-closed net, so it has to clear this arm
# too -- otherwise the override named in the refusal is a no-op for exactly the
# case that prints it.
[[ "${UAP_SELF_PROTECT_OFF:-}" == "1" ]] && SHELL_OP=0

# Which enforcers must fail CLOSED, and when. Called from `if`, never as the
# left side of `&&`: this script runs under `set -e`, and `if` suspends it for
# the whole condition.
#
# plane_admin_protect arms ONLY for shell-execution tools (SHELL_OP): its guarded
# surface is mutable through the shell and nothing else, so a missing or errored
# plane-admin enforcer on a Bash call is a live bypass of the admin controls,
# while the same broken enforcer on an Edit is unrelated to that surface and must
# keep failing open (the gate is fail-soft by design for what it is not guarding).
must_fail_closed() {
  case "$1" in
    enforcement_self_protect) [[ "$SEC_SENSITIVE" == "1" ]] ;;
    schema_diff_gate)         [[ "$COMMIT_OP" == "1" ]] ;;
    plane_admin_protect)      [[ "$SHELL_OP" == "1" ]] ;;
    *)                        false ;;
  esac
}

# Bound every enforcer. Without this a hung one stalled the hook until the
# harness killed the whole process -- and a killed HOOK is not a fail-closed,
# it is an unbounded stall with the outcome decided elsewhere. On timeout the
# output is empty, which the parser below already reads as allowed=2, so the
# existing net decides what that means per enforcer.
#
# The layers must nest, innermost shortest: the schema enforcer's own inline
# checker (10s x up to 2 sources) < this (30s) < the harness hook budget.
# gtimeout is the macOS spelling; with neither present the call is unbounded,
# which is the behaviour that shipped.
TIMEOUT_BIN="$(command -v timeout || command -v gtimeout || true)"
ENFORCER_TIMEOUT="${UAP_ENFORCER_TIMEOUT:-30}"

# Iterate active policies with attached executable tools
while IFS='|' read -r pid pname tool; do
  [[ -z "$pid" ]] && continue
  enforcer="$MAIN_ROOT/.policy-tools/${pid}_${tool}.py"
  if [[ ! -f "$enforcer" ]]; then
    # A missing fail-closed enforcer on an operation it guards = fail closed.
    if must_fail_closed "$tool"; then fail_closed "enforcer file missing" "$tool"; fi
    continue
  fi
  if [[ -n "$TIMEOUT_BIN" ]]; then
    out="$("$TIMEOUT_BIN" "${ENFORCER_TIMEOUT}s" python3 "$enforcer" --operation "$TOOL" --args "$ARGS" 2>/dev/null || true)"
  else
    # CWE-1188 hardening (pentest 2026-12-27): with neither timeout nor
    # gtimeout on PATH an enforcer previously ran UNBOUNDED — a hung one
    # stalled the hook until the harness killed it (an unbounded stall, not a
    # fail-closed). Treat as errored instead: empty output parses as
    # allowed=2 and the must_fail_closed net decides per enforcer.
    out=""
  fi
  allowed="$(printf '%s' "$out" | python3 -c 'import json,sys;
try: d=json.loads(sys.stdin.read()); print("1" if d.get("allowed",True) else "0")
except: print("2")' 2>/dev/null || echo 2)"
  # allowed=2 => enforcer errored / emitted unparseable output. For a sensitive
  # op via the self-protect enforcer, that error must NOT default to allow.
  if [[ "$allowed" == "2" ]] && must_fail_closed "$tool"; then
    fail_closed "enforcer errored" "$tool"
  fi
  if [[ "$tool" == "enforcement_self_protect" ]]; then
    sec_enforcer_ran=1
  fi
  # For every other enforcer, an error still fails open (unchanged behavior).
  [[ "$allowed" == "2" ]] && allowed=1
  if [[ "$allowed" == "0" ]]; then
    # F1 (deliver-hardening 2026-07-13): degrade-on-dead-path — OPT-IN and
    # sabotage-guarded. The liveness cache (uap policy liveness / status /
    # session-start) marks a policy degradable ONLY when the policy declared
    # degradeOnDeadPath AND every failed requirement is outside agent-writable
    # surfaces — so an agent that breaks its own compliant path (deletes a
    # skill, wedges deliver) earns NOTHING: the policy keeps blocking. A
    # genuinely dead environmental path downgrades block → loud advisory
    # instead of wedging the session in a catch-22.
    # The cache can DOWNGRADE a blocking policy to advisory, so it is trusted
    # only under the same terms as operator-overrides.json (security review,
    # 2026-07-13): root-owned — a user-owned cache is agent-mintable and one
    # printf would otherwise turn any blocking policy advisory — not
    # group/world-writable, no symlink, and FRESH (checkedAt < 24h, so a fixed
    # path silently re-tightens). `uap policy liveness` run as the user still
    # writes the cache for STATUS display; the gate simply never degrades on
    # it. An operator enabling the degrade path refreshes it with sudo.
    if [[ -f "$MAIN_ROOT/.uap/policy-liveness.json" ]]; then
      _degradable="$(python3 -c '
import json, os, re, stat, sys
from datetime import datetime, timezone, timedelta
try:
    fd = os.open(sys.argv[1], os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
    st = os.fstat(fd)
    if not stat.S_ISREG(st.st_mode) or st.st_uid != 0 or (st.st_mode & (stat.S_IWGRP | stat.S_IWOTH)):
        print("0"); sys.exit(0)
    d = json.load(os.fdopen(fd))
    checked = datetime.fromisoformat(str(d.get("checkedAt", "")).replace("Z", "+00:00"))
    if checked.tzinfo is None:
        checked = checked.replace(tzinfo=timezone.utc)
    if datetime.now(timezone.utc) - checked > timedelta(hours=24):
        print("0"); sys.exit(0)
    # DB names may be Title Case ("Delivery Enforcement"); the cache is keyed
    # by slug (delivery-enforcement). Same slug rule as policyNameSlug.
    name = re.sub(r"-+", "-", re.sub(r"[^a-z0-9]+", "-", sys.argv[2].lower())).strip("-")
    p = (d.get("policies") or {}).get(name) or {}
    print("1" if (p.get("healthy") is False and p.get("degradable") is True) else "0")
except Exception:
    print("0")
' "$MAIN_ROOT/.uap/policy-liveness.json" "$pname" 2>/dev/null || echo 0)"
      if [[ "$_degradable" == "1" ]]; then
        echo "[UAP policy gate] ADVISORY (degraded): '$pname' would block, but its compliant path is dead OUTSIDE agent-writable surfaces (.uap/policy-liveness.json). Allowing this op — fix the path or the policy (uap policy status)." >&2
        record_execution 1 "$pid" "degraded: dead compliant path ($pname)"
        continue
      fi
    fi
    # R1: consume the enforcer's route:deliver signal (log intent, opt-in
    # background auto-route to `uap deliver`). Falls back to the plain reason if
    # the helper is missing/fails.
    msg=""
    if [[ -f "$HOOK_DIR/deliver_autoroute.py" ]]; then
      msg="$(printf '%s' "$out" | python3 "$HOOK_DIR/deliver_autoroute.py" --tool "$TOOL" --args "$ARGS" --root "$MAIN_ROOT" --policy "$pname" 2>/dev/null || true)"
    fi
    if [[ -z "$msg" ]]; then
      reason="$(printf '%s' "$out" | python3 -c 'import json,sys;
try: print(json.loads(sys.stdin.read()).get("reason",""))
except: print("")' 2>/dev/null || echo "")"
      msg="[UAP policy blocked: $pname] $reason"
    fi
    record_execution 0 "$pid" "$msg"
    echo "$msg" >&2
    exit 2
  fi
# ORDER BY priority DESC: the policies table has a `priority` column but the
# gate previously ignored it, iterating in rowid order — so a high-priority
# routing/safety policy (e.g. delivery-enforcement, infra-protect) could be
# pre-empted by a lower-priority edit-gate that happened to be registered
# first, and the agent saw the wrong routing message. Honor priority now so
# the intended policy fires first. (Blocking short-circuits at exit 2, so the
# highest-priority applicable block wins.) Name is the stable tiebreak.
done < <(sqlite3 -cmd ".timeout 5000" "$DB" "SELECT p.id, p.name, t.toolName FROM policies p JOIN executable_tools t ON t.policyId=p.id WHERE p.isActive=1 ORDER BY p.priority DESC, p.name ASC;")

# A sensitive op that no self-protect enforcer ever evaluated = the control
# surface is unguarded (self-protect not registered/active). Fail closed.
[[ "$SEC_SENSITIVE" == "1" && "$sec_enforcer_ran" == "0" ]] && fail_closed "self-protect not registered/active"

# Allowed: every active enforcer passed this operation.
record_execution 1 "gate" ""
exit 0
