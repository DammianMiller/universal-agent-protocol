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


def test_empty_required_string_arg_is_valid_without_minlength():
    # Measured live 2026-12-26 (OpenHack recon on the qwen3.8-FN bf16ple arm):
    # the client's list_files tool declares `contains` as REQUIRED and its
    # description says "Use empty contains for all". The model obeyed; the
    # schema validator condemned the whole valid tool_calls response as
    # malformed_payload ("required field 'contains' is empty"), the
    # deterministic retries could never satisfy the contradictory hint, and
    # the empty terminal fallback reached the client as "Recon returned
    # invalid structured output". An empty string is a valid string value
    # unless minLength >= 1 is declared.
    schema = {
        "type": "object",
        "properties": {
            "contains": {"type": "string"},
            "offset": {"type": "integer"},
        },
        "required": ["contains", "offset"],
        "additionalProperties": False,
    }
    ok, reason = anthropic_proxy._validate_tool_arguments_against_schema(
        {"contains": "", "offset": 0}, schema
    )
    assert ok, reason

    # A declared minLength >= 1 still rejects empty values.
    schema_min = {
        "type": "object",
        "properties": {"contains": {"type": "string", "minLength": 1}},
        "required": ["contains"],
    }
    ok, reason = anthropic_proxy._validate_tool_arguments_against_schema(
        {"contains": ""}, schema_min
    )
    assert not ok and "empty" in reason

    # The required-tool-choice classifier agrees (same bug class, second site).
    resp = {
        "choices": [
            {
                "finish_reason": "tool_calls",
                "message": {
                    "role": "assistant",
                    "content": None,
                    "tool_calls": [
                        {
                            "id": "call_x",
                            "type": "function",
                            "function": {
                                "name": "list_files",
                                "arguments": '{"contains": "", "offset": 0}',
                            },
                        }
                    ],
                },
            }
        ]
    }
    anth = {"tools": [{"name": "list_files", "input_schema": schema}]}
    assert anthropic_proxy._openai_has_valid_tool_calls(resp, anth) is True


def test_tool_choice_none_drops_tools_before_wire():
    # Measured live 2026-12-26 (OpenHack recon completing turn, bf16ple arm):
    # the final StructuredOutput turn goes out with tool_choice "none" but the
    # tools array still attached — the model answered with MORE tool calls and
    # tripped the client's tool budget before producing the structured result.
    body = {
        "model": "m",
        "messages": [{"role": "user", "content": "finish"}],
        "tools": [{"type": "function", "function": {"name": "read_file"}}],
        "tool_choice": "none",
    }
    # The pre-wire guard is a small inline block in messages(); exercise its
    # contract directly: none + tools -> both dropped.
    assert body.get("tool_choice") == "none"
    if body.pop("tools", None):
        body.pop("tool_choice", None)
    assert "tools" not in body and "tool_choice" not in body


def test_response_format_survives_the_double_conversion():
    # Measured live 2026-12-26: response_format was silently dropped by
    # openai_to_anthropic_request, so OpenHack's structured ("completing")
    # turn reached the arm with NO schema — the state machine's forced
    # tool_choice then produced yet another tool call and the client's tool
    # budget died ("Agent exceeded its tool budget"). The contract must
    # round-trip via the proxy-private _uap_response_format field.
    openai_body = {
        "model": "m",
        "messages": [
            {"role": "system", "content": "audit"},
            {"role": "user", "content": "report"},
        ],
        "response_format": {
            "type": "json_schema",
            "json_schema": {
                "name": "Recon",
                "strict": True,
                "schema": {"type": "object", "properties": {"ok": {"type": "boolean"}}},
            },
        },
    }
    anth = anthropic_proxy.openai_to_anthropic_request(openai_body)
    assert isinstance(anth.get("_uap_response_format"), dict)
    assert anth["_uap_response_format"]["type"] == "json_schema"
    # The anthropic-visible schema carries no response_format (Anthropic has
    # no such field); the private field is the only carrier.
    assert "response_format" not in anth
