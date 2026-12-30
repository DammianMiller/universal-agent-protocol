# UAP vs Other Agent Harnesses and Tooling
> **🧭 Where this fits in your management job:** knowing the market your discipline layer competes in. A manager evaluates alternatives honestly. **What it delivers:** a feature-level comparison against harnesses and spec-driven tooling, with vendor numbers flagged as vendor-reported and unverifiable claims marked or omitted.

> Applies to current UAP source. Recompiled 2026-12-08 after the loss-remediation
> round (PR #1018): every loss in section 6 was re-verified against the
> shipped code, and the ones with landed mitigations now carry their current
> state — the residual fact, what shipped, and what is still unmeasured.
> Competitor profiles reflect public sources as of December 2026 for the
> spec-driven-development class and September 2026 for the harness rows
> (unchanged since); vendor-reported numbers are flagged as such, and claims
> we could not verify are marked or omitted. UAP's own claims in this
> document were verified against the code.
>
> This is the feature-level comparison. The strategy-level read (market
> structure, moats, risks) from 2026-09 is archived in git history.

UAP is frequently miscast as "another agent harness." It isn't one, it's the
**discipline layer that sits underneath the harness you're already using**, and
that positioning determines what an honest comparison looks like. Against
harnesses (Claude Code, Codex, Cursor, Aider, …) UAP is *complementary*: it
installs into them. Against per-capability tooling (memory systems,
orchestration frameworks, spec-driven-development products, review bots,
policy engines) UAP is *comparable*: it ships its own answer to the same
problem. This document does both comparisons, then says plainly where UAP
loses.

---

## The one-slide version

| | Typical agent harness | Typical point tool | **UAP** |
|---|---|---|---|
| What it is | The agent's runtime/UI | One capability (memory OR review OR orchestration) | A process layer under the harness: memory + policy + verification + coordination |
| Model lock-in | Often (Claude Code, Codex, Jules) or partial (Cursor) | Usually none | None, frontier or local llama.cpp/Qwen |
| Rules are | Conventions in a context file | Config of the point tool | **Executable hooks that block** (exit 2), 33 enforcer modules |
| "Done" means | The model says so | N/A | Your **real gates pass**, judged by a different checker than the writer |
| Memory | Context files (CLAUDE.md / AGENTS.md / rules) | The product (Mem0, Zep, Letta) | 4-tier memory with write-gates + promotion, built in |
| Multi-agent | Subagents, cloud task pools | N/A or framework | Live file-claim blocking across worktrees + deploy batching |
| Cost | Subscription / API | Free tier → per-seat SaaS | MIT, self-hosted, free |

---

## 1. UAP vs agent harnesses (complementary, not competitive)

UAP installs hooks into the harness and mediates its tool calls; it does not
replace the model, the UI, or the session runtime. It currently supports
[10 harnesses](PLATFORMS.md), Claude Code, Factory, Cursor, VSCode, OpenCode,
Codex, ForgeCode, Oh-My-Pi, Hermes, Gambit.

| Harness | Layer | Memory | Extensibility | Verification gate | Multi-agent | Models | License |
|---|---|---|---|---|---|---|---|
| **Claude Code** | CLI + IDE/web | CLAUDE.md, skills | Richest hook surface (PreToolUse etc.), MCP, subagents | Convention + hooks; `/verify` skill (2026) | Subagents, Agent SDK | Anthropic only | Proprietary |
| **OpenAI Codex** | CLI + cloud + IDE | AGENTS.md | MCP, skills, sandbox/approvals | Cloud sandbox + diffs; tests user-configured | Parallel cloud tasks | OpenAI only | CLI Apache-2.0, usage paid |
| **Cursor** | IDE + CLI | .cursor/rules, Memories | MCP, rules, BugBot | Prompt/rule-driven | Background/cloud agents | Multi + own Composer | Proprietary freemium |
| **Aider** | Terminal CLI | CONVENTIONS.md, config | Config, scripting (no MCP) | **Auto-lint/auto-test built in**, the closest to UAP's gate loop among harnesses | Single-session | Fully agnostic | Apache-2.0 |
| **OpenCode** | TUI + desktop + IDE | AGENTS.md | MCP, plugins, custom agents | In-session commands; no hard gate | Subagents, headless run | 75+ providers | Open source |
| **Cline** | IDE ext + CLI/SDK | .clinerules, Memory Bank | MCP (originated the marketplace), approvals | Human approval per step; checkpoints | Single; SDK scripting | BYOK 30+ providers | Apache-2.0 |
| **Factory Droid** | Harness platform | Sessions, instruction files, skills | Skills, MCP, plugins, Spec Mode | Spec Mode + CI droids; configurable | Missions, parallel droids, worktrees | Model-agnostic | Proprietary SaaS |
| **Gemini CLI / Jules → Antigravity** | CLI (sunset 2026) + async cloud | GEMINI.md | MCP, extensions | Jules runs tests in VM + PR approval | Task pool; Antigravity multi-agent | Gemini only | Mixed |
| **Devin (Cognition)** | Autonomous cloud agent + IDE (absorbed Windsurf, June 2026) | Playbooks, persistent VMs | API, webhooks | Runs tests in own VM before PR | Parallel sessions | Proprietary SWE + frontier | Commercial |
| **SearchEvo (arXiv 2612.15230)** | Evolved harness *recipe* (selection over loop scaffolds) | Recipe-defined | Recipe-defined (evolved) | Recipe's fitness eval | Recipe-defined | Recipe-agnostic | Paper (arXiv, 2026) |

SearchEvo is not an installable harness but a recipe for evolving one, so its
row is intentionally thin. Our measured contact point: a re-implementation of
the recipe's shape on our own ring (the se-style arm of the paradigm-bench T4
grid, evolution frozen before measurement) went 5/5 on acceptance vs raw
opencode's 5/5 — but paid +20% tool calls, +85% wall, +58% input tokens, and
won the held-out transfer suite 16/17 vs 15/17. UAP's governed arm on the same
grid went 1/5 under its delivery loop. Details:
`benchmarks/paradigm/results/RESULTS-t4.md` (campaign `sevo1`).

