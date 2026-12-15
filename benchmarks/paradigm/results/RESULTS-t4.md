# sevo-bench T4 results — campaign `sevo1` (2026-12-15)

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
| uap-agile | 0/5 (see below) | 0% | 6302s* | n/a | n/a (attempts burned ≈3.33M in / 738.6K out across 5) |

*uap-agile attempt-1 wall dominated by harness-side kills (launcher timeout, zombie-mission
hijack); discarded batch archived at `results/discarded-uap-agile-sevo1-attempt1/`.

## Threshold verdicts (preregistered, frozen)

- **Harness lift (se-style vs raw): NOT MET.** Acceptance equal (100% both) but tool calls
  +20% (43 vs 35.8), wall +85%, input tokens +58%. The frozen evolved layers did not pay for
  themselves on T4.
- **UAP matches-or-beats se-style: NOT EVALUABLE yet.** No accepted uap-agile run exists; the
  toolCallsPerAccepted comparison needs ≥5 runs with verdicts (attempt-2 rerun in progress).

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

## Caveats

- All SearchEvo claims (arXiv 2612.15230) are context only — never same-ring; the se-style arm
  is our re-implementation of the recipe on this ring, with evolved layers frozen before T4.
- Evolution ran through the pre-correction gateway (accepted layer edits are protocol text);
  noted as a limitation candidate in the prereg.
- uap-agile r1 tokens were unrecoverable (killed launcher lost the totals baseline); collect
  carries it as null per Amendment 2 — never invented.
- COMPARISON.md SearchEvo row deliberately NOT written yet; it lands after the fixed-binary
  uap-agile rerun produces evaluable runs.
