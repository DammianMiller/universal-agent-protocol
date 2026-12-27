#!/usr/bin/env python3
"""deliver-autoroute: R1 follow-up — consume a delivery-enforcement block's
`route:deliver` signal at the harness boundary.

The policy-gate hook pipes a blocked enforcer's JSON output to this helper. When
the block carries route == "deliver", the helper:
  1. Logs the blocked intent to the project's .uap pending-deliver log (so the
     intent is never lost).
  2. If the intent is REPLAYABLE (plan D1 recorded the blocked edit's exact
     content) and UAP_DELIVER_PENDING_REPLAY is on (opt-in, default off), spawns
     queue-scoped `uap deliver --pending` detached — a DETERMINISTIC replay that
     writes the pending snapshot as one transaction and runs verification once. This is what
     actually lands the blocked write; without it the recorded intent is never
     applied and the model re-emits it forever (0 files change).
  3. Else, if UAP_DELIVER_AUTOROUTE is on, spawns `uap deliver "<hint>"` detached
     in the background (deduped per file so a retrying model does not fan out
     dozens of runs), and annotates the message.
  4. Prints the (possibly annotated) block message on stdout for the hook to
     surface to the agent.

Autoroute is ON by default (UAP_DELIVER_AUTOROUTE=0 to disable): the blocked
intent is logged AND routed. The hook still blocks (exit 2); this only enriches
the block message and kicks off the sanctioned path in the background.
"""
import argparse
import fcntl
import hashlib
import json
import os
import stat
import re
import sys
import time
from contextlib import contextmanager
from pathlib import Path

PENDING_LOG = "pending-deliver.jsonl"
SEEN_FILE = "autoroute-seen"
UAP_DIR = ".uap"
BASH_TOOLS = {"bash", "run_bash", "shell", "execute_command"}

# `cat > FILE << DELIM\n...body...\nDELIM` — the heredoc source-write a model
# reaches for when its Write tool is gated. Captures path + body so the write is
# REPLAYABLE (applied deterministically) rather than dead-ending. Overwrite form
# only; append (`>>`) and non-heredoc writers fall through to the model-spawn
# autoroute. Tolerates a leading env-prefix / `bash -c '...'` wrapper and a
# quoted or unquoted path/delimiter.
_BASH_WRITE_RE = re.compile(
    r"cat\s*>\s*(?P<pq>['\"]?)(?P<path>[^\s'\";|&>]+)(?P=pq)\s*"
    r"<<-?\s*(?P<dq>['\"]?)(?P<delim>\w+)(?P=dq)\s*\n"
    r"(?P<body>.*?)\n(?P=delim)\b",
    re.DOTALL,
)


def _parse_bash_write(command: str):
    """Recover (path, content) from a heredoc file write, else (None, None)."""
    if not command or "cat" not in command:
        return None, None
    m = _BASH_WRITE_RE.search(command)
    if not m:
        return None, None
    return m.group("path"), m.group("body")


def _autoroute_enabled() -> bool:
    # Default OFF (P0, 2026-07-13): the auto-spawned deliver run carries only a
    # vacuous "implement the intended change to <file>" hint — the blocked
    # edit's actual content is not plumbed through yet (plan D1) — so a blind
    # background model run is spawned per blocked file. Blind fan-out mangles
    # shared worktrees; the recorded intent + block message let the agent run
    # `uap deliver` itself with the real spec. Opt IN with
    # UAP_DELIVER_AUTOROUTE=1/on/true/yes.
    v = os.environ.get("UAP_DELIVER_AUTOROUTE", "off").lower()
    return v in {"1", "on", "true", "yes"}


