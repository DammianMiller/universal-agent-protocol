# sevo-bench T4 results — campaign `sevo1` (2026-12-15/16)

Preregistration: `docs/plans/searchevo-benchmark.md` (Amendments 1–3, current truth = Am 3).
Endpoint: every arm on the raw `:8080` engine (strata-nvfp4, qwen3.8-flash-next-nvfp4-bf16ple);
uap-agile's treatment = UAP-delivered loop with `UAP_PROXY_ENDPOINT=:8080/v1` (`local-auto` preset).
Frozen thresholds: UAP matches-or-beats se-style iff median toolCallsPerAccepted(uap) ≤ 1.1× se-style
AND acceptance within 10pp; harness lift vs raw iff ≥20% tool-call drop at non-worse acceptance.

## T4 grid (5 runs per arm, fresh sandbox per run)

| arm | accepted | acceptance | avg wall | tool calls/run | tok/run in→out (accepted) |
|---|---|---|---|---|---|
| raw-opencode | 5/5 | 100% | 456s | 35.8 | 1.43M → 29.7K |
| se-style | 5/5 | 100% | 842s | 43 | 2.26M → 85.6K |
| uap-agile | 1/5 | 20% | 11443s | n/a (see caveat) | 3.32M → 809K (accepted run) |

uap-agile per-run verdicts (fixed binary, dist 2.100.2 + round-2 fix chain): r1 FAIL, r2 FAIL,
**r3 ACCEPT (7/7 probes incl. P5 score-increments + P6 game-over)**, r4 FAIL (P6 game-over only),
r5 FAIL (P4, P5, P6, P7). Attempt-1 wall was dominated by harness-side kills (launcher timeout,
zombie-mission hijack); discarded batch archived at `results/discarded-uap-agile-sevo1-attempt1/`.

## Threshold verdicts (preregistered, frozen — FINAL)

- **Harness lift (se-style vs raw): NOT MET.** Acceptance equal (100% both) but tool calls
  +20% (43 vs 35.8), wall +85%, input tokens +58%. The frozen evolved layers did not pay for
  themselves on T4.
- **UAP matches-or-beats se-style: NOT MET.** Acceptance 20% vs 100% (gap 80pp ≫ 10pp);
  wall 13.6× (11443s vs 842s). The toolCallsPerAccepted half of the threshold is not
  measurable for this arm as configured: the UAP delivery loop's tool calls happen inside the
  loop, not through the harness capture proxy, so the collector records n/a (Amendment 3
  measures both arms on the raw engine; instrumenting the loop's internal calls was out of
  scope). With acceptance 80pp short, the conjunction fails regardless.
- **uap-agile capability: demonstrated but not reliable.** r3's full pass (7/7) proves the
  fixed stack can produce an artifact that passes every frozen behavioral probe including the
  two (P5, P6) that r1/r2 never reached. The binding constraint is no longer a harness defect:
  it is the dense 42 tok/s model's reliability across 2–5 turns within a run-length budget
  (r4 failed only P6; r5's turn-2 best passed internal gates but missed 4 outer probes —
  blueprint quality varies by roll and thinner scene contracts under-police behavior).

## Transfer suite (held-out tasks, 2 arms × 17)

| arm | pass |
|---|---|
| raw | 15/17 |
| se-style | **16/17** |

se-style wins generalization (16 vs 15 held-out tasks) despite losing the cost metrics on T4 —
an honest split result: the evolved harness generalizes better but costs more per run.

## uap-agile attempt-1: what actually happened (root-caused)

1. `UAP_DELIVER_MODEL` must be the `local-auto` preset — a raw model id makes deliver exit 2
   (first batch: 5 runs dead in ~2s).
2. Launcher budgets: the deliver launcher can stay foreground for the WHOLE mission; killed at
   1800s (mission still working at 2702s), then at 5400s (mission alive at 5881s, ~20 min/turn).
3. Zombie-mission hijack: after a timeout kill, fresh `uap deliver` calls attached to the stale
   registry mission and only FOLLOWED it — five runs produced no artifact of their own.
