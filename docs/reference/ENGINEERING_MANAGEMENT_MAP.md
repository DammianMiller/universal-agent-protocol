# The Engineering Management Map

> Applies to UAP v2.104.0

**The claim:** a software engineer directing coding agents is no longer only writing code. They are doing engineering management. They staff a team of workers, onboard them, delegate to them, set standards, review their output, unblock them, measure them, and improve the system that produces the work. UAP is the discipline layer that makes those management practices executable, so the team runs the same whether the manager is at the keyboard or asleep.

This document maps every engineering-management responsibility to the software-engineering principle it embodies and the UAP mechanism that delivers it. The executive version of this argument lives at [docs/OVERVIEW.md](../OVERVIEW.md). The station-by-station tour of where agents mechanically break lives at [The Delivery Pipeline](../guides/DELIVERY_PIPELINE.md). The two framings cover the same machinery: the pipeline explains the factory floor, this map explains the manager's job on that floor.

## How to read it

Each section covers one management responsibility:

1. **The principle** — the classic software-engineering practice a good manager already ran with people.
2. **The break** — what happens when the workers are agents and the practice stays prose.
3. **What UAP delivers** — the shipped mechanisms: features, commands, and the executable enforcers (marked ⛨) that block instead of suggest.
4. **Deep dive** — the existing guide with full detail.

---

## 1. Onboarding and institutional knowledge

**Principle:** documentation, decision records, and context sharing. A new hire reads the codebase, the ADRs, and the wiki before touching anything. Decisions are written down so they are not re-litigated.

**The break:** every agent session starts amnesiac. It re-derives your auth pattern, re-proposes the library you rejected in October, and re-makes old mistakes. Context lives in one human's head and one chat scrollback.

**What UAP delivers:**

- **4-tier memory** with semantic recall (Qdrant), write-gates that keep junk and duplicates out, and correction propagation that supersedes stale entries when a decision changes. Ask "how did we handle auth last time?" and get the real answer.
- **Daily-log promotion**: a session's lessons graduate to long-term memory through a gate score, so knowledge compounds instead of evaporating at logout.
- **`memory_before_plan` ⛨**: a plan is blocked unless the agent recently queried memory. Research before design, mechanically.
- **`codebase_read_before_plan` ⛨**: plans targeting paths the agent never read are blocked. No designing from imagination.
- **Onboarding generation**: `uap setup` and the analyzers/generators produce CLAUDE.md and AGENT.md from the real project analysis; the prepopulate step seeds memory and discovered skills before the first session.
- **The self-knowledge card** (`uap self`): a version-pinned digest of UAP's own surface, so the agent answers "how do I X" from its own manual instead of guessing its tooling.

**Deep dive:** [Memory](../guides/MEMORY.md), [What UAP Does Automatically](../guides/AUTOMATIC_FEATURES.md).

## 2. Delegation, staffing, and routing

**Principle:** task decomposition and assignment. Break work into tasks with dependencies, give each to a worker sized for it, and keep the queue moving.

**The break:** agents over-think a one-line fix and under-think a migration. A frontier model rewrites the README; a local model is handed an architecture change. Tasks are delegated by vibes.

**What UAP delivers:**

- **The task system** (`uap task`): CRUD, dependencies, claims, board, stats, with a decoder gate validating task definitions (P35) before they are dispatched.
- **Multi-model routing**: cheap tasks to cheap models, hard tasks to firepower, across named profiles; per-leaf model dials let a plan bind one phase to one model and fail closed to the mission model on unknown keys.
- **Completion-triggered dispatch**: a finished task's slot refills the moment it settles, and a dependent starts as soon as its last dependency succeeds. No wave barriers idling fast siblings behind slow ones.
- **Capability and expert routing**: `uap expert-route` recommends the droid chain for a task; the capability router and pattern router match work to the 38 droids, skills, and known playbooks.
- **Workflow DAGs** (`uap workflow`): static step graphs (agent/command/gate/loop) with a fail-closed zod front door, so a multi-role relay is a configuration, not an improvisation.