def _auto_escalate_enabled(root: Path | None = None) -> bool:
    """True when direct-mode escalation blocks (`failures`/`churn`/`complex`)
    should automatically spawn a single-flight bounded `uap deliver --critic`
    run. Controlled by UAP_DELIVER_AUTO_ESCALATE or `.uap.json`
    `delivery.autoEscalate` (true | "on" | "yes" | "1")."""
    env_v = os.environ.get("UAP_DELIVER_AUTO_ESCALATE")
    if env_v is not None:
        return env_v.strip().lower() in {"1", "on", "true", "yes"}
    if root is None:
        return False
    try:
        cfg = json.loads((root / ".uap.json").read_text(encoding="utf-8"))
        val = (cfg.get("delivery") or {}).get("autoEscalate")
        if isinstance(val, bool):
            return val
        if isinstance(val, str):
            return val.strip().lower() in {"1", "on", "true", "yes"}
    except Exception:
        pass
    return False


def decide(out: dict, tool: str, args: dict, autoroute_on: bool, seen_files: set,
           replay_on: bool = True, deliver_inflight: bool = False) -> dict:
    """Pure decision: what message to show, whether to spawn, and the intent.

    P0 single-flight: when `deliver_inflight` is true (a live, non-wedged
    `uap deliver` already holds the project lock), never spawn a duplicate —
    the intent is still recorded so the running mission can pick it up."""
    reason = out.get("reason", "")
    route = out.get("route")
    hint = out.get("deliverHint") or ""
    # Older enforcers emitted a full command line ('uap deliver "..."'); the
    # hint is the INSTRUCTION — unwrap so the mission text isn't a command.
    m = re.fullmatch(r'uap deliver "(.+)"', hint.strip())
    if m:
        hint = m.group(1)
    # Accept the file-path key under ANY agent spelling. The enforcer was fixed
    # for this long ago; autoroute was not — so for opencode (which sends
    # `filePath`) file_path was always "", `spawn` was always False, and autoroute
    # was INERT: the gate blocked the edit, logged the intent, told the model to
    # call deliver… and deliver never ran. Observed live: 3 routed intents, 0
    # deliver runs, 0 files changed — work blocked but never delivered.
    file_path = (
        args.get("file_path") or args.get("filePath") or args.get("path")
        or args.get("target") or args.get("filename") or args.get("file") or ""
    )
    # A bash-routed source write carries its path AND content inside the command
    # (`cat > FILE << EOF`), not as tool args — recover both so the write becomes
    # REPLAYABLE instead of dead-ending. Without this the model's `cat >` rewrites
    # are blocked forever (octopus_invaders_v3, 2026-07-16: 35 min of blocked
    # heredoc rewrites, 0 landed).
    bash_content = None
    if not file_path and tool.lower() in BASH_TOOLS:
        bp, bc = _parse_bash_write(str(args.get("command") or ""))
        if bp and bc is not None:
            file_path = bp
            bash_content = bc

    if route != "deliver":
        return {"message": reason, "route": route, "spawn": False, "replay": False,
                "file_path": file_path, "hint": hint, "dedup_key": "", "intent": None}

    intent = {"ts": int(time.time()), "tool": tool, "file_path": file_path, "hint": hint}
    # P1 (plan D1): persist the blocked edit's actual old/new content (from the
    # enforcer's editIntent, falling back to the raw tool args) so the intent
    # is REPLAYABLE via `uap deliver --pending <file>` instead of a blind hint.
    edit_intent = out.get("editIntent") or {
        k: v
        for k, v in (
            ("old_string", args.get("old_string") or args.get("oldString") or args.get("old_str")),
            ("new_string", args.get("new_string") or args.get("newString") or args.get("new_str")),
            ("content", args.get("content")),
        )
        if isinstance(v, str)
    }
    # Recovered heredoc body overwrites the whole file — exactly what the blocked
    # `cat > FILE` would have done — so record it as a content-intent.
    if not edit_intent and bash_content is not None:
        edit_intent = {"content": bash_content}
    if edit_intent:
        intent["edit"] = edit_intent
    # Dedup PER CHANGE, not per file: base is the file when we have one, else
    # the hint (a BASH-routed source-write carries a `command`, not a path, and
    # requiring a path made that class unspawnable). When the edit's content is
    # recorded, suffix a hash of it — a bare file-path key marked the FILE seen
    # forever, so every LATER (different) blocked edit to the same file was
    # silently swallowed: never recorded as replayable, never applied (observed
    # 2026-07-18). Identical retries of the same edit still dedup exactly.
    dedup_key = file_path or hint
    if edit_intent:
        change_hash = hashlib.sha1(
            json.dumps(edit_intent, sort_keys=True).encode("utf-8", "replace")
        ).hexdigest()[:12]
        dedup_key = f"{dedup_key}#{change_hash}"
    # A REPLAYABLE intent (plan D1) carries the blocked edit's exact content, so
    # it can be applied to disk DETERMINISTICALLY via `uap deliver --pending`
    # (writeFileSync of the captured content — no model, no blind fan-out). This
    # is what actually LANDS the blocked write. Without it the intent is recorded
    # but never applied: the model re-emits the same write forever, the gate
    # re-blocks it every time, and 0 files change (observed 2026-07-16,
    # octopus_invaders_v3 — every deliver run frozen at phase 0 with an empty
    # project). Prefer replay over the model-spawn autoroute whenever available.
    replayable = bool(
        file_path
        and edit_intent
        and (isinstance(edit_intent.get("content"), str)
             or isinstance(edit_intent.get("old_string"), str))
    )
    # Deduped like a spawn (per change), so a retrying model does not re-run
    # `uap deliver --pending` for an identical edit — the lock only guards
    # CONCURRENT runs, the seen-set guards repeats. `replay_on` lets an operator
    # fall back to the model-spawn autoroute (UAP_DELIVER_PENDING_REPLAY=off).
    unseen = bool(dedup_key and dedup_key not in seen_files)
    replay = bool(replayable and replay_on and unseen)
    # P0 single-flight: a live, non-wedged deliver already owns this project —
    # do NOT spawn another (the pile-up of stuck duplicate runs came from here).
    spawn = bool(autoroute_on and not replay and hint and unseen and not deliver_inflight)
    message = reason
    if replay:
        message = reason + " [intent recorded to .uap/pending-deliver.jsonl — deterministic `uap deliver --pending` replay spawned: it applies the intent to disk and runs the gates; check the outcome ANYTIME with `uap deliver --pending-status`]"
    elif spawn:
        message = reason + " [auto-routed to `uap deliver` — running in the background]"
    elif deliver_inflight and hint and unseen:
        message = reason + " [a `uap deliver` run is already in progress for this project — NOT spawning a duplicate; intent recorded to .uap/pending-deliver.jsonl for it to pick up]"
    elif dedup_key and dedup_key in seen_files and (replayable or autoroute_on):
        message = reason + " [already auto-routed/applied for this change — see .uap/autoroute.log / pending-deliver.jsonl]"
    elif file_path:
        message = reason + (
            " [intent recorded to .uap/pending-deliver.jsonl — apply it yourself by running"
            " `uap deliver` with the exact intended change as the instruction]"
        )
    return {"message": message, "route": route, "spawn": spawn, "replay": replay,
            "file_path": file_path, "hint": hint, "dedup_key": dedup_key, "intent": intent}


