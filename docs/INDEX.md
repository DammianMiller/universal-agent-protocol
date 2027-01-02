# UAP Documentation

The complete documentation for the **Universal Agent Policy** (`@miller-tech/uap`), the engineering management discipline layer for teams of coding agents: 513 TypeScript modules across 35 subsystems, 669 vitest suites plus a 1,755-test Python enforcer and proxy suite, 72 top-level CLI commands plus subcommands, 34 executable policy enforcers, 9 supported agent harnesses.

> **Reviewing the system?** The reverse-engineered, code-verified reference set lives in
> [`system/`](system/architecture.md): architecture, flows, permissions
> (including trust boundaries and enforcement gaps), variables/secrets, scheduled work, and
> embedded automation. Start there for an honest map of what's enforced vs. documented.

New here? Start with the **[Overview](OVERVIEW.md)**: the engineering-management thesis in one page, plus the responsibility table that maps what you do as a manager of agents to what UAP runs. Then take the **[Delivery Pipeline tour](guides/DELIVERY_PIPELINE.md)**, the station-by-station walk of the factory floor those responsibilities run on, showing where agents normally break and what UAP puts in place to catch it, all under one principle: *enforce, don't suggest*. Then grab the [Quickstart](getting-started/QUICKSTART.md).

**Using a coding agent?** Then UAP runs automatically. The hooks installed by `uap setup` mediate the agent's tool calls, memory, worktree isolation, policy gates, verification, with no manual driving. The CLI commands documented here are the same machinery run by hand: for operators, and for what the agent cannot do itself. See the [platform reference](reference/PLATFORMS.md) for the harness list.

---

## Find your way by station

UAP is organized like a delivery line. If you know which part of the pipeline you're trying to fix, start here:

| Station | The break it prevents | Start with |
|---|---|---|
| **Intake** (understand the work) | Amnesiac sessions, invented scope | [Memory](guides/MEMORY.md) · [Reactor](design/UAP_REACTOR.md) |
| **Prep / routing** (right job, right station) | Wrong approach or wrong-sized model | [Multi-Model Routing](guides/MULTI_MODEL.md) · [Patterns](reference/PATTERNS.md) · [Droids & Skills](guides/DROIDS_AND_SKILLS.md) · [System-1 Classifier](reference/system1-classifier.md) (`uap classify`) |
| **Isolation** (a bench per job) | Editing `main`, clobbering files | [Worktree Workflow](guides/WORKTREE_WORKFLOW.md) |
| **Build** (make the thing) | Plausible-but-wrong code, stubs, empty output | [`uap deliver`](guides/DELIVER.md) · [Local Models](guides/LOCAL_MODELS.md) · [Inference Proxy](guides/PROXY.md) |
| **QC / verify** (prove it runs) | "Done" on code that never ran | [`uap deliver`](guides/DELIVER.md) · [Policies](guides/POLICIES.md) · [Quality gate](../CLAUDE.md) (`uap quality check`) · [AutoMode risk](reference/automode-risk.md) · [Evidence-bound ship](reference/evidence-bound-ship.md) |
| **Coordination** (many workers, one floor) | Parallel agents colliding, stale branches overwriting landed work | [Parallel Agents](guides/PARALLEL_AGENTS.md) · [Coordination](guides/COORDINATION.md) · [Deploy Batching](guides/DEPLOY_BATCHING.md) · [Semantic Supervisor](reference/semantic-supervisor.md) (`uap supervise`) |
| **Shipping** (out the door safely) | Regressions, red CI, skipped bumps, unread diffs | [PR Review](guides/PR_REVIEW.md) · [Worktree Workflow](guides/WORKTREE_WORKFLOW.md) · [Policies](guides/POLICIES.md) |
| **Capacity** (services inside their budgets) | Silent OOMs, crash loops, headroom loss | [Capacity Policy](guides/CAPACITY_POLICY.md) (`uap doctor`) |
| **Inference** (the model still doing useful work) | Throughput decaying with uptime, starved checkpoints, KV at its quality floor | [Inference Health](guides/INFERENCE_HEALTH.md) (`uap inference health`) |
| **Feedback** (the floor learns) | The same mistake every session | [Memory](guides/MEMORY.md) · [Self-Harness](design/SELF_HARNESS.md) · [Self-Tuning](guides/SELF_TUNING.md) |
| *Cross-cutting* (the whole line) | Ignored rules, bloated context | [Policies](guides/POLICIES.md) · [MCP Router](guides/MCP_ROUTER.md) |

