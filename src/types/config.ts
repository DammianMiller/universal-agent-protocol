import { z } from 'zod';

export const PlatformSchema = z.object({
  enabled: z.boolean().default(true),
  // Per-platform memory budget overrides (for small-context models)
  shortTermMax: z.number().optional(), // Override ShortTermMemory.maxEntries
  searchResults: z.number().optional(), // Max semantic search results to inject
  sessionMax: z.number().optional(), // Max session memory entries to retain
  patternRag: z.boolean().optional(), // Enable pattern RAG for this platform
});

export const ShortTermMemorySchema = z.object({
  enabled: z.boolean().default(true),
  // Desktop: SQLite path
  path: z.string().default('./agents/data/memory/short_term.db'),
  // Web: IndexedDB database name (optional - if set, uses web template)
  webDatabase: z.string().optional(),
  /**
   * Rolling window size for short-term recall.
   *
   * Was 50, which is a handful of hours of work: prune() runs after EVERY
   * write, so a session's learnings evicted each other before anyone could
   * recall them. 500 holds a realistic working history while keeping SQLite
   * queries fast. Durability is not this number's job — that is long-term
   * (Qdrant) storage, which every `uap memory store` now also writes to.
   */
  maxEntries: z.number().default(500),
  // Force desktop mode even if webDatabase is set
  forceDesktop: z.boolean().optional(),
});

export const GitHubMemoryBackendSchema = z.object({
  enabled: z.boolean().default(false),
  repo: z.string().optional(), // e.g., "owner/repo"
  token: z.string().optional(), // GitHub PAT (can also use GITHUB_TOKEN env var)
  path: z.string().default('.uap/memory'), // Path in repo
  branch: z.string().default('main'),
});

export const QdrantCloudBackendSchema = z.object({
  enabled: z.boolean().default(false),
  url: z.string().optional(), // e.g., "https://xyz.qdrant.io"
  apiKey: z.string().optional(), // Can also use QDRANT_API_KEY env var
  collection: z.string().default('agent_memory'),
});

/**
 * NEW: Serverless Qdrant configuration for cost optimization.
 * Supports lazy-start local instance or cloud serverless.
 */
export const QdrantServerlessSchema = z.object({
  enabled: z.boolean().default(false),
  mode: z.enum(['lazy-local', 'cloud-serverless', 'hybrid']).default('lazy-local'),
  // Lazy-local settings
  lazyLocal: z
    .object({
      dockerImage: z.string().default('qdrant/qdrant:latest'),
      port: z.number().default(6333),
      dataDir: z.string().default('./agents/data/qdrant'),
      autoStart: z.boolean().default(true),
      autoStop: z.boolean().default(true),
      idleTimeoutMs: z.number().default(300000), // 5 minutes
      healthCheckIntervalMs: z.number().default(30000), // 30 seconds
    })
    .optional(),
  // Cloud serverless settings
  cloudServerless: z
    .object({
      provider: z
        .enum(['qdrant-cloud', 'aws-lambda', 'cloudflare-workers'])
        .default('qdrant-cloud'),
      url: z.string().optional(),
      apiKey: z.string().optional(),
      region: z.string().default('us-east-1'),
      // Cold start optimization
      keepWarm: z.boolean().default(false),
      warmIntervalMs: z.number().default(240000), // 4 minutes
    })
    .optional(),
  // Hybrid mode: use local for dev, cloud for prod
  hybrid: z
    .object({
      useLocalInDev: z.boolean().default(true),
      useCloudInProd: z.boolean().default(true),
      envDetection: z.enum(['NODE_ENV', 'UAP_ENV', 'auto']).default('auto'),
    })
    .optional(),
  // Fallback to in-memory if all backends fail
  fallbackToMemory: z.boolean().default(true),
});