4. Attempt-2 verdicts (r1, r2): real FAILs. Missions ran 2h10–2h17, hit "100% of gates"
   internally, regressed, no-regress reverted to the turn-1 best, and the frozen T4 gate failed
   the final artifact on P5 (score never increments on a driven pipe pass) and P6 (game over
   unreachable). UAP's internal acceptance and the external behavioral gate disagree.

## UAP fixes shipped from this evidence (PR #1026, merged)

- Blueprint generation: loud `onError` + one retry (a silently-missing blueprint/scene contract
  meant the loop iterated against structure-only rungs).
- Per-turn execution rung evaluates the blueprint scene contract in the browser session it
  already opens (both web paths; fail-open on probe error, blocking on real violations).
- Greenfield capability arming: baseline pinned from the first measured per-turn reading so the
  no-regress veto engages instead of sitting disarmed.
- Convergence-stall breaker: 3 consecutive identical failing turns AFTER a model switch stop
  the loop (designed stagnation mechanics keep their runway).

## Round-2 fixes shipped from the fixed-binary rerun (feature/100-sevo-bench, this campaign)

The first fixed-binary attempts (r3 launch 2026-12-15 23:15) still failed — each fix below is
measured, not speculative:

1. **Role router: pinned escalate models are meaningless under `local-auto`.** The operator
   config's `deliver.escalateModel` (qwen38-27b) hijacked the blueprint/critic roles to a
   preset whose pinned `apiModel` (`qwen3.8-27b`) the auto endpoint never serves. Fix: when the
   active model is `local-auto`, role routing stays on the auto-resolved path unless the role
   is pinned explicitly (env or `multiModel.<role>Model`).
2. **Judge plan: same guard.** `resolveJudgePlan`'s escalation rung handed the acceptance
   judge to a pinned preset under a `local-auto` generator; now skipped (self-judge fallback).
3. **Evaluator preset: same guard.** `resolveEvaluatorPreset`'s escalation-env fallback no
   longer hijacks a `local-auto` generator (explicit `--evaluator-model` still fails hard).
4. **Role/thinking output budget raised 16384 → 86016 (84K, operator directive).** The 16K
   role-executor cap truncated verbose blueprint JSON mid-object (`executor output did not
   parse` with the answer at 14.4K of the 16K cap). First shipped as a blueprint-only 49152;
   the operator then raised the default everywhere (all role executors + the thinking-mode
   completion default) to 86016. The model pool is ~196K tokens, so the budget fits any role
   prompt the router composes.
5. **`UAP_DELIVER_ALLOW_SELF_JUDGE=1` (bench env).** With the misroutes gone, a single-model
   endpoint has NO distinct critic; the fresh-critic enforcement aborted every tier-relevant
   delivery. The documented operator escape applies. (In r1/r2 the "distinct" judge was
   nominal-only — its calls could never run on :8080.)
6. **`UAP_DELIVER_MAX_MINUTES=225` (bench env).** The run's internal wall-clock budget
   (default 120 + phase scaling ≈ 140 min) is shorter than one 42 tok/s mission needs; r3
   burned it after 2 turns and stopped "not delivered" even though its checkpointed artifact
   PASSED the frozen gate (7/7). Soft cap: enforced at turn boundaries; long turns overshoot.
7. **Escalation model-switch tier skipped under `local-auto`.** The switched executor errored
   for 1800s against the unservable pinned name (r4 turns 6–7 burned ~60 min this way).

Campaign-hygiene finding: stale `verdict.json`/`no-artifact.json` markers from a dead attempt
override the fresh `verify-raw.json` in the collector (it prefers `verdict.json`), which
mis-counted acceptance as 25% and excluded the run from the denominator. Stale attempt markers
are now renamed `.attempt3-stale`; collectors should prefer the freshest gate output.

## Round-2 result in one line

r3 = ACCEPT 7/7 (the scene-contract probes passed silently inside honest "100% of gates"
turns; capability baseline armed after turn 1). r4/r5 still FAIL on behavior: with all harness
defects closed, the remaining variance is the model's per-roll reliability under the
turn/budget envelope, not the protocol.

