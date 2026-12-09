"""Tests for deliver-autoroute (R1 follow-up): consume route:deliver."""
import importlib.util
import io
import json
import os
import tempfile
import unittest
from unittest import mock
from pathlib import Path

HELPER = Path(__file__).resolve().parents[3] / "templates" / "hooks" / "deliver_autoroute.py"
spec = importlib.util.spec_from_file_location("deliver_autoroute", HELPER)
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

BLOCK_OUT = {
    "allowed": False,
    "reason": "BLOCKED: do not edit src/foo.ts directly.",
    "route": "deliver",
    "deliverHint": 'uap deliver "implement the intended change to src/foo.ts"',
}
ARGS = {"file_path": "/repo/src/foo.ts"}


class DecideTest(unittest.TestCase):
    def test_non_deliver_route_is_passthrough(self):
        d = mod.decide({"reason": "blocked", "route": "worktree"}, "Write", ARGS, True, set())
        self.assertFalse(d["spawn"])
        self.assertIsNone(d["intent"])
        self.assertEqual(d["message"], "blocked")

    def test_deliver_route_logs_intent_no_spawn_when_off(self):
        d = mod.decide(BLOCK_OUT, "Write", ARGS, False, set())
        self.assertFalse(d["spawn"])
        self.assertFalse(d["replay"])  # no recorded content -> not replayable
        self.assertIsNotNone(d["intent"])
        self.assertEqual(d["intent"]["file_path"], "/repo/src/foo.ts")
        # autoroute off + no recorded content: message is annotated to tell the
        # agent to run deliver itself; the block reason is preserved as prefix.
        self.assertTrue(d["message"].startswith(BLOCK_OUT["reason"]))
        self.assertIn("apply it yourself", d["message"])

    def test_deliver_route_spawns_when_on_and_unseen(self):
        d = mod.decide(BLOCK_OUT, "Write", ARGS, True, set())
        self.assertTrue(d["spawn"])
        self.assertIn("auto-routed", d["message"])

    def test_deliver_route_dedupes_seen_file(self):
        d = mod.decide(BLOCK_OUT, "Write", ARGS, True, {"/repo/src/foo.ts"})
        self.assertFalse(d["spawn"])
        self.assertIn("already auto-routed", d["message"])

    def test_no_spawn_without_hint(self):
        out = dict(BLOCK_OUT); out["deliverHint"] = ""
        d = mod.decide(out, "Write", ARGS, True, set())
        self.assertFalse(d["spawn"])


