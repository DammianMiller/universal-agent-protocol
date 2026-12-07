# Paradigm-bench T4 — Qwen3.8-Flash-Next rerun (2026-12-07)

Same frozen protocol as `RESULTS-t4.md` (brief, manifest, probes unchanged;
specHash `t4-frozen-outer-v1`). Only the model changed: **Qwen3.8-Flash-Next
NVIDIA-NVFP4** (basalt 0.6.1 `uap-basalt-fn-dq8-server` on :8080, int8 KV,
262144 ctx) instead of Qwen4-35B-A3B. N=3 per arm this time (chatdev 2 fresh
+ the earlier qwen4 run for reference). The governed arm ran through the UAP
proxy (fixed source; grammar stack enabled server-side after the drop-in
fix, see infra notes).

## Per-run results

| run | model | accepted | wall | failed probes |
|---|---|---|---|---|
| raw-opencode r1/r2 | qwen4 | ✓/✓ | 60/154s | — |
| raw-opencode fn1–fn3 | flash-next | ✓/✗/✓ | 58–66s | fn2: P3, P6 |
| uap-agile r1/r2 | qwen4 | ✓/✗ | 754/3356s | r2: P5 |
| uap-agile fn1–fn3 | flash-next | ✗/✗/✗ | ~2700s each | fn1: P3, P5, P6 · fn2/fn3: P6 only |
| chatdev r1, fn1, fn2 | both | ✗/✗/✗ | 31–159s | all 7 (0 code lines extracted, every run) |

## Flash-next vs Qwen4-35B-A3B — pros and cons

**Pros (flash-next)**
- **~4× faster turns**: 35–75s per agentic turn vs 170–350s on qwen4; the
  governed arm reaches 100% of its inner gates within 3–5 turns.
- **262k context (vs 66k)**: the max_tokens/context-window overflow failure
  mode (which required the proxy's context-fit clamp on qwen4) cannot occur
  on this model's window at these prompt sizes.
- Raw arm essentially unchanged (2/3 vs 2/2 — one variance run, not a trend).

**Cons (flash-next)**
- **Governed arm 0/3 on the frozen outer eval** (qwen4 was 1/2). Worse, the
  failures CONVERGE: fn2 and fn3 fail only P6 (`game over reached` /
  `#gameover present`, R6) with an identical signature, while their inner
  gates report 100% — a systematic inner/outer divergence on this model,
  now 4 of 5 governed runs across both models.
- **Over-iteration without close-out**: all three flash-next missions
  produced their artifact quickly, then spent the full 45-min budget in
  gate/verification loops without formally delivering (same pathology seen
  on qwen4's r2 — model-independent, pipeline-owned).
- ChatDev's SOP chat-chain extracts **0 code lines on both models** (3/3
  runs) — systematic incompatibility of the 2023 chat-chain with these local
  models, not a model property.

## Net reading (N=3/3/2 vs N=2/2/1)

The raw agent harness gains nothing from flash-next (already saturated) and
the governed pipeline is currently the bottleneck: its inner acceptance and
the frozen outer evaluation disagree, and on flash-next they disagree about
the SAME requirement every time (R6). The benchmark is doing its job —
pointing at the specific gate/probe gap (P6) rather than a vague "quality"
difference. Highest-value follow-ups: (1) reconcile the governed pipeline's
P6 inner checks with the frozen outer probe, (2) bound the post-green
iteration loop that burns the budget after 100% inner gates.

## Infra notes (measured)

- The flash-next basalt unit needed the same `--grammar --gbnf-grammar on`
  drop-in as qwen4's (without it, UAP's JSON-response grammar turns get
  HTTP 400 "start the server with --gbnf-grammar on" → endless 529s).
  Drop-in: `uap-basalt-fn-dq8-server.service.d/grammar-flag.conf`, backup in
  `.uap-backups/2026-12-07/`.
- The governed arm here ran through the fixed-source proxy instance (:4002)
  because the protected :4000 restart was still pending; its upstream is the
  same live flash-next :8080 arm. The :4000 batch can be added without
  touching these runs (distinct run ids).
- Basalt 0.7.0 (with NATIVE Qwen4-35B-A3B, published NVFP4 pack
  `jesdga/Qwen4-35B-A3B-Basalt`, 34.4 GB) is installed at
  `~/dev/basalt/basalt-v0.7.0-linux-x64` and the pack is downloaded to
  `models/basalt/` — a qwen4-on-basalt-0.7.0 comparison cell is queued for
  when the GPU frees.