def _seen_path(root: Path) -> Path:
    return root / UAP_DIR / SEEN_FILE


def _load_seen(root: Path) -> set:
    try:
        return set(l.strip() for l in _seen_path(root).read_text().splitlines() if l.strip())
    except Exception:
        return set()


LOCK_FILE = "autoroute.lock"
LOG_FILE = "autoroute.log"
COHERENT_LOCK = "coherent-mission.lock"


def _coherent_enabled() -> bool:
    # PHASE 1 (coherent-mission routing): route the WHOLE mission to ONE agentic
    # `uap deliver --epics` run (contracts -> scaffold -> fill, writes in-band)
    # instead of landing files one at a time via the per-file replay/model-spawn
    # side-channel — which produces syntactically-valid but NON-integrating output
    # (index.html loading 2 of 9 scripts, mismatched module APIs; octopus, 07-16).
    # Default OFF until epic-run phase-0 convergence is hardened; enable with
    # UAP_DELIVER_COHERENT_MISSION=1/on/true/yes.
    v = os.environ.get("UAP_DELIVER_COHERENT_MISSION", "off").lower()
    return v in {"1", "on", "true", "yes"}


def coherent_route(coherent_on: bool, route: str, has_write_intent: bool,
                   mission: str, inflight: bool) -> str:
    """Whether to route the whole mission to one coherent epic run. Returns
    'spawn' (start it), 'wait' (one already in flight — suppress the per-file
    side-channel), or '' (not applicable; fall through to replay/spawn)."""
    if not (coherent_on and route == "deliver" and has_write_intent and mission):
        return ""
    return "wait" if inflight else "spawn"


