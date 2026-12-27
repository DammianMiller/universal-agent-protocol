# Build & Quality Phase Policies, In Detail

> Applies to UAP v2.105.2

The manager's two highest-stakes stations are **Build** (work goes in, code comes out) and **Quality / Definition of Done** (code is judged, then shipped). This document is the policy-by-policy detail for those two phases: each gate's **purpose** (the failure it exists for), its **mechanism** (what it actually inspects and when), and its **outcome** (what changes on the floor once it runs). The gate model itself, the CLI, and how to add or change policies live in [Policies](../guides/POLICIES.md); the management framing lives in the [Engineering Management Map](ENGINEERING_MANAGEMENT_MAP.md).

Every gate below is a Python enforcer attached to a policy: it inspects the operation before (or after) it runs and exits 2 to block. Only `REQUIRED` policies block; every check lands in the audit trail (`uap policy audit`).

## How the phases divide

| Phase | Question it answers | Gates |
|---|---|---|
| **Build** | Is this work being produced the right way, right now, edit by edit? | `task_required`, `worktree_required`, `workdir_scope`, `branch_freshness`, `coord_overlap`, `memory_before_plan`, `codebase_read_before_plan`, `validate_plan_on_change`, `adr_guard`, `delivery_enforcement`, `quality_metrics_gate`, `design_token_gate`, `mcp_router_first`, `parallel_reads` |
| **Quality / DoD** | Is this finished, reviewed, evidenced, and safe to ship? | `test_gate`, `schema_diff_gate`, `expert_review_required`, `architecture_review`, `local_build_before_push`, `visual_verification`, `evidence_bound_ship`, `mandatory_testing_deployment`, `merge_deploy_monitor_verify`, `ship_loop_gate`, `post_incident_review`, `session_memory_write`, `doc_live_over_report`, `artifact_hygiene` |

The line is not airtight by design: a few quality gates (like `quality_metrics_gate`) fire at edit time because the cheapest moment to refuse bad work is the moment it is written.

---

## Build phase, policy by policy

### `task_required` — no ticket, no work

**Purpose.** "Create a task before work" existed for months as session-start prose. Observed in practice: a full multi-PR session completed with zero task creates because nothing enforced it. Untracked work is invisible work: no board, no status, no hand-off surface.

**Mechanism.** Fires on `Edit`/`Write`/`MultiEdit` and on ship Bash (`git commit`, `git push`, `gh pr create`). Blocks when no row in `.uap/tasks/tasks.db` has `status='in_progress'`. Exempts harness dot-dirs, `docs/`, `scripts/`, `src/policies/`. Fails open when task tracking is not initialised, so non-UAP repos are unaffected.

**Outcome.** Every mutation traces to a ticket: the board, the standup view (`uap agent status`), and the completion ledger all have something to hang on. Work you can't name on the board is work that doesn't happen.

### `worktree_required` — nobody works on the shared line

**Purpose.** Agents editing the primary checkout collide with the operator's in-flight edits and with each other. CLAUDE.md mandated worktrees; the hook warned but did not block, and warnings lose to momentum.

**Mechanism.** `Edit`/`Write`/`MultiEdit` on tracked files must target `.worktrees/NNN-<slug>/`. Harness config and new files under `docs/`, `scripts/`, `src/policies/` are exempt; an explicit operator "work directly" overrides.

**Outcome.** One bench per job. The operator's dirty tree is never in an agent's blast radius, and parallel agents cannot stomp each other's working files. This is the precondition for everything in the coordination layer.

### `workdir_scope` — stay in your lane

**Purpose.** Agents running with permission prompts skipped emit absolute paths that escape the project: a sibling tree under `~/dev`, a garbled directory name, a silent write into someone else's workspace. Stepping outside the working tree should require the operator's explicit permission, never happen as a side effect.

**Mechanism.** Every file-mutating call (`Write`/`Edit`/`MultiEdit`/`NotebookEdit`) and every Bash create/move destination (`mkdir`, `touch`, `cp`, `mv`, `install`, `tee`, output redirection) is resolved and checked against scope: the working tree and main checkout (worktrees included), `/dev/*` device sinks, and a scratch allow-list (`/tmp`, `$TMPDIR`, UAP and harness cache dirs, plus `UAP_WORKDIR_ALLOW` prefixes). Anything else is blocked at pre-exec.

**Outcome.** The blast radius of a confused agent is one project directory. Combined with the kernel sandbox's grants, escaping the workspace becomes an explicit, granted act instead of a typo.

### `branch_freshness` — don't build on stale ground

