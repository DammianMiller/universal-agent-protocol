"""Text-envelope tool protocol (OpenHack chat-completions clients).

Measured live 2026-12-25: OpenHack v2.1.1 instructs models to answer tool
rounds with {"response":{"kind":"tools","toolCalls":[...]}} inside assistant
content. The proxy must (a) not append the agentic supplement that contradicts
that protocol, (b) not classify the envelope as a malformed pseudo tool
payload, and (c) convert it to native tool_calls at the guardrail entry.
"""

import importlib.util
import json
import os
import sys

import pytest

_PROXY_PATH = os.path.join(
    os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
    "scripts",
    "anthropic_proxy.py",
)
_spec = importlib.util.spec_from_file_location("anthropic_proxy", _PROXY_PATH)
anthropic_proxy = importlib.util.module_from_spec(_spec)
sys.modules["anthropic_proxy"] = anthropic_proxy
_spec.loader.exec_module(anthropic_proxy)


OPENHACK_ENVELOPE = json.dumps(
    {
        "response": {
            "kind": "tools",
            "toolCalls": [
                {"name": "list_files", "args": {"contains": ""}},
                {"name": "read_file", "args": {"path": "src/app.ts", "start": 1}},
            ],
        }
    }
)


def test_extract_envelope_tool_calls_converts_to_native():
    text = (
        "Inspecting the snapshot first. "
        + OPENHACK_ENVELOPE
        + " Requesting source now."
    )
    calls, remaining = anthropic_proxy._extract_envelope_tool_calls(text)
    assert calls is not None and len(calls) == 2
    assert all(c["type"] == "function" for c in calls)
    assert calls[0]["function"]["name"] == "list_files"
    assert json.loads(calls[0]["function"]["arguments"]) == {"contains": ""}
    assert json.loads(calls[1]["function"]["arguments"]) == {
        "path": "src/app.ts",
        "start": 1,
    }
    assert "Inspecting the snapshot first." in remaining
    assert "toolCalls" not in remaining


def test_extract_envelope_tool_calls_ignores_plain_text_and_bad_kinds():
    assert anthropic_proxy._extract_envelope_tool_calls("no envelope here") == (
        None,
        "no envelope here",
    )
    # A result-kind envelope is the client's final-answer protocol: never a
    # tool call, never rewritten.
    result_envelope = '{"response":{"kind":"result","value":{"ok":true}}}'
    calls, remaining = anthropic_proxy._extract_envelope_tool_calls(result_envelope)
    assert calls is None
    assert remaining == result_envelope
    # Malformed JSON after the opener must not raise.
    calls, _ = anthropic_proxy._extract_envelope_tool_calls(
        '{"response":{"kind":"tools","toolCalls":[{"name":'
    )
    assert calls is None


def test_envelope_text_is_not_malformed_payload():
    # The exact text shape that was flagged malformed_payload on the basalt
    # arms (4 guardrail retries -> empty fallback -> OpenHack
    # "invalid structured output") must classify as clean.
    assert anthropic_proxy._looks_malformed_tool_payload(
        "On it. " + OPENHACK_ENVELOPE
    ) is False
    # Genuine malformed native-tool payloads stay detected.
    assert anthropic_proxy._looks_malformed_tool_payload(
        "<tool_callfoo\nbar"
    ) is True


def test_apply_envelope_tool_calls_rewrites_response():
    resp = {
        "id": "x",
        "choices": [
            {
                "finish_reason": "stop",
                "message": {"role": "assistant", "content": OPENHACK_ENVELOPE},
            }
        ],
    }
    calls, remaining = anthropic_proxy._extract_envelope_tool_calls(
        OPENHACK_ENVELOPE
    )
    out = anthropic_proxy._apply_envelope_tool_calls(resp, calls, remaining)
    message = out["choices"][0]["message"]
    assert len(message["tool_calls"]) == 2
    assert message["content"] == ""
    assert out["choices"][0]["finish_reason"] == "tool_calls"


def test_client_prompt_has_tool_protocol_detection():
    openhack_body = {
        "messages": [
            {"role": "system", "content": "You are a recon agent."},
            {
                "role": "user",
                "content": (
                    "Project: platform. Snapshot has 5000 files. "
                    'Request source with {"response":{"kind":"tools",'
                    '"toolCalls":[{"name":"read_file","args":{"path":"src/app.ts",'
                    '"start":1}}]}}. Never encode args as a JSON string.'
                ),
            },
        ]
    }
    assert anthropic_proxy._client_prompt_has_tool_protocol(openhack_body) is True
    plain_body = {
        "messages": [
            {"role": "system", "content": "You are a coding agent."},
            {"role": "user", "content": "Fix the failing test in src/app.ts."},
        ]
    }
    assert anthropic_proxy._client_prompt_has_tool_protocol(plain_body) is False
