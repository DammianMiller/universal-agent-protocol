#!/usr/bin/env python3
"""A model can replay the SAME coherent assistant text turn after turn.

Observed live (fp:7a2dfe71, 2026-12-22): with tools stripped, a qwen-fn
session produced a 2422-char self-diagnosis, then replayed it verbatim for
3 continued turns. Every existing guard declined it for a defensible reason:

  repeat breaker   counts per-RESPONSE degenerate repetition; a replayed
                   response is internally non-repetitive.
  call/loop guards key off tool calls; a replay has none.
  self-stuck       needs "stuck" phrasing; the replay is polished prose.

The blind spot is CROSS-TURN replay of text-only turns. The detector is
stateless: it reads the trailing text-only assistant turns of the REQUEST
transcript and counts how many reproduce the final turn's normalized text.
"""

import importlib.util
import os
import sys
import unittest
from pathlib import Path

PROXY = Path(__file__).resolve().parents[3] / "tools" / "agents" / "scripts" / "anthropic_proxy.py"


def load_proxy(env: dict | None = None):
    """Import the proxy module with a chosen env (thresholds are read at import)."""
    saved = dict(os.environ)
    os.environ.update(env or {})
    try:
        spec = importlib.util.spec_from_file_location(f"proxy_{len(sys.modules)}", PROXY)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        return mod
    finally:
        os.environ.clear()
        os.environ.update(saved)


def _para(seed: str, n: int = 460) -> str:
    """A deterministic paragraph of >= 400 non-whitespace characters."""
    base = f"{seed} the pending build step needs its manifest regenerated before the next phase can run"
    out = ""
    while len(out.replace(" ", "")) < n:
        out += base + " "
    return out.strip()


def replay_transcript(text: str, turns: int) -> dict:
    """`turns` consecutive text-only assistant turns, all saying `text`,
    interleaved with the client's auto-continue user turns."""
    messages: list = []
    for i in range(turns):
        messages.append({"role": "user", "content": "continue"})
        messages.append(
            {"role": "assistant", "content": [{"type": "text", "text": text}]}
        )
    return {"messages": messages}