**Purpose.** The worst incident class this repo has seen: an agent branched from a months-old base, "merged" it back, and silently dropped 383 files of landed work. A drifted branch is a time bomb whose explosion looks like a successful merge.

**Mechanism.** Worktree edits warn past 50 commits of drift from the integration branch and block past 200. `uap worktree sync` is the sanctioned fix.

**Outcome.** Staleness is caught while it is a warning, not after it is a regression. The merge queue lands work serialized onto a base everyone keeps fresh.

### `coord_overlap` — two workers, one file: talk first

**Purpose.** Fan out five agents and they grab the same files. The collision is silent: last writer wins, first agent's work evaporates.

**Mechanism.** Every agent reserves the paths it is working in flight. A write that intersects another agent's live reservation is blocked at pre-exec.

**Outcome.** Parallelism without collisions, discovered at the moment of intent rather than at merge time. Combined with the board (`uap coord`), the floor has a live picture of who owns what.

### `memory_before_plan` — know the history before you propose

**Purpose.** Every agent session starts amnesiac and re-proposes what you rejected last quarter. Plans that ignore institutional knowledge re-litigate settled decisions.

**Mechanism.** A plan spanning 3+ steps or 3+ files requires a `uap memory query` within the last 5 minutes, checked against the memory DB's action log.

**Outcome.** Research-before-design is mechanical, not aspirational. The manager stops being the only carrier of project history.

### `codebase_read_before_plan` — read the code before redesigning it

**Purpose.** Plans written from imagination conflict with the conventions actually in the tree. They drift, and the build inherits the drift.

**Mechanism.** Before plan emission, the enforcer scans the session's tool log for a `Read` of the target service, or a `Grep`/`Glob` over the target paths, or a completed Explore subagent for the domain. No evidence, no plan.

**Outcome.** Plans are grounded in the code as it exists. Review time drops because plans stop describing a codebase that isn't there.

### `validate_plan_on_change` — approved plan before spend

**Purpose.** Agents write plans and then implement a different thing, or build at full speed on a plan nobody (not even the model) has re-read. The original gate fired on the plan *write* with a 300-second window: it asked for validation before the plan existed, stamped "skipped", and gated nothing at build time.

**Mechanism.** Writing a plan artifact records it as pending validation. The gate then fires on the **build/execute/deploy command**: blocked until `uap plan validate <file>` records a review keyed to the plan's **content hash**. Editing the plan re-arms the gate. Reads, tests, and linters are never gated, so you can always inspect what you're reviewing. Declared spec paths (`.uap.json` `spec.paths`) extend what counts as a plan.

**Outcome.** The thing that gets built is the thing that got reviewed. Plan sign-off stops being theater: validation is bound to content, not to a clock.

### `adr_guard` — decisions bind until formally revised

**Purpose.** Architectural and security invariants written in an ADR decay exactly where the regression is written: the next edit. Prose decisions have no teeth at the keyboard.

**Mechanism.** An ADR may embed a machine-readable `uap-rules` block: `forbid`/`require` regexes scoped by path prefix, exclusion, and extension. Every Write/Edit is evaluated against the matching rules and blocked with the ADR's own message on violation. Fail-closed: without PyYAML the guard blocks rather than approving everything (a pentest finding: the old behavior inverted the guard's purpose).

**Outcome.** One source of truth: accept the ADR, and the gate ships with it. Invariants survive staff turnover and model swaps because they live in the decision record, enforced at the write.

### `delivery_enforcement` — use the line, not the side door