Full map: **[The UAP Delivery Pipeline](guides/DELIVERY_PIPELINE.md)**.

---

## Getting started

| Doc | What it covers |
|---|---|
| [Installation](getting-started/INSTALLATION.md) | Prerequisites, `npm install -g @miller-tech/uap`, what `uap setup` does, per-harness hook install |
| [Quickstart](getting-started/QUICKSTART.md) | 5-minute path: setup → memory → `uap deliver` → dashboard |
| [Configuration](getting-started/CONFIGURATION.md) | `.uap.json` schema, the config-file map, environment variables, Qdrant, model profiles, database locations |

## Guides

| Doc | What it covers |
|---|---|
| [**The Delivery Pipeline**](guides/DELIVERY_PIPELINE.md) | The station-by-station tour: the big-picture map of the whole floor ⭐ |
| [**What UAP Does Automatically**](guides/AUTOMATIC_FEATURES.md) | Every feature in benefit / when-it-kicks-in terms: install once, it all self-applies ⭐ |
| [**`uap deliver`**](guides/DELIVER.md) | The Build+QC harness: convergence loop to verified completion, tiered gates, CI/deploy feedback loop ⭐ |
| [Scene contracts](guides/SCENE_CONTRACTS.md) | Renderer-agnostic runtime assertions, temporal screenshots, and corroborated visual blocking |
| [**Orchestrator & Hands-Free**](guides/ORCHESTRATOR.md) | The long-task autonomy layer: blackboard orchestrator, epic controller, completion ledger, auto-seed/resume; any model runs a huge build to 100% hands-free ⭐ |
| [Workflows](guides/WORKFLOWS.md) | Static `workflow.yaml` step DAGs (agent/command/gate/loop) over the orchestrator: role relays with cross-correction, deterministic verdicts, resumable runs; bundled team-solve + the deliver-driven team-solve-deliver (`uap deliver --team-solve`, auto on high/critical) |
| [**UAP Across Two Agents & Uplift**](guides/TWO_AGENTS_AND_UPLIFT.md) | The whole line applied seam-by-seam to opencode+Qwen3.6 (local) and Claude Code+Opus 4.8 (cloud), plus the benchmark that measures UAP uplift: diagrams + `benchmarks/suites/swe-bench-pro/` config |
| [Memory](guides/MEMORY.md) | The 4-tier memory system, write-gates, semantic recall |
| [MCP Router](guides/MCP_ROUTER.md) | Token-optimizing tool proxy + FTS5 output compression |
| [Worktree Workflow](guides/WORKTREE_WORKFLOW.md) | Branch-per-feature isolation, auto-PR, enforcement |
| [Sandbox](guides/SANDBOX.md) | Kernel-level (bubblewrap) write isolation: the boundary that survives `--dangerously-skip-permissions` |
| [Policies](guides/POLICIES.md) | Executable policy gates that block non-compliant tool calls, with the build- and quality-phase gates documented policy by policy (purpose, mechanism, outcome) |
| [**PR Review**](guides/PR_REVIEW.md) | The review line end to end: pre-pass, parallel reviewer council, verdict artifact, ship gates, what the operator keeps ⭐ |
| [Composition with OPA & PR review tools](guides/COMPOSITION.md) | Meeting multi-tenant needs with the surrounding tools: OPA at the tool plane, CodeRabbit/Greptile at the PR, where each stops and UAP picks up |
| [**Policy Selection & Recommendations**](guides/POLICY_SELECTION.md) | Which policies to enable for your workflow: a recommended core + tailored sets by scenario; `uap policy recommend` ⭐ |
| [Pay2U Policy Pack](guides/POLICY_PACK_PAY2U.md) | The pay2u-tailored policy bundle |
| [Multi-Model Routing](guides/MULTI_MODEL.md) | Plan → route → execute across 7 model profiles |
| [Droids & Skills](guides/DROIDS_AND_SKILLS.md) | 38 expert droids, 6 bundled skills (plus per-harness skill surfaces), the expert router |
| [Deploy Batching](guides/DEPLOY_BATCHING.md) | Conflict-free batched git/deploy actions |
| [Coordination](guides/COORDINATION.md) | Multi-agent overlap detection |
| [**Parallel Agents**](guides/PARALLEL_AGENTS.md) | Many agents, one codebase: fresh bases, drift blocking, `uap worktree sync`, the merge queue, ownership lanes ⭐ |
| [Local Models](guides/LOCAL_MODELS.md) | Running agents against local llama.cpp / Qwen models |
| [Inference Proxy](guides/PROXY.md) | The Anthropic↔local gateway: `uap proxy` lifecycle, reliability guardrails, security, serving recipes |
| [Qwen3.6 on llama.cpp by VRAM](guides/QWEN36_LLAMACPP.md) | Tiered 8/12/16/24/32 GB setup; how `uap deliver` uplifts small local models |
| [**LLM Self-Tuning**](guides/SELF_TUNING.md) | `uap tune`: raise a small model toward Opus by tuning UAP's flag surface with a benchmark-validated LLM/GP-BO loop; quality scoring, model profiles, auto-on real-time adaptation ⭐ |