export const LongTermMemorySchema = z.object({
  enabled: z.boolean().default(true),
  // `chroma`, `pinecone` and `serverless` were accepted here but never
  // implemented — no backend ever read them, so selecting one silently did
  // nothing. Dropped rather than left as a choice that cannot work.
  //
  // `.catch` is the migration, and it is load-bearing: loadUapConfig() runs
  // AgentContextConfigSchema.parse() inside a try/catch that returns null for
  // the WHOLE config on any failure. Without this, one stale `"provider":
  // "chroma"` would not just reset that field — it would blank every setting
  // in .uap.json silently. An unknown value now falls back to the default.
  provider: z
    .enum(['qdrant', 'github', 'qdrant-cloud', 'none'])
    .default('qdrant')
    .catch('qdrant'),
  endpoint: z.string().optional(),
  collection: z.string().default('agent_memory'),
  embeddingModel: z.string().default('all-MiniLM-L6-v2'),
  // New backend-specific configs
  github: GitHubMemoryBackendSchema.optional(),
  qdrantCloud: QdrantCloudBackendSchema.optional(),
  // NEW: Serverless config
  serverless: QdrantServerlessSchema.optional(),
});

/**
 * Pattern RAG configuration.
 * Instead of embedding all patterns statically in CLAUDE.md (~12K tokens),
 * indexes them in a Qdrant collection and queries on-demand per task,
 * injecting only the top-N relevant patterns (~800 tokens).
 */
export const PatternRagSchema = z.object({
  enabled: z.boolean().default(false),
  collection: z.string().default('agent_patterns'),
  embeddingModel: z.string().default('all-MiniLM-L6-v2'),
  vectorSize: z.number().default(384),
  scoreThreshold: z.number().default(0.35),
  topK: z.number().default(2),
  // Script paths for indexing/querying
  indexScript: z.string().default('./agents/scripts/index_patterns_to_qdrant.py'),
  queryScript: z.string().default('./agents/scripts/query_patterns.py'),
  // Source file for pattern extraction (backward compat)
  sourceFile: z.string().default('CLAUDE.md'),
  // Additional source files to scan (AGENTS.md, etc.)
  sourceFiles: z.array(z.string()).optional(),
  // Directory containing skill files to scan (e.g. .claude/skills)
  skillsDir: z.string().optional(),
  // Max body chars to inject per pattern (token budget control)
  maxBodyChars: z.number().default(400),
});

export const MemorySchema = z.object({
  shortTerm: ShortTermMemorySchema.optional(),
  longTerm: LongTermMemorySchema.optional(),
  patternRag: PatternRagSchema.optional(),
});

export const WorktreeSchema = z.object({
  enabled: z.boolean().default(true),
  directory: z.string().default('.worktrees'),
  branchPrefix: z.string().default('feature/'),
  autoCleanup: z.boolean().default(true),
  // Hard-block edits outside worktrees (hooks + worktree-required policy).
  // Separate from `enabled`: a project may support worktrees without mandating them.
  enforce: z.boolean().default(true),
});

export const DroidSchema = z.object({
  name: z.string(),
  template: z.string().optional(),
  description: z.string().optional(),
  model: z.string().default('inherit'),
  tools: z.union([z.string(), z.array(z.string())]).optional(),
});

export const CommandSchema = z.object({
  name: z.string(),
  template: z.string().optional(),
  description: z.string().optional(),
  argumentHint: z.string().optional(),
});

export const TemplateSectionsSchema = z.object({
  memorySystem: z.boolean().default(true),
  browserUsage: z.boolean().default(true),
  decisionLoop: z.boolean().default(true),
  worktreeWorkflow: z.boolean().default(true),
  troubleshooting: z.boolean().default(true),
  augmentedCapabilities: z.boolean().default(true),
  pipelineOnly: z.boolean().default(false), // Enforce pipeline-only infrastructure policy
  benchmark: z.boolean().default(false), // Enable benchmark mode with domain-specific patterns
});

export const TemplateSchema = z.object({
  extends: z.string().default('default'),
  sections: TemplateSectionsSchema.optional(),
});

export const ProjectSchema = z.object({
  name: z.string(),
  description: z.string().optional(),
  defaultBranch: z.string().default('main'),
});

/**
 * NEW: Cost optimization settings.
 */
