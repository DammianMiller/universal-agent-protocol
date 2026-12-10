#!/usr/bin/env python3
"""Executor-payload write verification and forced-budget recharge.

Regression (observed live 2026-12-10, basalt-fn-dq8 arm): a session writing
files through Droid's Script executor (tools.Edit inside the payload) never
matched _WRITE_TOOL_CLASS, so every write looked like another no-write
exploration turn. The forced budget drained mid-build, the machine entered
review with unprod_exh=1, and the second exhaustion force-finalized a loop
that was shipping code ("Append pagoda.js part B", "Fix 2: dragon
orientation" — all real edits).

Three behaviors under test:
  1. _executor_payload_writes detects structured write APIs in payloads.
  2. A successful executor write result arms verified progress, which
     recharges the act budget (write chains never exhaust into wrap-up).
  3. A forced-budget exhaustion captures recent tool names for the
     unproductive review hint without touching cycling_tool_names, and the
     pre-existing no-write exhaustion -> finalize schedule is unchanged.
"""

import importlib.util
import unittest
from pathlib import Path


def _load_proxy():
    p = Path(__file__).resolve().parents[1] / "scripts" / "anthropic_proxy.py"
    spec = importlib.util.spec_from_file_location("anthropic_proxy", p)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


proxy = _load_proxy()

_EXECUTOR = "Script"
_CALL_ID = "call_test_001"


def _assistant_call(call_id: str, payload: str) -> dict:
    return {
        "role": "assistant",
        "content": [
            {
                "type": "tool_use",
                "id": call_id,
                "name": _EXECUTOR,
                "input": {"script": payload},
            }
        ],
    }


def _user_result(call_id: str, text: str, is_error: bool = False) -> dict:
    block = {"type": "tool_result", "tool_use_id": call_id, "content": text}
    if is_error:
        block["is_error"] = True
    return {"role": "user", "content": [block]}


WRITE_PAYLOAD = (
    "// Append part B\n"
    "await tools.Edit({ file_path: '/w/pagoda.js', old: 'a', new: 'b' })"
)


def _write_payload(tag: str) -> str:
    # Real write chains differ every turn (different files and content);
    # identical payloads would trip the exact-fingerprint cycle detector,
    # which is correct behavior for genuine repetition and not what this
    # suite exercises.
    return (
        f"// part {tag}\n"
        f"await tools.Edit({{ file_path: '/w/pagoda_{tag}.js', old: 'a', new: 'b' }})"
    )


def _read_payload(tag: str) -> str:
    return f"// check {tag}\nawait tools.Read({{ file_path: '/w/x.ts' }})"


class _Conversation:
    """A growing message list, like a real agentic session: each turn appends
    the assistant's tool_use and the user's tool_result. Synthetic one-shot
    bodies look like brand-new conversations and reset the state machine.
    Seeded past PROXY_TOOL_STATE_MIN_MESSAGES (6) so the active-loop gate is
    satisfied from the first driven turn, as in any session already mid-loop."""

    def __init__(self):
        self.messages: list[dict] = [
            {"role": "user", "content": "Build the pagoda renderer."},
            {
                "role": "assistant",
                "content": [{"type": "text", "text": "Setting up the scene."}],
            },
            {"role": "user", "content": "Continue with the roof geometry."},
            {
                "role": "assistant",
                "content": [{"type": "text", "text": "Reading the current state first."}],
            },
            {"role": "user", "content": "Go ahead."},
            {
                "role": "assistant",
                "content": [
                    {
                        "type": "tool_use",
                        "id": "call_seed_0",
                        "name": _EXECUTOR,
                        "input": {"script": _read_payload("seed")},
                    }
                ],
            },
            {
                "role": "user",
                "content": [
                    {
                        "type": "tool_result",
                        "tool_use_id": "call_seed_0",
                        "content": "seed state read",
                    }
                ],
            },
        ]

    def add(self, call_id: str, payload: str, result: str, is_error: bool = False):
        self.messages.append(_assistant_call(call_id, payload))
        self.messages.append(_user_result(call_id, result, is_error))

    def body(self) -> dict:
        return {"messages": list(self.messages)}


class ExecutorPayloadWriteDetection(unittest.TestCase):
    def test_structured_write_apis_detected(self):
        self.assertTrue(proxy._executor_payload_writes("await tools.Edit({})"))
        self.assertTrue(proxy._executor_payload_writes("tools.Write(p, c)"))
        self.assertTrue(proxy._executor_payload_writes("fs.writeFileSync(p, c)"))
        self.assertTrue(proxy._executor_payload_writes("tools.MultiEdit({})"))

    def test_non_write_payloads_not_detected(self):
        self.assertFalse(proxy._executor_payload_writes("cat /tmp/a | grep x"))
        # A redirect is deliberately NOT a write signal: '>' appears in grep
        # patterns and comparisons constantly and would mask real stalls.
        self.assertFalse(proxy._executor_payload_writes("grep -r 'a>b' /w"))
        self.assertFalse(proxy._executor_payload_writes(""))
        self.assertFalse(proxy._executor_payload_writes("await tools.Read({})"))