## Architecture

| Doc | What it covers |
|---|---|
| [Overview](architecture/OVERVIEW.md) | System architecture as the delivery-line floor plan; subsystems, tool-call flow |
| [Harness contract](architecture/PROTOCOL.md) | The harness↔UAP contract, hook lifecycle, decision loop |
| [System reference (code-verified)](system/architecture.md) | The reverse-engineered, implementation-accurate set: [architecture](system/architecture.md), [flows](system/flows.md), [permissions & trust boundaries](system/permissions.md), [variables/secrets](system/variables.md), [tests](system/tests.md), [automation](system/automation.md), [cron](system/cron.md) — the honest map of what's enforced vs. documented |
| [Reactor (auto-apply)](design/UAP_REACTOR.md) | Dynamic experts/skills/patterns injected per prompt across harnesses; the assist vs enforce model, per-harness wiring |
| [Self-Harness](design/SELF_HARNESS.md) | Self-improving harness (shipped as `uap self-harness`): autonomous mine→propose→validate loop over a bounded Mod DSL; cross-model transfer, online mining |
| [LLM Self-Tuning (analysis)](design/LLM_SELF_TUNING_ANALYSIS.md) | The design behind `uap tune`: quality signal, LLM-guided + Gaussian-process flag search, closed-loop validation, model profiles, real-time adaptation |
| [Product Naming (analysis)](design/PRODUCT_NAMING.md) | UAP rename candidates: availability sweeps (npm/PyPI/domains), AI-space collision checks, railway-theme shortlist, recommendation. No decision committed; availability data is point-in-time |
| [ADRs](architecture/adr/) | Architecture decision records: [0001 AutoMode risk floor](architecture/adr/0001-automode-risk-floor.md) (Python heuristic scorer ahead of the TS SYS1 head), [0002 Evidence-bound ship](architecture/adr/0002-evidence-bound-ship.md) (gate evidence bound to the candidate SHA), … [0009 Completion-triggered dispatch + per-leaf model dials](architecture/adr/0009-completion-triggered-dispatch-and-per-leaf-model-dials.md), [0010 Attention queue + AFK auto-decider](architecture/adr/0010-attention-queue-and-afk-auto-decider.md), [0011 Sandbox grants + network egress boundary](architecture/adr/0011-sandbox-grants-and-network-egress-boundary.md), [0012 Operator legibility surfaces](architecture/adr/0012-operator-legibility-surfaces.md) |