class LoggingTest(unittest.TestCase):
    def test_main_logs_pending_intent(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            # invoke main() via subprocess to exercise the full path (autoroute off)
            import subprocess, sys
            env = dict(os.environ); env.pop("UAP_DELIVER_AUTOROUTE", None)
            p = subprocess.run(
                [sys.executable, str(HELPER), "--tool", "Write",
                 "--args", json.dumps(ARGS), "--root", str(root), "--policy", "delivery-enforcement"],
                input=json.dumps(BLOCK_OUT), capture_output=True, text=True, env=env,
            )
            self.assertIn("BLOCKED", p.stdout)
            log = root / ".uap" / "pending-deliver.jsonl"
            self.assertTrue(log.exists(), "intent must be logged")
            rec = json.loads(log.read_text().strip())
            self.assertEqual(rec["file_path"], "/repo/src/foo.ts")


class AgentKeySpellingTest(unittest.TestCase):
    """autoroute must accept EVERY agent's file-path key.

    The enforcer was fixed for this long ago; autoroute was not — so for opencode
    (which sends `filePath`) file_path was always "", `spawn` was always False, and
    autoroute was INERT: the gate blocked the edit, logged the intent, told the
    model to call deliver… and deliver never ran. Observed live: 3 routed intents,
    0 deliver runs, 0 files changed — work blocked but never delivered. The old
    tests only ever passed snake_case, which is why this went unnoticed.
    """

    def test_opencode_filePath_spawns(self):
        d = mod.decide(BLOCK_OUT, "Write", {"filePath": "/repo/src/foo.ts"}, True, set())
        self.assertTrue(d["spawn"])
        self.assertEqual(d["dedup_key"], "/repo/src/foo.ts")

    def test_claude_file_path_still_spawns(self):
        d = mod.decide(BLOCK_OUT, "Write", {"file_path": "/repo/src/foo.ts"}, True, set())
        self.assertTrue(d["spawn"])

    def test_other_spellings(self):
        for key in ("path", "target", "filename", "file"):
            d = mod.decide(BLOCK_OUT, "Write", {key: "/repo/src/foo.ts"}, True, set())
            self.assertTrue(d["spawn"], key)


class BashRoutedIntentTest(unittest.TestCase):
    """A BASH-routed source-write carries a `command`, not a path — requiring
    file_path made that whole class unspawnable (blocked, then silently dropped).
    The hint is what deliver actually runs, so it is the correct spawn key."""

    def test_bash_intent_spawns_on_hint_alone(self):
        d = mod.decide(BLOCK_OUT, "Bash", {"command": "cat > src/app.js <<EOF"}, True, set())
        self.assertTrue(d["spawn"])
        self.assertEqual(d["file_path"], "")           # genuinely has no path
        self.assertEqual(d["dedup_key"], d["hint"])    # …so it dedups on the hint

    def test_bash_intent_dedupes_on_hint(self):
        d1 = mod.decide(BLOCK_OUT, "Bash", {"command": "cat > a.js <<EOF"}, True, set())
        d2 = mod.decide(BLOCK_OUT, "Bash", {"command": "cat > a.js <<EOF"}, True, {d1["dedup_key"]})
        self.assertTrue(d1["spawn"])
        self.assertFalse(d2["spawn"])  # no double-spawn for the same change

    def test_still_never_spawns_without_a_hint(self):
        d = mod.decide({"reason": "x", "route": "deliver"}, "Bash", {"command": "cat > a.js"}, True, set())
        self.assertFalse(d["spawn"])


class BashHeredocReplayTest(unittest.TestCase):
    """A model whose Write tool is gated reaches for `cat > FILE << EOF ... EOF`.
    That heredoc carries the path AND body in the command, so autoroute recovers
    both and the write becomes REPLAYABLE — else the model's `cat >` rewrites are
    blocked forever (octopus_invaders_v3, 2026-07-16: 35 min, 0 landed)."""

    HEREDOC = 'cat > src/app.js <<EOF\nconsole.log(1)\nEOF'

    def test_parse_bash_write_extracts_path_and_body(self):
        p, b = mod._parse_bash_write(self.HEREDOC)
        self.assertEqual(p, 'src/app.js')
        self.assertEqual(b, 'console.log(1)')

    def test_parse_handles_wrapper_and_quoted_delim(self):
        cmd = "UAP_DELIVER_BYPASS=1 bash -c 'cat > /a/game.js << \"GAMEJS\"\nX=1\nGAMEJS'"
        p, b = mod._parse_bash_write(cmd)
        self.assertEqual(p, '/a/game.js')
        self.assertEqual(b, 'X=1')

    def test_parse_returns_none_for_non_heredoc(self):
        self.assertEqual(mod._parse_bash_write('cat > a.js'), (None, None))
        self.assertEqual(mod._parse_bash_write('echo hi > a.js'), (None, None))

    def test_bash_heredoc_is_replayable(self):
        d = mod.decide(BLOCK_OUT, "Bash", {"command": self.HEREDOC}, True, set())
        self.assertTrue(d["replay"])          # recovered content -> deterministic replay
        self.assertFalse(d["spawn"])
        self.assertEqual(d["file_path"], 'src/app.js')  # path recovered from the command
        self.assertEqual(d["intent"]["edit"]["content"], 'console.log(1)')

    def test_bash_without_body_still_model_spawns(self):
        # No heredoc body to recover -> not replayable -> model-spawn on the hint.
        d = mod.decide(BLOCK_OUT, "Bash", {"command": "cat > a.js <<EOF"}, True, set())
        self.assertFalse(d["replay"])
        self.assertTrue(d["spawn"])
        self.assertEqual(d["file_path"], "")


class ReplayIntentTest(unittest.TestCase):
    """A REPLAYABLE intent (the blocked edit's exact content was recorded) must
    be applied DETERMINISTICALLY via `uap deliver --pending` — not re-routed
    through a fresh model deliver that just re-blocks. Without this the blocked
    write is recorded but never lands: the model re-emits it forever and 0 files
    change (octopus_invaders_v3, 2026-07-16 — every run frozen at phase 0)."""

    REPLAY_ARGS = {"file_path": "/repo/src/foo.ts", "content": "const X = 1;\n"}

    def test_content_intent_is_replayable_not_model_spawn(self):
        d = mod.decide(BLOCK_OUT, "Write", self.REPLAY_ARGS, True, set())
        self.assertTrue(d["replay"])
        self.assertFalse(d["spawn"])  # deterministic replay, not a model run
        self.assertIn("--pending", d["message"])
        self.assertEqual(d["intent"]["edit"]["content"], "const X = 1;\n")

    def test_replay_not_gated_on_autoroute(self):
        d = mod.decide(BLOCK_OUT, "Write", self.REPLAY_ARGS, False, set())
        self.assertTrue(d["replay"])  # safe deterministic path runs even when autoroute is off
        self.assertFalse(d["spawn"])

    def test_enforcer_editIntent_old_new_is_replayable(self):
        out = dict(BLOCK_OUT); out["editIntent"] = {"old_string": "a", "new_string": "b"}
        d = mod.decide(out, "Edit", {"file_path": "/repo/src/foo.ts"}, True, set())
        self.assertTrue(d["replay"])
        self.assertFalse(d["spawn"])

    def test_non_replayable_still_model_spawns(self):
        d = mod.decide(BLOCK_OUT, "Write", ARGS, True, set())  # no content recorded
        self.assertFalse(d["replay"])
        self.assertTrue(d["spawn"])


class CoherentMissionRouteTest(unittest.TestCase):
    """Phase 1: route the whole mission to ONE agentic `uap deliver --epics` run
    instead of landing files one at a time via the per-file replay/model-spawn
    side-channel — which produced syntactically-valid but NON-integrating output
    (octopus_invaders_v3, 2026-07-16). Opt-in: UAP_DELIVER_COHERENT_MISSION."""

    def test_off_by_default(self):
        self.assertEqual(mod.coherent_route(False, "deliver", True, "build X", False), "")

    def test_spawn_when_on_mission_and_free(self):
        self.assertEqual(mod.coherent_route(True, "deliver", True, "build X", False), "spawn")

    def test_wait_when_run_already_inflight(self):
        self.assertEqual(mod.coherent_route(True, "deliver", True, "build X", True), "wait")

    def test_no_route_without_mission(self):
        self.assertEqual(mod.coherent_route(True, "deliver", True, "", False), "")

    def test_no_route_without_write_intent(self):
        self.assertEqual(mod.coherent_route(True, "deliver", False, "build X", False), "")

    def test_no_route_for_non_deliver(self):
        self.assertEqual(mod.coherent_route(True, "worktree", True, "build X", False), "")

    def test_recover_mission_from_ledger(self):
        import tempfile, os, json as _j
        from pathlib import Path
        with tempfile.TemporaryDirectory() as td:
            os.makedirs(os.path.join(td, ".uap"))
            _j.dump({"mission": "Build the thing"},
                    open(os.path.join(td, ".uap", "completion-ledger.json"), "w"))
            self.assertEqual(mod._recover_mission(Path(td)), "Build the thing")

    def test_recover_mission_empty_when_absent(self):
        import tempfile
        from pathlib import Path
        with tempfile.TemporaryDirectory() as td:
            self.assertEqual(mod._recover_mission(Path(td)), "")


class DeliverSingleFlightTest(unittest.TestCase):
    """P0: autoroute must NOT spawn a duplicate when a live deliver is inflight."""

    def _root(self) -> Path:
        d = tempfile.mkdtemp()
        (Path(d) / ".uap").mkdir(parents=True, exist_ok=True)
        return Path(d)

    def test_no_lock_is_not_inflight(self):
        self.assertFalse(mod._deliver_inflight(self._root()))

    def test_live_lock_fresh_heartbeat_is_inflight(self):
        import time
        r = self._root()
        (r / ".uap" / "deliver.lock").write_text(f"{os.getppid()}|now")  # live foreign pid
        (r / ".uap" / "deliver.heartbeat").write_text(str(int(time.time())))
        self.assertTrue(mod._deliver_inflight(r))

    def test_live_lock_missing_heartbeat_is_inflight(self):
        # Documented branch: a live holder with NO heartbeat yet (just starting
        # up) counts as inflight so a duplicate is not spawned during startup.
        r = self._root()
        (r / ".uap" / "deliver.lock").write_text(f"{os.getppid()}|now")  # no heartbeat file
        self.assertTrue(mod._deliver_inflight(r))

    def test_live_lock_corrupt_heartbeat_is_inflight(self):
        # A non-integer heartbeat is unreadable -> fall through to live-PID = inflight.
        r = self._root()
        (r / ".uap" / "deliver.lock").write_text(f"{os.getppid()}|now")
        (r / ".uap" / "deliver.heartbeat").write_text("not-a-number")
        self.assertTrue(mod._deliver_inflight(r))

    def test_live_lock_stale_heartbeat_is_not_inflight(self):
        import time
        r = self._root()
        (r / ".uap" / "deliver.lock").write_text(f"{os.getppid()}|now")
        # Derive the age from the hook's OWN threshold rather than hardcoding
        # one. The literal here used to be 700, which silently encoded the old
        # 600s default: when that default was corrected to 1800 to match
        # DEFAULT_WEDGE_TIMEOUT_S in heartbeat.ts, this test agreed with the bug
        # instead of catching it -- and because it loads templates/hooks (which
        # never received the correction) it kept passing on master while the
        # installed hook and the template disagreed.
        wedged = mod._deliver_wedge_timeout() + 60
        (r / ".uap" / "deliver.heartbeat").write_text(str(int(time.time()) - wedged))
        self.assertFalse(mod._deliver_inflight(r))

    def test_live_lock_heartbeat_just_inside_threshold_is_inflight(self):
        # The other side of the same boundary: just inside the threshold the
        # holder is alive, so a duplicate autoroute spawn must stay suppressed.
        # Without this, raising the threshold to a huge value would pass.
        import time
        r = self._root()
        (r / ".uap" / "deliver.lock").write_text(f"{os.getppid()}|now")
        fresh = max(0, mod._deliver_wedge_timeout() - 60)
        (r / ".uap" / "deliver.heartbeat").write_text(str(int(time.time()) - fresh))
        self.assertTrue(mod._deliver_inflight(r))

    def test_dead_pid_lock_is_not_inflight(self):
        r = self._root()
        (r / ".uap" / "deliver.lock").write_text("2147483646|old")  # not a live pid
        self.assertFalse(mod._deliver_inflight(r))

    def test_decide_suppresses_spawn_when_inflight(self):
        # replay_on=False forces the model-spawn path; inflight must still block it.
        spawned = mod.decide(BLOCK_OUT, "Write", ARGS, True, set(), False, False)
        self.assertTrue(spawned["spawn"])
        held = mod.decide(BLOCK_OUT, "Write", ARGS, True, set(), False, True)
        self.assertFalse(held["spawn"])
        self.assertIn("already in progress", held["message"])


class PendingReplaySpawnTest(unittest.TestCase):
    def test_spawn_is_queue_scoped_and_target_selects_cwd(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            (root / ".uap").mkdir()
            with (
                mock.patch.object(mod, "_acquire_slot", return_value=True),
                mock.patch.object(mod, "_resolve_replay_cwd", return_value=root) as resolve_cwd,
                mock.patch("subprocess.Popen") as popen,
            ):
                popen.return_value.pid = 4321
                self.assertTrue(mod._spawn_pending_replay(root, "nested/index.html"))

                resolve_cwd.assert_called_once_with(root, "nested/index.html")
                popen.assert_called_once()
                self.assertEqual(popen.call_args.args[0], ["uap", "deliver", "--pending"])
                self.assertEqual(popen.call_args.kwargs["cwd"], str(root))
                popen.call_args.kwargs["stdout"].close()

    def test_busy_slot_returns_false_without_spawning(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            with (
                mock.patch.object(mod, "_acquire_slot", return_value=False),
                mock.patch("subprocess.Popen") as popen,
            ):
                self.assertFalse(mod._spawn_pending_replay(root, "index.html"))
                popen.assert_not_called()

    def test_locked_append_preserves_intent_and_releases_lock(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            intent = {"ts": 1, "tool": "Write", "file_path": "a.js", "edit": {"content": "x"}}
            mod._append_pending_intent(root, intent)
            log = root / ".uap" / "pending-deliver.jsonl"
            self.assertEqual(json.loads(log.read_text()), intent)
            lock = Path(str(log) + ".lock")
            self.assertTrue(lock.is_file())
            mod._append_pending_intent(root, {**intent, "ts": 2})
            self.assertEqual(len(log.read_text().splitlines()), 2)

    def test_concurrent_python_appenders_never_lose_records(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            import subprocess
            import sys
            worker = (
                "import importlib.util, sys\n"
                "spec = importlib.util.spec_from_file_location('hook', sys.argv[1])\n"
                "hook = importlib.util.module_from_spec(spec)\n"
                "spec.loader.exec_module(hook)\n"
                "from pathlib import Path\n"
                "root = Path(sys.argv[2])\n"
                "worker = int(sys.argv[3])\n"
                "for i in range(20):\n"
                "    hook._append_pending_intent(root, {'ts': worker * 100 + i, 'tool': 'Write', 'file_path': 'a.js', 'edit': {'content': str(i)}})\n"
            )
            processes = [
                subprocess.Popen([sys.executable, "-c", worker, str(HELPER), str(root), str(worker_id)])
                for worker_id in range(4)
            ]
            for process in processes:
                self.assertEqual(process.wait(timeout=15), 0)
            lines = (root / ".uap" / "pending-deliver.jsonl").read_text().splitlines()
            records = [json.loads(line) for line in lines]
            self.assertEqual(len(records), 80)
            self.assertEqual({record["ts"] for record in records}, set(range(20)) | set(range(100, 120)) | set(range(200, 220)) | set(range(300, 320)))

    def test_active_slot_does_not_mark_replay_seen(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            (root / ".uap").mkdir()
            (root / ".uap" / "autoroute.lock").write_text(str(os.getpid()))
            import subprocess, sys
            env = dict(os.environ)
            env["UAP_DELIVER_PENDING_REPLAY"] = "1"
            p = subprocess.run(
                [sys.executable, str(HELPER), "--tool", "Write",
                 "--args", json.dumps(ReplayIntentTest.REPLAY_ARGS), "--root", str(root),
                 "--policy", "delivery-enforcement"],
                input=json.dumps(BLOCK_OUT), capture_output=True, text=True, env=env,
            )
            self.assertEqual(p.returncode, 0, p.stderr)
            self.assertIn("replay could not start", p.stdout)
            self.assertFalse((root / ".uap" / "autoroute-seen").exists())
            self.assertTrue((root / ".uap" / "pending-deliver.jsonl").exists())


    def test_failed_append_does_not_spawn_or_claim_retry_state(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            argv = [
                str(HELPER), "--tool", "Write", "--args", json.dumps({**ARGS, "content": "x"}),
                "--root", str(root), "--policy", "delivery-enforcement",
            ]
            with (
                mock.patch.object(mod.sys, "argv", argv),
                mock.patch.object(mod.sys, "stdin", io.StringIO(json.dumps(BLOCK_OUT))),
                mock.patch.object(mod.sys, "stdout", new_callable=io.StringIO) as stdout,
                mock.patch.object(mod, "_append_pending_intent", side_effect=OSError("queue read-only")),
                mock.patch.object(mod, "_replay_enabled", return_value=True),
                mock.patch.object(mod, "_coherent_enabled", return_value=False),
                mock.patch("subprocess.Popen") as popen,
            ):
                mod.main()
            self.assertIn("FAILED to record", stdout.getvalue())
            self.assertIn("retry-eligible", stdout.getvalue())
            popen.assert_not_called()
            self.assertFalse((root / ".uap" / "autoroute.lock").exists())
            self.assertFalse((root / ".uap" / "autoroute-seen").exists())

    def test_uap_symlink_cannot_redirect_pending_append(self):
        with tempfile.TemporaryDirectory() as td:
            base = Path(td)
            root = base / "root"
            outside = base / "outside"
            root.mkdir()
            outside.mkdir()
            (root / ".uap").symlink_to(outside, target_is_directory=True)
            with self.assertRaises(OSError):
                mod._append_pending_intent(root, {"ts": 1, "file_path": "a.js"})
            self.assertFalse((outside / "pending-deliver.jsonl").exists())
            self.assertFalse((outside / "pending-deliver.jsonl.lock").exists())

    def test_pending_symlink_cannot_redirect_pending_append(self):
        with tempfile.TemporaryDirectory() as td:
            base = Path(td)
            root = base / "root"
            outside = base / "outside.jsonl"
            (root / ".uap").mkdir(parents=True)
            outside.write_text("sentinel\n", encoding="utf-8")
            (root / ".uap" / "pending-deliver.jsonl").symlink_to(outside)
            with self.assertRaises(OSError):
                mod._append_pending_intent(root, {"ts": 1, "file_path": "a.js"})
            self.assertEqual(outside.read_text(encoding="utf-8"), "sentinel\n")

    def test_pending_special_files_are_refused_without_blocking(self):
        import socket
        for kind in ("directory", "fifo", "socket"):
            with self.subTest(kind=kind), tempfile.TemporaryDirectory() as td:
                root = Path(td)
                (root / ".uap").mkdir()
                queue = root / ".uap" / "pending-deliver.jsonl"
                sock = None
                if kind == "directory":
                    queue.mkdir()
                elif kind == "fifo":
                    os.mkfifo(queue)
                else:
                    sock = socket.socket(socket.AF_UNIX)
                    sock.bind(str(queue))
                try:
                    with self.assertRaises(OSError):
                        mod._append_pending_intent(root, {"ts": 1, "file_path": "a.js"})
                finally:
                    if sock is not None:
                        sock.close()

class WorktreeReplayCwdTest(unittest.TestCase):
    """Item 9: resolve the nearest worktree or package root for pending replay."""

    def test_resolves_worktree_package_root_instead_of_bare_repo_root(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            wt = root / ".worktrees" / "001-feature"
            src = wt / "src"
            src.mkdir(parents=True)
            (wt / "package.json").write_text('{"name":"demo"}', encoding="utf-8")
            target = src / "App.jsx"
            target.write_text("export default 1;\n", encoding="utf-8")

            resolved = mod._resolve_replay_cwd(root, str(target))
            self.assertEqual(resolved, wt.resolve())

            # Relative path inside worktree resolves identically
            resolved_rel = mod._resolve_replay_cwd(root, ".worktrees/001-feature/src/App.jsx")
            self.assertEqual(resolved_rel, wt.resolve())

    def test_resolves_worktree_git_boundary_even_without_manifest(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            wt = root / ".worktrees" / "002-scripts"
            (wt / "lib").mkdir(parents=True)
            (wt / ".git").write_text("gitdir: ../../.git/worktrees/002-scripts\n", encoding="utf-8")
            target = wt / "lib" / "tool.py"
            target.write_text("x = 1\n", encoding="utf-8")

            self.assertEqual(mod._resolve_replay_cwd(root, str(target)), wt.resolve())

    def test_never_escapes_repo_root(self):
        with tempfile.TemporaryDirectory() as td:
            outer = Path(td)
            repo = outer / "repo"
            repo.mkdir()
            outside = outer / "other" / "file.ts"
            outside.parent.mkdir()
            (outer / "other" / "package.json").write_text("{}", encoding="utf-8")
            outside.write_text("export const x = 1;\n", encoding="utf-8")

            self.assertEqual(mod._resolve_replay_cwd(repo, str(outside)), repo)


if __name__ == "__main__":
    unittest.main()