def _pid_alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
        return True
    except Exception:
        return False


@contextmanager
def _secure_uap_dir(root: Path):
    """Open .uap without following a final-component symlink."""
    directory_flags = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0)
    root_fd = os.open(str(root), directory_flags)
    try:
        try:
            os.mkdir(UAP_DIR, mode=0o700, dir_fd=root_fd)
        except FileExistsError:
            pass
        uap_fd = os.open(UAP_DIR, directory_flags, dir_fd=root_fd)
    finally:
        os.close(root_fd)
    try:
        yield uap_fd
    finally:
        os.close(uap_fd)


@contextmanager
def _pending_queue_lock(root: Path):
    """Serialize JSONL appends and Node consumption on one persistent inode."""
    with _secure_uap_dir(root) as uap_fd:
        flags = os.O_CREAT | os.O_RDWR | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
        fd = os.open(PENDING_LOG + ".lock", flags, 0o600, dir_fd=uap_fd)
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            os.close(fd)
            raise OSError("pending queue lock is not a regular file")
        with os.fdopen(fd, "r+") as handle:
            deadline = time.monotonic() + 5.0
            while True:
                try:
                    fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    break
                except BlockingIOError:
                    if time.monotonic() >= deadline:
                        raise TimeoutError("timed out waiting for pending queue lock: " + str(root / UAP_DIR / (PENDING_LOG + ".lock")))
                    time.sleep(0.005)
            try:
                yield uap_fd
            finally:
                # Never unlink the lock file: waiters must queue on this same inode.
                # Process death releases flock automatically, so no stale reclaimer
                # can delete a replacement lock acquired by a competing runtime.
                fcntl.flock(handle, fcntl.LOCK_UN)


def _append_pending_intent(root: Path, intent: dict) -> None:
    with _pending_queue_lock(root) as uap_fd:
        flags = os.O_WRONLY | os.O_APPEND | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
        try:
            fd = os.open(PENDING_LOG, flags, dir_fd=uap_fd)
        except FileNotFoundError:
            fd = os.open(PENDING_LOG, flags | os.O_CREAT | os.O_EXCL, 0o600, dir_fd=uap_fd)
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            os.close(fd)
            raise OSError("pending queue is not a regular file")
        with os.fdopen(fd, "ab") as f:
            f.write((json.dumps(intent) + "\n").encode("utf-8"))


def _deliver_wedge_timeout() -> int:
    """Seconds of heartbeat silence after which a holder counts as wedged.

    MUST match DEFAULT_WEDGE_TIMEOUT_S in src/delivery/heartbeat.ts. It did not:
    this returned 600 while TypeScript used 1800, so for any heartbeat aged
    600-1800s the two readers of the SAME file reached opposite conclusions —
    this hook treating the holder as dead (and so eligible for a duplicate
    autoroute spawn) at the very moment the lock path still deferred to it.
    Divergent readers of one file is the bug heartbeat.ts was created to stop;
    it does not stop at the language boundary. Pinned by
    tools/agents/tests/test_deliver_autoroute.py.
    """
    raw = os.environ.get("UAP_DELIVER_WEDGE_TIMEOUT")
    try:
        if raw is not None:
            v = int(float(raw))
            if v > 0:
                return v
    except Exception:
        pass
    return 1800


