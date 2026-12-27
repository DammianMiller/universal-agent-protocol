# UAP: the engineering management discipline layer

> Applies to UAP v2.105.2 · The exhaustive responsibility-by-responsibility map lives at [docs/reference/ENGINEERING_MANAGEMENT_MAP.md](reference/ENGINEERING_MANAGEMENT_MAP.md)

When a software engineer directs coding agents, their job changes. They stop writing every line and start running a team: they onboard the workers, delegate to them, set the standards, review the output, unblock them, measure them, and improve the system that produces the work. That job has a name — engineering management — and it comes with a set of disciplines that software teams spent fifty years working out.

UAP is those disciplines, compiled. Each classic practice — planning sign-off, code review, definition of done, version-control hygiene, incident review, retro-driven improvement — stops being prose a manager enforces by walking the floor and becomes an executable gate the agent cannot route around. Install it under your harness and the management layer runs the same whether you are at the keyboard or asleep.

## Why process, not model quality

A capable agent with no process produces capable-looking work: code that compiles but never ran, edits on `main`, decisions forgotten by the next session, "done" graded by the thing that wrote it. Swapping in a smarter model does not fix this, because the failure is organizational, not intellectual. The paired benchmark makes the boundary honest: against an agent that already checks its own work, UAP's gates add roughly nothing to accuracy (the value is efficiency and coordination); against one that does not, they add +20pp [95% CI +8, +32]. The less your workers discipline themselves, the more the discipline layer is worth. Full numbers: [Paired Findings](benchmarks/PAIRED_FINDINGS.md).

## What the manager delegates, and what UAP runs

| Management responsibility | The principle it embodies | What UAP runs |
|---|---|---|
| Onboarding & knowledge | Documentation, decision records, context sharing | 4-tier memory with write gates and semantic recall; memory-before-plan enforced; generated CLAUDE.md; version-pinned self-card |
| Delegation & staffing | Task decomposition, right worker for the job | Task system with dependencies; multi-model routing; expert routing across 38 droids; completion-triggered dispatch |
| Planning discipline | Requirements → design → approved plan | Plan validation gate (fires pre-build); memory and codebase-read enforced before planning |
| Standards | Coding standards as process, not suggestion | 34 executable enforcers that exit 2 to block; audit trail; the workers cannot disable the enforcement layer |
| Code review | Review before merge; author ≠ reviewer | Expert review required; parallel reviewer council; acceptance judge distinct from the builder |
| Definition of done | Acceptance criteria, CI green, demo or it didn't happen | `uap deliver` convergence loop; verifier ladder; runtime execution proof; ship blocked without merge/deploy/monitor/verify evidence |
| Quality management | Complexity budgets, coverage, ratchets | `uap quality`: ten deterministic budgets against a frozen baseline, so the floor only rises |
| VCS & shipping hygiene | Branch-per-feature, semver, traceable releases | Enforced worktrees; merge queue; evidence bound to the exact shipped SHA |
| Security & blast radius | Least privilege, guarded destructive ops | Kernel sandbox with granted, expiring write holes; IaC destruction checks; credential-mutation waivers; pentest-derived edit-time gates for injection, secrets, supply chain, and RBAC |
| Incident handling | Escalation, post-incident review | Attention queue (asks with a safe default, never stalls); ship blocked until the incident RCA is complete |
| Coordination | Standups, hand-offs, a shared board | Coordination board with findings and hand-offs; live overlap blocking; agent heartbeats |
| Metrics & honesty | You manage what you measure | Live dashboard; per-attempt ETA telemetry with honesty rules; controlled paired benchmarks with CIs |
| Capacity & cost | Budgeting, throughput planning | Model-slot leases; capacity policy; inference-health checks; ~98% tool-output compression |
| Performance management | Retros and continuous improvement | Memory promotion; self-harness mine→propose→validate loop; `uap tune`; enforced session lessons |
| Scaling the team | Grow capacity without quality loss | Per-agent worktree isolation; workflow DAGs; hands-free orchestrator with resumable state |

The complete version — every one of the 34 enforcers and every feature group mapped to its principle — is the [Engineering Management Map](reference/ENGINEERING_MANAGEMENT_MAP.md).

## Three claims underneath the design

1. **Every process becomes a check.** A rule the agent can ignore is not a rule. UAP compiles the handbook into enforcers that inspect the actual tool call and block it, with every check written to an audit trail the workers cannot erase.
2. **Management finally gets measurement.** Human managers never had per-worker latency, cost, and outcome telemetry, and agent self-reports inflate. UAP measures: ETAs from recorded attempts with honesty rules (fewer than 3 successes is not an estimate), and paired benchmarks that publish unflattering deltas with confidence intervals.
3. **The leverage moves up a level.** A manager's output is the system that produces the work. UAP's feedback layer — memory promotion, pattern learning, the self-harness's validated mods, `uap tune` — improves the production system itself, on evidence, while the fleet keeps shipping.

## Where to go next

- [The Delivery Pipeline](guides/DELIVERY_PIPELINE.md) — the station-by-station tour of the same machinery, framed as the factory floor.
- [The Engineering Management Map](reference/ENGINEERING_MANAGEMENT_MAP.md) — every enforcer and feature group, responsibility by responsibility.
- [Policies](guides/POLICIES.md) and [Policy Selection](guides/POLICY_SELECTION.md) — the gate model and which policies to enable for your workflow.
- [Quickstart](getting-started/QUICKSTART.md) — install, setup, first `uap deliver`.
- [Paired Findings](benchmarks/PAIRED_FINDINGS.md) — what the gates are worth, with confidence intervals.