### What a harness gives you that UAP doesn't

The agent itself: the UI, the session loop, the tool surface, the model
subscription, and (for the commercial ones) support. If you have no harness,
UAP is not the thing to install first.

### What UAP adds underneath any of them

- **Executable policy, not conventions.** Every harness above persists guidance
  as *context files* (CLAUDE.md, AGENTS.md, .cursor/rules), prose the model
  may honor or ignore. UAP turns the same rules into hook-bound Python
  enforcers that return exit 2 and **block** the tool call: worktree isolation,
  test deltas, schema diffs, expert review, and quality budgets when enabled by `.uap/quality-metrics.json`. The harness's own
  hook surface (Claude Code's is the strongest) is the mounting point, not a
  substitute.
- **A hard definition of done.** Aider's auto-test and Jules's VM runs are
  real verification, but they answer "did the edit pass" for one edit. UAP's
  `deliver` loop iterates against your *project's* gates (build → typecheck →
  test → lint → declared custom gates → execution/polyglot gates) until they
  pass, with a separate acceptance judge, the generator never grades its own
  homework.
- **Cross-harness consistency.** The same policy file, memory, and gate set
  applies whether today's session runs in Claude Code and tomorrow's in
  OpenCode, harness choice becomes a preference, not a process change.
- **Local-model viability.** The inference proxy's guardrails (loop-breakers,
  empty-output recovery, grammar constraints, model-slot leases) make cheap
  local models (llama.cpp/Qwen) usable on the same floor as frontier models.

---

## 2. UAP vs memory & context tooling