export const CostOptimizationSchema = z.object({
  enabled: z.boolean().default(true),
  // Token budget management
  tokenBudget: z
    .object({
      maxTemplateTokens: z.number().default(8000),
      maxMemoryQueryTokens: z.number().default(2000),
      maxContextTokens: z.number().default(12000),
      warningThreshold: z.number().default(0.8), // Warn at 80% usage
    })
    .optional(),
  // Embedding batch optimization
  embeddingBatching: z
    .object({
      enabled: z.boolean().default(true),
      batchSize: z.number().default(10),
      maxDelayMs: z.number().default(5000),
    })
    .optional(),
  // LLM call reduction
  llmCallReduction: z
    .object({
      cacheResponses: z.boolean().default(true),
      cacheTtlMs: z.number().default(3600000), // 1 hour
      deduplicateQueries: z.boolean().default(true),
    })
    .optional(),
});

/**
 * NEW: Time optimization settings for deployments.
 */
export const TimeOptimizationSchema = z.object({
  enabled: z.boolean().default(true),
  // Dynamic batch windows
  batchWindows: z
    .object({
      commit: z.number().default(30000),
      push: z.number().default(5000),
      merge: z.number().default(10000),
      workflow: z.number().default(5000),
      deploy: z.number().default(60000),
    })
    .optional(),
  // Parallel execution
  parallelExecution: z
    .object({
      enabled: z.boolean().default(true),
      maxParallelDroids: z.number().default(4),
      maxParallelWorkflows: z.number().default(3),
    })
    .optional(),
  // Pre-warming
  prewarming: z
    .object({
      enabled: z.boolean().default(false),
      prewarmServices: z.array(z.string()).default(['qdrant']),
    })
    .optional(),
});

/**
 * Model configuration for multi-model architecture
 */
export const ModelConfigSchema = z.object({
  id: z.string(),
  name: z.string(),
  provider: z.enum(['anthropic', 'openai', 'ollama', 'custom']),
  apiModel: z.string(),
  endpoint: z.string().optional(),
  apiKeyEnvVar: z.string().optional(),
  maxContextTokens: z.number().default(128000),
  costPer1MInput: z.number().optional(),
  costPer1MOutput: z.number().optional(),
  capabilities: z.array(z.string()).default([]),
});

// Multi-Model Architecture schemas — canonical definitions in models/types.ts
// Re-exported here for backward compatibility with config consumers
import {
  RoutingRuleSchema as _RoutingRuleSchema,
  MultiModelConfigSchema as _MultiModelConfigSchema,
} from '../models/types.js';
export const RoutingRuleSchema = _RoutingRuleSchema;
export const MultiModelSchema = _MultiModelConfigSchema;

/**
 * Agent Execution Feature Flags.
 *
 * Each feature was trialled in Harbor Terminal-Bench benchmarks with Qwen3.5 35B/3B.
 * Defaults are set to the proven-effective subset. Features marked as harmful for
 * small models are disabled by default but can be enabled for larger models.
 *
 * Evidence-based defaults (13 benchmark runs, 10 tasks each):
 *   EFFECTIVE (default ON):
 *     - domainHints: +20% pass rate (biggest single lever)
 *     - prependNotReplaceLoopBreaker: +10% vs replace-style breaker
 *     - preExecutionHooks: +10% (file backups, tool installs)
 *     - lowTemperature: reduces stochastic variation
 *     - gccFlagMutation: transparent fix, no regression
 *
 *   NEUTRAL/SITUATIONAL (default OFF):
 *     - webSearch: 0% value measured, wastes tool budget (49 calls, 0 attributable passes)
 *     - preExecWebResearch: search results never read by agent
 *     - verifierAwareTesting: marginal, adds instruction length
 *
 *   HARMFUL FOR SMALL MODELS (default OFF):
 *     - reflectionCheckpoints: regressed 40% -> 20% (confuses small models)
 *     - progressiveBudgetPressure: regressed (adds noise to conversation)
 *     - outputDiffStrategySwitch: regressed (injects strategy text)
 *     - cwdInjection: broke bash commands (echo prefix interferes)
 */