def _deliver_inflight(root: Path) -> bool:
    """True when a `uap deliver` run already holds the project lock and is NOT
    wedged (P0 single-flight). Shared contract with src/cli/deliver.ts:
    `.uap/deliver.lock` first field = holder PID; `.uap/deliver.heartbeat` =
    unix-epoch seconds refreshed each turn. A live holder with a fresh (or
    missing/starting) heartbeat is inflight; a live holder whose heartbeat is
    older than the wedge timeout is treated as dead so autoroute may proceed."""
    try:
        pid = int((root / UAP_DIR / "deliver.lock").read_text().split("|")[0].strip())
    except Exception:
        return False
    if not _pid_alive(pid):
        return False
    try:
        hb = int((root / UAP_DIR / "deliver.heartbeat").read_text().strip())
        if (int(time.time()) - hb) > _deliver_wedge_timeout():
            return False  # wedged holder — not really inflight
    except Exception:
        pass  # no/unreadable heartbeat -> a live PID counts as inflight
    return True


def _acquire_slot(root: Path) -> bool:
    """One in-flight autoroute deliver per repo: a lockfile holding the child
    pid. Stale locks (dead pid) are reclaimed. Best-effort; failure = no slot."""
    lock = root / UAP_DIR / LOCK_FILE
    try:
        if lock.exists():
            pid = int(lock.read_text().strip() or "0")
            if pid and _pid_alive(pid):
                return False
        return True
    except Exception:
        return False


def _spawn_deliver(root: Path, hint: str, *, with_critic: bool = False) -> None:
    """Spawn `uap deliver [--critic] -- "<hint>"` fully detached. Best-effort; never
    raises. The hint is passed after `--` (a pure operand — no flag smuggling),
    bounded turn budget, output logged to .uap/autoroute.log for visibility."""
    import subprocess
    if hint.startswith("-"):
        return  # never let a hint be parsed as a flag
    if not _acquire_slot(root):
        return  # another autoroute mission is already converging in this repo
    try:
        log = (root / UAP_DIR / LOG_FILE).open("a")
    except Exception:
        log = subprocess.DEVNULL
    try:
        # Budget: --max-turns 5 / --ceiling 10 was too tight for a routed deliver to
        # BUILD the change and then get it through the gate ladder — especially on a
        # slow local model, where a single build+verify cycle eats several turns.
        # (It was doubly starved while the agent could still spelunk .uap/ internals,
        # which burned half the budget; that hole is closed separately.) Raised so a
        # routed change has room to converge. UAP_AUTOROUTE_MAX_TURNS /
        # UAP_AUTOROUTE_CEILING override.
        max_turns = os.environ.get("UAP_AUTOROUTE_MAX_TURNS", "12")
        ceiling = os.environ.get("UAP_AUTOROUTE_CEILING", "25")
        cmd = ["uap", "deliver", "--max-turns", max_turns, "--ceiling", ceiling]
        if with_critic:
            cmd.append("--critic")
        cmd.extend(["--", hint])
        proc = subprocess.Popen(
            cmd,
            cwd=str(root),
            stdout=log, stderr=log, stdin=subprocess.DEVNULL,
            start_new_session=True,
        )
        try:
            (root / UAP_DIR / LOCK_FILE).write_text(str(proc.pid))
        except Exception:
            pass
    except Exception:
        pass


def _replay_enabled() -> bool:
    # Deterministic pending-intent replay writes the recorded content to disk
    # WITHOUT re-running the policy gate that blocked the write in the first
    # place — the pentest (2026-12-27) flagged exactly this as a bypass: a
    # blocked Edit re-enters the tree via replay, judged only by build/test
    # gates, not by the policy layer. Replay also replays the SHARED queue, so
    # one session's auto-spawn applies other sessions'/worktrees' intents
    # (observed live: a spawn for one file queued 20 stale intents from peer
    # worktrees, the 12-25 replay applied 5 and rolled back on their gates).
    # DEFAULT OFF (pentest hardening): replay becomes an explicit operator
    # action — UAP_DELIVER_PENDING_REPLAY=1/on opt-in, or a deliberate
    # `uap deliver --pending <file>` with a scoped file argument. Blocked
    # edits still record intents; they just do not self-apply.
    v = os.environ.get("UAP_DELIVER_PENDING_REPLAY", "off").lower()
    return v in {"1", "on", "true", "yes"}


