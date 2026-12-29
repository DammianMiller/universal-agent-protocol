#!/usr/bin/env python3
"""terminal-state-poll-guard enforcer: block a status query re-issued past its poll budget.

The policy this enforces says a query whose answer is TERMINAL cannot change, so
re-asking it is not waiting — it is a busy-loop. A pre-exec enforcer cannot see
tool RESULTS, so terminality is not directly observable here. What IS observable
is the signature the 2026-12-29 incident left behind: the same status command,
byte-identical, issued over and over (175 times at one GitHub Actions run, ~140
of them after the run had already reported completed/failure). A command that has
already been asked three times in one window has had its chance to see a change;
the fourth identical ask is the loop, whatever the answer turned out to be.

So the enforceable rule is the poll budget, not the terminal flag:
identical status query, more than TERMINAL_POLL_BUDGET times inside
TERMINAL_POLL_WINDOW seconds -> block, and name the strategy that actually moves
the target (cancel, re-run, admin path, escalate).

Deliberately narrow, because a false block on an ordinary command is worse than a
miss: only shell-execution tools, and only commands that match a status-query
shape (gh run/job/pr/api actions, systemctl is-active/show, ps/pgrep on a PID,
curl of a status endpoint, sleep+poll). An ordinary `ls` or a build never matches.
"""
from __future__ import annotations
import hashlib
import json
import os
import re
import sys
import time
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).parent))
from _common import emit, parse_cli  # noqa: E402

STATE = Path(os.environ.get("UAP_STATE_DIR", ".uap")) / "terminal_poll.json"
BUDGET = int(os.environ.get("TERMINAL_POLL_BUDGET", "3"))
WINDOW_SEC = float(os.environ.get("TERMINAL_POLL_WINDOW", "900"))

SHELL_OPS = {
    "Bash", "bash", "run_bash", "BashTool", "Shell", "shell", "Terminal",
    "terminal", "execute_command", "run_command", "exec", "local_shell",
    "command",
}

# A command is a STATUS QUERY only if it asks something for its state. Anchored
# on the invocation, not on substrings in prose, so `echo "gh run view"` and
# `grep "gh pr view" docs/` stay out (same over-match lesson the gate's own
# COMMIT_OP classifier learned).
QUERY_RES = (
    re.compile(r"\bgh\s+run\s+(view|watch|list)\b"),
    re.compile(r"\bgh\s+job\s+(view|list)\b"),
    re.compile(r"\bgh\s+pr\s+(view|checks|status)\b"),
    re.compile(r"\bgh\s+api\s+\S*(actions/runs|actions/jobs|check-runs|pulls/)"),
    re.compile(r"\bsystemctl\s+(--user\s+)?(is-active|is-failed|show|status)\b"),
    re.compile(r"\b(service|unit)\b.*\bstatus\b"),
    re.compile(r"\b(curl|wget)\b[^|;&]*\b(props|slots|health|healthz|status|/v1/models|metrics)\b"),
    re.compile(r"\b(pgrep|ps)\b[^|;&]*(-p\b|--pid\b|q\b)"),
    re.compile(r"\btail\b[^|;&]*\.(log|out|err)\b"),
)

# Quoted text is prose, not an invocation (the gate strips it the same way).
QUOTED = re.compile(r"'[^']*'|\"[^\"]*\"")


def normalize(cmd: str) -> str:
    """Collapse whitespace and drop leading env assignments, so `A=1 gh run view 5`
    and `gh run view 5` are the same query."""
    bare = QUOTED.sub(" ", cmd)
    bare = re.sub(r"^\s*(?:\w+=[^\s]+\s+)+", "", bare)
    return re.sub(r"\s+", " ", bare).strip()


def is_status_query(cmd: str) -> bool:
    bare = QUOTED.sub(" ", cmd)
    return any(r.search(bare) for r in QUERY_RES)


def load(path: Path) -> dict[str, Any]:
    try:
        data = json.loads(path.read_text())
        return data if isinstance(data, dict) else {}
    except Exception:  # noqa: BLE001  (missing/corrupt state must not wedge work)
        return {}


def main() -> None:
    op, args = parse_cli()
    if os.environ.get("UAP_TERMINAL_POLL_OFF") == "1":
        emit(True, "terminal-poll guard disabled by operator override")
    if op not in SHELL_OPS:
        emit(True, "not a shell op")

    cmd = str(args.get("command") or args.get("cmd") or "")
    if not cmd or not is_status_query(cmd):
        emit(True, "not a status query")

    fp = hashlib.sha256(normalize(cmd).encode()).hexdigest()[:16]
    now = time.time()
    state = load(STATE)
    # Prune: entries outside the window, and anything that is not a fresh record.
    state = {
        k: v for k, v in state.items()
        if isinstance(v, dict) and isinstance(v.get("t"), list)
        and now - float(v["t"][-1]) <= WINDOW_SEC
    }
    rec = state.get(fp) or {"t": []}
    times = [float(t) for t in rec["t"] if now - float(t) <= WINDOW_SEC]
    times.append(now)
    state[fp] = {"t": times[-16:], "cmd": normalize(cmd)[:200]}
    # Bounded state file: keep the 64 most recent fingerprints.
    if len(state) > 64:
        newest = sorted(state.items(), key=lambda kv: -float(kv[1]["t"][-1]))[:64]
        state = dict(newest)

    try:
        STATE.parent.mkdir(parents=True, exist_ok=True)
        STATE.write_text(json.dumps(state))
    except Exception:  # noqa: BLE001  unwritable state must not block real work
        emit(True, "terminal-poll state unwritable; failing open")

    if len(times) > BUDGET:
        emit(
            False,
            f"terminal-state-poll-guard: this exact status query has run "
            f"{len(times)} times in {int(WINDOW_SEC)}s (budget {BUDGET}). A "
            "terminal answer cannot change by asking again, and a non-terminal "
            "one has not changed in three polls — repeating it is not a "
            "strategy. Change the target's state instead: cancel it, re-run it, "
            "take the admin path, or escalate to the operator. Read the last "
            "answer you already have and act on it. "
            "(Query: " + normalize(cmd)[:120] + ")",
        )

    emit(True, f"status query poll {len(times)}/{BUDGET} in window")


if __name__ == "__main__":
    main()