export const AgentExecutionSchema = z.object({
  // === PROVEN EFFECTIVE (default ON) ===

  /** Domain-specific hints in CLAUDE.md routed by task classification.
   *  Biggest single lever: +20% pass rate. */
  domainHints: z.boolean().default(true),

  /** Loop breaker that PREPENDS warnings but never replaces commands.
   *  Agent's work always executes. +10% vs replace-style. */
  prependNotReplaceLoopBreaker: z.boolean().default(true),

  /** Pre-execution hooks: file backups, tool installs, state protection.
   *  Runs before agent starts. +10% pass rate. */
  preExecutionHooks: z.boolean().default(true),

  /** Low temperature (0.15) for deterministic results.
   *  Reduces stochastic variation between runs. */
  lowTemperature: z.boolean().default(true),

  /** Temperature value when lowTemperature is enabled. */
  temperature: z.number().default(0.15),

  /** Proxy-level gcc flag reordering (-lm after source files).
   *  Transparent to model, no regression risk. */
  gccFlagMutation: z.boolean().default(true),

  /** Escape hatch: reset loop detection after N consecutive warnings.
   *  Prevents the loop breaker from permanently blocking productive work. */
  loopEscapeHatch: z.boolean().default(true),

  /** Number of consecutive loop warnings before escape hatch triggers. */
  loopEscapeThreshold: z.number().default(3),

  // === NEUTRAL / SITUATIONAL (default OFF) ===

  /** Web search via SearXNG when agent is stuck.
   *  Measured: 49 search calls across 4 runs, 0 attributable passes.
   *  The model uses search as procrastination, not learning.
   *  Enable for larger models (70B+) that can synthesize search results. */
  webSearch: z.boolean().default(false),

  /** SearXNG endpoint URL for web search. */
  webSearchEndpoint: z.string().default('http://127.0.0.1:8888'),

  /** Pre-execution web research: search online before agent starts.
   *  Results cached in /app/tmp/web_research.txt.
   *  Measured: agent rarely reads the file. Enable for larger models. */
  preExecWebResearch: z.boolean().default(false),

  /** Extract verifier test assertions and save for agent to read.
   *  Marginal value, adds instruction length. Enable for complex tasks. */
  verifierAwareTesting: z.boolean().default(false),

  // === HARMFUL FOR SMALL MODELS (default OFF) ===
  // Enable these ONLY for models with 13B+ active parameters.

  /** Inject reflection checkpoints every N calls into conversation.
   *  HARMFUL: regressed Qwen3.5 from 40% to 20%. Confuses small models. */
  reflectionCheckpoints: z.boolean().default(false),

  /** Reflection interval (calls between checkpoints). */
  reflectionInterval: z.number().default(15),

  /** Progressive budget phases (exploration/execution/verification/emergency).
   *  HARMFUL: adds noise to conversation for small models. */
  progressiveBudgetPressure: z.boolean().default(false),

  /** Inject strategy alternatives when output-diff detected.
   *  HARMFUL: small models lose task context from injected text. */
  outputDiffStrategySwitch: z.boolean().default(false),

  /** Prepend [CWD: /path] to every bash call.
   *  HARMFUL: echo prefix breaks command chaining in some containers. */
  cwdInjection: z.boolean().default(false),

  // === BUDGET SETTINGS ===

  /** Soft budget: stop forcing tool_choice after this many calls. */
  softBudget: z.number().default(35),

  /** Hard budget: strip tools entirely after this many calls. */
  hardBudget: z.number().default(50),

  /** tool_choice value to force during normal operation. */
  toolChoiceForce: z.enum(['required', 'auto', 'none']).default('required'),
});

// Agent collaboration auto-activation.
//   auto   = activate the collaboration board/coordination guidance when a
//            multi-agent or collaboration-shaped context is detected (default)
//   always = always surface it
//   off    = never auto-surface (manual `uap coord`/`uap challenge` only)
export const CollaborationSchema = z.object({
  mode: z.enum(['auto', 'always', 'off']).default('auto'),
});

// Model-slot concurrency: cap concurrent model calls to the inference backend's
// real slot capacity so multi-agent fan-out doesn't exhaust it.
export const ModelConcurrencySchema = z.object({
  slots: z.number().int().positive().optional(), // explicit slot count (skips probe)
  headroom: z.number().int().nonnegative().optional(), // reserve N slots
  endpoint: z.string().optional(), // inference base URL for /slots probing
  adaptive: z.boolean().optional(), // enable AIMD backpressure
});