| Tool | Layer | Memory model | Write quality control | Consumption | Benchmarks | License |
|---|---|---|---|---|---|---|
| **Mem0** | Library + SaaS (+ MCP via OpenMemory) | Semantic facts, multi-scope; optional graph | LLM ADD/UPDATE/DELETE/NOOP gate with dedup | SDK, REST, MCP | LoCoMo 92.5, LongMemEval 94.4 *(vendor-reported)* | Apache-2.0 + paid tiers |
| **Zep / Graphiti** | Service + OSS engine | Temporal bi-temporal knowledge graph | Entity resolution + edge invalidation | SDK, REST, MCP | DMR > MemGPT (2025 paper) | Graphiti Apache-2.0; Zep commercial |
| **Letta** | Agent runtime | Core/archival/recall blocks, agent self-edits | Agent's own tool-call judgment; no auto-dedup | SDK, REST, ADE, MCP | No fresh 2026 public numbers | Apache-2.0 + cloud |
| **Context7** | MCP server | None, doc injection, not memory | Server-side curation | MCP | None published | OSS + freemium |
| **LLMLingua line** | Library | None, prompt compression | N/A | pip | 20× compression (EMNLP'23) | MIT; stable, low momentum |
| **LangMem / LlamaIndex memory** | Framework modules | Semantic/episodic/procedural | Configurable extractors | SDK | None public | OSS |
| **UAP memory** | Built into the discipline layer | **4 tiers**: working (SQLite FTS5) → session → semantic (Qdrant, 768-dim) → knowledge graph | Score-gated writes + consolidation + promotion; dedup by hash + embedding similarity | CLI + hook injection into 10 harnesses | Planted-case recall-pipeline eval, CI-enforced (`eval:memory`); **not** run on LoCoMo/LongMemEval | MIT |

### Where the specialists win

Mem0, Zep, and Letta are *products about memory*: managed services, enterprise
compliance (Zep is SOC 2), published benchmark numbers (Mem0's are
vendor-reported), SDK ecosystems, and 20+ framework integrations. If you are
*building* an agent product and need a memory API, use one of them, UAP's
memory is not exposed as a general-purpose service, has no hosted tier, and
has not been run against the standard memory benchmarks.

### Where UAP differs

UAP's memory is **operational, not archival**: its tiers exist to keep a coding
agent's *workflow* honest (recent actions, open loops, promoted lessons), and
its distinguishing feature is the feedback loop, lessons graduate from
session notes to long-term memory only through a quality write-gate, and
patterns that stop paying off fade (pattern reinforcement). It is also the
only option in the table that arrives pre-wired into the agent's session
lifecycle (injected at session start, recorded per turn) across ten harnesses
with zero application code. Context7-style doc injection and LLMLingua-style
compression have their UAP analogues in the MCP Router (tool hiding + FTS5
BM25 output compression, ~98% smaller big-tool payloads), again, hook-native
rather than an API you integrate.

---

## 3. UAP vs orchestration frameworks

| Framework | Model-agnostic | Durable state | Human-in-loop | Executable gates | License | Maturity |
|---|---|---|---|---|---|---|
| **LangGraph** | Yes | Strong (checkpoints; Temporal plugin) | Strong (interrupts) | Advisory/external (LangSmith evals) | MIT | Very high, the default |
| **CrewAI** | Yes | Partial | Per-task | Output validators; enterprise governance tier | MIT + commercial | High |
| **AutoGen → MS Agent Framework** | Yes | Legacy → improved in successor | Yes | Advisory | MIT | AutoGen in maintenance; successor young |
| **OpenAI Agents SDK** | OpenAI-first | Sessions only | Patterns | Guardrails primitive (LLM-level) | MIT | High |
| **Google ADK** | Gemini-first | Pluggable sessions | Callbacks | Built-in eval framework (`adk eval`) | Apache-2.0 | High, growing |
| **UAP** | Yes (incl. local models) | SQLite task DAG + coordination DB + run state | Operator guidance channel mid-run | **Yes, exit-code-blocking enforcers + real-gate convergence loop** | MIT | Single-operator production use |

These frameworks answer "how do I *build* a multi-agent application in code";
UAP answers "how do I *govern* the coding agents I already run." The overlap
is real but narrow, if you use LangGraph to build an agent product, you could
still put UAP under the coding agents that maintain that product's repo. The
sharpest differences: none of the frameworks ship executable, deterministic
gates on what the agent may *do to a codebase* (their guardrails are LLM-level
validators), and none carry a verification loop tied to the project's real
build/test/lint. Conversely, UAP has no visual graph builder, no
checkpoint-replay durability à la LangGraph+Temporal, and no framework-level
abstractions for novel agent topologies.

UAP continuity checkpoints have a narrower purpose than transcript replay.
They persist explicit objectives, requirement states, artifact paths, pending
work, and verified steps as data. Rehydration prints escaped state for the
current session; it does not replay a transcript, open a persisted artifact,
or execute a stored command. Checkpoint appends are serialized per session,
while `record` replaces that session's checkpoint.

---

## 4. UAP vs spec-driven development & agent governance

| Tool | What it does | Enforcement mode | License |
|---|---|---|---|
| **GitHub spec-kit** | Structured specify → plan → tasks → implement workflow with a project "constitution" | Prompt-level templates and checklists | MIT |
| **AWS Kiro** | Spec workflow (EARS requirements → design → tasks) + event-driven agent hooks | **Mixed**: hooks are executable; specs/steering are prompt-level | Proprietary |
| **Tessl** | Pivoted Jan 2026 to an "Agent Enablement Platform" (skills registry); spec-driven skills remain | Prompt-level + eval scenarios | Proprietary |
| **OpenSpec** | Lightweight change-proposal workflow: proposal → delta specs under `openspec/`, archived on completion | Prompt-level; verification is whatever the host harness runs | Open source (per vendor docs, Dec 2026) |
| **BMAD Method** | Persona-driven document chain (analyst → PM → architect → dev → QA) producing specs, designs, stories | Prompt-level, end to end | Open source (per vendor docs, Dec 2026) |
| **Task Master** | PRD parsed into a dependency-ordered task DAG; MCP server integration | Prompt-level; tasks are marked done by the agent that did them | Open source (per vendor docs, Dec 2026) |
| **Agent OS** | Layered spec standards (profile → product → feature) injected into agent context | Prompt-level | Open source (per vendor docs, Dec 2026) |
| **CodeMySpec** | Spec-as-code platform with a team spec-review workflow | Mixed: platform workflow, enforcement not deterministic | Commercial (per vendor docs, Dec 2026) |
| **AGENTS.md convention** | The de facto standard agent-readme; 60k+ repos, 20+ tools read it | None, convention only | Open format |
| **UAP** | Reads the same instruction files (CLAUDE.md/AGENTS.md) *and* binds their rules to hook-enforced gates; plan validation gate; P35 decoder-first pre-execution check | **Executable** for the rules it covers (edit/commit/ship plane); prompt-level for everything else | MIT |

The axis that matters here is *suggests vs blocks*. Spec-kit, AGENTS.md, and
Tessl's skills improve what the agent *knows*; Kiro's hooks and UAP's
enforcers constrain what the agent *does*. UAP and Kiro are the only two with
an executable component; Kiro's hooks automate *tasks* (on file save, run X),
while UAP's hooks *gate the action itself* (block the write, the push, the
merge). They compose fine, a spec-kit constitution can name UAP's gates as
the enforcement mechanism.