**Deep dive:** [Multi-Model Routing](../guides/MULTI_MODEL.md), [Droids & Skills](../guides/DROIDS_AND_SKILLS.md), [Workflows](../guides/WORKFLOWS.md).

## 3. Planning and requirements discipline

**Principle:** requirements before design, design before build, and a plan someone signs off before money is spent.

**The break:** agents jump straight to code, or produce plans full of jargon and unactionable steps that they then cannot follow, so they improvise their own tooling mid-build.

**What UAP delivers:**

- **Plan validation** (`uap plan validate`): a deterministic readability scan plus model review, stamped on the plan; `validate_plan_on_change` ⛨ blocks the build until the plan is validated, and fires before the build rather than on the file write.
- **The plan comprehension gate**: summary-first structure, abstraction progression, section budgets, jargon density, diagrams where needed. A plan the agent can't follow is rejected before it wastes a run.
- **Plan validator and TaskPlanner**: plans are decomposed into subtasks with validation before build; the intake memory gates above make sure the plan starts from evidence.
- **Acceptance criteria as policy**: the acceptance-criteria policy requires defined criteria before work proceeds, and the interaction gate derives probes from requirements and plays the artifact through them.

**Deep dive:** [Policies](../guides/POLICIES.md), [ADR set](../architecture/adr/).

## 4. Standards and policy enforcement

**Principle:** coding standards, style guides, and process rules. In a human team they live in a handbook plus a reviewer who catches violations.

**The break:** for agents, the handbook is prompt text the model is free to ignore. "Guidelines" get followed until the model is under pressure, then silently dropped. Nothing blocks, everything suggests.

**What UAP delivers:**