_PROJECT_MANIFESTS = (
    "package.json",
    "pyproject.toml",
    "Cargo.toml",
    "go.mod",
    "Makefile",
    "pom.xml",
    "build.gradle",
    "build.gradle.kts",
    "CMakeLists.txt",
    "composer.json",
    "Gemfile",
    "deno.json",
)


def _resolve_replay_cwd(root: Path, file_arg: str) -> Path:
    """Resolve the nearest worktree or package root for *file_arg* within *root*.

    When a direct edit inside `.worktrees/<slug>/...` or a nested package is
    replayed via `uap deliver --pending`, running from the bare repo root misses
    the worktree's manifests and fast-tier gates. Walk upward from the target
    file's parent (never leaving *root*) to find the nearest manifest or linked
    worktree `.git` boundary; fall back to *root*.
    """
    if not file_arg:
        return root
    try:
        root_resolved = root.resolve()
        candidate_path = Path(file_arg)
        if not candidate_path.is_absolute():
            candidate_path = root_resolved / candidate_path
        target_resolved = candidate_path.resolve()
        # Containment check: never step outside the hook's repo root.
        try:
            target_resolved.relative_to(root_resolved)
        except ValueError:
            return root
        cur = target_resolved.parent
        worktree_candidate: Path | None = None
        while True:
            if cur == root_resolved:
                break
            if any((cur / m).exists() for m in _PROJECT_MANIFESTS):
                return cur
            if (cur / ".git").exists() and worktree_candidate is None:
                worktree_candidate = cur
            parent = cur.parent
            if parent == cur:
                break
            cur = parent
        if worktree_candidate is not None:
            return worktree_candidate
    except Exception:
        pass
    return root


def _spawn_pending_replay(root: Path, file_arg: str) -> bool:
    """Spawn queue-scoped `uap deliver --pending` detached: replay the whole
    pending snapshot as ONE transaction (no model), then verify it once. The
    target still chooses replay_cwd so nested worktrees/packages keep their
    gates. Serialized behind the same one-in-flight lock as _spawn_deliver so
    concurrent blocked writes do not pile up runs; the model's retry of any
    still-unwritten file re-triggers a replay once the lock frees.
    Best-effort; never raises."""
    import subprocess
    if not file_arg or file_arg.startswith("-"):
        return False  # need a target to choose cwd, and never let one be parsed as a flag
    if not _acquire_slot(root):
        return False  # leave the change unseen so a later retry can drain it
    try:
        log = (root / UAP_DIR / LOG_FILE).open("a")
    except Exception:
        log = subprocess.DEVNULL
    try:
        replay_cwd = _resolve_replay_cwd(root, file_arg)
        proc = subprocess.Popen(
            ["uap", "deliver", "--pending"],
            cwd=str(replay_cwd),
            stdout=log, stderr=log, stdin=subprocess.DEVNULL,
            start_new_session=True,
        )
        try:
            (root / UAP_DIR / LOCK_FILE).write_text(str(proc.pid))
        except Exception:
            pass
        return True
    except Exception:
        return False


def _recover_mission(root: Path) -> str:
    """Best-available mission text for a coherent epic run: the completion
    ledger's `mission`, else the newest deliver run's `instruction`. '' if none
    (then coherent routing is skipped and the per-file paths handle the write)."""
    try:
        p = root / UAP_DIR / "completion-ledger.json"
        if p.exists():
            m = json.loads(p.read_text()).get("mission")
            if isinstance(m, str) and m.strip():
                return m.strip()
    except Exception:
        pass
    try:
        runs = sorted((root / UAP_DIR / "deliver-runs").glob("run-*"),
                      key=lambda x: x.stat().st_mtime, reverse=True)
        for r in runs:
            try:
                m = json.loads((r / "state.json").read_text()).get("instruction")
                if isinstance(m, str) and m.strip():
                    return m.strip()
            except Exception:
                continue
    except Exception:
        pass
    return ""