// Serving-layer recipes (vLLM-SR style): Confidence / Fusion / Ratings / ReMoM
// run behind the proxy. Consumed by the Python proxy via PROXY_* env, emitted to
// .uap/proxy.env by `uap setup`. The escalation judge MUST be a model distinct
// from the primary to add lift (a same-model judge was measured to add none).
export const RecipesSchema = z.object({
  enabled: z.boolean().default(false),
  recipe: z.enum(['auto', 'single', 'confidence', 'fusion', 'ratings', 'remom']).default('auto'),
  confidenceThreshold: z.number().min(0).max(1).default(0.5),
  fusionN: z.number().int().min(2).max(6).default(3),
  allowSelfJudge: z.boolean().default(false),
  // Escalation/judge backend. apiKey is NEVER stored here (secret) -- it is
  // written to .uap/proxy.env only.
  judge: z
    .object({
      model: z.string().optional(),
      endpoint: z.string().optional(),
    })
    .optional(),
});

// Delivery enforcement + runtime gates. enforcement/localMode map to the
// UAP_ENFORCE_DELIVERY / UAP_DELIVER_LOCAL_MODE env consumed by the policy gate
// and are emitted to .uap/proxy.env; runtimeVerify tracks the Stop-hook that runs
// `uap verify` at session end.
export const DeliverySchema = z.object({
  // `escalate`: direct edits land; deliver is the escalation point (after
  // repeated gate failures, per-file churn, or a whole-module write).
  enforcement: z.enum(['block', 'advisory', 'off', 'escalate']).default('block'),
  localMode: z.enum(['advisory', 'deliver', 'block', 'escalate']).default('advisory'),
  runtimeVerify: z.boolean().default(false),
  // User-path validation gate: the delivered artifact must pass its critical
  // user journeys through the REAL client (headless browser / HTTP / CLI)
  // before deliver may claim DELIVERED. ON BY DEFAULT ('block');
  // UAP_USER_VALIDATION=0 downgrades to advisory for one run (the env var is
  // self-protect-blocked so the model cannot persist it).
  userValidation: z.enum(['block', 'advisory', 'off']).default('block'),
  // Edit fast-path budgets (hooks/fastpath_gate.py). How much un-routed change
  // a single file may accumulate before the next edit must go through deliver.
  //
  // Here rather than env-only because the right number is a PROJECT decision —
  // how big the work is, what a deliver cycle costs on the local executor — and
  // env-only meant only whoever launched the agent could set it, with the
  // choice leaving no trace in the repo.
  //
  // DELIBERATELY `.optional()` with no `.default()`: a default would be
  // materialised into every config the loader round-trips, turning an unset
  // budget into a written-down one nobody chose. Absent means "use the hook's
  // own default" (240 / 800 / 6). The environment still overrides both.
  /**
   * Run the feature-gated cargo check inside a container (see
   * verifier-ladder's dockerCargoRung). OFF unless asked for: a non-default
   * feature gates a module in 32% of real registry crates, and this pulls an
   * image and compiles a workspace every time the ladder runs.
   */
  maxRunMinutes: z.number().optional(),
  dockerFeatureCheck: z.boolean().optional(),
  trivialEditChars: z.number().int().min(0).optional(),
  cumulativeChars: z.number().int().min(0).optional(),
  cumulativeEdits: z.number().int().min(0).optional(),
  // Escalate-mode budgets (enforcement/localMode = 'escalate'). Optional for
  // the same reason as the fast-path budgets above: absent means the
  // enforcer's own defaults (2 failures / 10 edits / 6000 chars).
  escalateAfterFailures: z.number().int().min(0).optional(),
  escalateAfterEdits: z.number().int().min(0).optional(),
  escalateAfterConsecutiveFileEdits: z.number().int().min(0).optional(),
  complexEditChars: z.number().int().min(0).optional(),
  autoEscalate: z.union([z.boolean(), z.enum(['on', 'off'])]).optional(),
  maxCriticPasses: z.number().int().min(0).max(5).optional(),
  criticMinScore: z.number().min(0).max(10).optional(),
  // G1 (deliver-hardening 2026-07-13): model routing is a PROJECT decision,
  // so it lives in config — authoritative over ambient env (same pattern as
  // delivery.enforcement): a stale UAP_DELIVER_MODEL/UAP_DELIVER_ROUTING in a
  // launching shell cannot silently steer a money-critical repo onto the
  // weakest local model. An explicit CLI flag (--model/--routing) still wins.
  // `criticality` is the shorthand: money→cost-tiered, normal→sonnet-5-tiered,
  // sandbox→no tier routing (the local qwen default applies ONLY here).
  model: z.string().optional(),
  routing: z.string().optional(),
  criticality: z.enum(['money', 'normal', 'sandbox']).optional(),
  // B1 (deliver-hardening 2026-07-13): project-DECLARED completion gates.
  // Detection (package.json, Cargo.toml, …) is heuristic and npm-centric; a
  // polyglot repo's real contract (docker buildx for apps/api/**, an OpenAPI
  // generator --check for handler files) could never be required because no
  // detector knew it existed. Declared gates merge with and OUTRANK detected
  // ones (same id replaces). `scope` is metadata for mission-scoped gate
  // relevance; `cwd` runs the gate in a sub-directory. `cmd` is split on
  // whitespace with quote handling — use `bash -lc '…'` for pipes/redirects.
  // The web artifact the delivery gates must drive, relative to the project
  // root — a directory holding the entry page, or the page itself. Declared
  // because detection cannot know which of several HTML trees a repo ships:
  // scanning for the shallowest page hands the gate a gitignored scratch
  // dashboard in a monorepo whose app lives in `apps/web`, and the gate then
  // reports confident failures about a page the author never meant to ship.
  webEntry: z.string().optional(),
  gates: z
    .array(
      z.object({
        id: z.string().min(1),
        name: z.string().optional(),
        cmd: z.string().min(1),
        cwd: z.string().optional(),
        scope: z.array(z.string()).optional(),
        required: z.boolean().default(true),
        tier: z
          .enum(['fast', 'runtime', 'integration', 'deploy-dev', 'final', 'ci', 'deploy-staging', 'deploy-prod'])
          .optional(),
        timeoutSec: z.number().int().positive().optional(),
      })
    )
    .optional(),
});

