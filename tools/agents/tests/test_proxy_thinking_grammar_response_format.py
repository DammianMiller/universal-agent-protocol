#!/usr/bin/env python3
"""The thinking-grammar injection must not collide with the client's own JSON contract.

2026-12-06, basalt qwen4-nvfp4 arm with `--grammar --gbnf-grammar on`: engines
that map `response_format` json_schema onto a grammar_schema field reject a
request that carries BOTH that schema and the proxy's injected `grammar` with
HTTP 400 "grammar, grammar_schema: a request cannot hold both" — which surfaced
to the client as an endless 529 retry loop that burned a whole 30-minute arm
budget. `_apply_thinking_grammar` now skips injection when the request carries
its own structured-output contract.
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


class TestThinkingGrammarResponseFormat(unittest.TestCase):
    def setUp(self):
        # The thinking-grammar feature defaults off; force it on so the tests
        # exercise the injection decision itself, not the feature flag.
        self._flag = proxy.PROXY_THINKING_GRAMMAR
        self._gbnf = proxy.THINKING_GBNF
        proxy.PROXY_THINKING_GRAMMAR = True
        proxy.THINKING_GBNF = "root ::= [0-9]+"

    def tearDown(self):
        proxy.PROXY_THINKING_GRAMMAR = self._flag
        proxy.THINKING_GBNF = self._gbnf

    def _apply(self, body):
        # _apply_thinking_grammar mutates in place; work on a copy and hand
        # the mutated dict back so assertions read the post-call state.
        body = dict(body)
        body.setdefault("grammar", None)
        proxy._apply_thinking_grammar(body)
        return body

    def test_json_schema_response_format_blocks_injection(self):
        out = self._apply({
            "messages": [{"role": "user", "content": "hi"}],
            "response_format": {
                "type": "json_schema",
                "json_schema": {"name": "r", "schema": {"type": "object"}},
            },
        })
        self.assertIsNone(out.get("grammar"))

    def test_json_object_response_format_blocks_injection(self):
        out = self._apply({
            "messages": [{"role": "user", "content": "hi"}],
            "response_format": {"type": "json_object"},
        })
        self.assertIsNone(out.get("grammar"))

    def test_plain_text_request_still_gets_grammar(self):
        out = self._apply({"messages": [{"role": "user", "content": "hi"}]})
        self.assertIsNotNone(out.get("grammar"))

    def test_existing_grammar_still_wins(self):
        out = self._apply({
            "messages": [{"role": "user", "content": "hi"}],
            "grammar": "already-set",
        })
        self.assertEqual(out.get("grammar"), "already-set")


if __name__ == "__main__":
    unittest.main()
