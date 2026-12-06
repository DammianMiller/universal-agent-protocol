# Plan: Port the Alternative Agentic-Coding Paradigms into UAP — and Prove the Agile-vs-Waterfall Claim

Status: proposal (2026-12-06). Research-backed; every external claim carries a
source. Companion to `docs/reference/COMPARISON.md` §4 (spec-driven vs UAP) —
that document compares feature tables; this one designs the *demonstration*.

## Thesis

UAP's claim is that a governed agile loop — small verified increments against
deterministic gates — outperforms up-front spec ceremony (the waterfall shape)
on speed and rework, while *subsuming* spec-driven development as a hosted,
enforced mode rather than rejecting it. This plan makes that claim measurable:
port the dominant alternative paradigms into UAP as first-class modes, then run
a paired benchmark that measures exactly what "agile beats waterfall" means for
coding agents — and where it doesn't.

## The landscape (what the alternatives actually are)

### 1. Spec-driven development — the waterfall side of the house

| Tool | Workflow | Enforcement | Source |
|---|---|---|---|
| GitHub spec-kit v1.0 (2026-11) | `/speckit-constitution` → `/speckit-specify` → `/speckit-plan` → `/speckit-tasks` → `/speckit-implement` ⇄ `/speckit-converge`; bug-fix and idea-assessment processes shipped as extensions | Prompt-level templates + AI-interpreted checklists ("no 100% guarantee") | github/spec-kit README; Fowler |
| AWS Kiro | Requirements (EARS / GIVEN-WHEN-THEN) → design.md → tasks.md; "steering" memory bank | Mixed: hooks executable, specs prompt-level | Fowler; doit.com |
| Tessl | Spec-as-source: `// GENERATED FROM SPEC - DO NOT EDIT`; 1:1 spec→file | Prompt-level + eval scenarios | Fowler |

**The waterfall critique is real and sourced.** Böckeler (Thoughtworks,
martinfowler.com, 2025-10-15) ran spec-kit and Kiro on real tasks and found:
the workflow is "a sledgehammer to crack a nut" for small tasks (a one-line bug
became 4 user stories with 16 acceptance criteria); markdown review overload
(spec-kit emitted 8 artifact files per spec); "false sense of control" — the
agent ultimately ignored checklists and duplicated existing classes as new
code; and the MDD parallel — model-driven development died at exactly this
abstraction level, and spec-as-source may inherit "the downsides of both MDD
and LLMs: inflexibility and non-determinism."

**But note the convergence**: spec-kit v1.0's own `converge` loop and
extension/preset architecture show the SDD camp drifting toward iterative
loops. The waterfall residue that remains is precisely the part UAP already
solves differently: *phase gates are interpreted prose, not executable checks*.

### 2. SOP multi-agent pipelines — literal waterfall

MetaGPT (ICLR 2024) encodes Standardized Operating Procedures as a role
pipeline (PM → architect → engineer → QA) with one-way artifact flow; ChatDev
runs a chat-chain "virtual software company." Both are the waterfall org chart
reified as agents. MetaGPT's own evaluation paper reports 126.5–124.3 tokens
per generated line of code vs ChatDev's 248.9 — pipeline ceremony has a
measurable token cost. Neither has memory that compounds across runs, policy
enforcement, or an independent acceptance judge.

### 3. Autonomous loop harnesses — the un-governed agile extreme

SWE-agent, OpenHands, Devin, Claude Code et al. converge on the same loop
(read repo, plan, patch, test, verify, iterate — Cadence 2026). SWE-bench
Verified went 4% → 80.9% in three years (aiengineeringfromscratch, 2026-11).
What they lack: cross-session memory, executable policy, multi-agent
coordination, and a "done" definition that isn't the model's own claim — UAP's
COMPARISON.md §1 covers exactly this gap.

### 4. The behavioral-harness experiment — the empirical anchor