class TestCrossTurnReplay(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.proxy = load_proxy()

    def monitor(self):
        return self.proxy.SessionMonitor(context_window=100000)

    def record(self, mon, body):
        return self.proxy._record_last_assistant_tool_calls(body, mon)

    def test_three_replays_trip_stuck_break(self):
        # The observed shape: the same long text three turns in a row.
        mon = self.monitor()
        text = _para("diagnosis-alpha")
        self.record(mon, replay_transcript(text, 3))
        should, reason = mon.should_force_stuck_break()
        self.assertTrue(should)
        self.assertIn("cross-turn replay", reason)

    def test_two_replays_do_not_trip(self):
        # Below the threshold a re-stated summary stays unflagged.
        mon = self.monitor()
        text = _para("diagnosis-beta")
        self.record(mon, replay_transcript(text, 2))
        should, reason = mon.should_force_stuck_break()
        self.assertFalse(should)
        self.assertNotIn("cross-turn replay", reason)

    def test_varied_text_does_not_trip(self):
        mon = self.monitor()
        body = {"messages": []}
        for seed in ("one", "two", "three", "four"):
            body["messages"].append({"role": "user", "content": "continue"})
            body["messages"].append(
                {
                    "role": "assistant",
                    "content": [{"type": "text", "text": _para(seed)}],
                }
            )
        mon = self.monitor()
        self.record(mon, body)
        should, reason = mon.should_force_stuck_break()
        self.assertFalse(should)
        self.assertNotIn("cross-turn replay", reason)

    def test_tool_turn_breaks_the_run(self):
        # A replay chain interrupted by a real tool call is not counted.
        mon = self.monitor()
        text = _para("diagnosis-gamma")
        messages = [
            {"role": "user", "content": "continue"},
            {"role": "assistant", "content": [{"type": "text", "text": text}]},
            {"role": "user", "content": "continue"},
            {"role": "assistant", "content": [{"type": "text", "text": text}]},
            {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "t1", "content": "ok"}]},
            {"role": "assistant", "content": [
                {"type": "tool_use", "id": "t1", "name": "Bash", "input": {"command": "ls"}}
            ]},
        ]
        fingerprint = self.record(mon, {"messages": messages})
        self.assertTrue(fingerprint)
        self.assertEqual(mon.cross_turn_replay_run, 0)
        should, reason = mon.should_force_stuck_break()
        self.assertNotIn("cross-turn replay", reason or "")

    def test_truncated_variant_still_counts(self):
        # A budget-truncated replay is a PREFIX of the fuller text: same loop.
        mon = self.monitor()
        full = _para("diagnosis-delta")
        truncated = full[: len(full) // 2]
        body = {"messages": [
            {"role": "user", "content": "continue"},
            {"role": "assistant", "content": [{"type": "text", "text": full}]},
            {"role": "user", "content": "continue"},
            {"role": "assistant", "content": [{"type": "text", "text": truncated}]},
            {"role": "user", "content": "continue"},
            {"role": "assistant", "content": [{"type": "text", "text": truncated}]},
        ]}
        self.record(mon, body)
        # full + two truncated copies = a 3-turn run of the SAME text: trips.
        self.assertGreaterEqual(mon.cross_turn_replay_run, 3)
        should, reason = mon.should_force_stuck_break()
        self.assertTrue(should)
        self.assertIn("cross-turn replay", reason)

    def test_short_interjections_do_not_trip(self):
        # "Done." repeated forever is chatty, not the replay pathology, and
        # a trivial short text must never prefix-match a long one into a run.
        mon = self.monitor()
        body = {"messages": []}
        for _ in range(4):
            body["messages"].append({"role": "user", "content": "continue"})
            body["messages"].append(
                {"role": "assistant", "content": [{"type": "text", "text": "Done."}]}
            )
        self.record(mon, body)
        self.assertEqual(mon.cross_turn_replay_run, 0)

    def test_whitespace_and_case_do_not_defeat_detection(self):
        mon = self.monitor()
        text = _para("diagnosis-epsilon")
        padded = "  " + text.upper().replace(" ", "  ") + "\n"
        body = {"messages": [
            {"role": "user", "content": "continue"},
            {"role": "assistant", "content": [{"type": "text", "text": text}]},
            {"role": "user", "content": "continue"},
            {"role": "assistant", "content": [{"type": "text", "text": padded}]},
            {"role": "user", "content": "continue"},
            {"role": "assistant", "content": [{"type": "text", "text": padded}]},
        ]}
        self.record(mon, body)
        should, reason = mon.should_force_stuck_break()
        self.assertTrue(should)
        self.assertIn("cross-turn replay", reason)

    def test_plain_string_content_counts_too(self):
        mon = self.monitor()
        text = _para("diagnosis-zeta")
        body = {"messages": [
            {"role": "user", "content": "continue"},
            {"role": "assistant", "content": text},
            {"role": "user", "content": "continue"},
            {"role": "assistant", "content": text},
            {"role": "user", "content": "continue"},
            {"role": "assistant", "content": text},
        ]}
        self.record(mon, body)
        should, reason = mon.should_force_stuck_break()
        self.assertTrue(should)


class TestDirectiveMatchesTheReplay(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.proxy = load_proxy()

    def inject(self, mon):
        body = {"model": "m", "messages": [{"role": "user", "content": "go"}]}
        self.proxy._maybe_inject_stuck_break(body, mon)
        return body

    def test_replay_loop_gets_its_own_words(self):
        mon = self.proxy.SessionMonitor(context_window=100000)
        mon.cross_turn_replay_run = 3
        body = self.inject(mon)
        directive = body["messages"][0]["content"]
        self.assertIn("word for word", directive)
        self.assertIn("Do NOT re-emit", directive)

    def test_tool_choice_is_released_so_a_text_turn_is_possible(self):
        mon = self.proxy.SessionMonitor(context_window=100000)
        mon.cross_turn_replay_run = 3
        body = {
            "model": "m",
            "messages": [{"role": "user", "content": "go"}],
            "tool_choice": "required",
        }
        self.proxy._maybe_inject_stuck_break(body, mon)
        self.assertEqual(body["tool_choice"], "auto")

    def test_other_stuck_reasons_keep_their_directives(self):
        mon = self.proxy.SessionMonitor(context_window=100000)
        mon.self_stuck_streak = 99
        body = self.inject(mon)
        self.assertNotIn("word for word", body["messages"][0]["content"])
        self.assertIn("repeating a failing action", body["messages"][0]["content"])


class TestDisabledByEnv(unittest.TestCase):
    def test_run_threshold_zero_disables_the_signal(self):
        proxy = load_proxy({"PROXY_CROSS_TURN_REPLAY_RUN": "0"})
        mon = proxy.SessionMonitor(context_window=100000)
        text = _para("diagnosis-disabled")
        proxy._record_last_assistant_tool_calls(mon=mon, anthropic_body=replay_transcript(text, 5)) if False else None
        # direct call signature: (anthropic_body, monitor)
        proxy._record_last_assistant_tool_calls(replay_transcript(text, 5), mon)
        should, reason = mon.should_force_stuck_break()
        self.assertFalse(should)
        self.assertNotIn("cross-turn replay", reason or "")


if __name__ == "__main__":
    unittest.main()