## Reference

| Doc | What it covers |
|---|---|
| [CLI](reference/CLI.md) | Every `uap` command and flag |
| [Comparison](reference/COMPARISON.md) | UAP vs other agent harnesses and adjacent tooling (memory, orchestration, spec-driven, review/policy): positioning, honest trade-offs, sources |
| [Plugin Registry Contract](reference/REGISTRY.md) | Groundwork for the community route: the manifest a future registry would validate, and what stays out of scope until a trust root exists |
| [API](reference/API.md) | Programmatic API surface |
| [Features](reference/FEATURES.md) | Full feature catalog, mapped to the pipeline stages |
| [Engineering Management Map](reference/ENGINEERING_MANAGEMENT_MAP.md) | Every management responsibility → SWE principle → UAP mechanism, including all 34 enforcers |
| [Build & Quality Phase Policies](reference/POLICY_BUILD_QUALITY_GATES.md) | The build- and quality-phase gates policy by policy: purpose, mechanism, and outcome, including the six pentest-derived security gates |
| [Patterns](reference/PATTERNS.md) | The 23 Terminal-Bench patterns |
| [Routing Evals](reference/routing-evals.md) | CI-enforced rank-1 routing evals over the pattern/droid/skill registries: planted traps, negative cases, 90% threshold |
| [Platforms](reference/PLATFORMS.md) | The 9 supported harnesses + support matrix |
| [Review Pre-Pass](reference/review-prepass.md) | Deterministic ruleset scanner (`uap review prepass`) that feeds line-anchored findings to the parallel review protocol |
| [Visual Captures](reference/visual-captures.md) | Before/after capture binding for UI diffs (`uap review captures`): ship-time gate 7 enforcement |
| [System-1 Classifier](reference/system1-classifier.md) | `uap classify`: the local, airgap-pure assessment backend (noul/score/choice questions) behind the Wave 1 consumers; thresholds ship as policy config |
| [Semantic Supervisor](reference/semantic-supervisor.md) | `uap supervise`: watchdog loop for `uap deliver` missions; nine assessment dimensions, deterministic safety-first policy, cooperative STOP only |
| [AutoMode Risk](reference/automode-risk.md) | Pre-execution tool-call risk classification (`tools/agents/scripts/tool_risk.py`): advisory only, ahead of the deterministic enforcer floor |
| [Evidence-Bound Ship](reference/evidence-bound-ship.md) | Ship actions blocked unless `.uap/evidence/<head-sha>.json` proves the gates passed for the exact commit being shipped |
| [**Configuration Reference**](reference/CONFIGURATION_REFERENCE.md) | Every setting `uap config` exposes: what it does, default, and a recommendation (generated from the registry); `uap config list/explain/set/doctor/wizard` ⭐ |
| [Database Schema](reference/DATABASE_SCHEMA.md) | SQLite databases + Qdrant collections |

## Benchmarks

