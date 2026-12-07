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

---

## Post-fix honest-stack runs (fn7–fn12, 2026-12-07 evening)

The P6 root-cause work turned into a three-hole pipeline fix, each measured
live:

1. **The self-gate never engaged.** `project-preflight` RE-SEEDS
   `deliver.escalateModel=qwen38-27b` whenever it is absent — an arm that was
   not running — so `resolveJudgePlan` marked the judge "distinct" on config
   alone and skipped the self-gate while the acceptance judge could not
   answer. Removing the key does not stick (preflight re-seeds); the arm now
   sets a non-preset sentinel (`none-live`), which fails `hasPreset` and
   honestly falls to the offline-local path (commit 556da19e authoring
   prompt; sentinel in `run-arm.sh`).
2. **The fresh-critic contract then blocked the honest condition.**
   `resolveCriticEnforcement` blocked any tier-relevant run without a
   distinct critic — including the run that was about to author the objective
   self-gate — forcing the operator opt-out that re-enables literal
   self-judging. It now passes when the objective self-gate will verify the
   work (`selfGateWillVerify`; commit db201a38, 6 tests in
   `test/self-gate-authoring-prompt.test.ts`).
3. **The authored behavioral gate could not run.** The self-gate the mission
   authored is a real raw-CDP behavioral script ("bird dies on its own (no
   input): `__gameOver` becomes true"), but it needs the `ws` npm module and
   the sandbox forbids npm-install to the agent. `run-arm.sh` now provisions
   it (commits ee733642, 70fb5e14 — note `$OUT` is the results dir; the
   module must land in the sandbox).

### Results

| run | inner gates | frozen outer probes failed | verdict |
|---|---|---|---|
| fn7 (pre-ws) | capped 75% (ws missing) | P1,P3,P4,P5,P6,P7 | FAIL |
| fn8 (pre-ws) | capped 75% (ws missing) | P1,P4,P5,P6,P7 | FAIL |
| fn9 (pre-ws) | capped 75% (ws missing) | P6 only | FAIL |
| fn10 (ws live) | 67→50→75→75→75→**25** (hook drift) | P1,P3,P4,P5,P6,P7 | FAIL |
| fn11 (ws live) | 67→75→75→75→75→75 | **P5,P6 only** (5/7 pass) | FAIL |
| fn12 (ws live) | 67→75→75→75 | P1,P3,P4,P5,P6,P7 | FAIL |

Aggregate governed-arm acceptance drops from 1/8 to 1/11 with the honest
stack — the previous 100% inner gates were partly fiction (an unreachable
"distinct" judge), and the honest behavioral evidence exposes real failures.

### What the honest stack revealed

- **fn11 is the closest governed run yet on flash-next (5/7 probes)** and its
  authored gate asserted exactly the P6 shape (no-input death). The artifact
  still ships `gameState = STATE_MENU` on load — the model wrote the correct
  behavioral contract into its own gate and still shipped the menu phase.
- **The gate driver is fragile**: the hand-rolled CDP client intermittently
  dies with `Runtime.enable wasn't found` against the host chrome, so gate
  scores do not always reflect artifact state (fn11's manual rerun errors
  before reporting). A robust driver (playwright-core, already present on the
  bench host) would make the convergence loop trustworthy.
- **The turn budget is too small for behavioral convergence**: Small Dense
  profile allows ~5 turns; every run plateaus at 67–75% and one (fn10)
  regressed to 25% by editing the contract hooks away in a late turn. The
  post-green iteration bound cuts the other way here — the mission never
  reaches green at all.
- **P6 (auto-start/game-over) remains the universal failure** across every
  honest run, consistent with the pre-fix diagnosis: it is now measured by
  the mission's own gate, not just the frozen outer eval.

### Net reading (post-fix)

The unblock worked: the governed arm now authors and executes a real
behavioral gate instead of trusting a fictional judge. The remaining gap is
convergence capacity (driver robustness + turn budget), not pipeline
honesty. Raw arm stays at 80% (4/5); chatdev stays at 0/3.