Jain (martinfowler.com, 2026-10-13, "Are Harnesses Worth the Cost?") ran the
experiment UAP's thesis needs, on someone else's harness:

- GPT-6 Sol (frontier): 10/10 accepted **with or without** harness — but the
  harness cost 10.5× tokens and 7× cost for zero observed gain.
- GPT-6 Luna (cost-optimized): **3/10 unharnessed → 10/10 harnessed**, at
  ~$0.273/run vs Sol's $0.406 — 33% cheaper at equal reliability.
- Failure mode of the unharnessed runs: "attention lapses" — requirements
  present in the brief, dropped in the implementation (a `202` deferred flow
  returning `503`, a Kafka contract violated only in headers).
- His conclusion maps one-to-one onto UAP's architecture: guides+sensors,
  sensors as deterministic "executable attention," and — critically —
  *"what changes with model capability is not whether independent sensors are
  needed, but when they run."* Frontier model → run sensors once as a final
  gate; weaker model → sensors throughout. That is UAP's gate cadence decision,
  stated as a research finding.

## What UAP already has (the port is smaller than it looks)

| SDD concept | UAP machinery that already exists |
|---|---|
| Constitution ("immutable principles") | Policy enforcers (34, hook-bound, exit 2) + principles save/recall |
| Spec as source of truth | Delivery pipeline: spec → `specHash` → interaction manifest (requirements/probes/asserts) → gates → verdict |
| Spec checklists ("definition of done") | Deterministic gates: build, typecheck, test, quality-metrics, visual, interaction, execution |
| Tasks decomposition | `uap task` system, `decompose.ts` DeliveryPhases, task-orchestrator, workflow YAML DAGs |
| Convergence loop | `uap deliver` gate-recursive loop; stale-manifest re-mining (shipped 2026-12) |
| Memory bank / steering | 4-tier Qdrant memory + coordination board |
| Extensions/presets/bundles | Patterns library (34), skills, droids, policy packs |

The gap is not machinery — it is **surface and interchange**: UAP cannot yet
*consume* a spec-kit/Kiro-shaped spec and cannot *run* their phase workflow as
a hosted mode. Someone evaluating both tools today runs two disjoint stacks.

## Port design: `uap spec` — SDD as a hosted, enforced mode

Four pieces, ordered by value:

**P1 — Spec importer (the keystone).** `uap spec import <dir>` parses
spec-kit-shaped artifacts (spec.md/plan.md/tasks.md, EARS and GIVEN-WHEN-THEN
requirement syntax) and Kiro-shaped artifacts (requirements/design/tasks), and
compiles the requirements into a UAP delivery manifest: each GIVEN/WHEN/THEN
clause maps to a probe + assert; `specHash` binds the source spec so drift is
detectable. Output: the same manifest the interaction/visual gates already
execute. *A spec-kit checklist becomes a UAP probe.* This single piece turns
"interpreted prose" into "enforced artifact" for existing SDD users.

**P2 — Constitution-to-policy compiler.** `uap spec constitution` reads a
spec-kit constitution.md and emits candidate policy enforcer configs for the
subset that is mechanically checkable (test-first, library constraints, quality
budgets) — with an explicit report of which articles are *not* compilable and
stay advisory. Honest boundary, no fake enforcement.

**P3 — Hosted phase workflow.** A `workflow/` YAML DAG (constitution → specify
→ plan → tasks → implement ⇄ converge) where each phase transition is a gate
step, not a prompt; tasks land in the task system with worktree claims. This
demonstrates the port thesis directly: same phase names as spec-kit, but every
"review this before continuing" becomes an executable gate — and phase sizing
adapts (the workflow can collapse to a single deliver for small tasks, solving
Böckeler's sledgehammer complaint, which spec-kit does not solve).

**P4 — Interop export.** `uap spec export` emits spec-kit-compatible artifacts
from a UAP manifest so the two stacks can exchange specs. Cheap, and it makes
"UAP subsumes SDD" literally true for a spec-kit user.

## The demonstration: paired-run benchmark protocol

Method copied from Jain's experiment (paired runs, independent outer
evaluation, accepted-runs as the headline metric), hardened for this repo:

- **Task matrix** (3 sizes × fixed briefs, written once, versioned):
  T1 small brownfield bugfix (the anti-SDD case), T2 medium brownfield feature
  with existing dependencies (Böckeler's dashboard-modal case), T3 greenfield
  service with an exact wire contract (the Jain BFF shape, scaled down).
- **Conditions**: (a) raw agent, no UAP; (b) UAP agile (`uap deliver` loop);
  (c) UAP-hosted SDD (P3 workflow on the same brief); (d) standalone spec-kit
  via `specify init` as the external reference arm.
- **Outer evaluation = independent acceptance**: a frozen test suite +
  interaction manifest authored from the brief *before* any run — the "answer
  key" no condition can edit (Jain's non-negotiable design rule).
- **Metrics**: accepted runs (headline), wall time, tokens/cost, human-review
  bytes (markdown artifacts vs diff+verdict), rework cycles to green, and
  **attention-lapse count** — requirements present in the brief but dropped in
  the implementation, detected mechanically because the manifest probes encode
  every requirement.
- **Hypotheses, stated falsifiably**:
  - H1: on T1/T2, (b) beats (c)/(d) on wall time and review bytes; SDD
    ceremony costs measurable tokens/minutes for zero acceptance gain
    (Jain's Sol result predicts this).
  - H2: on T3, (c) matches or beats (b) on attention-lapse count — up-front
    structuring helps when the problem is fully specified; the demo does NOT
    claim agile wins everywhere.
  - H3: every UAP-condition defect escape is zero by construction (fail-closed
    gates), while (a) escapes defects the outer suite must catch; UAP-hosted
    SDD ≥ standalone spec-kit because shared misreadings get caught by an
    executable gate the prose checklist only asks about.
- **Result framing**: if H1+H3 hold and H2 holds only on T3, the honest
  headline is not "agile wins" but "**UAP makes the waterfall agile-shaped:
  same spec artifacts, executable gates, adaptive phase granularity — and the
  benchmark shows where each wins.**" Superiority demonstrated as subsumption
  + enforcement, which the COMPARISON.md "suggests vs blocks" axis already
  argues.

## Execution order and estimates

1. P1 spec importer (largest piece; manifest schema and EARS/GWT parsers,
   tests for each clause form) — the demo is credible with P1 alone.
2. P3 hosted workflow on existing workflow machinery (small; YAML + gates).
3. Benchmark harness (`uap bench paradigm`): run matrix, collect tokens/time
   per condition, emit the comparison report. Outer suites authored per task.
4. P2 and P4 (independent, schedule last).
5. Run the benchmark on 2 models of differing capability tiers (the Jain
   harness-vs-model-capability axis), N=5 runs per cell to start; publish the
   results doc with raw logs.

All four pieces use existing seams: manifest schema, workflow engine, task
system, bench directory. No new enforcement plane.

## Sources

- Böckeler, "Understanding Spec-Driven-Development: Kiro, spec-kit, and Tessl"
  (martinfowler.com, 2025-10-15) — SDD levels, tool workflows, waterfall
  critique.
- Jain, "Are Harnesses Worth the Cost?" (martinfowler.com, 2026-10-13) —
  paired-run methodology, 3/10→10/10 + 33%-cost result, "executable attention."
- github/spec-kit README (v1.0, 2026-11) — command surface, extensions,
  converge loop.
- MetaGPT (arXiv 2308.00352, ICLR 2024); ChatDev (arXiv 2307.08574) — SOP
  pipelines, tokens-per-line comparison.
- Autonomous-agent landscape surveys (2026): loop convergence, SWE-bench
  trajectory.
- Internal: `docs/reference/COMPARISON.md` §4; delivery manifest specHash
  machinery; stale-manifest re-mining commit 35198b3a.