- **The policy gate**: every policy can carry a Python enforcer that inspects the tool call before it runs and exits 2 to block. Violations are blocked, not politely noted. Every check is written to an audit trail.
- **34 executable enforcers** covering isolation, planning, quality, shipping, security, and hygiene. The full table is [Appendix A](#appendix-a-the-34-enforcers).
- **`enforcement_self_protect` ⛨**: the model cannot disable the enforcement layer. The manager can tune levels and stages; the workers cannot.
- **The quality-metrics ratchet**: complexity, coverage, CRAP, surviving mutants, duplication, and `any`-type budgets enforced deterministically against a frozen baseline, so existing debt is grandfathered but the floor can only rise. Reviewers adjudicate the numbers; they cannot outvote them.
- **`design_token_gate` ⛨** and `uap design check`: UI edits must stay on the project's DESIGN.md token system.

**Deep dive:** [Policies](../guides/POLICIES.md), [Policy Selection](../guides/POLICY_SELECTION.md).

## 5. Code review and separation of duties

**Principle:** nothing merges without review, and the author never reviews their own work. Fresh eyes find what the writer normalized.

**The break:** the agent grades its own homework. A generator that is also its own evaluator will always pass itself. And when several agents fan out, review becomes one agent rubber-stamping another's output.

**What UAP delivers:**

- **`expert_review_required` ⛨**: a parallel expert review must precede ship. The expert orchestrator runs reviewer droids concurrently over the diff.
- **The review line** (`uap review`): a deterministic pre-pass scanner feeds line-anchored findings to a parallel reviewer council, which produces a verdict artifact the ship gates consume.
- **Generator ≠ evaluator**: the acceptance judge that signs off is deliberately a different model from the builder. Measured honestly: a same-model judge added nothing, so the budget is only spent when a genuinely stronger judge is wired.
- **`architecture_review` ⛨**: merges and PR-ready operations need an architecture review when the diff warrants it, gated by an ADR-driven rule (`adr_guard` ⛨).

**Deep dive:** [PR Review](../guides/PR_REVIEW.md), [Composition with OPA & review tools](../guides/COMPOSITION.md).

## 6. Definition of done and verification

**Principle:** acceptance criteria, CI green, demo or it didn't happen. "Done" is a verified state, not a claim.

**The break:** the agent declares "done" on code that never compiled, never ran, or quietly stubbed out the hard part. Output existence replaces output correctness.

**What UAP delivers:**

- **`uap deliver`**: the convergence loop that iterates a model against the project's real gates until the work is delivered. `delivery_enforcement` ⛨ routes substantive coding through it instead of raw edits.
- **The verifier ladder**: build, typecheck, tests, lint, plus the polyglot execution gate — Python packages get a venv-aware import smoke test, native binaries are actually executed, and an honest skip is never fabricated as a pass.
- **`uap verify`**: runtime verification (headless browser, vm-dom, child process) proving the change runs, not just parses.
- **Completion gates** (CLAUDE.md policy, mechanically enforced): new tests covering the change, tests green, build zero-error, lint clean, version bumped by commit type, self-review. `ship_loop_gate` ⛨ requires a task to show evidence it was merged, deployed, monitored, and verified before it may close.
- **`test_gate` ⛨**: changed services need accompanying test deltas. Output-existence and anti-stub checks (P12, the anti-vacuous spec) block scaffolding theatre.

**Deep dive:** [`uap deliver`](../guides/DELIVER.md), [P0 anti-vacuous spec](../specs/p0-anti-vacuous.md).

## 7. Quality management

**Principle:** measurable quality budgets — complexity ceilings, coverage floors, mutation testing — with a ratchet so standards tighten over time.

**The break:** an agent optimizes for "looks finished". Without numeric gates, quality is whatever the model felt like that run, and it silently regresses last week's standard.

**What UAP delivers:**

- **`uap quality`**: ten deterministic budgets (cyclomatic and cognitive complexity, Halstead difficulty, LOC, coverage, CRAP, surviving mutants, dead code, duplicated blocks, explicit `any`). `quality_metrics_gate` ⛨ blocks edits that introduce NEW or WORSENED debt against the ratchet baseline.
- **The numeric tier gate**: rendered artifacts are scored on seven axes against digitized anchors; tier-less classes resolve a built-in frontier prior measured on the artifact itself. Under max fidelity a prior miss blocks.
- **`visual_verification` ⛨**: under MAX fidelity, a commit that changes UI files requires visual verification; scene contracts and capture binding make the evidence tamper-evident.
- **Serving-layer recipes** behind the proxy escalate to a stronger, distinct judge exactly when the stakes warrant it.

**Deep dive:** [Quality-tier uplift plan](../plans/quality-tier-uplift-2026-11-16.md), [Scene contracts](../guides/SCENE_CONTRACTS.md).

## 8. Version control and shipping hygiene

**Principle:** branch-per-feature, small PRs, semantic versioning, no force-pushes over shared history, and evidence that what ships is what was tested.

**The break:** agents edit `main` directly, ship stale or forged evidence, skip version bumps, and — the observed worst case — replace shared history with a stale lineage.

**What UAP delivers:**

- **`worktree_required` ⛨**: Edit/Write must target a `.worktrees/` path. `workdir_scope` ⛨ keeps file mutations inside the project. `branch_freshness` ⛨ blocks edits on branches that drift too far from the integration branch.
- **The merge queue and deploy batching**: concurrent agent PRs land serialized; git/deploy actions are batched and de-conflicted.
- **Semver policy**: version bumps go through `npm run version:patch|minor|major` keyed to commit type, on the feature branch, never by hand.
- **`evidence_bound_ship` ⛨**: ship actions block unless `.uap/evidence/<head-sha>.json` proves the gates passed for EXACTLY the commit being shipped. Evidence for a different SHA proves nothing and is refused.
- **`local_build_before_push` ⛨**: branches with native-source changes compile locally before push or PR.

**Deep dive:** [Worktree Workflow](../guides/WORKTREE_WORKFLOW.md), [Parallel Agents](../guides/PARALLEL_AGENTS.md), [Deploy Batching](../guides/DEPLOY_BATCHING.md), [Evidence-bound ship](evidence-bound-ship.md).

## 9. Security, risk, and blast radius

**Principle:** least privilege, contained blast radius, guardrails on destructive operations, and credentials that agents can use but not own.

**The break:** an agent with shell access will eventually `rm` the wrong tree, reset someone's password, print a bearer token, or IaC-destroy a live environment — not maliciously, just confidently.

**What UAP delivers:**

- **Kernel sandbox** (`uap sandbox`): bubblewrap write isolation with an explicit grants ledger — extra writable paths are per-session grants with a reason, TTL, and revocation — plus a network egress boundary. This is the boundary that survives `--dangerously-skip-permissions`.
- **`iac_plan_destruction_check` ⛨** blocks destructive IaC plan operations; **`iac_parity` ⛨** requires live-state changes to have a matching infrastructure-as-code diff; **`cluster_routing` ⛨** keeps cluster tooling context matched to the component domain.
- **`bearer_lockdown` ⛨**: cookie-only frontend auth, bearer tokens blocked at the gate. **`plane_admin_protect` ⛨**: credential mutations on admin stacks require an explicit operator waiver (this one was written after agents reset the owner's password twice).
- **`commitment_reserve` ⛨**: blocks all-in, no-way-back moves that exhaust the reserve. **AutoMode risk scoring** classifies tool-call risk pre-execution, advisory above the deterministic enforcer floor.
- **Audit trail**: every policy check is recorded (`uap policy audit`).

**Deep dive:** [Sandbox](../guides/SANDBOX.md), [AutoMode risk](automode-risk.md).

## 10. Incident and exception management

**Principle:** on-call, escalation paths, blameless post-incident review, and a rule that corrective action comes first and the writeup comes before the next ship.

**The break:** agents either stall on every question, or silently decide for you. And after an agent causes a real incident, nothing forces the retrospective; the same mistake ships again next sprint.

**What UAP delivers:**

- **The attention queue**: decisions that are genuinely the operator's are recorded with context and a SAFE DEFAULT into `.uap/attention/`, and work continues. `uap attention` lists them, `decide` answers them, and the AFK auto-decider adopts recorded safe defaults. The ask-instead-of-stop rail.
- **`post_incident_review` ⛨**: while an incident is open past its grace window (default 120 minutes, corrective pushes allowed), ship actions block until `.uap/incidents/<id>-review.md` carries a filled root cause, preventive policy, and validation against THIS incident. Scaffold placeholders do not count. Incidents declare via `uap incident declare` or automatically when a peer raises a board flag.
- **The escalation ladder** in `uap deliver`: stagnation escalates through stronger models and judges instead of thrashing. **`uap supervise`**: a watchdog with nine assessment dimensions and a cooperative STOP, so a drifting mission is watched, not abandoned.
- **The test-protection integrity guard**: stops the model from gutting the tests to "pass" — an incident class caught before it becomes one.

**Deep dive:** [ADR-0010 attention queue](../architecture/adr/0010-attention-queue-and-afk-auto-decider.md), the Post Incident Review policy (`uap incident list`).

## 11. Team coordination and communication

**Principle:** standups, work announcements, hand-offs, and a shared board, so people compound each other's progress instead of colliding.

**The break:** fan out five agents and they duplicate work, stomp on the same files, exhaust the inference server's slots, or deadlock waiting on each other. Nobody knows what anybody else is doing.

**What UAP delivers:**

- **The coordination board** (`uap coord`): who is doing what, plus findings, dead-ends, flags, and staged hand-offs — the shared memory of the floor. **`coord_overlap` ⛨** checks in-flight path reservations and blocks same-file collisions live.
- **Agent registry and heartbeats**: live status of every worker; `uap agent status` and the dashboard make the standup continuous instead of daily.
- **Model-slot concurrency**: a budget plus lease so fan-out respects the inference backend's real slot capacity.
- **Challenge mode** (`uap challenge`): significance-gated multi-agent leaderboards for open problems.

**Deep dive:** [Coordination](../guides/COORDINATION.md), [Parallel Agents](../guides/PARALLEL_AGENTS.md).

## 12. Metrics, observability, and honesty

**Principle:** you manage what you measure. Delivery metrics, dashboards, per-worker analytics — and metrics that don't lie to flatter the team.

**The break:** agent sessions vanish when they end. No per-worker latency, cost, or outcome history. And self-reported numbers inflate; every uncontrolled benchmark gain turned out to be a confound.

**What UAP delivers:**

- **The dashboard** (`uap dashboard`, port 3847): live tasks, agents, memory, models, system state, with a real-time event stream.
- **Per-attempt telemetry**: ETA instrumentation records wall-clock per attempt keyed by model, task type, and complexity; the EWMA estimator turns that into measured ETAs with honesty rules — fewer than 3 successes is explicitly NOT an estimate.
- **HALO spans** (OTLP/OpenInference JSONL, opt-in, zero-overhead off) and session telemetry with per-turn quality estimates.
- **`uap diff`**: one honest render of what changed around here — uncommitted rows, untracked paths, unpushed commits — designed so nothing hides.
- **Paired benchmarking** (`uap bench paired`): controlled A/B, same model, same tasks, same seeds, only UAP toggled, with confidence intervals and McNemar counts. The headline finding is published with its CI even where it is unflattering: ~0pp accuracy lift over an already-agentic baseline, +20pp [CI +8, +32] over a non-agentic one.

**Deep dive:** [Paired Findings](../benchmarks/PAIRED_FINDINGS.md), [Operator legibility surfaces (ADR-0012)](../architecture/adr/0012-operator-legibility-surfaces.md).

## 13. Capacity, cost, and inference health

**Principle:** budgeting and capacity planning. Keep services inside their resource envelopes and know what a unit of work costs.

**The break:** fan-out silently OOMs the inference server, tokens burn without accounting, throughput decays with uptime, and nobody notices until the floor stops.

**What UAP delivers:**

- **Capacity policy** (`uap doctor`): silent OOMs, crash loops, and headroom loss detected as policy violations.
- **Inference health** (`uap inference health`): the model is still doing useful work — throughput decay, starved checkpoints, KV-quality floors are measured, not assumed.
- **Token economics**: the MCP Router's tool hiding and output compression cut big tool payloads by up to ~98%; routing sends trivial work to cheap models; per-task cost lands in the analytics store.
- **Deploy batching** keeps the shipping side inside its window and de-conflicted.

**Deep dive:** [Capacity Policy](../guides/CAPACITY_POLICY.md), [Inference Health](../guides/INFERENCE_HEALTH.md), [MCP Router](../guides/MCP_ROUTER.md).

## 14. Performance management and coaching

**Principle:** feedback loops, retrospectives, and continuous improvement. The team should be better this month than last month, measurably.

**The break:** agents make the same mistake every session. Failure data exists but is never mined, never turned into a changed default.

**What UAP delivers:**

- **Memory promotion**: the daily log's lessons graduate to long-term memory through a gate score — the retro that runs itself. Pattern routing adapts from tracked success outcomes.
- **The self-harness** (`uap self-harness`): an autonomous mine → propose → validate → decide loop over a bounded, reversible Mod DSL; production mining enqueues proposals and gated validation runs a real paired bench per mod before anything commits. Cross-model transfer means one model's fix teaches the others.
- **`uap tune`**: raises a small model toward a large one by tuning UAP's flag surface against a multi-dimensional quality score — LLM-guided with a Gaussian-process fallback, atomic and rollback-safe; real-time adaptation adjusts per session from live signals.
- **The HALO harness optimizer** analyzes execution traces for systemic failure modes and routes fixes to the right expert.
- **`session_memory_write` ⛨**: a code-changing session must write its lesson to memory. Learning is not optional.

**Deep dive:** [Self-Harness](../design/SELF_HARNESS.md), [LLM Self-Tuning](../guides/SELF_TUNING.md).

## 15. Scaling the team and improving the process

**Principle:** grow capacity without quality loss, and improve the production system itself, not just its output.

**The break:** adding agents multiplies collisions faster than throughput. And the process lives in prose documents nobody revisits.

**What UAP delivers:**

- **Worktree isolation per agent**, live file coordination, the merge queue, and drift blocking: ten workers, one codebase, no collisions.
- **Droid generation** (`uap droids`) and the expert router: capacity added as specialists with recorded capabilities, not as more generalists.
- **Workflows and the orchestrator**: multi-role relays (plan → parallel ideate → solve → review → repair → verify) run to completion hands-free with resumable state.
- **The feedback layer above**: everything section 14 produces feeds back into routing, defaults, and gates — the process itself is under version control and validation.

**Deep dive:** [Parallel Agents](../guides/PARALLEL_AGENTS.md), [Orchestrator & Hands-Free](../guides/ORCHESTRATOR.md).

---

## Appendix A: the 34 enforcers

Every enforcer shipped in `src/policies/enforcers/`, the operation it gates, the SWE process it embodies, and its management analog. The gate model: a `PreToolUse` hook runs matching enforcers; an enforcer that exits 2 blocks the call. Only `REQUIRED` policies block. All checks write to the audit trail.

| # | Enforcer | Gates | SWE process | Management analog |
|---|----------|-------|-------------|-------------------|
| 1 | `worktree_required` | Edit/Write must target a `.worktrees/` path | Branch-per-feature | No one works directly on the shared line |
| 2 | `workdir_scope` | File mutations stay in the project working directory | Repo hygiene | Stay in your lane |
| 3 | `task_required` | A UAP task must be `in_progress` before mutating work | Ticketed work | No ticket, no work |
| 4 | `coord_overlap` | In-flight agent path reservations | Parallel-work deconfliction | Two people, one file: talk first |
| 5 | `branch_freshness` | Edits blocked on drifted branches (warn 50, block 200 commits) | Continuous integration | Rebase before you build on stale ground |
| 6 | `delivery_enforcement` | Substantive coding routes through `uap deliver` | Standard build process | Use the line, not the side door |
| 7 | `commitment_reserve` | Blocks all-in, no-way-back moves | Reversibility, staging | Never bet the whole reserve |
| 8 | `adr_guard` | ADR-driven tool-call gate | Decision records | Decisions bind until formally revised |
| 9 | `memory_before_plan` | Plans require a recent memory query | Research before design | Know the history before you propose |
| 10 | `codebase_read_before_plan` | Plans require prior reads of target paths | Grounded design | Read the code before redesigning it |
| 11 | `validate_plan_on_change` | Plan validated before build (fires pre-build) | Plan sign-off | Approved plan before spend |
| 12 | `test_gate` | Changed services need test deltas | Unit/integration testing | No tests, no merge |
| 13 | `schema_diff_gate` | Schema/pool changes pass `uap schema-diff` | Contract/compat review | Breaking changes are named, reviewed changes |
| 14 | `expert_review_required` | Parallel expert review precedes ship | Code review | Four eyes before ship |
| 15 | `architecture_review` (uuid-prefixed) | Merge/PR-ready needs architecture review when the diff warrants it | Architecture review board | Big diffs get senior eyes |
| 16 | `quality_metrics_gate` | No NEW/WORSENED complexity, coverage, duplication, `any` debt vs ratchet baseline | Quality budgets | Standards only tighten |
| 17 | `design_token_gate` | UI edits stay on DESIGN.md tokens | Design system compliance | Brand and tokens are not negotiable |
| 18 | `visual_verification` | UI commits need visual verification under MAX fidelity | Acceptance testing (UI) | Show me the screen |
| 19 | `local_build_before_push` | Native-source changes compile locally before push/PR | Pre-push build | It compiles on your machine first |
| 20 | `ship_loop_gate` | Task closes only with merge/deploy/monitor/verify evidence | Definition of done | Done means shipped and watched |
| 21 | `evidence_bound_ship` | Ship blocks without `.uap/evidence/<head-sha>.json` for the exact SHA | Traceable releases | What ships is what was tested |
| 22 | `post_incident_review` | Ship blocks while an open incident lacks a complete review (grace 120m; corrective pushes allowed) | Post-incident review | Fix first, then write the RCA before shipping again |
| 23 | `artifact_hygiene` | Binary artifacts blocked outside curated directories | Repo hygiene | No binaries in the repo |
| 24 | `doc_live_over_report` | Blocks new `*_REPORT/_COMPLETE/_SUMMARY/_PLAN` markdown | Living documentation | Docs describe current state, not yesterday's run |
| 25 | `session_memory_write` | Code-changing sessions must write a lesson to memory | Retrospectives | Every shift writes the log |
| 26 | `mcp_router_first` | MCP tools load on demand | Context budgeting | Don't dump the whole toolbox on the bench |
| 27 | `parallel_reads` | Nudges on serial read fan-out | Efficiency | Read concurrently, don't idle |
| 28 | `iac_parity` | Live-state changes need a matching IaC diff | Infrastructure-as-code | Clicking on prod is not a change process |
| 29 | `iac_plan_destruction_check` | Destructive IaC plans blocked | Change review (destructive) | Destroy requires a second signature |
| 30 | `cluster_routing` | Cluster tooling context matches component domain | Environment separation | Prod tools don't touch staging, and vice versa |
| 31 | `enforcement_self_protect` | Model cannot disable the enforcement layer | Governance | The workers cannot fire the auditor |
| 32 | `enforcement_infra_protect` | Model cannot kill or displace the inference stack | Service protection | Don't unplug the factory's power |
| 33 | `bearer_lockdown` | Bearer-token auth blocked in frontend (ADR-0007 cookie-only) | Auth security | Credentials stay server-side |
| 34 | `plane_admin_protect` | Admin credential mutations require an operator waiver | Privileged-access management | Root access is a human decision |

## Appendix B: feature groups by management responsibility

The [full feature catalog](FEATURES.md) grouped the way a manager would staff it.

| Responsibility | Feature groups (subsystem) |
|---|---|
| Onboarding & knowledge | Memory (`src/memory/`): embeddings, hierarchical tiers, write gate, daily log, correction propagation, knowledge graph, ambiguity detection, backends, prepopulate; self-card |
| Delegation & staffing | Models (`src/models/`): router, planner, executor, execution profiles; Tasks (`src/tasks/`); droids/skills/expert-route; MCP Router (`src/mcp-router/`) |
| Planning discipline | Plan validator, plan readability gate, TaskPlanner, workflows loader (fail-closed DAG checks) |
| Standards & review | Policies (`src/policies/`): policy gate, tool registry, enforced tool router, enforcers; expert orchestrator; review pre-pass; pattern router |
| Definition of done | Delivery (`src/delivery/`): convergence loop, verifier ladder, judge/critic, `uap verify`, interaction gate, ETA instrumentation |
| Quality | Quality gate (`uap quality`), design gate (`uap design`), visual tier gate, scene contracts, browser automation |
| Shipping hygiene | Worktrees (`uap worktree`), merge, deploy batcher, schema-diff, semver policy, evidence-bound ship |
| Security & risk | Sandbox grants + egress boundary, automode risk, integrity guard |
| Incidents & exceptions | Attention queue, AFK auto-decider, escalation ladder, semantic supervisor, incident CLI |
| Coordination | Coordination (`src/coordination/`): registry, heartbeats, messages, board, deploy batcher, capability router, challenge |
| Metrics & honesty | Dashboard (`src/dashboard/`), HALO exporter, session telemetry, ETA surfaces, `uap diff`, bench report reader |
| Capacity & cost | Model-slot concurrency, capacity policy (`uap doctor`), inference health, MCP Router compression, analytics |
| Performance & coaching | Self-harness (`src/self-harness/`), self-tuning (`src/self-tuning/`), realtime adaptor, memory promotion, adaptive patterns, HALO optimizer |
| Scaling | Workflow runner + orchestrator, droid generation, completion-triggered dispatch, best-of-N explorer |

## Sources

Counts and mechanisms verified against the v2.104.0 tree: 65 CLI commands and 92 features (`.uap/self-card.md`, `docs/reference/FEATURES.md`), 34 enforcers (`src/policies/enforcers/`), benchmark claims (`docs/benchmarks/PAIRED_FINDINGS.md`). This map is docs-only; where a mechanism is advisory versus blocking, the level lives in the policy store (`uap policy list`), not in this document.