| Doc | What it covers |
|---|---|
| [Benchmarks overview](benchmarks/README.md) | The headline numbers, what to trust, and where the raw runs and task suites live |
| [**Paired Findings**](benchmarks/PAIRED_FINDINGS.md) | Controlled A/B results: UAP gate value is +20pp vs a non-agentic baseline [CI +8,+32], ~0pp vs an agentic one: with confidence intervals ⭐ |
| [Paired Harness](benchmarks/PAIRED_HARNESS.md) | The `uap bench paired` controlled-A/B harness: design, adapters (mock/opencode/claude/raw), authoring tasks |
| [TBench Investigation](benchmarks/TBENCH_INVESTIGATION.md) | Earlier finding: no measurable UAP-context lift (every uncontrolled gain was a confound), methodology lessons |
| [Validation Results](benchmarks/VALIDATION_RESULTS.md) | Terminal-Bench 2.0 results (−49.7% tokens, +33pp success) |
| [Token Optimization](benchmarks/TOKEN_OPTIMIZATION.md) | Where the token savings come from |
| [Accuracy Analysis](benchmarks/ACCURACY_ANALYSIS.md) | Success-rate and error analysis |
| [Comprehensive Benchmarks](benchmarks/COMPREHENSIVE_BENCHMARKS.md) | Extended measurements |
| [Prompt Uplift Field Study](benchmarks/PROMPT_UPLIFT_BLENDER.md) | Uncontrolled field run: prompt revisions only took a 2-bit model from 0/3 to 4/6 on a frozen structural + pixel gate; four transferable lessons |

## Plans & post-mortems

Working documents that explain *why* the code looks the way it does: kept as
the decision record.

| Doc | What it covers |
|---|---|
| [K3 UAP uplift validation](plans/k3-uap-uplift-validation.md) | Plan to measure UAP's paired uplift on Kimi K3 by re-running Terminal-Bench 2.1 with Factory Droid as the harness, UAP on vs off |
| [Model-performance proof options](plans/model-performance-proof-options.md) | The benchmark/test menu for demonstrating UAP's benefits with honest numbers: four separately-provable claims, six options (free-first), discrimination status required on every delta |
| [System-1 uplift plan](plans/system1-uplift-2026-09-18.md) | Approved uplift from the 2026-09-18 ten-source analysis (Jev/Foreman/Fluent/CEK et al): Wave 0 quick wins + Wave 1 System-1 decision layer, local-only classifier trained from UAP telemetry |
| [Droid client performance options](plans/droid-client-performance-options.md) | Monitoring findings + ranked option menu for the local Qwen3.8 droid fleet (2026-11-14; nothing starts without an explicit go) |
| [Quality-tier uplift plan](plans/quality-tier-uplift-2026-11-16.md) | Reference-anchored outcome tiers for every deliverable class (visual, API, docs, bench): anchors digitize the bar, a deterministic tier gate polices it, the gap report drives the loop; the voxel pagoda vs Fable 5.2 High is the reference implementation |
| [Frontier-parity uplift plan](plans/frontier-parity-uplift-2026-11-23.md) | Monitoring round 5 (2026-11-23): substrate restorations (Qdrant WALs, nomic embedding server, vision judge wiring) + the ranked menu to frontier parity on visual AND non-visual outcomes, including the innovation/aspiration/ideation outcome class |

## Specs & performance

| Doc | What it covers |
|---|---|
| [P0 anti-vacuous spec](specs/p0-anti-vacuous.md) | The verbatim-operations spec behind deliver's anti-stub hardening |
| [Performance baseline](performance/baseline-2026-03-27.json) | Machine-recorded perf baseline (heap, query latency) |
| [Reliability ladder](performance/reliability-ladder.md) | Measured technique-selection table for the decision loop; `npm run bench:ladder` regenerates it from `benchmark-results/` |
| [Convergence table](performance/convergence-table.md) | Convergence economics per model (paired harness + O1 corpus) AND per class (quality-ladder tiers): iterations-to-done, escalation frequency, cut rate, best-of-N win rate; `npm run bench:convergence` regenerates it (E.1, wave 2.1) |
| [Deliver outcomes](performance/deliver-outcomes.md) | The aggregated O1 dataset: recorded `[deliver]` lessons per model (gates share, turns) — `uap memory outcomes` regenerates it |

## Contributing

See [CONTRIBUTING.md](../CONTRIBUTING.md) for dev setup, the worktree workflow, completion gates, and PR conventions.

## Attribution

See [ATTRIBUTION.md](ATTRIBUTION.md) for the research papers, community write-ups, and open-source projects whose ideas UAP implements: and the convention for crediting new inspirations.