**Purpose.** The convergence loop (`uap deliver`: iterate a model against the project's real gates until green) existed and was auto-routable, but nothing required coding to go through it. Ad-hoc hand edits bypassed every downstream verification the loop provides.

**Mechanism.** Fires on source-code `Edit`/`Write` and on Bash that writes source through the shell (redirect, heredoc, `tee`, `sed -i`). Default mode BLOCK: the edit is refused unless it runs inside a deliver context (`UAP_DELIVER_ACTIVE`), an operator bypass is set, or the target is exempt (docs, config, tests, policy paths). On block, the intent is **recorded as a replayable intent** and the run routes to `uap deliver`. The gate's own state (`.uap/pending-deliver.jsonl`, the deliver lock and heartbeat) is protected from destruction even in advisory mode: observed live, agents `rm`'d the replay queue seven times in one session. Deterministic replay of that queue is **opt-in** (`UAP_DELIVER_PENDING_REPLAY=on`) after the 2026-12 pentest: a blocked edit self-applying through replay, judged only by build gates, was a policy bypass, and the shared queue let one session's spawn apply peer worktrees' stale intents.

**Outcome.** Substantive coding converges against real gates instead of the model's opinion of done. Blocked work is recorded, not lost. And the bypass surface is closed: the gate's state is as protected as the tests.

### `quality_metrics_gate` — standards only tighten

**Purpose.** Asked "is cognitive complexity under 22?", an LLM reviewer estimates. A gate that computes the number at edit time does not. Without numeric enforcement, quality is whatever the model felt like this run, and it silently regresses last week's standard.

**Mechanism.** Ten deterministic budgets (cyclomatic and cognitive complexity < 22, Halstead < 80, LOC < 500, coverage, CRAP < 25, surviving mutants 0, dead code 0, duplicated blocks 0, explicit `any` 0) against `.uap/quality-metrics.json`. The ratchet: existing debt is frozen in `.uap/quality-baseline.json`; only NEW or WORSENED violations block, so adoption on a real codebase is day-one feasible. The fast-path metrics (LOC, complexity, `any`) are computed on the reconstructed post-edit content at edit time; the CLI-written baseline and the enforcer are locked to identical violation signatures by a parity test.

**Outcome.** A quality floor that can only rise. Reviewers adjudicate judgment calls (waivers, gaming like assertion-free tests) against the machine report; they cannot outvote the numbers.

### `design_token_gate` — the design system stays real

**Purpose.** Without enforcement, new UI drifts off-system: ad-hoc hex colors and off-scale spacing accumulate until DESIGN.md is fiction.

**Mechanism.** UI-file writes (`.css/.scss/.tsx/.jsx/.vue/.svelte/.html/.astro`) whose content hardcodes a color or spacing value outside the token allow-list (generated from DESIGN.md by `uap design interrogate|sync`) are blocked. On-token values, `var(--…)`, and structural hairlines (0–4px) pass. Inactive when the project has no DESIGN.md. Inline `UAP_DESIGN_GATE_OFF=1` in the same command is rejected (pentest CWE-284 hardening); the override must be in the session environment.

**Outcome.** The design system remains the source of truth by construction, not by reviewer vigilance.

### `mcp_router_first` and `parallel_reads` — the context budget is a station too

**Purpose.** A flooded context window degrades every other station: the agent forgets the plan it validated. And serial reads waste the one free speedup on the floor.

**Mechanism.** `mcp_router_first` requires MCP tools to be loaded on demand instead of preloaded; `parallel_reads` nudges when it detects serial read fan-out.

**Outcome.** Tool payloads compressed (up to ~98% on big calls) and reads concurrent: more of the window spent on the actual work.

---

## Quality / definition-of-done phase, policy by policy

### `test_gate` — no tests, no merge

**Purpose.** Session-end logs showed `Tests: false` far more often than `true`. "Tests later" never arrives.

**Mechanism.** At PR-ready time, every changed service under `services/**` or `apps/**` must have a corresponding test delta in the same PR (path-regex diff against `origin/main...HEAD`).

**Outcome.** Shipping untested code becomes an explicit override, not the default drift. The change arrives with its own proof surface.

### `schema_diff_gate` — breaking changes are named, reviewed changes

**Purpose.** A pooler capacity change escaped review and cascaded into an auth outage; the branch named `fix/...-v2` is the scar. Schema and capacity changes have blast radius beyond the repo.

**Mechanism.** Touching migrations, pooler/replication config, CNPG cluster specs, or Sentinel/Envoy HA configs requires a passing `uap schema-diff` before commit (or a successful run within the last hour, checked in memory).

**Outcome.** Contract and capacity changes get their diff read by a tool before they reach a database. The "v2 hotfix" cycle loses its fuel.

### `expert_review_required` — four eyes before ship

**Purpose.** The author grades its own homework. A generator that evaluates itself always passes.

**Mechanism.** Ship actions (`git commit`, `git push`, `gh pr create`, merge/signoff) block without a fresh review artifact `.uap/reviews/<branch-slug>.json` matching the current branch **and HEAD** (stale or mismatched artifacts are rejected). Risk-scoped so the gate spends attention where it matters: diffs touching only frontend/docs/config/tests/assets ship freely; infra, CI, schemas, migrations, container builds, and the policy engine always require review. Unresolvable base diff never assumes low-risk. Findings carry dispositions (`open|resolved|withdrawn`) that the ship gate checks.

**Outcome.** Review is a precondition, not a courtesy. The artifact is evidence: who reviewed, at which SHA, what they found, and what happened to each finding.

### `architecture_review` — big blast radius gets senior eyes

**Purpose.** Public types, schemas, top-level exports, and routing logic are expensive to reverse, and they slip through inside unrelated changes. The enforcer ran for a while with no policy document behind it, so nobody could say when review was required or how to satisfy it.

**Mechanism.** PR-ready/merge operations whose diff touches architecturally significant paths (`src/types/**`, `**/schemas/**`, `src/index.ts`, the routers, `docs/architecture/**`) require an ADR added or modified in the same diff, or an active waiver granted by `compliance-officer`.

**Outcome.** Architecturally significant decisions arrive with a decision record attached, or with a named, written exception. The ADR set stays the real history of the system.

### `local_build_before_push` — it compiles on your machine first

**Purpose.** CI compile gates take 10–50 minutes; the same build takes 2–5 cached. Pushing unverified compiled source burns CI cycles on errors a local build catches in seconds.

**Mechanism.** Push/PR operations block while the branch contains compiled-source changes without a local builder-stage compile whose pass marker records the **current HEAD SHA**. "Built something earlier" never satisfies it.

**Outcome.** CI runs on candidates, not guesses. The feedback loop the whole floor depends on stays fast and honest.

### `visual_verification` — show me the screen

**Purpose.** Two live deliveries passed every code-level gate while being behaviorally wrong: a game whose enemy waves were never started (complete logic, never called), and physics scenes whose animation was only presumed. Load tests prove "does not crash"; code evidence proves "logic exists". Only watching the rendered artifact proves it works.

**Mechanism.** Under MAX fidelity, a commit that changes UI files requires visual verification: the render gate samples the pixel grid (blank/static/error detection, animation motion between samples), screenshots land in `.uap/visual/` for a vision-capable reviewer, and behavioral claims must be confirmed against observed runtime, never code reading. Scene contracts and capture binding make the evidence tamper-evident. Fails open only when no headless browser exists, stated explicitly.

**Outcome.** "Done" for anything that renders includes having seen it run. Aesthetic and behavioral quality become reviewable artifacts.

### `evidence_bound_ship` — what ships is what was tested

**Purpose.** Evidence drifts: a green run yesterday, a push today, and the claim "the gates passed" refers to a tree that no longer exists. Forged or stale evidence is worse than none because it launders the exception.

**Mechanism.** Ship actions block unless `.uap/evidence/<head-sha>.json` proves the gates passed for **exactly** the commit being shipped. The writer refuses to record against a dirty tree (the gates provably ran against HEAD-plus-delta), so the supported flow is commit → deliver → ship. Artifacts that are missing, oversized, or bound to another SHA prove nothing and are refused; `hatches` records which gate-affecting env vars were set at record time, for audit.

**Outcome.** Traceable releases. The evidence chain from gate run to shipped SHA is machine-checked, so "we tested it" is a verifiable statement, not a memory.

### `mandatory_testing_deployment` — the completion-gate contract

**Purpose.** The project's completion gates (new tests, green suite, version bump by commit type, deployment verification) existed as CLAUDE.md prose. Prose loses: session-end logs showed `Tests: false` as the norm. This policy is the written contract those prose gates became.

**Mechanism.** At the review stage, done/close/merge-shaped operations are checked against rule blocks: new tests must accompany the change, coverage must be real, version bumps go through the semver scripts (manual `package.json` edits are their own violation class), and deployable artifacts require deployment verification.

**Outcome.** "Done" has a fixed, checkable shape. The manager stops re-explaining the completion checklist; the gate recites it by blocking.

### `merge_deploy_monitor_verify` — DONE lives in production, not CI

**Purpose.** Local "build green + tests pass" is necessary but not sufficient: a change that never rolled out, was never watched, and was never exercised in the target environment is not finished. This policy states the four-phase loop as the definition of done.

**Mechanism.** Four rule gates at review stage: Merge (no direct pushes, no merging red CI, no force-merge), Deploy (rollout via the designated pipeline, not hand-edited cluster resources), Monitor (a real observation window with dashboards and alerts reviewed), Verify (captured behavioral evidence from the deployed system). `ship_loop_gate` is its enforcement point: the task cannot close until all four evidence keys are recorded.

**Outcome.** The loop from intent to *observed working change* is a contract with an audit trail, and the gap between "merged" and "live and healthy" stops being where regressions hide.

### `ship_loop_gate` — done means shipped and watched

**Purpose.** "Merged" is not "done": deploys regress silently and features ship dark.

**Mechanism.** A task may not transition to `completed` without all four evidence keys under `metadata.shipped`: `merged` (PR/merge SHA), `deployed` (run URL), `monitored` (window + result), `verified` (behavioral assertion against the deployed change). The denial message shows the expected shape.

**Outcome.** The merge → deploy → monitor → verify loop becomes a contract with an audit trail. The definition of done reaches past CI green into production reality.

### `post_incident_review` — fix first, then the RCA before the next ship

**Purpose.** A mistake that ships without a review repeats. The stale-main incident (2026-12-27: a refspec builder preferred a stale local ref and silently dropped 383 files from `main`) was caught by a peer hours later; the fix shipped, but nothing forced the preventive-policy step.

**Mechanism.** `uap incident declare` (or a peer's board flag) opens an incident. While an incident is open past its grace window (default 120 minutes; corrective pushes are allowed first), ship actions block until `.uap/incidents/<id>-review.md` carries a filled root cause with evidence, a new or updated preventive policy, and validation that the policy would have caught THIS incident. Scaffold placeholders don't count. `UAP_PIR_OFF=1` is for emergencies, never convenience.

**Outcome.** The learning loop is the price of the next push. Incidents convert into policy, not just patches.

### `session_memory_write` — every shift writes the log

**Purpose.** Failure data exists but is never mined; agents repeat the same mistake every session while their lessons die at logout.

**Mechanism.** A session that changed code must write a lesson to memory (post-exec stage). Combined with daily-log promotion (lessons graduate to long-term memory through a gate score), the retro runs itself.

**Outcome.** The floor is measurably better this month than last: the next session's `memory_before_plan` query finds what this session learned.

### `doc_live_over_report` and `artifact_hygiene` — the repo describes now

**Purpose.** `*_REPORT.md` / `*_COMPLETE.md` / `*_SUMMARY.md` files are yesterday's run fossilized into the docs surface, where they rot and mislead. Binary artifacts outside curated directories bloat and poison the tree.

**Mechanism.** New report-shaped markdown is blocked at write time; binaries outside curated directories are blocked.

**Outcome.** Living documentation: docs describe current state. The signal-to-noise ratio of the docs surface is defended at the door.

---

## The pentest-derived security gates (2026-12-27)

The platform penetration test (1,213 findings, 7 root-cause classes) produced six more edit-time gates, staged under [docs/plans/security-policy-layer/](../plans/security-policy-layer/) and landed by its `install.sh`. They extend the **Build** phase into security-by-construction: the finding classes (injection, hardcoded secrets, mutable CI references, wildcard RBAC, spoofable identity headers) are blocked where they are written, not found in a later audit.

| Gate | CWE | Purpose and outcome |
|---|---|---|
| `gha_input_injection_gate` | 78 | Blocks workflow edits that interpolate `${{ inputs.* }}` / `${{ github.event.* }}` into `run:` shell text. Outcome: the pentest's dominant CI RCE class cannot be written; warns on the attacker-influenced-but-usually-benign `steps.*.outputs` variant. |
| `hardcoded_secret_gate` | 798/532 | Blocks new high-confidence secret literals (secret-named assignments with entropy floor, known credential prefixes), with a fingerprint **baseline ratchet** so existing debt is grandfathered and only new secrets block. Outcome: the fleet's biggest leak class stops at the edit and the commit's staged diff. |
| `sql_interpolation_gate` | 89 | Blocks workflow `psql -c` strings built from untrusted-sourced shell variables unless validated against a strict allowlist regex in the same run block. Outcome: CI-driven SQL injection dies at authoring time. |
| `ci_supply_chain_gate` | 1104/1357/829 | Blocks unpinned/branch-pinned `uses:` refs and `:latest` container images; requires tags or SHAs/digests. Outcome: a workflow cannot execute code that an attacker moves under it by pushing a branch. |
| `k8s_rbac_gate` | 269/284 | Blocks wildcard RBAC (`resources:["*"]` with `verbs:["*"]`) and `enableSuperuserAccess: true`; warns on permissive network posture. Outcome: cluster-admin-by-another-name is refused at the manifest. |
| `auth_trust_boundary_gate` | 290/287 | Warns when a mesh config emits claim-derived identity headers without stripping them in the same file. Outcome: the spoofable-header pattern the pentest exploited gets surfaced at authoring time. |

These six are the manager's **standards** station applied to security: the pentest's remediation list, compiled into gates so the class cannot recur, rather than a report that decays.

---

## Sources

Verified against the v2.105.2 tree: policy markdown in `src/policies/schemas/policies/` (levels, stages, rules), enforcers in `src/policies/enforcers/`, pentest gates staged in `docs/plans/security-policy-layer/` with findings mapping in [SECURITY_FINDINGS_POLICY_MAP.md](SECURITY_FINDINGS_POLICY_MAP.md). Whether a policy is currently enabled, and its live level, is operator state: `uap policy list`. Where this document says "blocks", the blocking power exists only while the policy is installed at `REQUIRED` level in that project.
