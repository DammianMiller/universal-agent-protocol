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
import unittest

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


class TestEnvelopeProtocol(unittest.TestCase):
    def test_extract_envelope_tool_calls_converts_to_native(self):
        text = (
            "Inspecting the snapshot first. "
            + OPENHACK_ENVELOPE
            + " Requesting source now."
        )
        calls, remaining = anthropic_proxy._extract_envelope_tool_calls(text)
        self.assertIsNotNone(calls)
        self.assertEqual(len(calls), 2)
        self.assertTrue(all(c["type"] == "function" for c in calls))
        self.assertEqual(calls[0]["function"]["name"], "list_files")
        self.assertEqual(
            json.loads(calls[0]["function"]["arguments"]), {"contains": ""}
        )
        self.assertEqual(
            json.loads(calls[1]["function"]["arguments"]),
            {"path": "src/app.ts", "start": 1},
        )
        self.assertIn("Inspecting the snapshot first.", remaining)
        self.assertNotIn("toolCalls", remaining)

    def test_extract_envelope_tool_calls_ignores_plain_text_and_bad_kinds(self):
        self.assertEqual(
            anthropic_proxy._extract_envelope_tool_calls("no envelope here"),
            (None, "no envelope here"),
        )
        # A result-kind envelope is the client's final-answer protocol: never
        # a tool call, never rewritten.
        result_envelope = '{"response":{"kind":"result","value":{"ok":true}}}'
        calls, remaining = anthropic_proxy._extract_envelope_tool_calls(
            result_envelope
        )
        self.assertIsNone(calls)
        self.assertEqual(remaining, result_envelope)
        # Malformed JSON after the opener must not raise.
        calls, _ = anthropic_proxy._extract_envelope_tool_calls(
            '{"response":{"kind":"tools","toolCalls":[{"name":'
        )
        self.assertIsNone(calls)

    def test_envelope_text_is_not_malformed_payload(self):
        # The exact text shape that was flagged malformed_payload on the
        # basalt arms (4 guardrail retries -> empty fallback -> OpenHack
        # "invalid structured output") must classify as clean.
        self.assertFalse(
            anthropic_proxy._looks_malformed_tool_payload(
                "On it. " + OPENHACK_ENVELOPE
            )
        )
        # Genuine malformed native-tool payloads stay detected.
        self.assertTrue(
            anthropic_proxy._looks_malformed_tool_payload("<tool_callfoo\nbar")
        )

    def test_apply_envelope_tool_calls_rewrites_response(self):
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
        self.assertEqual(len(message["tool_calls"]), 2)
        self.assertEqual(message["content"], "")
        self.assertEqual(out["choices"][0]["finish_reason"], "tool_calls")

    def test_client_prompt_has_tool_protocol_detection(self):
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
        self.assertTrue(
            anthropic_proxy._client_prompt_has_tool_protocol(openhack_body)
        )
        plain_body = {
            "messages": [
                {"role": "system", "content": "You are a coding agent."},
                {"role": "user", "content": "Fix the failing test in src/app.ts."},
            ]
        }
        self.assertFalse(
            anthropic_proxy._client_prompt_has_tool_protocol(plain_body)
        )

    def test_empty_required_string_arg_is_valid_without_minlength(self):
        # Measured live 2026-12-26 (OpenHack recon on the qwen3.8-FN bf16ple
        # arm): the client's list_files tool declares `contains` as REQUIRED
        # and its description says "Use empty contains for all". The model
        # obeyed; the schema validator condemned the whole valid tool_calls
        # response as malformed_payload ("required field 'contains' is
        # empty"), the deterministic retries could never satisfy the
        # contradictory hint, and the empty terminal fallback reached the
        # client as "Recon returned invalid structured output". An empty
        # string is a valid string value unless minLength >= 1 is declared.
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
        self.assertTrue(ok, reason)

        # A declared minLength >= 1 still rejects empty values.
        schema_min = {
            "type": "object",
            "properties": {"contains": {"type": "string", "minLength": 1}},
            "required": ["contains"],
        }
        ok, reason = anthropic_proxy._validate_tool_arguments_against_schema(
            {"contains": ""}, schema_min
        )
        self.assertFalse(ok)
        self.assertIn("empty", reason)

        # The required-tool-choice classifier agrees (same bug class,
        # second site).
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
        self.assertTrue(anthropic_proxy._openai_has_valid_tool_calls(resp, anth))

    def test_tool_choice_none_drops_tools_in_conversion(self):
        # Measured live 2026-12-26 (OpenHack recon finishing turn): the
        # client sends tool_choice "none" with tools still attached; the
        # double conversion must not carry a tool surface upstream with a
        # choice that forbids using it.
        body = {
            "model": "m",
            "messages": [{"role": "user", "content": "finish"}],
            "tools": [
                {
                    "type": "function",
                    "function": {
                        "name": "read_file",
                        "parameters": {"type": "object", "properties": {}},
                    },
                }
            ],
            "tool_choice": "none",
        }
        anth = anthropic_proxy.openai_to_anthropic_request(body)
        self.assertNotIn("tools", anth)
        self.assertNotIn("tool_choice", anth)

    def test_response_format_survives_the_double_conversion(self):
        # Measured live 2026-12-26: response_format was silently dropped by
        # openai_to_anthropic_request, so OpenHack's structured ("completing")
        # turn reached the arm with NO schema — the state machine's forced
        # tool_choice then produced yet another tool call and the client's
        # tool budget died ("Agent exceeded its tool budget"). The contract
        # must round-trip via the proxy-private _uap_response_format field.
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
                    "schema": {
                        "type": "object",
                        "properties": {"ok": {"type": "boolean"}},
                    },
                },
            },
        }
        anth = anthropic_proxy.openai_to_anthropic_request(openai_body)
        self.assertIsInstance(anth.get("_uap_response_format"), dict)
        self.assertEqual(anth["_uap_response_format"]["type"], "json_schema")
        # The anthropic-visible schema carries no response_format (Anthropic
        # has no such field); the private field is the only carrier.
        self.assertNotIn("response_format", anth)


if __name__ == "__main__":
    unittest.main()
