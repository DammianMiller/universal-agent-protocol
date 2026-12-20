#!/usr/bin/env python3
"""Tool-call id round-trip through the proxy's Anthropic<->OpenAI translation.

Regression cover for the 2026-12-20 droid loop on the basalt 0.10.0
museglimmer arm: the response side stamps the upstream id with the Anthropic
`toolu_` prefix, and `anthropic_to_openai_messages()` stripped it only from
`tool_result` blocks — a replayed assistant `tool_use` kept the stamped id,
so the tool message's stripped id no longer matched any prior assistant
tool_call. Engines before basalt 0.10.0 ignored the mismatch; 0.10.0 rejects
the pair with 400 "tool message has no name and no matching tool_call_id".
"""

import importlib.util
import unittest
from pathlib import Path


def _load_proxy_module():
    proxy_path = Path(__file__).resolve().parents[1] / "scripts" / "anthropic_proxy.py"
    spec = importlib.util.spec_from_file_location("anthropic_proxy", proxy_path)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


proxy = _load_proxy_module()


def _body(tool_use_id, tool_result_id=None):
    """A one-round-trip tool conversation as a client replays it."""
    return {
        "model": "m",
        "max_tokens": 100,
        "messages": [
            {"role": "user", "content": "weather in Paris?"},
            {
                "role": "assistant",
                "content": [
                    {
                        "type": "tool_use",
                        "id": tool_use_id,
                        "name": "get_weather",
                        "input": {"city": "Paris"},
                    }
                ],
            },
            {
                "role": "user",
                "content": [
                    {
                        "type": "tool_result",
                        "tool_use_id": tool_result_id
                        if tool_result_id is not None
                        else tool_use_id,
                        "content": "sunny 21C",
                    }
                ],
            },
        ],
        "tools": [
            {
                "name": "get_weather",
                "input_schema": {"type": "object", "properties": {"city": {"type": "string"}}},
            }
        ],
    }


def _ids(openai_messages):
    calls = [
        tc["id"]
        for m in openai_messages
        if m.get("role") == "assistant"
        for tc in (m.get("tool_calls") or [])
    ]
    results = [
        m["tool_call_id"] for m in openai_messages if m.get("role") == "tool"
    ]
    return calls, results


class TestToolIdRoundTrip(unittest.TestCase):
    def test_prefixed_ids_strip_to_the_same_upstream_id(self):
        """The 2026-12-20 regression: stamped ids must close the loop.

        Both the replayed assistant tool_call and the paired tool message
        must carry the same UN-stamped id, or a strict upstream (basalt
        >= 0.10.0) answers 400 for the whole conversation.
        """
        out = proxy.anthropic_to_openai_messages(_body("toolu_call_abc123"))
        calls, results = _ids(out)
        self.assertEqual(calls, ["call_abc123"])
        self.assertEqual(results, ["call_abc123"])

    def test_unprefixed_ids_pass_through_unchanged(self):
        """Clients that never saw the stamp keep their ids verbatim."""
        out = proxy.anthropic_to_openai_messages(_body("call_xyz"))
        calls, results = _ids(out)
        self.assertEqual(calls, ["call_xyz"])
        self.assertEqual(results, ["call_xyz"])

    def test_assistant_text_and_tool_use_merge_into_one_message(self):
        """A [text, tool_use] assistant turn must stay one OpenAI message.

        The 2026-12-20 wire capture: a [text, tool_use] turn became two
        assistant messages with the text BETWEEN the tool-call assistant and
        the tool response; basalt >= 0.10.0 requires the tool message to
        immediately follow the assistant carrying the matching tool_call.
        """
        body = _body("toolu_call_adj1")
        body["messages"][1]["content"].insert(
            0, {"type": "text", "text": "Checking the weather now."}
        )
        out = proxy.anthropic_to_openai_messages(body)
        roles = [m["role"] for m in out]
        self.assertEqual(roles, ["user", "assistant", "tool"], roles)
        asst = out[1]
        self.assertEqual(asst["content"], "Checking the weather now.")
        self.assertEqual([tc["id"] for tc in asst["tool_calls"]], ["call_adj1"])
        self.assertEqual(out[2]["tool_call_id"], "call_adj1")

    def test_distinct_stamped_ids_stay_distinct_after_strip(self):
        """Stripping must not collapse several calls into one id."""
        body = _body("toolu_call_a")
        body["messages"].insert(
            2,
            {
                "role": "assistant",
                "content": [
                    {
                        "type": "tool_use",
                        "id": "toolu_call_b",
                        "name": "get_weather",
                        "input": {"city": "Oslo"},
                    }
                ],
            },
        )
        body["messages"].insert(
            3,
            {
                "role": "user",
                "content": [
                    {"type": "tool_result", "tool_use_id": "toolu_call_b", "content": "snow"}
                ],
            },
        )
        out = proxy.anthropic_to_openai_messages(body)
        calls, results = _ids(out)
        self.assertEqual(calls, ["call_a", "call_b"])
        self.assertEqual(sorted(results), ["call_a", "call_b"])


if __name__ == "__main__":
    unittest.main()