// DESIGN.md integration (interrogate/lint + reactor design guidance + token gate).
export const DesignSchema = z.object({
  enabled: z.boolean().default(false),
  tokenGate: z.boolean().default(false),
});

// Reactor: per-prompt capability/skill/pattern injection. On by default; a
// wizard opt-out writes enabled:false which the react CLI honours.
export const ReactorSchema = z.object({
  enabled: z.boolean().default(true),
});

// Engineering principles injected into agent + deliver prompts.
//
// `compat`/`maturity` default to 'ask' rather than to an answer: "remove
// obsolete paths" is right for a side project and destructive on a published
// one, so it is resolved per project per session by asking (see
// src/principles/stance.ts). Readers that report the CURRENT setting must use
// loadUapConfigRaw — through this schema an unset key parses as 'ask', which is
// correct as behaviour but must never be shown back as a choice the user made.
export const PrinciplesSchema = z.object({
  enabled: z.boolean().default(true),
  compat: z.enum(['ask', 'preserve', 'remove']).default('ask'),
  maturity: z.enum(['ask', 'greenfield', 'production']).default('ask'),
  /** Include the compact principles section in deliver prompts. */
  injectDeliver: z.boolean().default(true),
});

// Maximum-fidelity mode. `max` flips every verification default to its
// strongest setting (raised verifier floor, acceptance judge required,
// blocking vision review, fail-CLOSED visual gate) so a delivery is accepted
// only when it is built, runs, LOOKS right, and matches the spec. The
// UAP_FIDELITY env var overrides this at runtime. vision* configure the
// vision-capable endpoint used for aesthetic review (default: the local model).
export const FidelitySchema = z.object({
  mode: z.enum(['standard', 'max']).default('standard'),
  /** Vision model id for aesthetic screenshot review (OpenAI-compat, image_url). */
  visionModel: z.string().optional(),
  /** Vision endpoint base URL (e.g. http://127.0.0.1:8080/v1). */
  visionEndpoint: z.string().optional(),
  /** Minimum aesthetic score (0–10) a UI must reach under `max` before it blocks. */
  visionMinScore: z.number().min(0).max(10).default(6),
  /**
   * Whether a low aesthetic score BLOCKS under `max`, or is reported only.
   * Defaults to advisory: the judge has been measured returning confident
   * findings that are false against the frame it graded, so it reviews rather
   * than gates until it can substantiate what it reports.
   */
  visionBlocking: z.enum(['advisory', 'block']).default('advisory'),
  /** Keep approved screenshots as regression baselines and block on visual drift. */
  visualBaselines: z.boolean().default(true),
  /**
   * Reference target anchoring the vision critique (U-B): an image, an image
   * directory, or a video of a comparable flagship build. Frames are extracted
   * and the judged artifact is scored AGAINST that bar (ambition and craft),
   * rather than in a vacuum.
   */
  reference: z.string().optional(),
});

