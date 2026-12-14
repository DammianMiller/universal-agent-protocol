# Preregistration: UAP vs a SearchEvo-style evolved harness (paradigm-bench)

Status: preregistered 2026-12-14, BEFORE any se-style run. Metrics, sources,
diagnosis rules, and decision thresholds below are frozen before measurement.
Spec: `.factory/specs/2026-12-14-benchmark-uap-vs-searchevo-style-harness-paradigm-bench.md`.

## Amendment 3 (2026-12-14, operator clarification — supersedes Amendment 1's endpoint)

The `:4000` gateway IS UAP's inference proxy. Amendment 1's endpoint switch
therefore baked UAP into every arm — precisely the confound this benchmark
exists to remove. Corrections, all before any scored run is kept:

1. Model endpoint for `raw-opencode` and `se-style`: `:8080` DIRECT — the
   model server (qwen3.8-flash-next-nvidia-nvfp4-bf16ple), no UAP anywhere
   in the request path. The gateway has no role in this benchmark.
2. `uap-agile`: UAP's treatment is the `deliver` governed loop itself
   (memory, policy enforcers, gates); its model transport routes to the same
   raw `:8080/v1` endpoint (`UAP_PROXY_ENDPOINT=:8080/v1`) so the arms share
   one endpoint. UAP's separate inference-proxy guardrails (loop-breakers,
   empty-output recovery) are NOT part of this comparison — they would need
   their own arm.
3. The two `raw-opencode sevo1` runs made through the gateway are
   DISCARDED as contaminated (they measured UAP-proxy + raw agent).
4. Capture and server-side totals both point at `:8080`, where stream usage
   IS emitted (verified) — exact per-request usage returns for all direct
   arms, and the totals schema of Amendment 2 applies unchanged.
5. The evolution loop ran its practice passes through the gateway before
   this correction. The two accepted edits are endpoint-agnostic protocol
   text (fix ledger; verification command), and the layer files are frozen
   as-is; the transfer suite will show whether that evolution transfers,
   which is recorded as a known-limitation candidate in the report.

Decision thresholds and all other metric definitions are unchanged.

## Amendment 2 (2026-12-14, measured before the campaign's first scored run)

The `:4000` gateway strips stream usage even with `stream_options.include_usage`
(verified live), so exact per-request completion tokens are unavailable
through it. Two consequences, both measured before any scored run:

1. The token metric moves to the BACKING ENGINE's cumulative totals deltas.
   `:8080` now serves the same model the gateway fronts
   (qwen3.8-flash-next-nvidia-nvfp4-bf16ple, strata-nvfp4 arm) and its
   `/metrics` totals expose `requests`, `prompt_tokens`, `output_tokens`,
   `decode_ms` — richer than the old basalt schema. `run-arm.sh` snapshots
   these for every arm (fallbacks keep the old names working).
2. `capture-proxy.mjs` logs EVERY chat completion: usage when a response
   carries it, otherwise exactly one null-usage line per request — request
   counts stay exact, no token is ever invented.

Consequence for scoring: token columns come from server totals deltas
(prompt/output per run and per accepted run); `completionTokens` from
capture stays in report.json where available. The FIRST raw run of the
campaign (sevo1 r1) ran before the schema fix and carries null prompt/output
deltas — it is re-run on restart. Tool-call and acceptance metrics are
unaffected throughout.

## Amendment 1 (2026-12-14, operator instruction — before any measurement run)

The model endpoint moves from `:8080` (basalt Qwen4-35B-A3B) to the fleet
gateway `:4000`, whose served model is
`qwen3.8-flash-next-nvidia-nvfp4-bf16ple` (the strata-nvfp4 arm). All three
arms use the SAME endpoint, so the comparison still isolates the harness;
the smoke that validated the plumbing (se-style smoke2, gate ACCEPTED) ran
on the old endpoint and does not count as a measurement. Metric sources are
unchanged except: capture is enabled for ALL arms via `PARADIGM_CAPTURE=1`
(every arm that talks to the endpoint directly gets exact per-request
usage), because the gateway has no server-side `/metrics` totals. Runs are
still sequential, one sandbox each.

## What prompted this

TeksEdge (x.com/TeksEdge/status/2132015163674952060, 2026-12-13)boosts
SearchEvo (arXiv 2612.15230): harness evolution with frozen weights on SEARCH
agents — 4 evolvable execution layers (retrieval tools, evidence memory, loop
control, research planning) under 3 locked evaluation layers, evolved by
bottom-up diagnosis + ledger-guided single-layer edits + a three-state
acceptance gate. Vendor-adjacent claims: up to 6.9x fewer tool calls, up to
57% lower end-to-end cost, +10.1 DRACO, 88.3% BrowseComp, +15.9 zero-shot
transfer. No public code found as of 2026-12-14.

UAP makes the same class of claim on CODING agents: same model, better harness
discipline underneath it. This benchmark fights that fight in one ring.

## The honest framing (read before citing any result)

1. We test the SearchEvo RECIPE reimplemented on coding tasks, not their
   artifact. If they release code, their harness becomes a fourth arm and this
   doc gets a revision note.
2. Their published numbers are on search benchmarks with different backbones.
   They appear here as context only, never as a same-ring score.
3. UAP is a discipline layer, not a harness; the comparison surface is the
   same one the terminal-bench paired shims use (AGENTS.md-style protocol in
   the sandbox), so all arms hold model + harness-runtime + task fixed.