### Where the boundary is, decided it

Every tool above gates *document generation* — the constitution, the EARS
requirements, the task list. None of them gates *implementation*: the agent
can build while ignoring the spec it just wrote. UAP's spec-side machinery
sits at the two boundaries the class leaves open:

- **Plan → build.** `validate_plan_on_change` allows creating or editing a
  plan freely, then **blocks any build/execute/deploy command** while a plan
  is pending, or while a plan that was validated has since drifted on disk.
  It keys on the sha256 of the reviewed bytes, not a clock: validating an
  empty file and then writing the real plan (the bypass that defeated the
  gate's own v1 time-window design, documented in the enforcer source) is
  structurally impossible in the current design.
- **Gates → ship.** Evidence-bound ship blocks every ship action (commit,
  push, merge, PR) unless `.uap/evidence/<head-sha>.json` proves the gates
  passed for exactly that commit: sha-bound, staleness-windowed, rejecting
  backdated artifacts, fail-closed on every ambiguity. The agent cannot write
  the artifact (interpreter-mediated writes to `.uap/evidence/` are refused);
  only the deliver CLI can. **The generator never grades its own homework, and
  that is mechanically enforced** — no other tool in this class enforces
  generator≠evaluator at all; they rely on the same model that wrote the code
  to also assert the checklist is satisfied.

### Where UAP is weaker in this class

- **No spec-authoring methodology.** Spec-kit ships a constitution template,
  Kiro has the EARS requirement grammar, BMAD supplies personas and a document
  chain. UAP *verifies* plans but has no opinion on how you write them. A
  greenfield team that wants the spec process starts with spec-kit or Kiro
  and bolts UAP on as enforcement.
- **Recognition, not declaration — fixed at the declared-paths layer.** The
  plan gate finds plan-like files by filename regex (`plan`, `foo-plan`,
  `implementation_plan` stems) or by any file under a `plans/` directory.
  Since v2.98.0 a `.uap.json` `spec.paths` key adds explicit globs (a spec
  named `ROADMAP.md`, a `docs/specs/**` tree), with zero-config unchanged and
  malformed keys failing open. The residual gap is narrower but real:
  requirements living in a ticketing system are still invisible to the gate.
  Kiro's steering files and OpenSpec's `openspec/` directory remain the
  better contract for spec-native repos.
- **All-or-nothing ceremony.** Blocking every build command on a pending
  plan taxes one-line fixes; the escape hatch (`UAP_PLAN_VALIDATE_OFF=1`)
  exists precisely because that tax is real. OpenSpec's whole pitch is the
  opposite trade.
- **Declared-gates verification misses undeclared requirements.** The
  evidence artifact proves "the gates I declared passed," not "the
  requirement was met." UAP's own T4 paradigm bench is the live example:
  governed runs scored 100% on inner gates while the frozen outer eval
  failed on the P6 auto-start contract no gate checked. Since v2.98.0 the
  declared set is compiled at generation time — criteria become build-now
  requirement contracts the epic builder sees before the first build turn,
  and acceptance checks no declared criterion covers are flagged instead of
  silently omitted — but that closes the silent-omission direction only for
  requirements that made it into a plan's criteria. Spec-kit's checklist
  model still forces writing down ALL requirements up front; UAP compiles
  what was written down and flags what wasn't.

---

## 5. UAP vs verification, review & policy engines

| Tool | What it gates | Where it sits | Executable? | License |
|---|---|---|---|---|
| **SWE-agent** | Nothing itself, research scaffold measured by SWE-bench | Task execution | N/A | MIT |
| **CodeRabbit** | PR review (bugs, security, custom rules) | **PR stage** | Via platform merge checks; findings advisory | Proprietary SaaS |
| **Greptile** | PR review with full-repo context | PR stage (self-host option in v3) | Via merge checks; advisory by default | Proprietary |
| **NeMo Guardrails** | Agent I/O: injection, dialog, tool-call constraints | Runtime middleware | Yes, blocking rails | Apache-2.0 |
| **OPA (agent use)** | Which tools an agent may call, with what parameters, now a first-class OPA use case (OWASP Agentic Top 10 write-ups) | Runtime middleware | Yes, deterministic Rego deny | Apache-2.0 (CNCF) |
| **UAP** | Codebase integrity: where edits land, whether tests/builds/schema/review gates ran, opt-in quality budgets, trust anchors | **Edit/commit/ship plane**, pre-PR | Yes, exit-2 hook enforcers, fail-closed | MIT |

### The real distinctions

- **Stage.** CodeRabbit/Greptile review *after* the code is written, at the PR.
  UAP gates *while* the agent is writing, the violation never becomes a commit.
  They compose well: UAP reduces what the PR reviewer has to catch.
- **Determinism.** OPA and UAP are the deterministic options: policy-as-code
  with no LLM in the verdict path. OPA is the more general, more battle-tested
  engine (CNCF-graduated, huge ecosystem) and the better choice for
  platform-wide authorization. UAP's enforcers trade that generality for being
  **pre-built for coding-agent failure modes** (worktree discipline, test
  gates, self-protection against an agent disabling its own guardrails,
  including interpreter-mediated tampering) and for hooking directly into
  harness events with no sidecar to run.
- **Verification depth.** Nobody else in this table runs the project's real
  build/test/lint as a convergence gate with a separate acceptance judge.
  SWE-agent measures agents; UAP's paired harness (`uap bench paired`)
  measures *its own* uplift with controlled A/B, see
  [benchmarks](../benchmarks/PAIRED_FINDINGS.md).
- **UAP's quality gate vs review bots.** CodeRabbit-style review is LLM
  judgment; when enabled by `.uap/quality-metrics.json`, UAP's `quality` gate is deterministic budgets (complexity, CRAP,
  coverage, mutants, duplicates, `any` types) with a ratchet baseline, the
  two catch different things.