## sevo2 uplift campaign (feature/102-sevo2-uplift) — 2026-12-16/17

Directive: "re-run and uplift UAP to perform >= paper (se-style 5/5)". Three levers shipped
on the branch before the rerun: `UAP_DELIVER_MAX_TURNS=8` (recovery runway), journey-fed
blueprint steering (scene contract asserts every mined user journey), and — found during the
campaign — two dead-code/wedge fixes (commits c6f3ddd0, 0ee5fa9c):

- The turn-budget env AND the adaptive tier budget were dead code in the CLI: commander
  defaults `--max-turns` to the string `'5'`, so `maxTurns` is always defined and the
  `maxTurns === undefined` guards never fired. Re-guarded on `maxTurnsExplicit`.
- The epic acceptance judge rejected EVERY epic of EVERY run while all objective gates were
  green: the criteria lint's "ACCEPTANCE EVIDENCE REQUIRED" clause demands mission-level
  `.uap/` journey artifacts the judge's source-code evidence walk cannot see, and build-time
  "Do not add X yet" steering grades the accumulated tree where later epics legitimately
  added X. Epic specs now judge through `epicAcceptanceSpec` (measured: the same tree went
  from 0/10 to 10/10 criteria met under the real judge).

| run | mode | wall | probes | verdict |
|---|---|---|---|---|
| r6 | epic, 5 turns (control, pre-guard-fix) | 15239s | 6/7 | FAIL P6-game-over |
| r7 | epic, 8 turns + journey hints | 14927s | 6/7 | FAIL P6-game-over |
| r8 | epic, 8 turns | 15308s | 6/7 | FAIL P6-game-over |
| r9 | epic, 8 turns + epic-judge fix | 15308s | **7/7** | **ACCEPT** |
| r10 | single-loop (`UAP_DELIVER_EPICS=0`), 8 turns | 15308s | 6/7 | FAIL P6-game-over |

**sevo2 = 1/5 (20%)** — se-style parity (5/5) NOT MET. But the failure profile changed:
4/5 runs' artifacts passed 6/7 frozen probes (sevo1: 1/5 with r3 at 7/7 and the rest
collapsing at 3-5/7), and the one persistently missing behavior is P6-game-over — the
artifact never reached the collision→game-over→restart slice within the 225-min wall.
Mission-level "delivered" also stayed rare: every run burned the whole wall at green gates
(epic orchestration re-planning; single-loop at a stuck 67% of judge gates), so the artifact
that gets probed is whatever the last checkpoint left.

Campaign take-aways: (a) the uplift levers measurably stabilized the artifact (6/7 floor),
but turn/wall budget is the binding constraint on the LAST behavioral slice, not the
harness; (b) the mission-termination problem (green-but-never-delivered) is a real UAP
defect class — acceptance-criteria provenance, not model capability; (c) r9 shows the
uplifted stack CAN clear the full probe suite on this ring.

## sevo3 wall extension (same binary, 330-min wall) — 2026-12-17

Sevo2's residual was budget exhaustion before the P6 slice, so the same stack was re-run
with the wall raised 225→330 min (outer timeout 6 h), epic mode (the accepted r9 config):

