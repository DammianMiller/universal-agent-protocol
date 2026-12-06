# Paradigm-bench T4 — first measured results (2026-12-06)

Protocol: `docs/plans/agentic-paradigm-port-and-benchmark.md` (PR #1016). Task
T4 = the MetaGPT/ChatDev one-sentence-game showcase, brief frozen at
`briefs/t4-game.md`, outer evaluation frozen at `t4/manifest.json`
(7 probes P1–P7 ⇐ requirements R1–R9, specHash `t4-frozen-outer-v1`).
Model FIXED across arms: the fleet's Qwen4-35B-A3B (basalt qwen4-nvfp4 on
:8080). Raw `verify-raw.json` per run is the evidence; `report.md`/`report.json`
are the collector's aggregation.

| arm | runs | accepted | rate | avg wall | intent lapses |
|---|---|---|---|---|---|
| raw-opencode | 2 | 2 | 100% | 107s | none |
| uap-agile (UAP deliver, governed) | 2 | 1 | 50% | 2055s | R5 |
| chatdev (native SOP, v1.1.1) | 1 | 0 | 0% | 31s | R1–R9 (no code produced) |

## What each cell means

- **raw-opencode 2/2 (100%, ~107s).** The un-governed raw agent, pointed at
  the same model, satisfied the frozen outer gate both runs. Fastest arm.
- **uap-agile 1/2 (50%, ~2055s).**
  - r1 **PASSED all 7 frozen probes** (wall 754s): the governed pipeline can
    produce a frozen-gate-valid artifact end to end.
  - r2 **failed only P5** (`score rises on a driven pipe pass`, R5). The
    mission's INNER gates reached 100% three separate times (turns 1/4/5
    across its restarts) while the FROZEN OUTER eval failed the same
    requirement — the inner/outer divergence the protocol was built to
    measure, captured live.
  - Ops findings from r2 (recorded, not hidden): the mission kept iterating
    past its green gate and never formally closed ("not delivered" at 28
    turns); its post-green model escalation targets the strata service, which
    is inactive — escalation turns each burned ~170s on a dead endpoint.
- **chatdev 0/1 (0%, 31s).** The SOP chat chain ran to completion (25
  utterances, ~156k tokens; its own test phase claimed "run successfully
  without errors") but **extracted 0 code lines** — no game artifact. The
  phase pipeline's outputs did not parse into code with this model on this
  task. Not a blocked run: the arm executed and was measured.

## Client-compat adapters (documented, capability-neutral)

ChatDev v1.1.1 is a 2023 codebase; three mechanical adaptations were needed
before its chain would even address the fleet model (all logged in
`run-arm.sh`):

1. Upstream requirements bug: `install==1.3.5` is not a PyPI package —
   that one line removed; everything else installs per its README.
2. Python 3.10 venv: the era's pins (pyyaml 6.0, yarl 1.9.2, multidict 6.0.4)
   ship no cp312 wheels and their C sources fail against 3.12 headers.
3. `OPENAI_API_BASE` (the 0.27.x name) alongside `OPENAI_BASE_URL`; and the
   chain routed through the think-stripping proxy (:4002) because the 2023
   OpenAI client crashes on the modern `reasoning_content` field the raw
   endpoint returns. Same model, same hardware — a field-compat shim, not a
   capability change.

## Infrastructure findings (uplifts shipped in this branch)

- basalt needs `--grammar --gbnf-grammar on` for UAP's grammar-constrained
  client path (systemd drop-in, backup in `.uap-backups/2026-12-06/`).
- The proxy must not inject a GBNF grammar on requests that carry their own
  `response_format` json contract — engines mapping `response_format` to
  `grammar_schema` reject the pair (HTTP 400, surfaced as endless 529
  retries). Guard + 4 pytest in `test_proxy_thinking_grammar_response_format.py`.
- `_fit_max_tokens_to_context`: clamp max_tokens to the room left; engines
  that refuse truncation 400 forever once the prompt approaches the window.
- `UAP_PROXY_ENDPOINT`: preset endpoint override so a second proxy instance
  can serve a workload without restarting the protected :4000 service.
- `uap deliver` DETACHES its mission; runners must await it (fresh sandbox
  per run + bounded await loop in run-arm.sh).

## Caveats

- N is small (2/2/1) — this is the first live measurement of the protocol,
  not a concluded comparison. r3+ per arm is queued follow-up work.
- The uap-agile arm's two runs bracket its real behavior (one clean pass,
  one inner/outer divergence); more runs will locate the rate between.
- chatdev's single run: the 0-code-lines outcome is consistent across its
  own logs but one run cannot distinguish variance from systematic
  incompatibility. A second chatdev run is the highest-value follow-up.