export const AgentContextConfigSchema = z.object({
  $schema: z.string().optional(),
  version: z.string().default('1.0.0'),
  project: ProjectSchema,
  platforms: z
    .object({
      claudeCode: PlatformSchema.optional(),
      factory: PlatformSchema.optional(),
      vscode: PlatformSchema.optional(),
      opencode: PlatformSchema.optional(),
      codex: PlatformSchema.optional(),
    })
    .optional(),
  memory: MemorySchema.optional(),
  worktrees: WorktreeSchema.optional(),
  droids: z.array(DroidSchema).optional(),
  commands: z.array(CommandSchema).optional(),
  template: TemplateSchema.optional(),
  // NEW: Optimization settings
  costOptimization: CostOptimizationSchema.optional(),
  timeOptimization: TimeOptimizationSchema.optional(),
  // NEW: Multi-model architecture settings
  multiModel: MultiModelSchema.optional(),
  // Agent execution feature flags (benchmark-proven defaults)
  agentExecution: AgentExecutionSchema.optional(),
  // Agent collaboration auto-activation (board/coordination/challenge guidance)
  collaboration: CollaborationSchema.optional(),
  // Model-slot concurrency budget (don't exhaust inference slots)
  modelConcurrency: ModelConcurrencySchema.optional(),
  // Serving-layer recipes + escalation judge (proxy-consumed via .uap/proxy.env)
  recipes: RecipesSchema.optional(),
  // Delivery enforcement + runtime verify gates
  delivery: DeliverySchema.optional(),
  // DESIGN.md integration
  design: DesignSchema.optional(),
  // Reactor per-prompt injection (on by default)
  reactor: ReactorSchema.optional(),
  // Engineering principles (rule-1 stance asked per project per session)
  principles: PrinciplesSchema.optional(),
  // Maximum-fidelity mode (raised gates + always-on visual/vision verification)
  fidelity: FidelitySchema.optional(),
  // Real-time flag adaptation (LLM Self-Tuning P4) — auto-on; set enabled:false
  // to opt out. No zod default so an absent key isn't fabricated as `true`.
  realtimeAdapt: z.object({ enabled: z.boolean() }).partial().optional(),
  // Pattern reinforcement learning configuration
  patternRL: z
    .object({
      enabled: z.boolean().default(false),
      dbPath: z.string().default('./agents/data/memory/reinforcement.db'),
    })
    .optional(),
});

export type AgentContextConfig = z.infer<typeof AgentContextConfigSchema>;
export type MultiModelConfig = z.infer<typeof MultiModelSchema>;
export type Platform =
  | 'claudeCode'
  | 'factory'
  | 'vscode'
  | 'opencode'
  | 'codex'
  | 'claudeWeb'
  | 'factoryWeb';
export type Droid = z.infer<typeof DroidSchema>;
export type Command = z.infer<typeof CommandSchema>;
export type QdrantServerlessConfig = z.infer<typeof QdrantServerlessSchema>;
export type PatternRagConfig = z.infer<typeof PatternRagSchema>;
export type CostOptimizationConfig = z.infer<typeof CostOptimizationSchema>;
export type TimeOptimizationConfig = z.infer<typeof TimeOptimizationSchema>;
export type AgentExecutionConfig = z.infer<typeof AgentExecutionSchema>;