---

## 6. Where UAP loses, honest trade-offs

Recompiled against current UAP source. Items the loss-remediation round touched carry
their current state: the residual fact first, then what shipped, then what
remains unmeasured or unshipped. Shipped mechanisms are facts; re-run
measurements are the only thing that retires a measured number, and none of
these have been re-measured yet.

1. **Single-operator tool.** No user auth, no teams, no hosted service, no
   enterprise compliance story (Zep/Mem0/Cognition all have one). The
   dashboard binds unauthenticated; it's a local console. The composition
   recipe ([COMPOSITION.md](../guides/COMPOSITION.md), shipped v2.98.0)
   routes multi-tenant needs to OPA at the tool plane and PR reviewers at
   the PR — that meets the needs with surrounding tools; it does not change
   UAP's own ceiling.
2. **Not a harness.** You still need Claude Code/OpenCode/etc. underneath;
   UAP alone runs no agent.
3. **Not a framework.** No graph builder, no replay durability, no agent-topology
   abstractions, LangGraph/ADK territory.
4. **Memory is not benchmarked on the vendor corpora.** Mem0/Zep publish
   LoCoMo/LongMemEval/DMR numbers (vendor caveats aside). UAP's memory now
   has a CI-enforced planted-case recall eval (`npm run eval:memory`, 90%
   rank-1 threshold, shipped v2.98.0) — but that measures UAP's own
   retrieval pipeline against controlled ground truth, not the standard
   memory benchmarks. The vendor-corpus runs remain unrun, gated on a
   healthy embedding backend; until then, no vendor-comparable number
   exists and none is claimed.
5. **Platform breadth.** The kernel sandbox is still Linux-only (bubblewrap);
   the full memory tier still wants Docker/Qdrant; the macOS sandbox spike
   has not been run. What changed (v2.98.0): hook-depth variance is now
   legible instead of discovered — `uap hooks doctor` prints the per-install
   degradation contract (what is hard-gated vs advisory per harness), and
   degraded recall is surfaced at session start and by `uap doctor` rather
   than found mid-task.