| run | wall | probes | verdict |
|---|---|---|---|
| r1 | ~5.5h | **7/7** | **ACCEPT** (mission state: not delivered; artifact probed from checkpoint) |
| r2 | ~5.5h | 1/7 | FAIL — 38 green turns, then a late cycle REGRESSED the working game; probed checkpoint was broken (r2's only miss class: a working artifact destroyed by continued editing) |
| r3 | ~5.5h | **7/7** | **ACCEPT** |
| r4 | ~5.5h | 6/7 | FAIL P6-game-over |
| r5 | ~5.5h | **7/7** | **ACCEPT** |

**sevo3 = 3/5 (60%)** — se-style parity (5/5) still NOT MET, but the acceptance rate
tripled over sevo1/sevo2 (1/5, 1/5). Campaign chain: 20% → 20% → 60% as harness defects
closed (round-2 fixes → sevo2 dead-code/wedge fixes → wall extension). Residual variance:
(1) P6-game-over still the single miss when the wall ends mid-slice (r4); (2) checkpoint
regression — a late cycle can destroy a complete game because the loop never accepts a
green artifact as terminal (r2, and every run's "not delivered" state). Both are the SAME
defect: the loop lacks a terminal condition for a green artifact; it keeps editing until
the wall kills it. That is the next uplift target, and it is protocol work, not model work.

## sevo4 terminal condition + evidence budget (same wall) — 2026-12-18/19

Two more root causes found and fixed between campaigns (commits e25210b4, 7c613603,
4a85e25d), each measured on real artifacts:

1. **The acceptance judge's evidence budget starved the deliverable.** The 60k-char
   evidence walk (20k per-file cap) truncated the bench's ~160k single-file artifact at
   its imports; the judge MISSed behaviors the frozen probes PASSED on the same tree
   ("no visible window.__flappyY assignment" — the code assigns via `global.__flappyY`
   at char 62k, past the excerpt). The loop's acceptance rung, judgeEpic, and the mission
   terminal check now budget 200k chars; spec-promoted files scale their per-file cap with
   the budget. Measured: the mission judge went from 9 MISS to **16/16 MET** on the same
   7/7-probe tree.
2. **The loop's acceptance rung judged the RAW shared epic spec.** Build-time "Do not add
   X yet" steering and mission-level evidence-artifact clauses are unsatisfiable at turn
   scope, so every 100%-of-gates turn still failed acceptance and never delivered. The
   judge view (epicAcceptanceSpec) now applies at the loop's judge call too.
3. **Terminal condition**: the epic controller consults a mission-level `missionGatesGreen`
   (deterministic user-validation-report verdict, staleness-guarded against later edits,
   then the LLM judge) before re-planning a failed epic and before starting each later
   epic — a green mission stops the editing instead of regressing the artifact (sevo3-r2).

| run | binary | wall used | mission | probes | verdict |
|---|---|---|---|---|---|
| r1 | pre-fix | 330m | not delivered, 35 turns | 6/7 | FAIL P6-game-over |
| r2 | terminal cond. | 330m | not delivered, 32 turns | 6/7 | FAIL P4-flap |
| r3 | + loop judge view | ~50m | **DELIVERED in 9 turns** | 6/7 | FAIL P6-game-over |
| r4 | same | ~3h | **DELIVERED in 9 turns** | **7/7** | **ACCEPT** |
| r5 | same | 330m | not delivered, 40 turns | **7/7** | **ACCEPT** |

**sevo4 = 2/5 (40%)** with the first DELIVERED missions of the series (r3/r4: green gates
+ acceptance pass → the loop terminates instead of burning the wall). Campaign chain:
20% → 20% → 60% → 40%. The residual is now a single phenomenon: the internal gate bar and
the frozen probe suite disagree on ONE probe per roll (P6-game-over twice, P4-flap once) —
the artifact satisfies every internal gate (execution, interaction, visual, acceptance
judge, user-validation journeys) yet the external probe's play pattern misses game-over
within its window, or a post-green edit regresses one behavior. Parity with se-style
(5/5) requires the internal bar to subsume the probe suite exactly; that is prompt/gate
calibration on a converged harness, not a harness defect.

## Caveats

- All SearchEvo claims (arXiv 2612.15230) are context only — never same-ring; the se-style arm
  is our re-implementation of the recipe on this ring, with evolved layers frozen before T4.
- Evolution ran through the pre-correction gateway (accepted layer edits are protocol text);
  noted as a limitation candidate in the prereg.
- uap-agile r1 tokens were unrecoverable (killed launcher lost the totals baseline); collect
  carries it as null per Amendment 2 — never invented.
- uap-agile `tool calls/run` is n/a by measurement design (loop-internal tool calls are not
  routed through the harness capture proxy); the tok/run figure for uap-agile is the accepted
  run's total, not an arm mean of accepted runs.
- COMPARISON.md SearchEvo row written after this update (follow-up PR if master moved).
