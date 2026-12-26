#!/usr/bin/env python3
"""Tool-turn stop suppression in build_openai_request.

Regression cover for the 2026-12-02 Factory BYOK failure against strata arms:
the qwen38 model profile injects stop_sequences=["<|im_end|>"] into every
request, and the strata serve layer hard-fails any TOOLS request that carries a
custom stop with a 400 ("constrained tools require model EOS and cannot use
custom stops", param=stop). The proxy now drops the stop on tool turns only —
non-tool turns still forward it (llama.cpp-family engines use it as a template
safety net on plain completions).
"""

import importlib.util
import os
import unittest
from pathlib import Path

proxy_path = Path(__file__).resolve().parents[1] / "scripts" / "anthropic_proxy.py"

_TRACKED_KEYS = ["UAP_PROXY_ENV_AUTOLOAD"]


def load_proxy(**env):
    os.environ["UAP_PROXY_ENV_AUTOLOAD"] = "0"
    os.environ.update({k: str(v) for k, v in env.items()})
    spec = importlib.util.spec_from_file_location("anthropic_proxy_stop_drop_test", proxy_path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _body(with_tools=True, stop_sequences=None):
    body = {
        "model": "qwen3.8-flash-next-gsqrco-looped",
        "max_tokens": 512,
        "messages": [{"role": "user", "content": "What is the weather in Paris?"}],
    }
    if with_tools:
        body["tools"] = [
            {
                "name": "get_weather",
                "description": "Get current weather for a city",
                "input_schema": {
                    "type": "object",
                    "properties": {"city": {"type": "string"}},
                    "required": ["city"],
                },
            }
        ]
    if stop_sequences is not None:
        body["stop_sequences"] = stop_sequences
    return body


class ToolTurnStopDropTest(unittest.TestCase):
    def tearDown(self):
        os.environ.pop("UAP_PROXY_ENV_AUTOLOAD", None)

    def test_tools_with_profile_stop_drops_stop_upstream(self):
        """The BYOK regression: tools + profile-injected <|im_end|> must not 400."""
        ap = load_proxy()
        body = _body(with_tools=True, stop_sequences=["<|im_end|>"])
        openai_body = ap.build_openai_request(body, ap.SessionMonitor())
        self.assertNotIn("stop", openai_body)

    def test_tools_with_client_stops_drops_stop_upstream(self):
        """Client-supplied stop_sequences must also be suppressed on tool turns."""
        ap = load_proxy()
        body = _body(with_tools=True, stop_sequences=["\nHuman:", "END"])
        openai_body = ap.build_openai_request(body, ap.SessionMonitor())
        self.assertNotIn("stop", openai_body)

    def test_non_tool_turns_still_forward_stop(self):
        """Plain completions keep the stop forwarding (template safety net)."""
        ap = load_proxy()
        body = _body(with_tools=False, stop_sequences=["<|im_end|>"])
        openai_body = ap.build_openai_request(body, ap.SessionMonitor())
        self.assertEqual(openai_body.get("stop"), ["<|im_end|>"])

    def test_tools_without_stops_stay_clean(self):
        """No stop in, no stop out — the drop must not synthesize an empty list."""
        ap = load_proxy()
        body = _body(with_tools=True)
        openai_body = ap.build_openai_request(body, ap.SessionMonitor())
        self.assertNotIn("stop", openai_body)


if __name__ == "__main__":
    unittest.main()