6. **Ecosystem size.** One vendor, MIT, small community vs LangChain-scale
   ecosystems; fewer integrations, fewer eyes. The harness-drift watcher
   (weekly CI over all 9 hook fixtures, shipped v2.98.0) and the plugin
   registry groundwork (manifest contract only; nothing consumes it, signing
   is a merge prerequisite) address the integration-lag symptom, not the
   ecosystem-size fact.
7. **Enforcement has a known escape hatch.** `--dangerously-skip-permissions`
   still bypasses harness hooks by design; the bwrap sandbox is still the
   compensating control. What changed (v2.98.0): its use is now a recorded
   fact — `uap integrity session-scan` logs gateless-flag relaunches and
   harness-config mutations as integrity events and surfaces them in the
   session-start banner. Recording is not closing; the hole is open.
8. **Vendor momentum elsewhere.** The 2026 market moved fast (Windsurf → Devin
   Desktop, Gemini CLI → Antigravity, AutoGen → Agent Framework, Tessl's
   pivot); harness-specific UAP integrations can lag those shifts. The
   drift watcher narrows the detection lag to a weekly CI cycle; it does not
   add headcount to fix what it finds.
9. **Gate overhead on baselines that already self-verify.** The controlled
   paired runs put it at +25k to +49k tokens per task for 0pp accuracy gain
   against opencode, and the Qwen3.8-27B replication pooled the raw-adapter
   gate loop to an exact wash (82.9% vs 82.9%, Δ 0.0pp [−5.5, +6.9]). What
   changed (v2.98.0): the overhead is now opt-in rather than ambient when
   the operator declares the harness self-verifying
   (`delivery.harnessSelfVerifies` — declaration-only, because auto-detection
   would be fail-open tiering); the runtime execution gate never drops, and
   explicit `--tiers`/`--deploy-dev` choices pass through. The numbers above
   were measured with tiering unavailable; tiering has not been re-measured
   on a strong baseline.
10. **The deliver loop ceilings on real multi-gate tasks.** The measured
    state is unchanged: the descriptive O1 corpus shows the local arm peaking
    at 83% of gates and delivering once in five recorded runs; the T4
    paradigm bench (11 governed runs) plateaus at 67–75% of gates, with
    outer acceptance at 1/11 under the honest stack. All three named causes
    now have shipped mechanisms (v2.98.0): adaptive turn budgets (effort
    profiles scale the budget up for high/critical tasks), raw-CDP authored
    gates rejected at authoring time (the fn10-fn12 driver-death class), and
    generation-time requirement contracts (a criterion the builder never saw
    can no longer pass or fail silently). But the mechanisms are unexercised
    by the bench: the numbers above describe the pre-mitigation stack, and
    until a re-run says otherwise, the ceiling stands. Findings-level
    evidence (one bench, one operator floor), not a paired result.
11. **Plan-gate recognition needs declaration for non-plan names.** The
    filename stem regex and the `plans/` directory rule are unchanged, and
    `spec.paths` (shipped v2.98.0) now covers the declared-shape gap; the
    residual is that undeclared non-plan-named specs stay ungoverned — the
    declaration is what makes them governed.
12. **Memory recall degrades without the embedding backend — now loudly.**
    When embeddings degrade but Qdrant remains reachable, recall combines
    daily-log keyword matches with bounded cross-project Qdrant payload scans
    and reports incomplete scans. When Qdrant is unreachable, recall uses the
    local daily log only. Both paths use bounded waits and explicit warnings.
    No longer silent: the
    session-start injection carries a `[RECALL]` banner, `uap doctor`
    reports memory-recall (RED under `--strict`), and `uap memory
    recall-health` exits 1 with the degradation detail. The runtime
    dependency itself remains — shipping a small local embedder (the
    declined option) is what would remove it.

---

## 7. Resolving the losses: options on the table

The losses above are current facts, not a permanent shape. Each gets the
options under consideration, same honesty rules as the rest of this
document: costs named, evidence labeled by discrimination status, and none
of it committed roadmap — it is the menu the trade-offs come from. Items 2
and 3 get no options because they are identity, not defect.