class ExecutorWriteArmsVerifiedProgress(unittest.TestCase):
    def setUp(self):
        self.monitor = proxy.SessionMonitor()

    def test_write_payload_arms_progress(self):
        conv = _Conversation()
        conv.add(_CALL_ID, WRITE_PAYLOAD, "Applied edit successfully.")
        proxy._record_last_assistant_tool_calls(conv.body(), self.monitor)
        self.assertTrue(self.monitor.tool_state_verified_progress_pending)

    def test_read_payload_does_not_arm_progress(self):
        conv = _Conversation()
        conv.add("call_read_1", _read_payload("r1"), "file contents here")
        proxy._record_last_assistant_tool_calls(conv.body(), self.monitor)
        self.assertFalse(self.monitor.tool_state_verified_progress_pending)

    def test_failed_write_result_does_not_arm_progress(self):
        conv = _Conversation()
        conv.add("call_err_1", WRITE_PAYLOAD, "Edit failed.", is_error=True)
        proxy._record_last_assistant_tool_calls(conv.body(), self.monitor)
        self.assertFalse(self.monitor.tool_state_verified_progress_pending)


class _StateMachineHarness:
    """Drives the state machine over one growing conversation."""

    def __init__(self):
        self.monitor = proxy.SessionMonitor()
        self.conv = _Conversation()

    def turn(self, call_id: str, payload: str, result: str, is_error: bool = False):
        self.conv.add(call_id, payload, result, is_error)
        body = self.conv.body()
        proxy._record_last_assistant_tool_calls(body, self.monitor)
        return proxy._resolve_state_machine_tool_choice(
            body,
            self.monitor,
            has_tool_results=True,
            last_user_has_tool_result=True,
        )


class BudgetRechargeOnVerifiedProgress(unittest.TestCase):
    """A write chain must never exhaust the act budget; a read-only chain
    must still drain -> review -> finalize exactly as before."""

    def test_write_chain_never_exhausts(self):
        h = _StateMachineHarness()
        for i in range(proxy.PROXY_TOOL_STATE_FORCED_BUDGET * 3):
            choice, reason = h.turn(f"call_w_{i}", _write_payload(f"w{i}"), "ok")
            self.assertEqual((choice, reason), ("required", "act"))
            self.assertEqual(
                h.monitor.tool_state_forced_budget_remaining,
                proxy.PROXY_TOOL_STATE_FORCED_BUDGET,
            )
        self.assertNotEqual(h.monitor.tool_turn_phase, "review")

    def test_single_write_then_read_tail_still_exhausts(self):
        # One verified write recharges once; the flag is consumed, so a long
        # fruitless read tail still drains into review on schedule.
        h = _StateMachineHarness()
        h.turn("call_w_only", _write_payload("only"), "ok")
        for i in range(proxy.PROXY_TOOL_STATE_FORCED_BUDGET + 4):
            choice, reason = h.turn(f"call_r_{i}", _read_payload(f"r{i}"), "data")
            if h.monitor.tool_turn_phase == "review":
                break
        self.assertEqual(h.monitor.tool_turn_phase, "review")
        self.assertEqual(h.monitor.tool_state_unproductive_exhaustion_streak, 1)

    def test_readonly_chain_finalizes_after_two_exhaustions(self):
        # Regression guard: the pre-existing schedule is unchanged for chains
        # that never write — review at the first exhaustion, forced finalize
        # at the second (unproductive_exhaustion).
        h = _StateMachineHarness()
        choice, reason = "", ""
        for i in range(proxy.PROXY_TOOL_STATE_FORCED_BUDGET * 3 + 8):
            choice, reason = h.turn(f"call_ro_{i}", _read_payload(f"ro{i}"), "data")
            if choice == "finalize":
                break
        self.assertEqual(choice, "finalize")
        self.assertEqual(reason, "unproductive_exhaustion")


class ExhaustionCapturesRecentTools(unittest.TestCase):
    def test_recent_tools_captured_cycling_names_untouched(self):
        h = _StateMachineHarness()
        reason = ""
        for i in range(proxy.PROXY_TOOL_STATE_FORCED_BUDGET * 3 + 8):
            _, reason = h.turn(f"call_x_{i}", _read_payload(f"x{i}"), "data")
            if reason == "forced_budget_exhausted":
                break
        self.assertEqual(reason, "forced_budget_exhausted")
        self.assertIn(_EXECUTOR, h.monitor.tool_state_unproductive_recent_tools)
        # Narrowing reads cycling_tool_names — the exhaustion path must not
        # feed it, or a productive executor gets stripped from the toolset.
        # (Phase transitions legitimately clear the field; the invariant is
        # that the executor NEVER appears in it from the exhaustion path.)
        self.assertNotIn(_EXECUTOR, h.monitor.cycling_tool_names)

    def test_reset_clears_recent_tools(self):
        h = _StateMachineHarness()
        h.monitor.tool_state_unproductive_recent_tools = [_EXECUTOR]
        h.monitor.reset_tool_turn_state(reason="test")
        self.assertEqual(h.monitor.tool_state_unproductive_recent_tools, [])


if __name__ == "__main__":
    unittest.main()
