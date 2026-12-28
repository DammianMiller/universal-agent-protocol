# UAP Configuration Reference
> **🧭 Where this fits in your management job:** STANDARDS, the tuning panel. Every gate you staff is a setting someone can explain. **What it delivers:** every `uap config` setting with what it does, its default, and a recommendation, generated from the registry, so policy tuning is documentation-backed.

> **Generated from the settings registry** (`src/config/settings-registry.ts`) via `uap config docs`. Do not edit by hand, change the registry and regenerate.

Every UAP setting, what it does, its default, and a recommendation. Inspect and change any of these with **`uap config`**:

```bash
uap config list                 # all settings + current values
uap config explain <key>        # learn one setting
uap config set <key> <value>    # change it (.uap.json / .uap/proxy.env)
uap config doctor               # flag risky / sub-optimal settings
uap config wizard               # interactive expert configurator (also: uap setup --profile custom)
```

**Where each setting lives:** `json` settings persist to `.uap.json`; `proxy.env` settings persist to `.uap/proxy.env` (loaded by the inference proxy); `shell` settings are runtime environment variables read by the hooks/CLI.

## Categories

- [Delivery & enforcement](#delivery), Whether coding routes through `uap deliver` and how hard the gates block.
- [Verification gates](#verification), Proving generated code actually builds and runs before "done".
- [Model routing](#routing), Which model handles planning, execution, and review.
- [Serving recipes & escalation](#recipes), Confidence/fusion recipes and the judge model that grades a local model.
- [Memory](#memory), Short-term recall, long-term semantic memory, and pattern RAG.
- [Concurrency & model slots](#concurrency), How many agents/inference slots run in parallel before backpressure.
- [Multi-agent collaboration](#collaboration), The shared coordination board and file-overlap protection.
- [Orchestrator & hands-free](#orchestration), Long-task autonomy: decompose, resume, and loop-to-100%.
- [Reactor (auto-apply)](#reactor), Per-prompt injection of the matching experts, skills, and patterns.
- [Design system](#design), DESIGN.md interrogation and the hard token gate for UI work.
- [Engineering principles](#principles), How code should be written, and the backward-compatibility stance.
- [Worktree workflow](#worktree), Branch-per-feature isolation and auto-cleanup.
- [Inference proxy tuning](#proxy), Guardrails and context limits for a local model behind the proxy.
- [Sandbox & session authority](#sandbox), Kernel-enforced agent boundaries: the bubblewrap floor, per-session grants, and the network egress boundary.
- [Dashboard](#dashboard), The live analytics server and its mutation token.
- [Token & time optimization](#optimization), Context budgets, caching, batching, and parallelism.
- [General](#general), Project metadata and CLI behavior.

## Delivery & enforcement

<a id="delivery"></a>Whether coding routes through `uap deliver` and how hard the gates block.

### `spec.paths`

| | |
|---|---|
| **Where** | `.uap.json` |
| **Type** | list of fnmatch globs |
| **Default** | `[]` (stem-regex recognition only) |

Declares plan/spec locations the plan gate's filename stem regex cannot see —
a spec named `ROADMAP.md`, requirements under `docs/specs/**`. A write to a
declared path is recorded as a pending plan exactly like `PLAN.md` would be,
and a build stays blocked until `uap plan validate` records it. A malformed or
non-list key fails open to the empty list: a broken config never widens the
gate.

```json
{ "spec": { "paths": ["docs/specs/**", "ROADMAP.md"] } }
```

**Recommendation:** set it whenever your project keeps specs outside `plans/`
and under non-plan names — undeclared specs are ungoverned by design, so the
declaration is what makes them governed.

### `delivery.harnessSelfVerifies`

| | |
|---|---|
| **Where** | `.uap.json` (env override: `UAP_HARNESS_SELF_VERIFIES=1`) |
| **Type** | boolean |
| **Default** | absent (capability `unknown`) |

Declares that the executing harness demonstrably verifies its own work, which
makes the costly gate tiers (integration, deploy-dev) opt-in instead of
ambient for `uap deliver` runs — the runtime execution gate always still runs.
Deliberately declaration-only: an auto-detector that mistakes a weak harness
for a strong one is fail-open tiering, so anything absent/false/garbage keeps
the full ladder.

**Recommendation:** leave unset unless you have measured your harness
self-verifying on your own tasks; explicit `--tiers` / `--deploy-dev` choices
always pass through untouched.

### `delivery.enforcement`

| | |
|---|---|
| **Where** | `.uap.json` |
| **Type** | enum (block \| advisory \| off \| escalate) |
| **Default** | `block` |

How the delivery gate treats a direct source edit outside `uap deliver`. `block` refuses it (exit 2) and routes it to deliver; `escalate` lets direct edits land and routes to deliver only as an ESCALATION, after `delivery.escalateAfterFailures` consecutive gate failures, `delivery.escalateAfterEdits` edits to one file with no green gate, or a single change above `delivery.complexEditChars`; `advisory` warns but allows; `off` disables the gate. (The `UAP_ENFORCE_DELIVERY` env var overrides this at runtime.)

**Recommendation:** `escalate` for everyday agent work: small and medium edits go straight to disk and are judged by the project's own build/test + the verify hooks, while deliver is reserved for complex multi-file work and for when direct editing is demonstrably not working. `block` only when EVERY change must pass the convergence loop (unattended hands-free runs); `advisory` when a capable human is driving.

### `delivery.localMode`

| | |
|---|---|
| **Where** | `.uap.json` |
| **Type** | enum (advisory \| deliver \| block \| escalate) |
| **Default** | `advisory` |

How a local-model session resolves a `block` posture. `escalate` lets direct edits land and escalates to deliver on evidence (failed gates, churn, size); `deliver` routes every substantive edit through the convergence loop; `block` forbids raw edits; `advisory` warns.

**Recommendation:** `escalate` when a local model does the writing, deliver becomes the escalation point instead of a tax on every small task; `deliver` only for unattended runs where each change must be converged; `advisory` for exploratory work.

### `delivery.escalateAfterFailures`

| | |
|---|---|
| **Where** | `.uap.json` |
| **Type** | number |
| **Default** | `2` |

Escalate mode: after this many CONSECUTIVE verification failures (uap verify, the stop hook, or a build/test command observed by the hooks) since the last green gate, the next non-trivial direct source edit is refused and routed to `uap deliver` with the failure attached. 0 disables this trigger.

**Recommendation:** Leave at 2: one failure is normal iteration; two in a row with no green in between is the signal that direct editing is not converging.

### `delivery.escalateAfterEdits`

| | |
|---|---|
| **Where** | `.uap.json` |
| **Type** | number |
| **Default** | `10` |

Escalate mode: when one source file has been edited this many times with no green gate in between, the next edit to it escalates to `uap deliver` (thrashing guard). Any passing verification resets the count. 0 disables this trigger.

**Recommendation:** Leave at 10, generous enough for honest iteration, low enough to stop a model that is patching the same file line by line.

### `delivery.complexEditChars`

| | |
|---|---|
| **Where** | `.uap.json` |
| **Type** | number |
| **Default** | `6000` |

Escalate mode: a single edit or whole-file write above this many characters (or a write that guts a substantial file) is treated as complex work and routed through `uap deliver` so it is verified rather than trusted blind. 0 disables this trigger.

**Recommendation:** 6000 characters is roughly a whole module; anything that size deserves the convergence loop. Raise it for generated/vendored code, lower it for a weak executor.

### `deliver.escalateModel`

| | |
|---|---|
| **Where** | `.uap.json` |
| **Type** | string |
| **Default** | `null` |

Stronger model id for deliver escalation ladders: repair passes, the phase-5 escalation tier, and the evaluator fallback. Same role as $UAP_ESCALATE_MODEL but persisted in .uap.json (reproducible).

**Recommendation:** Point at your strongest available preset/model (e.g. an Opus cloud id) when the executor is a local model, stuck epics then escalate instead of re-splitting into the same wall.

### `UAP_ENFORCE_DELIVERY`

| | |
|---|---|
| **Where** | shell env |
| **Type** | enum (block \| advisory \| off \| escalate) |
| **Default** | `block` |

Runtime override of the delivery gate read by the hooks/enforcers from the shell env. Takes precedence over `delivery.enforcement`.

**Recommendation:** Leave UNSET so it defaults to `block`. Exporting `advisory` globally leaks into every shell and silently disables the gate + the delivery-enforcement tests, set it inline per-command if you must.

### `UAP_DELIVER_BYPASS`

| | |
|---|---|
| **Where** | shell env |
| **Type** | boolean |
| **Default** | `false` |

When set to 1 for a single command, exempts that one sanctioned manual edit from the delivery gate.

**Recommendation:** Use inline (`UAP_DELIVER_BYPASS=1 <cmd>`) for a one-off edit; never export it.

### `delivery.protectIac`

| | |
|---|---|
| **Where** | `.uap.json` |
| **Type** | boolean |
| **Default** | `false` |

Refuse model writes to deploy/IaC files (Dockerfile, docker-compose, *.tf, *.tfvars, pulumi, serverless) during `uap deliver`. Permissive by default (false) so the model can edit IaC freely; set true to block IaC writes and snapshot/restore them against run_bash tampering. The `--protect-iac` CLI flag overrides this per-run.

**Recommendation:** Leave false (permissive) for most projects, IaC edits are legitimate deliverable work. Set true only when the deploy topology is a fixed trust anchor the mission must not alter.

## Verification gates

<a id="verification"></a>Proving generated code actually builds and runs before "done".

### `delivery.runtimeVerify`

| | |
|---|---|
| **Where** | `.uap.json` |
| **Type** | boolean |
| **Default** | `false` |

Installs the runtime-verify Stop-hook: at end of turn it actually runs the changed code (headless / vm-dom / child-process) and blocks stopping on a genuine runtime failure.

**Recommendation:** Enable for any project with a runnable artifact, it catches "declared done but never ran". Safe on empty projects (it skips when nothing is runnable).

### `delivery.userValidation`

| | |
|---|---|
| **Where** | `.uap.json` |
| **Type** | string |
| **Default** | `block` |

User-path validation gate: deliver runs the .uap/user-paths.json critical journeys through the real client (headless browser / HTTP / built CLI) as the terminal gate rung. block = DELIVERED requires them green; advisory = report only; off = disabled.

**Recommendation:** Leave on block, it is the only gate that proves the artifact works for a real user, not just that tests pass.

### `UAP_USER_VALIDATION`

| | |
|---|---|
| **Where** | shell env |
| **Type** | boolean |
| **Default** | `true` |

Runtime downgrade for the user-validation gate: `0` demotes block to advisory for this run only. Persisting `0` is blocked by the self-protect enforcer.

**Recommendation:** Leave unset. Use inline `UAP_USER_VALIDATION=0 uap deliver ...` only to unblock a run where the gate itself misfires.

### `UAP_VERIFY_ON_STOP`

| | |
|---|---|
| **Where** | shell env |
| **Type** | boolean |
| **Default** | `true` |

Master switch for the runtime execution gate in the Stop hook. `0` bypasses it.

**Recommendation:** Leave on (default). Set `0` only to unblock a session where the runtime gate misfires.

### `fidelity.mode`

| | |
|---|---|
| **Where** | `.uap.json` |
| **Type** | enum (standard \| max) |
| **Default** | `standard` |

Maximum-fidelity mode. `max` flips every verification default to its strongest: raised verifier floor (runtime+integration), acceptance judge required, blocking vision review, and a fail-CLOSED visual gate, a delivery is accepted only when it builds, runs, looks right, and matches the spec. (`UAP_FIDELITY` overrides at runtime.)

**Recommendation:** `max` when correctness matters more than speed (UI work, releases, hands-free autonomy). `standard` for fast exploratory iteration.

### `UAP_FIDELITY`

| | |
|---|---|
| **Where** | shell env |
| **Type** | enum (standard \| max) |
| **Default** | `standard` |

Runtime override of `fidelity.mode`, read from the shell env by verify/deliver and the Python enforcers. Takes precedence over the config value.

**Recommendation:** Set inline (`UAP_FIDELITY=max <cmd>`) to force max fidelity for one command without editing config.

### `UAP_TIER_PRIORS`

| | |
|---|---|
| **Where** | shell env |
| **Type** | enum (off \| unset) |
| **Default** | unset (priors on) |

Built-in class priors. A class with no anchor-derived tier (project or fleet) resolves its baked frontier envelope instead — e.g. `visual-scene/frontier-prior`, the numeric bar harvested from frontier rendered-visual outputs, measured on the artifact itself with no reference media. Under `UAP_FIDELITY=max` a capture failing a builtin prior blocks delivery (`escalated`); in shadow mode it stays advisory. Curated anchor tiers always win and never escalate. Set `off` to restore pre-prior behavior (the gate skips when no tier was derived).

**Recommendation:** Leave on — it is the reference-free quality floor for new projects. Set `off` only to reproduce the old anchor-less skip or when a class's prior demonstrably misfits the work.

### `PROXY_TIER_CRITIQUE`

| | |
|---|---|
| **Where** | shell env / `.uap/proxy.env` |
| **Type** | enum (off \| unset) |
| **Default** | unset (on) |

Live tier bars on multimodal critique turns. When the proxy attaches its static VISUAL & SYSTEMIC CRITIQUE checklist (image-bearing observation turns with thinking on), it follows it with the numeric bars from the resolved tier store — fleet (`UAP_TIER_STORE`, else `~/.uap/quality/tiers.json`) overridden by project (`.uap/quality/tiers.json`, walked up from the proxy CWD with the proxy.env trust rules). The directive names each tier's per-axis thresholds and the exact self-measure command (`uap quality gap --file <artifact> --tier <key>`), so every capture the model views is graded against its own project's quality contract — no reference media at request time. Mtime-cached, read-only, fails open: absent or corrupt stores inject nothing. Companion knob `PROXY_TIER_CRITIQUE_MAX_TIERS` (default 4) caps tiers rendered per turn.

**Recommendation:** Leave on — it is the request-time half of the tier-gate doctrine (the gate measures at delivery; this measures while the model is still looking). Set `off` when a project has no tier store or the extra directive bytes are unwanted on observation turns.

### `fidelity.visionMinScore`

| | |
|---|---|
| **Where** | `.uap.json` |
| **Type** | number |
| **Default** | `6` |

Minimum aesthetic score (0–10) the vision judge must give a rendered UI before it passes under `max` fidelity.

**Recommendation:** 6 is a reasonable "looks like a real, polished app" bar. Raise toward 8 for design-critical surfaces; lower to 4 to only catch broken/blank UIs.

### `fidelity.visualBaselines`

| | |
|---|---|
| **Where** | `.uap.json` |
| **Type** | boolean |
| **Default** | `true` |

Keep approved UI screenshots as regression baselines under `.uap/visual/baseline/` and block on visual drift beyond threshold on later runs.

**Recommendation:** Leave on so accepted UIs are pinned against regressions. Disable for throwaway prototypes where every render legitimately differs.

### `fidelity.reference`

| | |
|---|---|
| **Where** | `.uap.json` |
| **Type** | string (path) |
| **Default** | unset |

Reference target anchoring the vision critique: an image, an image directory, or a video of a comparable flagship build. Frames are extracted (ffmpeg, evenly sampled across the video) and the vision judge scores the rendered output AGAINST that bar — comparing ambition and craft, not pixel identity; every capability the reference demonstrates that the output lacks becomes a MAJOR ticket. `$UAP_DELIVER_REFERENCE` or `uap deliver --reference <path>` override at runtime (highest precedence: the CLI flag).

**Recommendation:** Set whenever a concrete exemplar of the target quality exists — a demo video of a comparable build is the fastest way to make "flagship" measurable rather than vibes. Unset keeps vacuum judging.

### `UAP_PLAYWRIGHT_LAUNCH_JSON`

JSON object merged into the execution gate's playwright-core launch options
(`{ "executablePath": "...", "channel": "chrome", "args": [...], "headless": false }`).
On hosts where CDP-launched Chromium answers `getContext('webgl2')` with null
(observed with NVIDIA 620.x on an RTX 5090 box: playwright's Chromium, system
Chrome, and cloakbrowser all null under CDP, real GL outside it), the gate
declines WebGL pages instead of reporting a null-context throw as the page's
defect. Set this to point the rung at a browser that does answer GL under CDP
(a system Chrome with the desktop session's GL flags, or headed mode on an X
display). Invalid JSON is ignored; the default launch is unchanged.

### `UAP_VISION_ENDPOINT`

| | |
|---|---|
| **Where** | `.uap/proxy.env` |
| **Type** | string |
| **Default** | `` |

Base URL of an OpenAI-compatible, image_url-capable endpoint used for aesthetic screenshot review (e.g. http://127.0.0.1:8080/v1). Defaults to the local model when set by setup.

**Recommendation:** Point at your local vision-capable model so aesthetic review runs offline with no per-image cost.

### `UAP_VISION_MODEL`

| | |
|---|---|
| **Where** | `.uap/proxy.env` |
| **Type** | string |
| **Default** | `` |

Model id sent to the vision endpoint for aesthetic review (e.g. qwen3.8-27b).

**Recommendation:** Set by `uap setup` to your local vision model. Required for blocking vision review under `max` fidelity.

### `plan.readability.enabled`

| | |
|---|---|
| **Where** | `.uap.json` |
| **Type** | boolean |
| **Default** | `true` |

The plan-comprehension scan in `uap plan validate` (B1): deterministic readability rules over the plan artifact, executive summary first, detail progressing downward, section word budgets, jargon density, diagram required at a task-count threshold. Findings are advisory hints the judge-model review adjudicates.

**Recommendation:** Leave on: the scan is local, instant, and advisory by default.

### `plan.readability.strict`

| | |
|---|---|
| **Where** | `.uap.json` |
| **Type** | boolean |
| **Default** | `false` |

Give the readability scan deterministic teeth: error-severity findings (no opening summary, detail before the high level, missing diagram) fail `uap plan validate` outright instead of being adjudicated hints. `--force` / `UAP_PLAN_REVIEW_FORCE=1` remains the escape hatch.

**Recommendation:** Enable once your plan templates reliably pass, it enforces plans a human can skim. Keep off while calibrating.

### `plan.readability.minSummaryWords`

| | |
|---|---|
| **Where** | `.uap.json` |
| **Type** | number |
| **Default** | `20` |

Minimum prose words between the plan title and the first section, the executive-summary gate.

**Recommendation:** 20 words is a two-sentence what-and-why. Lower for terse internal plans; 0 effectively disables the rule.

### `plan.readability.maxWordsPerSection`

| | |
|---|---|
| **Where** | `.uap.json` |
| **Type** | number |
| **Default** | `300` |

Soft word budget per section before a readability warning fires.

**Recommendation:** 300 keeps a section to one point. 0 disables the budget check.

### `plan.readability.jargonDensityThreshold`

| | |
|---|---|
| **Where** | `.uap.json` |
| **Type** | number |
| **Default** | `0.35` |

Jargon tokens per prose word above which the plan earns a readability warning (camelCase/snake_case/acronyms in prose).

**Recommendation:** 0.35 tolerates normal technical writing while catching identifier soup. Raise for deeply technical audiences.

### `plan.readability.requireDiagramAtTasks`

| | |
|---|---|
| **Where** | `.uap.json` |
| **Type** | number |
| **Default** | `5` |

Task items (checklist + ordered steps) at which a data-flow diagram (mermaid or image) is required in the plan.

**Recommendation:** 5 keeps small plans diagram-free while forcing one once the moving parts multiply. 0 disables the rule.

### `UAP_PLAN_READABILITY`

| | |
|---|---|
| **Where** | shell env |
| **Type** | boolean |
| **Default** | `true` |

Runtime kill switch for the plan readability scan: `0` skips it entirely in `uap plan validate`.

**Recommendation:** Leave unset. Use inline `UAP_PLAN_READABILITY=0 uap plan validate` only when diagnosing a scan misfire.

### `UAP_PLAN_READABILITY_STRICT`

| | |
|---|---|
| **Where** | shell env |
| **Type** | boolean |
| **Default** | `false` |

Runtime strict override for the plan readability scan: `1` makes error-severity findings block the validation stamp (same as `plan.readability.strict`).

**Recommendation:** Use inline for CI enforcement without changing the project config; never export globally, a hard gate in every shell surprises interactive agents.

## Model routing

<a id="routing"></a>Which model handles planning, execution, and review.

### `multiModel.enabled`

| | |
|---|---|
| **Where** | `.uap.json` |
| **Type** | boolean |
| **Default** | `false` |

Turns on multi-model routing (distinct planner/executor/reviewer models) instead of a single model for everything.

**Recommendation:** Enable to pair a cheap local executor with a strong cloud reviewer. Configure via `uap model routing use <preset>`.

### `multiModel.routingStrategy`

| | |
|---|---|
| **Where** | `.uap.json` |
| **Type** | enum (cost-optimized \| performance-first \| balanced \| adaptive) |
| **Default** | `balanced` |

How the router trades cost against capability when picking a model per task.

**Recommendation:** `cost-optimized` for local-first setups, `performance-first` for all-cloud hot paths, `balanced`/`adaptive` otherwise.

### `ANTHROPIC_PASSTHROUGH_MODELS`

| | |
|---|---|
| **Where** | `.uap/proxy.env` |
| **Type** | string |
| **Default** | `` |

Comma-separated model IDs the proxy forwards to Anthropic instead of serving locally. The sentinel `__local_only__` forces every model ID onto the local Qwen.

**Recommendation:** Set automatically by `uap model routing use`. Use `__local_only__` for a fully offline setup; list cloud IDs for a hybrid local+cloud routing preset.

## Serving recipes & escalation

<a id="recipes"></a>Confidence/fusion recipes and the judge model that grades a local model.

### `recipes.enabled`

| | |
|---|---|
| **Where** | `.uap.json` |
| **Type** | boolean |
| **Default** | `false` |

Enables serving-layer recipes (confidence escalation, fusion, ratings) in front of the local model.

**Recommendation:** Enable for a local model when you have a stronger judge model available, it materially lifts output quality.

### `recipes.recipe`

| | |
|---|---|
| **Where** | `.uap.json` |
| **Type** | enum (auto \| single \| confidence \| fusion \| ratings \| remom) |
| **Default** | `auto` |

Which recipe to apply. `confidence` escalates only low-confidence turns to the judge; `fusion` samples N and judges; `auto` picks per-signal.

**Recommendation:** `auto` is the safe default; `confidence` for the best cost/quality trade when the judge is expensive.

### `recipes.confidenceThreshold`

| | |
|---|---|
| **Where** | `.uap.json` |
| **Type** | number |
| **Default** | `0.5` |

Below this confidence, a turn is escalated to the judge model.

**Recommendation:** 0.5 to start; raise toward 0.7 to escalate more often (higher quality, higher cost).

### `recipes.fusionN`

| | |
|---|---|
| **Where** | `.uap.json` |
| **Type** | number |
| **Default** | `3` |

How many candidate samples the fusion recipe generates before the judge picks/merges.

**Recommendation:** 3 balances quality and cost; 5 for hard tasks if you can afford the samples.

### `recipes.allowSelfJudge`

| | |
|---|---|
| **Where** | `.uap.json` |
| **Type** | boolean |
| **Default** | `false` |

Allows the generating model to also act as its own judge (generator == evaluator).

**Recommendation:** Keep `false`, a distinct, stronger judge is what adds the lift. Only allow self-judge if no separate judge is available.

### `recipes.judge.model`

| | |
|---|---|
| **Where** | `.uap.json` |
| **Type** | string |
| **Default** | `null` |

The model ID used to grade/escalate. Must be distinct from and stronger than the executor to help.

**Recommendation:** Point at your strongest available model (e.g. an Opus/Sonnet cloud ID) even if the executor is local.

### `PROXY_ESCALATE_API_KEY`

| | |
|---|---|
| **Where** | `.uap/proxy.env` |
| **Type** | string |
| **Default** | `null` |
| **Secret** | yes, never store in `.uap.json` |

API key for the judge/escalation model endpoint.

**Recommendation:** Store only in `.uap/proxy.env` (chmod 600), never in `.uap.json`. `uap config set` writes it there.

## Memory

<a id="memory"></a>Short-term recall, long-term semantic memory, and pattern RAG.

### `memory.longTerm.enabled`

| | |
|---|---|
| **Where** | `.uap.json` |
| **Type** | boolean |
| **Default** | `true` |

Enables long-term semantic memory (vector recall across sessions) via Qdrant.

**Recommendation:** Keep on, cross-session recall is a core value. Requires a running Qdrant (`uap memory start`).

### `memory.longTerm.provider`

| | |
|---|---|
| **Where** | `.uap.json` |
| **Type** | enum (qdrant \| github \| qdrant-cloud \| none) |
| **Default** | `qdrant` |

The long-term memory backend.

**Recommendation:** `qdrant` (local) for privacy/speed; `qdrant-cloud` or `github` if you want memory to follow you across machines.

### `memory.shortTerm.maxEntries`

| | |
|---|---|
| **Where** | `.uap.json` |
| **Type** | number |
| **Default** | `50` |

How many recent short-term entries are retained/injected per session.

**Recommendation:** 50 is a good default; raise for long, context-heavy sessions if token budget allows.

### `memory.patternRag.enabled`

| | |
|---|---|
| **Where** | `.uap.json` |
| **Type** | boolean |
| **Default** | `false` |

Enables pattern RAG, semantic retrieval of the 23 execution patterns to steer the agent.

**Recommendation:** Enable for local models (patterns compensate for weaker planning); optional for frontier models.

### `QDRANT_URL`

| | |
|---|---|
| **Where** | shell env |
| **Type** | string |
| **Default** | `http://localhost:6333` |

Qdrant endpoint for long-term/pattern memory.

**Recommendation:** Leave default for local Qdrant; point at your cloud cluster URL for `qdrant-cloud`.

### `QDRANT_API_KEY`

| | |
|---|---|
| **Where** | shell env |
| **Type** | string |
| **Default** | `null` |
| **Secret** | yes, never store in `.uap.json` |

API key for a cloud Qdrant cluster.

**Recommendation:** Only needed for `qdrant-cloud`. Keep it in your shell env / secret store, not in `.uap.json`.

## Concurrency & model slots

<a id="concurrency"></a>How many agents/inference slots run in parallel before backpressure.

### `modelConcurrency.slots`

| | |
|---|---|
| **Where** | `.uap.json` |
| **Type** | number |
| **Default** | `null` |

How many inference slots the local server exposes; the lease system caps parallel agents to this.

**Recommendation:** Set to your llama.cpp `--parallel` value so fan-out never exhausts the server. Leave null to auto-probe.

### `modelConcurrency.headroom`

| | |
|---|---|
| **Where** | `.uap.json` |
| **Type** | number |
| **Default** | `null` |

Slots to hold back from the budget so the interactive session never starves behind background agents.

**Recommendation:** Reserve 1 on small servers so foreground work stays responsive.

### `modelConcurrency.adaptive`

| | |
|---|---|
| **Where** | `.uap.json` |
| **Type** | boolean |
| **Default** | `true` |

AIMD backpressure: shrinks the effective slot budget on exhaustion signals (429/timeouts) and recovers over time.

**Recommendation:** Keep on, it prevents overload cascades when many agents run at once.

### `UAP_MAX_PARALLEL`

| | |
|---|---|
| **Where** | shell env |
| **Type** | number |
| **Default** | `4` |

Upper bound on parallel agent/tool fan-out regardless of slot budget.

**Recommendation:** Match to CPU/GPU capacity; 4 is a safe default, lower it on constrained hosts.

### `UAP_MODEL_LEASE`

| | |
|---|---|
| **Where** | shell env |
| **Type** | boolean |
| **Default** | `true` |

Cross-process model-slot lease around every completion so concurrent agents stay within the inference backend's slot budget. `0` bypasses the lease.

**Recommendation:** Leave on. Set `0` only when diagnosing lease contention or running against a backend with its own queueing.

### `UAP_TRUNCATION_RETRY`

| | |
|---|---|
| **Where** | shell env |
| **Type** | boolean |
| **Default** | `true` |

When a completion comes back truncated (`finish_reason: length`) and the caller did not pin maxTokens, the model client re-requests once at a 32k budget and returns the better of the two results. `0` disables the retry.

**Recommendation:** Leave on, reasoning models routinely burn the default budget on thinking and return cut-off answers. Disable only when paying twice for a completion is worse than losing it.

## Multi-agent collaboration

<a id="collaboration"></a>The shared coordination board and file-overlap protection.

### `collaboration.mode`

| | |
|---|---|
| **Where** | `.uap.json` |
| **Type** | enum (auto \| always \| off) |
| **Default** | `auto` |

The shared coordination board + live file-overlap protection. `always` injects the board every turn; `auto` only when peers are active; `off` disables it.

**Recommendation:** `auto` for solo work, `always` when multiple agents/worktrees run concurrently so they compound instead of colliding.

### `coordination.deployBatching`

| | |
|---|---|
| **Where** | `.uap.json` |
| **Type** | boolean |
| **Default** | `true` |

Batches git/deploy actions across agents to avoid conflicting concurrent pushes.

**Recommendation:** Keep on for multi-agent setups.

## Orchestrator & hands-free

<a id="orchestration"></a>Long-task autonomy: decompose, resume, and loop-to-100%.

### `attention.graceSecs`

| | |
|---|---|
| **Where** | `.uap.json` |
| **Type** | number |
| **Default** | `300` |

Grace window before the AFK auto-decider may adopt an attention item's recorded safe default (`uap attention sweep`, also swept at session start). Items without a safe default escalate instead.

**Recommendation:** 300s (five minutes) is long enough for a present operator to intercede and short enough that an unattended run never stalls on an ask. Raise for high-stakes decisions, 0 adopts immediately.

### `UAP_ATTENTION_GRACE_SECS`

| | |
|---|---|
| **Where** | shell env |
| **Type** | number |
| **Default** | `300` |

Runtime override for the attention grace window; caps at 86,400 (24h).

**Recommendation:** Use inline for a one-off long mission; set the project config key instead for a standing value.

### `UAP_ATTENTION_OFF`

| | |
|---|---|
| **Where** | shell env |
| **Type** | boolean |
| **Default** | `false` |

Kill switch for the attention rail: `1` disables enqueue, sweep, AND list end-to-end (the queue file stays; nothing new is asked, nothing is auto-decided, no hint prints).

**Recommendation:** Leave unset. Use inline when the queue is misbehaving; the rail is fail-open everywhere so a broken store never blocks work.

### `UAP_ATTENTION_QUEUE`

| | |
|---|---|
| **Where** | shell env |
| **Type** | string |
| **Default** | `` |

Pins the attention queue to an explicit FILE. Default: the MAIN checkout's `.uap/attention.json`, so the dashboard, the CLI, and session hooks in any worktree share ONE queue.

**Recommendation:** Tests and non-standard layouts only; unset means the default shared-per-checkout root.

### `handsfree.enabled`

| | |
|---|---|
| **Where** | `.uap.json` |
| **Type** | boolean |
| **Default** | `false` |

Forces any model to keep working until a multi-epic completion ledger is 100% done, instead of stopping early.

**Recommendation:** Enable for large autonomous builds; leave off for interactive/exploratory sessions.

### `handsfree.intensity`

| | |
|---|---|
| **Where** | `.uap.json` |
| **Type** | enum (gentle \| normal \| aggressive) |
| **Default** | `normal` |

How hard hands-free pushes back against early stops before the ledger is complete.

**Recommendation:** `normal` for most work; `aggressive` for unattended overnight runs; `gentle` if the model over-persists on dead ends.

### `UAP_HANDSFREE_STAGNATION_LIMIT`

| | |
|---|---|
| **Where** | shell env |
| **Type** | number |
| **Default** | `8` |

Consecutive no-progress turns before hands-free breaks the loop instead of pushing on.

**Recommendation:** Lower (e.g. 5) if runs waste turns stuck; raise for genuinely long-horizon tasks.

## Reactor (auto-apply)

<a id="reactor"></a>Per-prompt injection of the matching experts, skills, and patterns.

### `reactor.enabled`

| | |
|---|---|
| **Where** | `.uap.json` |
| **Type** | boolean |
| **Default** | `true` |

Per-prompt injection of the experts, skills, and patterns that match what you just asked, so relevant capability is on the bench before the agent starts.

**Recommendation:** Keep on. Disable only to debug prompt bloat or measure the reactor's own contribution.

## Design system

<a id="design"></a>DESIGN.md interrogation and the hard token gate for UI work.

### `design.enabled`

| | |
|---|---|
| **Where** | `.uap.json` |
| **Type** | boolean |
| **Default** | `false` |

Turns on DESIGN.md: the agent interrogates and lints UI work against your design brief.

**Recommendation:** Enable for any project with a UI so design work starts from intent, not a guess.

### `design.tokenGate`

| | |
|---|---|
| **Where** | `.uap.json` |
| **Type** | boolean |
| **Default** | `false` |

Hard-blocks UI edits that hardcode off-token colors or off-scale spacing.

**Recommendation:** Enable once your DESIGN.md tokens are stable, it keeps the UI on-system automatically.

## Engineering principles

<a id="principles"></a>How code should be written, and the backward-compatibility stance.

### `principles.enabled`

| | |
|---|---|
| **Where** | `.uap.json` |
| **Type** | boolean |
| **Default** | `true` |

Applies the engineering principles (simplest sufficient implementation, reuse over reinvention, no stopgaps, prior art first) to generated code.

**Recommendation:** Leave on. Turn it off only if your project has its own conflicting house style.

### `principles.compat`

| | |
|---|---|
| **Where** | `.uap.json` |
| **Type** | enum (ask \| preserve \| remove) |
| **Default** | `ask` |

Backward-compatibility stance. `remove` deletes obsolete paths outright; `preserve` keeps them working and migrates callers; `ask` (default) prompts once per session instead of guessing.

**Recommendation:** Leave on `ask` unless the project's answer is settled. `remove` is for side projects, on anything published it tells the agent to delete migration paths.

### `principles.maturity`

| | |
|---|---|
| **Where** | `.uap.json` |
| **Type** | enum (ask \| greenfield \| production) |
| **Default** | `ask` |

What breaking a caller costs. `production` adds caveats about existing callers and dependency cost; `greenfield` states the rules absolutely.

**Recommendation:** Set `production` for anything with real users; `greenfield` for a fresh side project.

### `principles.injectDeliver`

| | |
|---|---|
| **Where** | `.uap.json` |
| **Type** | boolean |
| **Default** | `true` |

Injects the compact principles block into deliver prompts, so generated code follows them rather than only the agent preamble.

**Recommendation:** Leave on. Disable only if you are tight on prompt budget with a small-context model.

## Worktree workflow

<a id="worktree"></a>Branch-per-feature isolation and auto-cleanup.

### `worktrees.enabled`

| | |
|---|---|
| **Where** | `.uap.json` |
| **Type** | boolean |
| **Default** | `true` |

Branch-per-feature isolation: edits happen in `.worktrees/NNN-slug/`, never the working tree, with auto-PR.

**Recommendation:** Keep on for any team or multi-agent workflow; it is the safety net against clobbering `main`.

### `worktrees.branchPrefix`

| | |
|---|---|
| **Where** | `.uap.json` |
| **Type** | string |
| **Default** | `feature/` |

Prefix for auto-created worktree branches.

**Recommendation:** Match your team's branch convention (e.g. `feat/`, `fix/`).

### `worktrees.autoCleanup`

| | |
|---|---|
| **Where** | `.uap.json` |
| **Type** | boolean |
| **Default** | `true` |

Removes a worktree automatically once its branch is merged/unchanged.

**Recommendation:** Keep on to avoid a pile of stale worktrees.

## Inference proxy tuning

<a id="proxy"></a>Guardrails and context limits for a local model behind the proxy.

### `PROXY_CONTEXT_WINDOW`

| | |
|---|---|
| **Where** | `.uap/proxy.env` |
| **Type** | number |
| **Default** | `65536` |

The context window the proxy advertises/enforces for the local model. Must match the server's KV allocation.

**Recommendation:** Set to your llama.cpp per-slot context size. Too high overflows KV; too low truncates history.

### `PROXY_CONCURRENCY_LIMIT`

| | |
|---|---|
| **Where** | `.uap/proxy.env` |
| **Type** | number |
| **Default** | `null` |

Max concurrent upstream generations the proxy admits before queuing.

**Recommendation:** Match to the server's parallel slots so the proxy queues instead of overloading the model.

### `PROXY_LOOP_BREAKER`

| | |
|---|---|
| **Where** | `.uap/proxy.env` |
| **Type** | boolean |
| **Default** | `true` |

Breaks no-progress generation loops by forcing a single non-streaming call.

**Recommendation:** Keep on for local models, it is a core reliability guardrail.

### `PROXY_STUCK_BREAK`

| | |
|---|---|
| **Where** | `.uap/proxy.env` |
| **Type** | boolean |
| **Default** | `true` |

When the model self-reports "stuck" but keeps repeating the same failing tool, releases it to a prose exit.

**Recommendation:** Keep on for local models; harmless for cloud models (rarely triggers).

### `PROXY_RECON_CONVERGENCE_THRESHOLD`

| | |
|---|---|
| **Where** | `.uap/proxy.env` |
| **Type** | number |
| **Default** | `40` |

After this many read-only (no-write) turns, the proxy forces synthesis/`deliver` so the model stops exploring forever.

**Recommendation:** 40 is balanced; lower it (e.g. 20) if local sessions over-explore before writing.

### `PROXY_RECIPE`

| | |
|---|---|
| **Where** | `.uap/proxy.env` |
| **Type** | enum (auto \| single \| confidence \| fusion \| ratings \| remom) |
| **Default** | `auto` |

The serving recipe the proxy applies (mirror of `recipes.recipe`, consumed by the proxy process).

**Recommendation:** Keep in sync with `recipes.recipe`; `uap setup`/`uap config` write both.

### `realtimeAdapt.enabled`

| | |
|---|---|
| **Where** | `.uap.json` |
| **Type** | boolean |
| **Default** | `true` |

Real-time flag adaptation (LLM Self-Tuning P4): the reactor emits per-session adjustments from live signals (tool-failure/quality/context/RECON) so the proxy can escalate or converge mid-session. This is the effective master switch, off means no signal is emitted.

**Recommendation:** Leave on. It is conservative (emits only when a live signal breaches a threshold) and is the effective master switch, disabling it turns the whole feature off regardless of the proxy side.

### `PROXY_REALTIME_ADAPT`

| | |
|---|---|
| **Where** | `.uap/proxy.env` |
| **Type** | boolean |
| **Default** | `true` |

Proxy side of real-time adaptation: whether the serving proxy honors a fresh adaptation signal per request. Auto-on; harmless when no emitter is running (no signal to honor).

**Recommendation:** Leave on. Set `false` only to make the proxy ignore adaptation signals even when the reactor emits them.

## Sandbox & session authority

<a id="sandbox"></a>Kernel-enforced agent boundaries: the bubblewrap floor, per-session grants, and the network egress boundary.

### `PROXY_SOCKET`

| | |
|---|---|
| **Where** | `.uap/proxy.env` |
| **Type** | string |
| **Default** | `` |

AF_UNIX socket the inference proxy serves IN ADDITION to its TCP port, a permission-gated (0600) model-path choke point for sandboxed and multi-user setups (unset = off).

**Recommendation:** Set in .uap/proxy.env to the checkout's `.uap/proxy.sock` on shared boxes; leave unset for single-user loopback setups.

### `UAP_PROXY_SOCKET`

| | |
|---|---|
| **Where** | shell env |
| **Type** | string |
| **Default** | `` |

Where `uap proxy connect` looks for the proxy socket when re-serving it on local TCP (default: the checkout's `.uap/proxy.sock`).

**Recommendation:** Leave unset (the default covers the standard layout); set only when the proxy socket lives elsewhere.

### `UAP_SANDBOX_NET`

| | |
|---|---|
| **Where** | shell env |
| **Type** | enum (shared \| off) |
| **Default** | `shared` |

Default network mode for `uap sandbox`: shared (normal network) or off (own network namespace with nothing up, the kernel egress boundary; model access impossible by design). Strictly `shared` or `off`: any other value fails loud (exit 2), never a silent downgrade to shared.

**Recommendation:** Leave shared; use `--net off` per-run for untrusted code, evals, and data-only work.

### `UAP_SANDBOX_GRANTS`

| | |
|---|---|
| **Where** | shell env |
| **Type** | string |
| **Default** | `` |

Pins the per-session sandbox grant ledger to an explicit FILE. Default: the MAIN checkout's `.uap/sandbox-grants.json`, so every surface shares ONE consent ledger.

**Recommendation:** Tests and non-standard layouts only; unset means the default shared-per-checkout ledger.

### `UAP_SANDBOX_GRANTS_OFF`

| | |
|---|---|
| **Where** | shell env |
| **Type** | boolean |
| **Default** | `false` |

Kill switch for the grant ledger: `1` resolves zero grants (no extra writable holes). The sandbox itself and its kernel boundary are unaffected.

**Recommendation:** Leave unset. Inline use only, when the ledger is misbehaving, the safe direction is always least authority.

### `UAP_SANDBOX_WORKDIR`

| | |
|---|---|
| **Where** | shell env |
| **Type** | string |
| **Default** | `` |

Workdir `uap sandbox` makes writable (default: cwd). Refused when over-broad ($HOME, /, /home).

**Recommendation:** Leave unset in hooks (cwd is right); set when the sandboxed command must run from elsewhere.

### `UAP_SANDBOX_ALLOW`

| | |
|---|---|
| **Where** | shell env |
| **Type** | string |
| **Default** | `` |

Extra writable paths, colon-separated, UNRECORDED authority, honored for compatibility. Every use is named in the audit trail and the launch banner, and entries get the same plan-time realpath re-check recorded grants get: an entry resolving to `/`, `/home`, or `$HOME` is refused loudly, and a symlink entry binds its resolved target, not the link.

**Recommendation:** Prefer `uap sandbox grant <path> --session <id> --reason "..."` (recorded, TTL-bounded, revocable); use this only in throwaway scripts.

### `UAP_SANDBOX_AUDIT`

| | |
|---|---|
| **Where** | shell env |
| **Type** | string |
| **Default** | `` |

Pins the sandbox audit trail (JSONL, one line per grant/revoke/sandbox-run) to an explicit FILE. Default: `.uap/sandbox-audit.jsonl` at the main checkout root.

**Recommendation:** Leave unset; ship the default trail to your audit tooling.

### `UAP_SANDBOX_ANCHOR_DIR`

| | |
|---|---|
| **Where** | shell env |
| **Type** | string |
| **Default** | `` |

Pins the DIRECTORY holding the consent-ledger trust anchors (one 0600 JSON per checkout, the tamper-evidence hash of the sanitized ledger). Default: `$XDG_STATE_HOME/uap/sandbox-anchors` (or `~/.local/state/uap/sandbox-anchors`), OUTSIDE the checkout's write reach by design.

**Recommendation:** Tests and non-standard layouts only; leave unset so the anchor stays outside the tree it vouches for.

## Dashboard

<a id="dashboard"></a>The live analytics server and its mutation token.

### `UAP_DASHBOARD_TOKEN`

| | |
|---|---|
| **Where** | shell env |
| **Type** | string |
| **Default** | `null` |
| **Secret** | yes, never store in `.uap.json` |

The token required for dashboard policy-mutation routes (enable/disable/stage/level). Read routes stay open.

**Recommendation:** Set a strong token if the dashboard binds beyond localhost (`--host 0.0.0.0`); otherwise a generated per-session token is used.

### `UAP_DASH_REFRESH_MS`

| | |
|---|---|
| **Where** | shell env |
| **Type** | number |
| **Default** | `2000` |

Dashboard data refresh interval in milliseconds (floor 250).

**Recommendation:** 2000 is fine; lower for a more live feel at higher CPU cost.

### `proxy.dashboard`

| | |
|---|---|
| **Where** | `.uap.json` |
| **Type** | boolean |
| **Default** | `true` |

Ride-along dashboard: `uap proxy ensure|start` also starts (or adopts) `uap dashboard serve`, and release/stop tears it down under the same ownership rules, so a session gets monitoring without running a second command. Only takes effect where the proxy itself runs (hooks gate on proxy.autostart).

**Recommendation:** Leave on. Turn off if you prefer to run `uap dash serve` yourself, or the port is spoken for.

### `UAP_PROXY_DASHBOARD`

| | |
|---|---|
| **Where** | shell env |
| **Type** | boolean |
| **Default** | `true` |

Force the ride-along dashboard on (1/on/true) or off (0/off/false). Wins over .uap.json proxy.dashboard.

**Recommendation:** Use for one-off overrides; prefer `uap proxy dashboard on|off` for a durable project setting.

### `UAP_DASH_PORT`

| | |
|---|---|
| **Where** | shell env |
| **Type** | number |
| **Default** | `3847` |

Port the ride-along dashboard binds and is probed on (1-65535). Does not change `uap dash serve --port`.

**Recommendation:** Change only on a port clash; keep it consistent across sessions so adoption works.

### `UAP_DASH_HOST`

| | |
|---|---|
| **Where** | shell env |
| **Type** | string |
| **Default** | `localhost` |

Interface the ride-along dashboard binds. `0.0.0.0` exposes it beyond this machine.

**Recommendation:** Keep localhost. Bind wider only behind a trusted network, and set UAP_DASHBOARD_TOKEN when you do.

### `UAP_DASH_HEALTH_WAIT_MS`

| | |
|---|---|
| **Where** | shell env |
| **Type** | number |
| **Default** | `10000` |

How long `uap proxy ensure` waits for the ride-along dashboard to serve before giving up.

**Recommendation:** Lower it if session start feels slow on a cold dashboard; the proxy is unaffected either way.

## Token & time optimization

<a id="optimization"></a>Context budgets, caching, batching, and parallelism.

### `costOptimization.enabled`

| | |
|---|---|
| **Where** | `.uap.json` |
| **Type** | boolean |
| **Default** | `true` |

Enables token budgets, response caching, and embedding batching to cut token spend.

**Recommendation:** Keep on, it is free savings with no quality cost.

### `timeOptimization.parallelExecution.maxParallelDroids`

| | |
|---|---|
| **Where** | `.uap.json` |
| **Type** | number |
| **Default** | `4` |

Max expert droids run in parallel during a task.

**Recommendation:** Match to host capacity; 4 is a safe default.

## General

<a id="general"></a>Project metadata and CLI behavior.

### `project.defaultBranch`

| | |
|---|---|
| **Where** | `.uap.json` |
| **Type** | string |
| **Default** | `main` |

The branch PRs target and worktrees branch from.

**Recommendation:** Set to your repo's default branch (`main` or `master`).

### `UAP_NO_SELF_UPDATE`

| | |
|---|---|
| **Where** | shell env |
| **Type** | boolean |
| **Default** | `false` |

Disables the automatic global-CLI version check/self-update on `uap setup`.

**Recommendation:** Set in CI or pinned environments where you manage the UAP version yourself.

---

*Not every environment variable UAP reads is a first-class setting, the inference proxy alone exposes ~130 `PROXY_*` tuning knobs. The registry surfaces the high-impact, commonly-tuned ones; see the proxy source (`tools/agents/scripts/anthropic_proxy.py`) for the full set.*
