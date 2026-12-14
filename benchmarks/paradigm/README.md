# Paradigm-bench — UAP vs the alternative agentic-coding paradigms

The runnable core of `docs/plans/agentic-paradigm-port-and-benchmark.md`
(PR #1016). Every arm gets the SAME brief, the SAME model endpoint (the fleet's
local OpenAI-compatible server, so the comparison isolates the *paradigm*, not
the model), and is judged by the SAME frozen outer evaluation it never sees.

## Layout

- `briefs/` — the task briefs. T4 mirrors the SOP camps' showcase shape
  (one-sentence-plus: minimal, no architecture guidance, plus the minimal
  observable contract automated evaluation needs).
- `t4/manifest.json` — the FROZEN outer manifest (requirements → probes →
  asserts). Copied into each artifact's `.uap/interaction/` only AFTER the arm
  finished; arms cannot edit their own acceptance criteria.
- `t4/reference/` — a correct reference implementation used to VALIDATE the
  outer suite before any run; `t4/broken-*` are seeded mutants that must FAIL.
- `run/run-arm.sh <arm> <run-id>` — arms: `raw-opencode` (raw agent, no UAP),
  `uap-agile` (the `uap deliver` governed loop), `se-style` (opencode +
  the frozen evolved SearchEvo-recipe harness from `run/se-harness/`,
  preregistered in `docs/plans/searchevo-benchmark.md`), `chatdev`, `metagpt`
  (native SOP arms), `speckit` (native SDD arm). OpenHands T5 arm: not yet —
  see the plan's execution order.
- `run/evaluate.sh <arm> <run-id>` — evaluate one artifact.
- `run/collect.mjs` — aggregate results into `results/report.{md,json}`.
- `run/validate-outer.sh` — self-test of the frozen suite (run when the
  manifest changes; slow, uses the real browser).

## First pass (2026-12-06)

Model fixed to the fleet's Qwen4-35B-A3B (basalt-qwen4 arm on :8080,
915.7 tok/s measured decode). Arms run: `raw-opencode`, `uap-agile`; native
SOP/SDD arms recorded honestly if blocked. Results in `results/report.md`.