## Arms (model fixed: fleet Qwen4-35B-A3B, `PARADIGM_MODEL_BASE`, default :8080)

| Arm | Surface | Treatment |
|---|---|---|
| `raw-opencode` | opencode headless | none (baseline) |
| `uap-agile` | `uap deliver` governed loop | UAP policy/memory/gates via the bench proxy |
| `se-style` | opencode headless | `AGENTS.md` assembled from the FROZEN evolved layer files (`run/se-harness/`), no UAP code in the loop |

Layer mapping (recipe → coding):

| SearchEvo layer | Coding-arm realization |
|---|---|
| retrieval tools | search-first file-access discipline (Layer R) |
| evidence memory | `evidence.md` scratchpad protocol (Layer M) |
| loop control | fix-attempt caps + stop-when-green (Layer L) |
| research planning | plan-first `plan.md` protocol (Layer P) |

Locked evaluation layers are paradigm-bench's existing frozen outer suite
(`t4/manifest.json` + `evaluate.sh`), never visible to any arm — same
separation the paper draws, already built here.

## Evolution loop (`run/se-harness/evolve.sh`)

- Practice set: `benchmarks/suites/real-gate-medium` tasks (repo + `verifyCmd`).
  Execution signal = the task's own `verifyCmd` exit code — judge-independent,
  exactly the paper's separation.
- Per iteration: fresh sandbox per task, run opencode under the current
  assembled harness, collect signals: pass/fail per task, tool calls (log
  markers, definition below), repeat-reads, plan/evidence artifacts.
- Diagnosis (deterministic, first match wins): fixLoops>=2 → L; plan.md absent
  → P; repeat-reads>=2 → R; evidence.md missing or <2 updates with >=8 tool
  calls → M; else rotate L→P→R→M.
- Single-layer edit: the next unused candidate for that layer from
  `se-harness/edits/`, applied to a candidate copy for the NEXT iteration.
- Three-state acceptance gate: iteration i+1 score >= iteration i score →
  accept (edit committed to the layer file); lower → reject (edit reverted);
  no measurement → retry. Every decision lands in `ledger.jsonl`
  (iteration, signals, layer, edit, decision) — the paper's ledger, kept.
- Default `SEVO_ITERS=3`. Post-evolution the layer files are FROZEN; only the
  ledger records how they got there. Measurement runs never evolve.

## Transfer (zero-shot, the +15.9 analogue)

`run/se-harness/run-transfer.sh` runs the frozen evolved harness vs plain
opencode (raw) on the full `real-gate-heldout` suite (>=10 tasks), scored by
each task's `verifyCmd`. One pass per task per arm; per-task results land in
`results/transfer-<arm>-<run>.json`. The evolved harness transfers unchanged.

## Metrics (frozen definitions)

Collected per run by `run-arm.sh` into the run dir; aggregated by
`collect.mjs`:

1. **Acceptance** — frozen outer gate (T4), unchanged.
2. **Tool calls** — count of tool-invocation marker lines in the ANSI-stripped
   `agent.log`: lines starting `← ` (tool use) or `$ ` (shell). This is the
   analogue of the paper's tool-call metric. Regex frozen here:
   after ANSI-strip, `/^(?:←|\$)\s/` per line.
3. **Tokens** — three sources, in fidelity order:
   a. `capture.jsonl` (exact): arms routed through `run/capture-proxy.mjs`
      (se-style by default; any arm via `PARADIGM_CAPTURE=1`), one JSONL line
      per chat completion with `usage.prompt_tokens`/`completion_tokens`
      (stream usage enabled via `stream_options.include_usage`, verified live
      on the fleet endpoint 2026-12-14).
   b. Server deltas (`tokens.json`, ALL arms, sequential runs): `/metrics`
      JSON `totals.{requests,prompt,decode_ms}` before/after the run —
      prompt tokens + request count + decode seconds, neutral for uap-agile
      too (its proxy forwards to the same server).
   c. Nothing invented: no estimates are reported as measurements.
4. **Wall seconds** — existing `meta.json` (existing collector normalization).
5. **Intent lapses / failed probes** — existing collector definitions.

## Sample sizes and decision thresholds (frozen)

- T4: >=5 runs per arm. Report median and spread, not just means.
- Transfer: full held-out suite, one pass per task per arm.
- Efficiency denominators: per ACCEPTED run only (a cheap failed run is not
  efficiency).
- Primary comparison (UAP vs se-style): UAP matches-or-beats iff median
  tool-calls-per-accepted-run(uap) <= 1.1 x median(se-style) AND acceptance
  rate(uap) >= acceptance(se-style) - 0.10. Anything else is reported as a
  loss for UAP — the honest-loss convention of COMPARISON.md section 6.
- vs raw baseline: a harness (either one) "lifts" iff median tool calls per
  accepted run drops >=20% vs raw at non-worse acceptance. If se-style beats
  UAP on both axes, COMPARISON.md records that as a loss with the numbers.

## Deliverables

- `run/se-harness/` — layers, edits menu, `assemble.sh`, `evolve.sh`,
  `run-transfer.sh`, `ledger.jsonl` (append-only).
- `run/capture-proxy.mjs` — exact per-request usage capture.
- `run-arm.sh` — `se-style` branch + server-totals snapshots for all arms.
- `collect.mjs` — tool-call and token aggregation (+ vitest coverage).
- Smoke: 1 se-style T4 run end-to-end before full-scale runs.
- COMPARISON.md SearchEvo row: FOLLOW-UP PR, only after numbers land.