The first remediation round shipped 2026-12-08 (PR #1018, v2.98.0): options
1:A, 4:A (step 1), 5:A, 6+8:A+B (groundwork), 7:A, 9:A, 10:A+B+C, 11:A, and
12:A. Each item's *Status* line below records what shipped and what remains
a design option.

**1. Single-operator (no teams, no hosted tier).**
- *Option A — composition, not a team tier.* Publish the recipe for pairing
  UAP with OPA (org-wide tool authorization) and CodeRabbit/Greptile (PR
  stage) so multi-tenant needs are met by the surrounding tools rather than
  a new UAP surface. Cost: UAP's ceiling stays local; no new code.
- *Option B — portable evidence.* An `uap evidence export` that emits a
  signed, redacted attestation CI can consume, relaxing the ".uap/ never
  reaches CI" rule. Cost: a signature scheme and a new trust root — the
  forgery-resistance section explains why that is nontrivial, and it dilutes
  the "only this checkout" honesty of the current artifact.
- *Status:* Option A shipped (guides/COMPOSITION.md — the OPA + PR-review recipe). Option B remains a design option, neither scheduled.

**2–3. Not a harness, not a framework.** No action. Both are positioning,
not gaps; the blueprint's graph-view revision addresses internal legibility
without pretending UAP is a runtime or a topology framework.

**4. Memory not benchmarked.**
- *Option A — benchmark it.* Run LoCoMo/LongMemEval subsets through UAP
  memory and publish with the same paired discipline as delivery uplift,
  using the existing eval-CI pattern (`routing-evals.yml`) as precedent.
  Prerequisite: the embedding backend must be healthy first (see 12).
- *Option B — keep the discipline on delivery uplift* and label memory
  "not benchmarked" everywhere it is claimed. Cheaper, stays honest, cedes
  the memory conversation to vendors.
- *Verdict:* A is the move the document's own evidence culture points at.
- *Status:* A shipped as step 1 — `npm run eval:memory` (planted-case recall-pipeline eval, CI-enforced at 90%, backend labeled honestly as the keyword-fallback pipeline). The LoCoMo/LongMemEval subset run stays gated on a healthy embedding backend (loss 12).

**5. Platform breadth.**
- *Option A — a per-harness degradation contract.* `uap hooks doctor`
  already knows each harness's support matrix; make it emit the concrete
  "what is hard-gated vs advisory here" statement per install, so hook-depth
  variance is legible instead of discovered.
- *Option B — macOS sandbox spike* (sandbox-exec) before any cross-platform
  claim. Cost: a research spike with a real chance of "not worth it."
- *Status:* A shipped — `uap hooks doctor` now prints the per-install degradation contract (hard-gate mechanism, session-start injection mode, advisory-only surfaces per harness).

**6 + 8. Ecosystem size and vendor momentum.**
- *Option A — harness-drift watcher.* A CI job that exercises the hook
  fixtures for each of the 9 targets so upstream harness changes surface on
  the collaboration board instead of inside broken installs. Directly
  answers loss 8 (integration lag) with automation rather than headcount.
- *Option B — plugin/registry route.* The larger community play; not a
  one-operator task, listed for completeness.
- *Status:* A shipped — `.github/workflows/hooks-drift-watch.yml` installs and audits all 9 targets on a weekly schedule and on hooks-touching PRs. B shipped as groundwork only: the manifest contract a future registry would validate lives in reference/REGISTRY.md; nothing consumes it yet and signing stays a merge prerequisite.

**7. Enforcement escape hatch.**
- *Option A — detect and telemeter.* Generalize the interpreter-tamper
  pattern: the policy chain records skip-permissions relaunches and harness
  config mutations as integrity events. Does not close the hole (the harness
  allows it by design) but makes its use a recorded fact.
- *Option B — accept and document* (current state). The bwrap sandbox
  already covers the highest-risk plane.
- *Status:* A shipped — `uap integrity session-scan` records gateless-flag relaunches and harness-config drift as integrity events (`.uap/integrity-events.jsonl` + the session-start `[INTEGRITY]` banner). Advisory by design: it records, it does not close.

**9. Gate overhead on agentic baselines.**
- *Option A — capability-keyed gate tiering.* The self-gate chain already
  computes `selfGateWillVerify`; generalize it: when the underlying harness
  demonstrably self-verifies, deliver runs a reduced ladder and records the
  discrimination, making the 25–49k-token overhead opt-in rather than
  ambient. Risk: mis-detecting a weak harness as strong is fail-open tiering,
  so the detection must default conservative.
- *Status:* A shipped — `delivery.harnessSelfVerifies` (or `UAP_HARNESS_SELF_VERIFIES=1`) is the ONLY source; unknown stays full-ladder. When declared, the ambient costly tiers (integration, deploy-dev) become opt-in, the runtime execution gate never drops, and the discrimination is printed on the run. Explicit `--tiers`/`--deploy-dev` pass through untouched.
- *Option B — always-on gates with honest pricing in the docs* (current
  state). The never-regress value is real but unmeasured on strong baselines.

**10. Deliver-loop ceiling.** These are the T4 board's named follow-ups;
evidence status is findings-level (one bench, 11 governed runs).
- *Option A — adaptive turn budgets:* scale the budget with task
  criticality/complexity instead of a flat ~5 turns.
- *Option B — robust gate driver:* replace the hand-rolled CDP client with
  playwright-core (already present on the bench host) so inner scores stop
  being capped by driver deaths.
- *Option C — generation-time requirement contracts:* the P6 lesson — a
  requirement that only exists as a verification check arrives too late;
  compile gates from the mission's declared requirements so undeclared
  requirements cannot silently pass.
- *Status:* all three shipped. A: effort-profile budgets replace the flat 5-turn default for high/critical tasks (scale-UP only; explicit --max-turns wins). B: `detectRawCdpClient` rejects authored gates that hand-roll a raw ws CDP client (the fn10-fn12 driver-death class) at authoring and repair time. C: `requirement-contracts.ts` compiles declared criteria into build-now contracts the epic builder sees before the first build turn, and `findUndeclaredRequirements` flags acceptance checks no declared criterion covers.

**11. Plan recognition.**
- *Option A — declared spec paths.* A `.uap.json` key the plan gate reads
  alongside the stem regex (zero-config stays the default; explicit globs
  stop false negatives). Cost: small — the gate already reads repo config.
- *Status:* A shipped — `spec.paths` in `.uap.json` (fnmatch globs; malformed keys fail open to the stem regex; declared writes get the full pending/block contract).

**12. Silent recall degradation.**
- *Option A — loud degradation.* `uap doctor` gates on embedding-backend
  health and session-start injection shows a degraded-recall banner (memory
  status already reports it; the injected context does not).
- *Status:* A shipped — `uap memory recall-health` (exit 1 + banner when degraded, quiet when healthy), consumed by the session-start `[RECALL]` banner; `uap doctor` reports memory-recall and `--strict` treats degraded recall as RED.
- *Option B — ship a small local embedder* so the semantic tier never
  requires Docker/Qdrant. Cost: model packaging and a quality regression
  risk on recall, which is exactly what Option A under 4 would measure.

---

## 8. Choosing

- **Building an agent product in code** → LangGraph / Google ADK (+ Mem0 or
  Zep for memory). UAP is irrelevant to your runtime, useful for your repo.
- **Running coding agents on a real codebase and tired of unverified "done"** →
  UAP under your current harness; the composition recipe
  ([COMPOSITION.md](../guides/COMPOSITION.md)) shows how to add CodeRabbit or
  Greptile at the PR as a second, post-hoc net.
- **Regulated / multi-tenant agent authorization** → OPA as the policy engine;
  UAP's enforcers are the coding-agent-specific complement — same recipe.
- **Local-model shop** → UAP's proxy + guardrails + routing are the differentiator;
  nothing else in this document is built for that floor.
- **Multi-harness fleets** → UAP's cross-harness consistency is the pitch, and
  since v2.98.0 the per-harness enforcement depth is printed, not guessed:
  `uap hooks doctor` shows exactly what is hard-gated vs advisory wherever
  you install it.

## Sources & method

UAP capabilities verified against the v2.98.0 codebase: enforcer count from
`src/policies/enforcers/` (33 modules excluding the shared helper), harness
list from `ALL_TARGETS` in `src/cli/hooks.ts` (9 targets, see
[PLATFORMS.md](PLATFORMS.md)), plan-gate and evidence semantics from the
enforcer and gate-evidence sources (see
[FEATURES.md](FEATURES.md), [architecture](../architecture/OVERVIEW.md)).
The v2.98.0 loss-remediation claims (recognition contracts, integrity
events, capability tiering, adaptive budgets, raw-CDP lint, requirement
contracts, recall-health surfaces, degradation contract, drift watcher,
recall eval) were verified against the merged PR #1018 diff and its test
suites. Competitor profiles: harness rows carried from the September 2026
compile; the spec-driven-development rows were recompiled December 2026
from vendor docs and the December 2026 secondary comparisons (AgileAI Labs,
SpecsGraph, spec-compare), with the hands-on BMAD/Spec-Kit/OpenSpec review
(ranthebuilder, April 2026) as DX cross-reference; vendor-reported figures
are flagged inline, and market events we could not confirm from primary
sources were omitted. UAP-side performance claims come from the controlled
paired runs ([PAIRED_FINDINGS](../benchmarks/PAIRED_FINDINGS.md)), the
descriptive O1 deliver corpus
([deliver-outcomes](../performance/deliver-outcomes.md)), and the T4
paradigm-bench findings recorded on the collaboration board — each labeled
with its discrimination status, and none re-measured against the v2.98.0
mitigations. Corrections welcome via PR.