def _coherent_inflight(root: Path) -> bool:
    """One coherent epic run per repo; a live lock pid means one is building."""
    lock = root / UAP_DIR / COHERENT_LOCK
    try:
        if lock.exists():
            pid = int(lock.read_text().strip() or "0")
            return bool(pid and _pid_alive(pid))
    except Exception:
        pass
    return False


def _spawn_coherent_epic(root: Path, mission: str) -> None:
    """Spawn ONE `uap deliver --epics -- "<mission>"` (agentic, in-process) that
    builds the whole mission COHERENTLY through the phase flow. Detached, one per
    repo. Best-effort; never raises."""
    import subprocess
    if not mission or mission.startswith("-") or _coherent_inflight(root):
        return
    try:
        log = (root / UAP_DIR / LOG_FILE).open("a")
    except Exception:
        log = subprocess.DEVNULL
    try:
        proc = subprocess.Popen(
            ["uap", "deliver", "--epics", "--", mission],
            cwd=str(root), stdout=log, stderr=log, stdin=subprocess.DEVNULL,
            start_new_session=True,
        )
        try:
            (root / UAP_DIR / COHERENT_LOCK).write_text(str(proc.pid))
        except Exception:
            pass
    except Exception:
        pass


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--tool", default="")
    ap.add_argument("--args", default="{}")
    ap.add_argument("--root", default=".")
    ap.add_argument("--policy", default="")
    ns = ap.parse_args()

    try:
        out = json.loads(sys.stdin.read() or "{}")
    except Exception:
        out = {}
    try:
        args = json.loads(ns.args or "{}")
    except Exception:
        args = {}

    root = Path(ns.root)
    is_escalation = bool(out.get("escalation"))
    autoroute_effective = _autoroute_enabled() or (is_escalation and _auto_escalate_enabled(root))
    d = decide(out, ns.tool, args, autoroute_effective, _load_seen(root), _replay_enabled(),
               _deliver_inflight(root))

    prefix = ("[UAP policy blocked: " + ns.policy + "] ") if ns.policy else ""
    if d["intent"] is not None:
        try:
            _append_pending_intent(root, d["intent"])
        except Exception:
            sys.stdout.write(prefix + d["message"] + " [FAILED to record the pending intent; no replay or autoroute was started. Fix the .uap queue and retry the blocked write — the change remains retry-eligible]")
            return

    # PHASE 1 (opt-in): route the whole mission to ONE coherent agentic epic run
    # instead of the per-file side-channel. When it takes over, the single
    # `uap deliver --epics` run owns the build, so we do NOT also fire per-file
    # replay/spawn for this write (that is what produced non-integrating output).
    coherent = ""
    message = d["message"]
    if _coherent_enabled() and d["route"] == "deliver" and d["file_path"]:
        mission = _recover_mission(root)
        coherent = coherent_route(True, d["route"], True, mission, _coherent_inflight(root))
        if coherent == "spawn":
            _spawn_coherent_epic(root, mission)
            message = d["message"] + " [routed to a single coherent `uap deliver --epics` run — building the whole mission in-band]"
        elif coherent == "wait":
            message = d["message"] + " [a coherent `uap deliver --epics` run is already building this mission — intent recorded, not re-routed]"

    if not coherent and (d["replay"] or d["spawn"]):
        started = False
        if d["replay"]:
            # A busy/failed spawn must remain unseen: the next blocked retry may
            # then start a drain instead of being swallowed by the seen-set.
            started = _spawn_pending_replay(root, d["file_path"])
            if not started:
                message = d["message"] + " [replay could not start; intent remains pending and eligible for retry]"
        else:
            _spawn_deliver(root, d["hint"], with_critic=is_escalation)
            started = True
        if started:
            try:
                key = d.get("dedup_key") or d["file_path"] or d["hint"]
                with _seen_path(root).open("a") as f:
                    f.write(key.replace("\n", " ").replace("\r", " ") + "\n")
            except Exception:
                pass

    sys.stdout.write(prefix + message)


if __name__ == "__main__":
    main()
