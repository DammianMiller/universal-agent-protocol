#!/usr/bin/env node

import { Command, Option } from 'commander';
import chalk from 'chalk';
import { registerConfigCommands } from '../cli/config-command.js';
import { existsSync, readFileSync } from 'fs';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
// Lazy import helpers - commands are loaded on-demand to reduce startup time (~10x faster --help)
// Each command module is only imported when its action handler is invoked.
const lazy = {
  init: () => import('../cli/init.js').then((m) => m.initCommand),
  analyze: () => import('../cli/analyze.js').then((m) => m.analyzeCommand),
  generate: () => import('../cli/generate.js').then((m) => m.generateCommand),
  memory: () => import('../cli/memory.js').then((m) => m.memoryCommand),
  continuity: () => import('../cli/continuity.js').then((m) => m.continuityCommand),
  worktree: () => import('../cli/worktree.js').then((m) => m.worktreeCommand),
  mergeQueue: () => import('../cli/merge-queue.js').then((m) => m.mergeQueueCommand),
  mergeGate: () => import('../cli/merge-gate.js').then((m) => m.mergeGateCommand),
  sync: () => import('../cli/sync.js').then((m) => m.syncCommand),
  droids: () => import('../cli/droids.js').then((m) => m.droidsCommand),
  coord: () => import('../cli/coord.js').then((m) => m.coordCommand),
  agent: () => import('../cli/agent.js').then((m) => m.agentCommand),
  deploy: () => import('../cli/deploy.js').then((m) => m.deployCommand),
  syndicate: () => import('../cli/syndicate.js').then((m) => m.syndicateCommand),
  syndicateInstall: () => import('../cli/syndicate-install.js').then((m) => m.installCommand),
  connect: () => import('../cli/connect.js').then((m) => m.connectCommand),
  task: () => import('../cli/task.js').then((m) => m.taskCommand),
  incident: () => import('../cli/incident.js').then((m) => m.incidentCommand),
  model: () => import('../cli/model.js').then((m) => m.registerModelCommands),
  mcpRouter: () => import('../cli/mcp-router.js').then((m) => m.mcpRouterCommand),
  dashboard: () => import('../cli/dashboard.js').then((m) => m.dashboardCommand),
  clients: () => import('../cli/clients.js').then((m) => m.clientsCommand),
  hooks: () => import('../cli/hooks.js'),
  patterns: () => import('../cli/patterns.js').then((m) => m.patternsCommand),
  skill: () => import('../cli/skill.js').then((m) => m.skillCommand),
  setup: () => import('../cli/setup.js').then((m) => m.setupCommand),
  setupMcpRouter: () => import('../cli/setup-mcp-router.js').then((m) => m.setupMcpRouter),
  printingPress: () => import('../cli/printing-press.js'),
  compliance: () => import('../cli/compliance.js').then((m) => m.complianceCommand),
  schemaDiff: () => import('../cli/schema-diff.js').then((m) => m.registerSchemaDiffCommand),
  toolCalls: () => import('../cli/tool-calls.js').then((m) => m.toolCallsCommand),
  policy: () => import('../cli/policy.js').then((m) => m.registerPolicyCommands),
  expertRoute: () => import('../cli/expert-route.js').then((m) => m.expertRouteCommand),
  react: () => import('../cli/react.js').then((m) => m.reactCommand),
  harness: () => import('../cli/harness.js').then((m) => m.harnessCommand),
  selfHarness: () => import('../cli/self-harness.js').then((m) => m.selfHarnessCommand),
  ideate: () => import('../cli/ideate.js').then((m) => m.ideateCommand),
  deliver: () => import('../cli/deliver.js').then((m) => m.deliverCommand),
  verify: () => import('../cli/verify.js').then((m) => m.verifyCommand),
  interaction: () => import('../cli/interaction.js').then((m) => m.interactionCommand),
  orchestratorToggle: () => import('../cli/orchestrator-toggle.js').then((m) => m.orchestratorToggleCommand),
  handsfree: () => import('../cli/handsfree.js').then((m) => m.handsfreeCommand),
  workflow: () => import('../cli/workflow.js').then((m) => m.workflowCommand),
  eta: () => import('../cli/eta.js').then((m) => m.etaCommand),
  diff: () => import('../cli/diff.js').then((m) => m.diffCommand),
  proxy: () => import('../cli/proxy.js').then((m) => m.proxyCommand),
  benchPaired: () => import('../cli/bench.js').then((m) => m.benchPairedCommand),
  benchReport: () => import('../cli/bench-report.js').then((m) => m.benchReportCommand),
  tune: () => import('../cli/self-tuning.js').then((m) => m.tuneCommand),
  sandbox: () => import('../cli/sandbox.js').then((m) => m.sandboxCommand),
  design: () => import('../cli/design.js').then((m) => m.designCommand),
  quality: () => import('../cli/quality.js').then((m) => m.qualityCommand),
  supervise: () => import('../cli/supervise.js').then((m) => m.superviseCommand),
  mission: () => import('../cli/mission.js').then((m) => m.missionCommand),
  orch: () => import('../cli/orch.js').then((m) => m.orchPollCommand),
  classify: () => import('../cli/classify.js').then((m) => m.classifyCommand),
  doctor: () => import('../cli/doctor.js').then((m) => m.doctorCommand),
  loops: () => import('../cli/loops.js').then((m) => m.loopsCommand),
  inference: () => import('../cli/inference.js').then((m) => m.inferenceHealthCommand),
  models: () => import('../cli/models.js').then((m) => m.modelsCommand),
  review: () => import('../cli/review.js').then((m) => m.reviewCommand),
  principles: () => import('../cli/principles.js').then((m) => m.principlesCommand),
  challenge: () => import('../cli/challenge.js').then((m) => m.challengeCommand),
  fidelity: () => import('../cli/fidelity.js').then((m) => m.fidelityCommand),
  plan: () => import('../cli/plan.js').then((m) => m.planCommand),
  self: () => import('../cli/self.js').then((m) => m.selfCommand),
  attention: () => import('../cli/attention.js').then((m) => m.attentionCommand),
  telemetry: () => import('../cli/telemetry.js').then((m) => m.telemetryCommand),
};

// Type alias for hooks target (used in action handlers). Mirrors ALL_TARGETS
// in src/cli/hooks.ts — keep in sync.
type HooksTarget =
  | 'claude'
  | 'factory'
  | 'cursor'
  | 'vscode'
  | 'opencode'
  | 'codex'
  | 'forgecode'
  | 'omp'
  | 'hermes'
  | 'gambit';

// Read version from package.json
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const packageJson = JSON.parse(readFileSync(join(__dirname, '../../package.json'), 'utf-8'));

const program = new Command();

program
  .name('uap')
  .description('Universal AI agent memory system for Claude Code, Factory.AI, VSCode, and OpenCode')
  .version(packageJson.version);

program
  .command('init')
  .description('Initialize agent context in the current project')
  .option(
    '-p, --platform <platforms...>',
    'Target platforms (claude, factory, vscode, opencode, omp, all)',
    ['all']
  )
  .option('--web', 'Generate AGENT.md for web platforms (claude.ai, factory.ai)')
  .option('--no-memory', 'Skip memory system setup')
  .option('--no-worktrees', 'Skip worktree workflow setup')
  .option('--patterns', 'Enable pattern RAG setup (auto-detected by default)')
  .option('--no-patterns', 'Skip pattern RAG setup')
  .option(
    '--pipeline-only',
    'Enforce pipeline-only infrastructure changes (no direct kubectl/terraform)'
  )
  .option(
    '--systemd-services',
    'Optionally scaffold user systemd services for llama.cpp and anthropic proxy'
  )
  .option('-f, --force', 'Overwrite existing configuration')
  .action(async (options) => {
    const cmd = await lazy.init();
    await cmd(options);
  });

program
  .command('setup')
  .description('Guided one-command setup (arrow-key wizard by default): init + services + patterns, with instruction-file backup and custom-content extraction into policies/skills')
  .option(
    '-p, --platform <platforms...>',
    'Target platforms (claude, factory, vscode, opencode, omp, cline, codex, aider, continue, windsurf, zed, copilot, jetbrains, swe-agent, all)',
    ['all']
  )
  .option('--no-patterns', 'Skip pattern RAG setup')
  .option('--no-memory', 'Skip memory system setup')
  .option('--no-self-update', 'Skip the automatic UAP CLI version check / self-update (also UAP_NO_SELF_UPDATE=1)')
  .option('--non-interactive', 'Run the scripted (non-guided) setup; also used automatically on CI / non-TTY')
  .option('-y, --yes', 'Alias for --non-interactive (accept defaults, no prompts)')
  .option('--no-backup', 'Do not back up agent instruction files before modifying them')
  .option('--no-extract', 'Do not detect/extract custom instruction content into policies/skills')
  .option('--extract-auto', 'In non-interactive mode, auto-extract custom content (default: report only)')
  .option(
    '--profile <name>',
    'Setup profile bundle: recommended | maximum | minimal | custom (custom = baseline + the `uap config` expert configurator exposing every setting + policy selection)'
  )
  .option(
    '--systemd-services',
    'Optionally scaffold user systemd services for llama.cpp and anthropic proxy'
  )
  .option(
    '-d, --project-dir <path>',
    'Target project directory (defaults to current working directory)'
  )
  .option('-i, --interactive', 'Run the guided wizard (now the default; kept for back-compat)')
  .action(async (options) => {
    (await lazy.setup())(options);
  });

program
  .command('proxy [subcommand] [value]')
  .description('Reference-counted, session-scoped proxy + dashboard lifecycle: ensure | release | status | start | stop | restart | enable | disable | dashboard [on|off] | connect --socket <path>')
  .option('--client <id>', 'Client/session id (defaults to session env or parent pid)')
  .option('--client-pid <n>', 'Long-lived agent pid for liveness (hooks pass $PPID)')
  .option('--port <n>', 'Proxy port (default 4000 / $PROXY_PORT)')
  .option('--socket <path>', 'connect: proxy AF_UNIX socket (default $UAP_PROXY_SOCKET)')
  .option('--ready-file <path>', 'connect: touch this file once the relay is listening (readiness handshake)')
  .option('--allow-anyone', 'connect: accept that the relay re-serves the 0600 socket on TCP — while it runs, EVERY local user can reach the model path')
  .option('--quiet', 'Suppress output (used by hooks)')
  .option('--if-enabled', 'No-op unless .uap.json proxy.autostart is true (hook-safe)')
  .option('--json', 'Machine-readable status output')
  .option('--no-dashboard', 'Do not start the ride-along dashboard for this invocation')
  .action(async (subcommand, value, options) => {
    await (await lazy.proxy())(subcommand, { ...options, value });
  });

program
  .command('analyze')
  .description('Analyze project structure and generate metadata')
  .option('-o, --output <format>', 'Output format (json, yaml, md)', 'json')
  .option('--save', 'Save analysis to .uap.analysis.json')
  .action(async (options) => {
    (await lazy.analyze())(options);
  });

program
  .command('integrity')
  .description('Harness integrity events (skip-permissions relaunches, harness config mutations) — advisory telemetry, never blocking')
  .addCommand(
    new Command('session-scan')
      .description('Diff harness config snapshots + scan the process table for gateless-flag relaunches; append integrity events; banner when found')
      .option('--quiet', 'Print nothing when clean')
      .option('--json', 'Machine-readable event list')
      .action(async (options) => {
        (await import('../cli/integrity.js')).integrityCommand('session-scan', options);
      })
  );

program
  .command('sandbox')
  .description(
    'Run a command with a kernel-enforced workdir boundary (bubblewrap): only the ' +
      'current dir + scratch are writable, so writes outside fail at the kernel — the ' +
      'boundary --dangerously-skip-permissions cannot bypass. Optional P4 authorities: ' +
      '`--net off` cuts the network namespace entirely (kernel egress boundary), ' +
      'and per-session writable holes come from the consent ledger ' +
      '(uap sandbox grant <path> --session <id> --reason "..." | grants | revoke <id>). ' +
      'Usage: uap sandbox [--session <id>] [--net shared|off] -- <command> [args...]',
  )
  .argument('[command...]', 'Command to run sandboxed (prefix with -- to pass its flags through)')
  .option('--session <id>', 'Session id the grant ledger is scoped to (default $UAP_SESSION_ID)')
  .option('--net <mode>', 'Network mode: shared (default) or off (kernel egress boundary — no network at all)')
  .option('--ttl <secs>', 'grant: seconds before the grant expires (default 8h, cap 7d)')
  .option('--reason <why>', 'grant: WHY this authority is consented (required)')
  .option('--json', 'grants: machine-readable list')
  .allowUnknownOption(true)
  .action(async (command: string[], options: Record<string, unknown>) => {
    await (await lazy.sandbox())(command || [], options);
  });

program
  .command('generate')
  .description('Generate or update CLAUDE.md and related files')
  .option('-f, --force', 'Overwrite existing files without confirmation')
  .option('-d, --dry-run', 'Show what would be generated without writing')
  .option('-p, --platform <platform>', 'Generate for specific platform only')
  .option('--template <template>', 'Template to use (default or custom)')
  .option('--sections <sections>', 'Comma-separated sections to include')
  .option('--web', 'Generate AGENT.md for web platforms (claude.ai, factory.ai)')
  .option(
    '--pipeline-only',
    'Enforce pipeline-only infrastructure changes (no direct kubectl/terraform)'
  )
  .action(async (options) => {
    (await lazy.generate())(options);
  });

program
  .command('memory')
  .description('Manage agent memory system')
  .addCommand(
    new Command('status').description('Show memory system status').action(async () => {
      (await lazy.memory())('status');
    })
  )
  .addCommand(
    new Command('recall-health')
      .description('Probe recall health: exit 1 + degradation banner when the semantic tier is down (loud degradation, not silent keyword fallback)')
      .option('--quiet', 'Print nothing when healthy (the degradation banner still shows when degraded)')
      .action(async (options) => {
        (await lazy.memory())('recall-health', options);
      })
  )
  .addCommand(
    new Command('start')
      .description('Start memory services (Qdrant container)')
      .action(async () => {
        (await lazy.memory())('start');
      })
  )
  .addCommand(
    new Command('stop').description('Stop memory services').action(async () => {
      (await lazy.memory())('stop');
    })
  )
  .addCommand(
    new Command('query')
      .description('Query long-term memory')
      .argument('<search>', 'Search term')
      .option('-n, --limit <number>', 'Max results', '10')
      .option('-k, --top-k <number>', 'Alias for --limit', '10')
      .option('-t, --threshold <number>', 'Minimum similarity score (0-1)', '0.35')
      .option(
        '--active',
        'Active reconstruction: traverse the cue-tag-content graph while reasoning and prune weak paths, instead of one passive top-k pull (also UAP_MEMORY_ACTIVE=1)'
      )
      .option('--steps <number>', 'Max reconstruction steps when --active (default 5)')
      .action(async (search, options) => {
        (await lazy.memory())('query', { search, ...options });
      })
  )
  .addCommand(
    new Command('graph')
      .description('Cue-tag-content memory graph that active reconstruction traverses')
      .argument('[action]', 'build | status', 'status')
      .option('--rebuild', 'Re-ingest every source instead of building incrementally')
      .option('-n, --limit <number>', 'Max short-term entries to ingest', '2000')
      .action(async (action, options) => {
        (await lazy.memory())(action === 'build' ? 'graph-build' : 'graph-status', options);
      })
  )
  .addCommand(
    new Command('store')
      .description('Store a memory (applies write gate unless --force)')
      .argument('<content>', 'Memory content')
      .option('-t, --tags <tags>', 'Comma-separated tags')
      .option('-i, --importance <number>', 'Importance score (1-10)', '5')
      .option('-f, --force', 'Bypass write gate (store without quality check)')
      .action(async (content, options) => {
        (await lazy.memory())('store', { content, ...options });
      })
  )
  .addCommand(
    new Command('bridge')
      .description("Hijack each coding agent's native memory file (Claude MEMORY.md, AGENTS.md, GEMINI.md, Cursor, Copilot) to point at UAP's unified memory")
      .option('--all', 'Also write files for agents not currently detected')
      .action(async (options) => {
        (await lazy.memory())('bridge', options);
      })
  )
  .addCommand(
    new Command('sync-files')
      .description(
        'Embed Claude Code memory topic files (~/.claude/projects/<cwd>/memory/*.md) into Qdrant so they are recall-able via query'
      )
      .option('--dir <path>', 'Memory directory (default: the Claude Code project memory dir for cwd)')
      .action(async (options) => {
        (await lazy.memory())('sync-files', options);
      })
  )
  .addCommand(
    new Command('prepopulate')
      .description('Prepopulate memory from documentation and git history')
      .option('--docs', 'Import from documentation only')
      .option('--git', 'Import from git history only')
      .option('-n, --limit <number>', 'Limit git commits to analyze', '500')
      .option('--since <date>', 'Only analyze commits since date (e.g., "2024-01-01")')
      .option('-v, --verbose', 'Show detailed output')
      .action(async (options) => {
        (await lazy.memory())('prepopulate', options);
      })
  )
  .addCommand(
    new Command('promote')
      .description('Review and promote daily log entries to working/semantic memory')
      .action(async (options) => {
        (await lazy.memory())('promote', options);
      })
  )
  .addCommand(
    new Command('outcomes')
      .description('Aggregate recorded deliver outcomes per model (proof-plan O1, descriptive)')
      .option('--json', 'Emit the machine-readable dataset (rows, aggregates, coverage)')
      .action(async (options) => {
        (await lazy.memory())('outcomes', options);
      })
  )
  .addCommand(
    new Command('correct')
      .description('Correct a memory (propagates across all tiers, marks old as superseded)')
      .argument('<search>', 'Search term to find the memory to correct')
      .option('-c, --correction <text>', 'The corrected content')
      .option('-r, --reason <reason>', 'Reason for correction')
      .action(async (search, options) => {
        (await lazy.memory())('correct', { search, ...options });
      })
  )
  .addCommand(
    new Command('maintain')
      .description('Run maintenance: decay, prune stale, archive old, remove duplicates')
      .option('-v, --verbose', 'Show detailed output')
      .action(async (options) => {
        (await lazy.memory())('maintain', options);
      })
  );

const appendContinuityOption = (value: string, previous: string[] = []): string[] => [...previous, value];

function continuityWriteCommand(action: 'record' | 'checkpoint'): Command {
  return new Command(action)
    .description(action === 'record'
      ? 'Record a complete explicit continuity checkpoint'
      : 'Merge explicit state and append evidenced verified steps')
    .option('--input <path>', 'Read a JSON checkpoint from a file, or - for stdin')
    .option('--json <json>', 'Read a JSON checkpoint from this argument')
    .option('--session-id <id>', 'Session id (defaults to the harness session environment)')
    .option('--objective <text>', 'Current objective')
    .option('--artifact-path <path>', 'Artifact path stored as data only')
    .option('--worktree <path>', 'Worktree path stored as data only')
    .option('--branch <name>', 'Branch name')
    .option('--requirement <id=status>', 'Requirement status; repeatable', appendContinuityOption)
    .option('--verified-step <step|verdict|evidence>', 'Explicit verified step; repeatable', appendContinuityOption)
    .option('--pending-job <job>', 'Pending job; repeatable', appendContinuityOption)
    .option('--pending-intent <intent>', 'Pending intent; repeatable', appendContinuityOption)
    .option('--current-defect <text>', 'Current defect')
    .option('--next-action <text>', 'Next action stored as untrusted data')
    .option('--quiet', 'Suppress the saved-path message')
    .action(async (options) => {
      await (await lazy.continuity())(action, options);
    });
}

program
  .command('continuity')
  .description('Persist and restore explicit, data-only session continuity')
  .addCommand(continuityWriteCommand('record'))
  .addCommand(continuityWriteCommand('checkpoint'))
  .addCommand(
    new Command('rehydrate')
      .description('Print the latest escaped checkpoint without opening artifacts or running commands')
      .option('--session-id <id>', 'Session id, or latest when omitted')
      .option('--quiet', 'Suppress output (always fail-open)')
      .action(async (options) => {
        await (await lazy.continuity())('rehydrate', options);
      })
  );

// Pattern RAG Commands
program
  .command('patterns')
  .description('Manage pattern RAG (on-demand pattern retrieval via Qdrant)')
  .addCommand(
    new Command('status')
      .description('Show pattern RAG status and collection info')
      .action(async () => {
        (await lazy.patterns())('status');
      })
  )
  .addCommand(
    new Command('index')
      .description('Index patterns from CLAUDE.md into Qdrant')
      .option('-v, --verbose', 'Show detailed output')
      .action(async (options) => {
        (await lazy.patterns())('index', options);
      })
  )
  .addCommand(
    new Command('query')
      .description('Query patterns by task description')
      .argument('<search>', 'Task description to match')
      .option('-n, --top <number>', 'Number of results', '2')
      .option('--min-score <number>', 'Minimum similarity score', '0.35')
      .option('--format <format>', 'Output format (text, json, context)', 'text')
      .action(async (search, options) => {
        (await lazy.patterns())('query', { search, ...options });
      })
  )
  .addCommand(
    new Command('generate')
      .description('Generate Python index/query scripts from config')
      .option('-f, --force', 'Overwrite existing scripts')
      .action(async (options) => {
        (await lazy.patterns())('generate', options);
      })
  );

program
  .command('worktree')
  .description('Manage git worktrees')
  .addCommand(
    new Command('create')
      .description('Create a new worktree for a feature')
      .argument('<slug>', 'Feature slug (e.g., add-user-auth)')
      .option('-f, --from <branch>', 'Base branch (defaults to the fetched origin/<default>)')
      .option('-d, --description <description>', 'Optional worktree description')
      .option('--no-fetch', 'Skip fetching the base branch (offline)')
      .action(async (slug, options) => {
        // commander maps `--no-fetch` to options.fetch === false
        (await lazy.worktree())('create', { slug, ...options, noFetch: options.fetch === false });
      })
  )
  .addCommand(
    new Command('list').description('List all worktrees').action(async () => {
      (await lazy.worktree())('list');
    })
  )
  .addCommand(
    new Command('pr')
      .description('Create PR from worktree')
      .argument('<id>', 'Worktree ID')
      .option('--draft', 'Create as draft PR')
      .action(async (id, options) => {
        (await lazy.worktree())('pr', { id, ...options });
      })
  )
  .addCommand(
    new Command('finish')
      .description('Sync, merge PR, and auto-cleanup worktree')
      .argument('<id>', 'Worktree ID')
      .action(async (id) => {
        (await lazy.worktree())('finish', { id });
      })
  )
  .addCommand(
    new Command('cleanup')
      .description('Remove worktree and delete branch')
      .argument('<id>', 'Worktree ID')
      .action(async (id) => {
        (await lazy.worktree())('cleanup', { id });
      })
  )
  .addCommand(
    new Command('ensure')
      .description('Check if working inside a worktree')
      .option('--strict', 'Exit with code 1 if not in a worktree (for use as a gate)')
      .action(async (options) => {
        (await lazy.worktree())('ensure', { strict: options.strict });
      })
  )
  .addCommand(
    new Command('sync')
      .description('Merge the latest integration branch into a worktree (mid-flight re-base)')
      .option('-i, --id <id>', 'Worktree ID (defaults to the current directory)')
      .option('-a, --all', 'Sync every worktree')
      .action(async (options) => {
        (await lazy.worktree())('sync', { id: options.id, all: options.all ?? false });
      })
  )
  .addCommand(
    new Command('hygiene')
      .description('Report drift, unmerged work, and stale worktrees')
      .option('-b, --brief', 'One-line advisory (for session banners)')
      .action(async (options) => {
        (await lazy.worktree())('hygiene', { brief: options.brief ?? false });
      })
  )
  .addCommand(
    new Command('prune')
      .description('Prune stale worktrees older than specified days')
      .option('-o, --older-than <days>', 'Only prune worktrees older than N days', '30')
      .option('-f, --force', 'Skip confirmation prompt')
      .option('-n, --dry-run', 'Preview without making changes')
      .action(async (options) => {
        (await lazy.worktree())('prune', {
          olderThan: parseInt(options.olderThan, 10),
          force: options.force ?? false,
          dryRun: options.dryRun ?? false,
        });
      })
  );

program
  .command('merge')
  .description('Serialized landing of concurrent agent PRs')
  .addCommand(
    new Command('queue')
      .description('Land open PRs one at a time, re-syncing impacted PRs after each merge')
      .option('-n, --dry-run', 'Show the landing order without merging (default behaviour)')
      .option('-y, --yes', 'Actually merge — without this the queue only prints its plan')
      .option('-l, --limit <n>', 'Land at most N PRs (default 10)')
      .option('--force', 'Land even when checks are not green')
      .action(async (options) => {
        const parsedLimit = options.limit ? Number.parseInt(options.limit, 10) : undefined;
        if (options.limit && !Number.isFinite(parsedLimit)) {
          console.error(`Invalid --limit: ${options.limit}`);
          process.exitCode = 1;
          return;
        }
        (await lazy.mergeQueue())({
          dryRun: options.dryRun ?? false,
          yes: options.yes ?? false,
          limit: parsedLimit,
          force: options.force ?? false,
        });
      })
  )
  .addCommand(
    new Command('gate')
      .description('Run the deterministic merge gate for a mission (provenance + green recompute + sorry-delta + gate-infra)')
      .argument('<missionId>', 'Mission id from `uap mission list`')
      .option('-r, --project-root <path>', 'Project root (default: cwd)')
      .option('-b, --base <ref>', 'Base ref to diff against (default: master)')
      .option('--allow-gate-infra', 'Acknowledge deliberate gate-infrastructure changes in this diff')
      .option('--json', 'Print the findings as JSON')
      .action(async (missionId: string, options) => {
        (await lazy.mergeGate())(missionId, {
          ...(options.projectRoot ? { projectRoot: options.projectRoot } : {}),
          ...(options.base ? { base: options.base } : {}),
          ...(options.allowGateInfra ? { allowGateInfra: true } : {}),
          ...(options.json ? { json: true } : {}),
        });
      })
  );

program
  .command('sync')
  .description('Sync configuration between platforms')
  .option('--from <platform>', 'Source platform (claude, factory, vscode, opencode)')
  .option('--to <platform>', 'Target platform(s)')
  .option('--dry-run', 'Preview changes without writing files')
  .action(async (options) => {
    (await lazy.sync())(options);
  });

program
  .command('droids')
  .description('Manage custom droids/agents')
  .addCommand(
    new Command('list').description('List all droids').action(async () => {
      (await lazy.droids())('list');
    })
  )
  .addCommand(
    new Command('add')
      .description('Add a new droid')
      .argument('<name>', 'Droid name')
      .option('-t, --template <template>', 'Use built-in template')
      .action(async (name, options) => {
        (await lazy.droids())('add', { name, ...options });
      })
  )
  .addCommand(
    new Command('import')
      .description('Import droids from another platform')
      .argument('<path>', 'Path to import from')
      .action(async (path) => {
        (await lazy.droids())('import', { path });
      })
  )
  .addCommand(
    new Command('validate')
      .description('Validate droid files against capability-router expectations')
      .option('-q, --quiet', 'Suppress report output (exit code only)')
      .action(async (options) => {
        (await lazy.droids())('validate', options);
      })
  );

program
  .command('expert-route')
  .description('Recommend an expert droid chain for a task description')
  .argument('<description...>', 'Task description (quoted or space-separated)')
  .option('-f, --files <files...>', 'Affected file paths to refine routing')
  .option('--json', 'Emit JSON instead of a human-readable report')
  .action(async (descriptionParts: string[], options) => {
    const description = descriptionParts.join(' ');
    const cmd = await lazy.expertRoute();
    await cmd(description, options);
  });

// Reactor: dynamic UAP capability resolution for harness adapters
program
  .command('react')
  .description('Resolve dynamic UAP capabilities (experts/skills/patterns) for an event; emits JSON')
  .option('--event <event>', 'Lifecycle event: user-prompt|session-start|pre-tool|post-tool|stop|session-end')
  .option('--prompt <text>', 'Prompt text (when not piping a JSON payload on stdin)')
  .option('-f, --files <files...>', 'Changed files (routing signal)')
  .option('--inject-threshold <n>', 'Min confidence to inject (default 0.30)')
  .option('--auto-spawn-threshold <n>', 'Min confidence to auto-spawn an expert (default 0.80)')
  .option('--auto-spawn-types <types>', 'Comma-separated task-type whitelist for auto-spawn')
  .option('--max-inject-chars <n>', 'Inject character budget (default 1200)')
  .option('--surfaced <keys>', 'Comma-separated keys already injected this session (dedup)')
  .action(async (options) => {
    const cmd = await lazy.react();
    await cmd(options);
  });

// DESIGN.md integration — auto-interrogate existing UI + guide new UI on-token
program
  .command('design')
  .description('DESIGN.md integration: interrogate existing UI, lint, sync the token gate, guide new UI')
  .argument('[subcommand]', 'interrogate | sync | lint | diff | context | check')
  .argument('[target]', 'Positional target file (lint/check) — same as --file')
  .option('-d, --project-dir <path>', 'Project directory (default: cwd)')
  .option('-o, --out <path>', 'Output path for interrogate (default: DESIGN.md)')
  .option('--force', 'Overwrite an existing DESIGN.md')
  .option('--json', 'Emit machine-readable JSON')
  .option('-f, --file <path>', 'Target file (lint/check) or "old,new" (diff)')
  .action(async (subcommand, target, options) => {
    // Allow `uap design lint DESIGN.md` (positional) as well as `--file`.
    if (target && !options.file) options.file = target;
    const cmd = await lazy.design();
    await cmd(subcommand, options);
  });

// Capacity doctor — per-service budget/headroom policy with GREEN/RED/DARK health
program
  .command('doctor')
  .description('Capacity policy report: probe declared services against budgets (GREEN/RED/DARK)')
  .option('-d, --project-dir <path>', 'Project directory (default: cwd)')
  .option('--policy <path>', 'Explicit capacity policy path (default: config/capacity-policy.json, then ~/.config/uap/)')
  .option('--json', 'Emit machine-readable JSON')
  .option('--strict', 'Exit 1 when any service is RED or DARK (CI/monitor gating)')
  .action(async (options) => {
    const cmd = await lazy.doctor();
    await cmd(options);
  });

// Loop incidents — the lockstep guardrail's ledger: which sessions looped an
// identical failing call, how the ladder escalated, and the ideate/deliver
// handoff that turns a broken loop into a resolution task.
program
  .command('loops')
  .description('Loop incidents recorded by the proxy lockstep guardrail')
  .argument('[id]', 'list index or fingerprint prefix — show one incident with its escalation handoff')
  .option('--limit <n>', 'how many recent incidents to list', '10')
  .option('--json', 'Emit machine-readable JSON')
  .option('--steer', 'Emit the recurring-hazard digest for session context (silent when no class repeats)')
  .option('--file <path>', 'Ledger path (default: $UAP_LOOP_INCIDENTS or ~/.config/uap/loop-incidents.jsonl)')
  .action(async (id, options) => {
    const cmd = await lazy.loops();
    await cmd(id, options);
  });

// Inference health — the questions `doctor` cannot answer, because nothing is
// down: throughput decaying over a long-lived process, checkpoints too few to
// track a growing conversation, KV pinned at its lowest quality tier.
program
  .command('inference')
  .description('Inference-stack health: throughput decay, checkpoint reuse, KV pressure')
  .argument('[subcommand]', 'health (default)', 'health')
  .option('--server-unit <unit>', 'systemd user unit for the inference server')
  .option('--proxy-unit <unit>', 'systemd user unit for the proxy (timeout counting)')
  .option('--url <url>', 'inference server base URL (default: http://127.0.0.1:8080)')
  .option('--since <expr>', 'journalctl --since window (default: the server process start)')
  .option('--until <expr>', 'journalctl --until bound — analyse a PAST incident window')
  .addOption(new Option('--backend <kind>', 'Force a backend instead of auto-detecting from /metrics').choices(['auto', 'llamacpp', 'strata']))
  .option('--strata-log <path>', 'Strata serve log (default: $UAP_STRATA_LOG) — the process-lifetime sample source')
  .option('--json', 'Emit machine-readable JSON')
  .option('--strict', 'Exit 1 when health is WARN or RED (CI/monitor gating)')
  .action(async (subcommand, options) => {
    if (subcommand && subcommand !== 'health') {
      console.error(`unknown subcommand '${subcommand}' — supported: health`);
      process.exitCode = 1;
      return;
    }
    const cmd = await lazy.inference();
    await cmd(options);
  });

// Tool-call corpus evidence — the reproducible era/failure-class report the
// write-path uplift rounds measure with (see src/cli/telemetry.ts). The
// corpus is rolling-capped, so a report is a snapshot, not a ledger.
program
  .command('telemetry')
  .description('Tool-call corpus: era/failure-class report + droid session ingest')
  .argument('[subcommand]', 'report (default) | ingest-droid', 'report')
  .argument('[paths...]', 'session .jsonl paths (ingest-droid)', [])
  .option('--days <n>', 'era-table window in days', '14')
  .option('--json', 'Emit machine-readable JSON')
  .action(async (subcommand, paths, options) => {
    const cmd = await lazy.telemetry();
    await cmd(subcommand, options, paths ?? []);
  });

// Model placement registry (spec: docs/specs/operator-model-placement.md) —
// `models` (plural) is placement: where a model lives and what it costs.
// The existing `uap model` (singular) is multi-model routing: which model
// answers. Both surfaces cross-reference each other in help text.
program
  .command('models')
  .description('Model placement registry: validate footprints, measure the live backend')
  .addCommand(
    new Command('validate')
      .description('Cross-check the registry (repo + ~/.uap/model-registry.json) against the capacity policy')
      .option('--repo-path <path>', 'explicit repo registry path (default: <project>/config/model-registry.json)')
      .option('--local-path <path>', 'explicit machine-local registry path (default: ~/.uap/model-registry.json)')
      .action(async (options) => {
        const code = await (await lazy.models())('validate', options);
        if (code) process.exitCode = code;
      }),
  )
  .addCommand(
    new Command('measure')
      .description('Record the live backend\'s measured footprint into the machine-local registry')
      .option('--model <key>', 'registry model key to attribute the measurement to')
      .option('--config <key>', 'registry config key to attribute the measurement to')
      .option('--endpoint <url>', 'inference base URL (default: http://127.0.0.1:8080)')
      .option('--device <key>', 'device key the measurement is valid on (default: first gpu in the registry)')
      .option('--dry-run', 'Print what would be written; write nothing')
      .action(async (options) => {
        const code = await (await lazy.models())('measure', { ...options, dryRun: options.dryRun === true });
        if (code) process.exitCode = code;
      }),
  )
  .addCommand(
    new Command('status')
      .description('Sync and print the placement ledger: devices (probe fact), residents, headroom')
      .option('--repo-path <path>', 'explicit repo registry path')
      .option('--local-path <path>', 'explicit machine-local registry path')
      .option('--ledger-path <path>', 'explicit placement ledger path (default: ~/.uap/placement.json)')
      .action(async (options) => {
        const code = await (await lazy.models())('status', options);
        if (code) process.exitCode = code;
      }),
  )
  .addCommand(
    new Command('pending')
      .description('List parked placement requests awaiting the operator, with ranked options')
      .option('--repo-path <path>', 'explicit repo registry path')
      .option('--local-path <path>', 'explicit machine-local registry path')
      .option('--ledger-path <path>', 'explicit placement ledger path (default: ~/.uap/placement.json)')
      .action(async (options) => {
        const code = await (await lazy.models())('pending', options);
        if (code) process.exitCode = code;
      }),
  )
  .addCommand(
    // Args as .argument(), NOT in the name: commander matches the invoked
    // subcommand by NAME, and a name like 'apply <id> <option>' never
    // matches 'apply' (verified live: help listed it, invocation didn't).
    new Command('apply')
      .argument('<placementId>', 'pending placement id (from `uap models pending`)')
      .argument('<option>', '1-based option index (as printed by `uap models pending`)')
      .description('The explicit operator yes: print the impact list, then enforce the placement (rollback on failure)')
      .option('--yes', 'Actually enforce; without it, prints the impact list and the confirm command')
      .option('--repo-path <path>', 'explicit repo registry path')
      .option('--local-path <path>', 'explicit machine-local registry path')
      .option('--ledger-path <path>', 'explicit placement ledger path (default: ~/.uap/placement.json)')
      .action(async (placementId, option, options) => {
        const code = await (await lazy.models())('apply', {
          ...options,
          placementId,
          option: Number(option),
          yes: options.yes === true,
        });
        if (code) process.exitCode = code;
      }),
  )
  .addCommand(
    new Command('dismiss')
      .argument('<placementId>', 'pending placement id')
      .description('Refuse a parked placement request; the client falls back on expiry')
      .option('--ledger-path <path>', 'explicit placement ledger path (default: ~/.uap/placement.json)')
      .action(async (placementId, options) => {
        const code = await (await lazy.models())('dismiss', { ...options, placementId });
        if (code) process.exitCode = code;
      }),
  )
  .addCommand(
    new Command('load')
      .argument('<model>', 'registry model key (e.g. qwen3.8-27b)')
      .description('Operator-initiated load: reuse/load-alongside only (displacement needs a pending request)')
      .option('--ledger-path <path>', 'explicit placement ledger path (default: ~/.uap/placement.json)')
      .action(async (model, options) => {
        const code = await (await lazy.models())('load', { ...options, model });
        if (code) process.exitCode = code;
      }),
  )
  .addCommand(
    new Command('unload')
      .argument('<model>', 'registry model key whose live residents should be drained and stopped')
      .description('Drain, stop, verify-free, and refresh for a model\'s live residents')
      .option('--ledger-path <path>', 'explicit placement ledger path (default: ~/.uap/placement.json)')
      .action(async (model, options) => {
        const code = await (await lazy.models())('unload', { ...options, model });
        if (code) process.exitCode = code;
      }),
  )
  .addCommand(
    new Command('units')
      .description('Write Conflicts= drop-ins for same-device registry units (systemd then refuses two residents per device)')
      .option('--repo-path <path>', 'explicit repo registry path')
      .option('--local-path <path>', 'explicit machine-local registry path')
      .action(async (options) => {
        const code = await (await lazy.models())('units', options);
        if (code) process.exitCode = code;
      }),
  )
  .addCommand(
    new Command('auto')
      .description('Auto-load policy: load-alongside always; displacement only for allowlisted models (request-driven, no manual apply). Off until --enable.')
      .option('--enable', 'enable auto-load')
      .option('--disable', 'disable auto-load; every park needs a manual apply again')
      .option('--allow-displace <models>', 'comma-separated registry model keys whose displacement may auto-enforce')
      .option('--disallow-displace <models>', 'comma-separated registry model keys to remove from the displacement allowlist')
      .option('--allow-unload <models>', 'comma-separated registry model keys that may be auto-unloaded once idle (standing consent; needs --yes)')
      .option('--disallow-unload <models>', 'comma-separated registry model keys to remove from the idle-unload allowlist')
      .option('--unload-idle-after-secs <secs>', 'arm idle-unload: no gated use for this many seconds and a listed resident is swept (min 60)')
      .option('--unload-idle-off', 'disarm the idle-unload timer (allowlist is kept)')
      .option('--yes', 'required with --allow-displace / --allow-unload: the standing consent being recorded')
      .option('--policy-path <path>', 'explicit policy file path (testing only: the controller reads ~/.uap/placement-auto.json or UAP_PLACEMENT_AUTO)')
      .action(async (options) => {
        const code = await (await lazy.models())('auto', {
          enable: options.enable === true,
          disable: options.disable === true,
          allowDisplace: options.allowDisplace,
          disallowDisplace: options.disallowDisplace,
          allowUnload: options.allowUnload,
          disallowUnload: options.disallowUnload,
          unloadIdleAfterSecs: options.unloadIdleAfterSecs === undefined
            ? undefined
            : Number(options.unloadIdleAfterSecs),
          unloadIdleAfterSecsOff: options.unloadIdleOff === true,
          yes: options.yes === true,
          policyPath: options.policyPath,
        });
        if (code) process.exitCode = code;
      }),
  )
  .addCommand(
    new Command('ensure')
      .argument('<spec>', 'registry model or model/config (e.g. qwen3.8-27b/ampere)')
      .description('Verify a config\'s declared model files are present (stat + size), re-download missing/truncated ones from the recorded source')
      .option('--dry-run', 'Report what is missing; download nothing')
      .option('--no-download', 'Alias of --dry-run (report only)')
      .option('--verify', 'Also hash sha256 (minutes for tens of GiB; not for unit preflights)')
      .option('--repo-path <path>', 'explicit repo registry path (default: <project>/config/model-registry.json)')
      .option('--local-path <path>', 'explicit machine-local registry path (default: ~/.uap/model-registry.json)')
      .action(async (spec, options) => {
        const code = await (await lazy.models())('ensure', {
          spec,
          dryRun: options.dryRun === true || options.download === false,
          download: options.download !== false,
          verify: options.verify === true,
          repoPath: options.repoPath,
          localPath: options.localPath,
        });
        if (code) process.exitCode = code;
      }),
  )
  .addCommand(
    new Command('ensure-by-path')
      .argument('<path>', 'absolute model file path as declared in the registry')
      .description('Unit preflight form of ensure: verify this file is present (cheap), re-download if missing')
      .option('--dry-run', 'Report what is missing; download nothing')
      .option('--verify', 'Also hash sha256 (slow)')
      .option('--repo-path <path>', 'explicit repo registry path (default: <project>/config/model-registry.json)')
      .option('--local-path <path>', 'explicit machine-local registry path (default: ~/.uap/model-registry.json)')
      .action(async (path, options) => {
        const code = await (await lazy.models())('ensure-by-path', {
          path,
          dryRun: options.dryRun === true,
          verify: options.verify === true,
          repoPath: options.repoPath,
          localPath: options.localPath,
        });
        if (code) process.exitCode = code;
      }),
  );

// Quality-metrics gate — complexity/coverage/mutation policing with a ratchet
program
  .command('quality')
  .description('Quality-metrics gate: complexity, coverage, CRAP, mutation, duplication, any-types')
  .argument('[subcommand]', 'init | check | baseline | report | mutate | anchor | profile | derive | gap | ladder | convergence | approve | contract | publish')
  .argument('[target]', 'Positional target file (check), anchor class (anchor), tier class (derive), or tier key (publish)')
  .option('-d, --project-dir <path>', 'Project directory (default: cwd)')
  .option('--json', 'Emit machine-readable JSON')
  .option('--files <list>', 'Comma-separated relative file list to scan')
  .option('--staged', 'Scan only files changed vs the upstream base')
  .option('--changed', 'Scope mutate/check to changed files (default for mutate)')
  .option('--update', 'Regenerate the ratchet baseline (baseline subcommand)')
  .option('-f, --file <path>', 'Target file (check; PNG to measure for anchor/profile/gap)')
  .option('--tier <key>', 'Tier key class/name (gap subcommand)')
  .option('--corpus', 'Gap: corpus-novelty advisory overlay — distance from prior art on the embedding seam (ideation-outcome)')
  .option('--name <name>', 'Tier name (derive subcommand, default: default)')
  .option('--tolerance <n>', 'Multiplicative tolerance floor (derive subcommand, default: 0.75)')
  .option('--class <cls>', 'Outcome class for profile (visual-scene | api-behavior | bench-score)')
  .option('--rounds-dir <dir>', 'Rounds directory for ladder (roundNN/ subdirectories of candidate artifacts)')
  .option('--max-rounds <n>', 'Round ceiling for ladder (default: number of roundNN dirs)')
  .option('--candidates <n>', 'Candidates per ladder round (default: 3)')
  .option('--plateau-rounds <n>', 'Rounds without improvement before the ladder escalates (default: 2)')
  .option('--from <dir>', 'Run-outputs directory for approve: harvest every readable artifact as anchors, then re-derive the tier')
  .action(async (subcommand, target, options) => {
    if ((subcommand === 'anchor' || subcommand === 'derive' || subcommand === 'publish' || subcommand === 'approve') && target) options.target = target;
    else if (target && !options.file) options.file = target;
    const cmd = await lazy.quality();
    await cmd(subcommand, options);
  });

// Semantic supervisor — watches a deliver mission and acts on reviewed policy
program
  .command('supervise')
  .description('Semantic supervisor for a deliver mission (CONTINUE/STOP/RETRY/VERIFY/FINISH/ESCALATE)')
  .argument('[runId]', 'Run id to watch, or "latest" (default)')
  .option('--once', 'Single observe → assess → decide → persist cycle, then exit')
  .option('--json', 'Emit machine-readable JSON')
  .option('--interval-ms <ms>', 'Override the periodic assessment interval')
  .option('-d, --project-dir <path>', 'Project directory (default: cwd)')
  .action(async (runId, options) => {
    const cmd = await lazy.supervise();
    await cmd(runId, options);
  });

// Mission ledger — durable goals with frozen acceptance, driven to completion
program
  .command('mission [sub] [text...]')
  .description('Durable missions with frozen acceptance criteria (see docs/guides/MISSIONS.md)')
  .option('--acceptance <criteria>', 'Acceptance criteria text (create) or new criteria (replan)')
  .option('--reason <why>', 'Why the acceptance criteria are being replanned')
  .option('--preset <id>', 'Model preset the mission\'s runs should use')
  .option('--launch', 'Launch the first deliver run immediately instead of waiting for the poll')
  .option('--status <status>', 'Filter by status: active|paused|delivered|failed')
  .option('--loop', 'poll subcommand: keep polling forever (daemon mode)')
  .option('--interval <secs>', 'poll subcommand: seconds between cycles (default 300, min 10)')
  .option('--json', 'Machine-readable JSON')
  .option('--project-root <path>', 'Project root (default: cwd)')
  .action(async (sub, text, options) => {
    const cmd = await lazy.mission();
    await cmd(sub ?? 'list', (text ?? []).join(' '), options);
  });

// Orchestrator poll — hidden alias: `uap mission poll` is the primary surface.
// (Distinct from `uap orchestrator on|off`, which toggles the in-deliver
// blackboard task orchestrator — a different feature with a similar name.)
program
  .command('orch', { hidden: true })
  .description('Alias for `uap mission poll`')
  .argument('poll', 'Run one poll cycle (or the daemon loop with --loop)')
  .option('--loop', 'Keep polling forever (daemon mode)')
  .option('--interval <secs>', 'Seconds between poll cycles (default 300, min 10)')
  .option('--json', 'Machine-readable per-mission reports')
  .option('--project-root <path>', 'Project root (default: cwd)')
  .action(async (sub, options) => {
    if (sub !== 'poll') {
      console.error(`unknown orch subcommand '${sub}' (expected: poll — or use 'uap mission poll')`);
      process.exitCode = 1;
      return;
    }
    const cmd = await lazy.orch();
    await cmd(options);
  });

// Deterministic review support — pre-pass ruleset scan + UI capture binding
program
  .command('review')
  .description('Review support: deterministic pre-pass findings and UI before/after captures for the parallel review protocol')
  .argument('[subcommand...]', 'prepass | captures [add|check]')
  .option('-d, --project-dir <path>', 'Project directory (default: cwd)')
  .option('--json', 'Emit machine-readable JSON')
  .option('--files <list>', 'prepass: comma-separated repo-relative file list (default: changed files)')
  .option('--write', 'prepass: write the sibling artifact .uap/reviews/<branch-slug>.pre-pass.json')
  .option('--before <img>', 'captures add: pre-change capture image')
  .option('--after <img>', 'captures add: post-change capture image')
  .option('--tool <name>', 'captures add: capture tool (agent-browser, tuistory, pty-capture, ...)')
  .option('--note <text>', 'captures add: free-text note for the pair')
  .action(async (subcommand, options) => {
    const cmd = await lazy.review();
    await cmd(subcommand, options);
  });

// System-1 classifier (uplift §6) — local, airgap-pure assessment surface
program
  .command('classify')
  .description('System-1 classifier: assess a state against built-in questions (noul/score/choice)')
  .argument('[state]', 'State text to assess')
  .option('-d, --project-dir <path>', 'Project directory (default: cwd)')
  .option('-q, --question <name>', 'One built-in question (default: all)')
  .option('--shadow', 'Append the assessment to .uap/classify-shadow.jsonl (hash-only, no raw text)')
  .option('--bench [n]', 'Latency self-check against the 50ms p95 budget')
  .option('--thresholds <path>', 'Explicit threshold config (default: config/ then ~/.config/uap/)')
  .option('--json', 'Emit machine-readable JSON')
  .action(async (state, options) => {
    const cmd = await lazy.classify();
    try {
      await cmd({
        projectDir: options.projectDir ?? process.cwd(),
        state,
        question: options.question,
        json: options.json,
        shadow: options.shadow,
        bench: options.bench === true ? 200 : options.bench !== undefined ? Number(options.bench) : undefined,
        thresholds: options.thresholds,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (options.json) {
        console.log(JSON.stringify({ reportVersion: 1, error: msg }));
      } else {
        console.error(chalk.red(`classify: ${msg}`));
      }
      process.exitCode = 1;
    }
  });

// Engineering principles — the rule-1 stance, asked once per project per session
program
  .command('principles')
  .description('Engineering principles: show them, and answer the backward-compatibility stance')
  .argument('[subcommand]', 'status | ask | compat | maturity | show')
  .argument('[value]', 'Value for compat (preserve|remove) or maturity (greenfield|production)')
  .option('-d, --project-dir <path>', 'Project directory (default: cwd)')
  .option('--save', "Persist as the project default in .uap.json, not just this session")
  .option('--json', 'Emit machine-readable JSON (status)')
  .action(async (subcommand, value, options) => {
    const cmd = await lazy.principles();
    await cmd(subcommand, value, options);
  });

// Open multi-agent challenge mode (composes board + findings + staged + significance)
program
  .command('challenge')
  .description('Open multi-agent challenge: shared goal, verified submissions, significance-gated leaderboard')
  .addCommand(
    new Command('create')
      .description('Open a challenge with a shared goal')
      .argument('<goal>', 'The shared goal')
      .option('--metric <name>', 'Metric name (e.g. tps, success-rate)')
      .option('--rope-margin <x>', 'Tie margin: scores within ±x of the leader are ties', '0')
      .option('--lower-is-better', 'Lower metric is better (default higher)')
      .action(async (goal, options) => {
        (await lazy.challenge())('create', { ...options, goal });
      })
  )
  .addCommand(
    new Command('submit')
      .description('Submit a result to a challenge')
      .argument('<id>', 'Challenge id')
      .requiredOption('--score <x>', 'Metric score')
      .option('--artifact <ref>', 'Artifact path/ref')
      .option('--note <text>', 'Note')
      .option('--verified', 'Mark verified (only verified entries rank)')
      .option('--agent <id>', 'Submitting agent id')
      .action(async (id, options) => {
        (await lazy.challenge())('submit', { ...options, id });
      })
  )
  .addCommand(
    new Command('verify')
      .description('Mark a submission verified')
      .argument('<submissionId>', 'Submission id')
      .action(async (submissionId, options) => {
        (await lazy.challenge())('verify', { ...options, id: submissionId });
      })
  )
  .addCommand(
    new Command('leaderboard')
      .description('Show the significance-gated leaderboard')
      .argument('<id>', 'Challenge id')
      .option('--json', 'Emit JSON')
      .action(async (id, options) => {
        (await lazy.challenge())('leaderboard', { ...options, id });
      })
  )
  .addCommand(
    new Command('status')
      .description('Challenge overview: leaderboard + board/findings/staged counts')
      .argument('<id>', 'Challenge id')
      .option('--json', 'Emit JSON')
      .action(async (id, options) => {
        (await lazy.challenge())('status', { ...options, id });
      })
  )
  .addCommand(
    new Command('list')
      .description('List challenges')
      .option('--status <status>', 'open | closed')
      .option('--json', 'Emit JSON')
      .action(async (options) => {
        (await lazy.challenge())('list', options);
      })
  )
  .addCommand(
    new Command('close')
      .description('Close a challenge')
      .argument('<id>', 'Challenge id')
      .action(async (id, options) => {
        (await lazy.challenge())('close', { ...options, id });
      })
  )
  .addCommand(
    new Command('run')
      .description('Launch N participant agents against a challenge (bounded concurrency)')
      .argument('<id>', 'Challenge id')
      .requiredOption('--agents <n>', 'Number of participant agents')
      .requiredOption('--cmd <template>', 'Participant command per agent; placeholders {agent} {challenge} {goal} {index}')
      .option('--concurrency <k>', 'Max agents running at once (default: model-slot budget)')
      .option('--timeout <s>', 'Per-agent timeout in seconds', '120')
      .option('--prefix <name>', 'Agent id prefix (default "agent")')
      .option('-y, --yes', 'Skip the launch confirmation prompt')
      .option('--json', 'Emit JSON report')
      .action(async (id, options) => {
        (await lazy.challenge())('run', { ...options, id });
      })
  );



// Fable-parity delivery loop
program
  .command('deliver')
  .description('Convergence loop: iterate a model against real completion gates until delivery')
  .argument('[instruction...]', 'Task instruction for the model (optional with --resume)')
  .option('--max-turns <n>', 'Maximum execute→verify iterations', '5')
  .option('-m, --model <preset>', 'Model preset id (default: $UAP_DELIVER_MODEL or qwen35-a3b)')
  .option('--routing <preset>', 'Complexity-tier routing: pick the executor model by task complexity from a named routing preset (e.g. cost-tiered, speed-tiered). Ignored when --model is set. Env: UAP_DELIVER_ROUTING')
  .option('--project-root <path>', 'Project whose gates define delivery (default: cwd)')
  .option('--endpoint <url>', 'Override the model endpoint (OpenAI-compatible /v1)')
  .option('--temperature <t>', 'Sampling temperature (default: execution-profile value)')
  .option('--gates <ids>', 'Comma-separated gate subset (build,typecheck,test,lint)')
  .option('--no-self-gate', 'Disable the self-authored acceptance gate fallback (on by default when no project gates are detected)')
  .option('--force-self-gate', 'Author a task-specific acceptance gate even when project gates exist')
  .option('--self-gate-timeout <ms>', 'Per-run budget for the self-authored acceptance gate, in ms (default 300000; env UAP_SELF_GATE_TIMEOUT_MS). Cold cargo/npm builds routinely exceed the old 120s default.')
  .option('--no-write-narrowing', 'Disable per-turn write narrowing (U1: after stagnation, restrict writes to the files the failing gates named). Env UAP_DELIVER_NO_WRITE_NARROWING=1 does the same.')
  .option('--allow-noop', 'Permit delivery without any tree change (disables the anti-no-op acceptance rail for missions that genuinely require none)')
  .option('--pending [file]', 'Deterministically apply the edit intents recorded by the delivery gate (.uap/pending-deliver.jsonl) — exact-anchor replay, no model — then run the required gates once and exit')
  .option('--pending-status', 'Read-only write-path state (U-E): pending queue depth, the LAST deterministic replay outcome (applied / skipped / gate results), and recently archived intents — the one-command answer to "did my blocked write land?"')
  .option('--allow-unverified-replace', 'Override the replay refusal for existing-file replacements when no required fast gate can verify the result — proceed deliberately; pre-apply originals are preserved under .uap/pending-replay-originals/')
  .option('--force', 'Run even when the trivial-mission guard would refuse: under the escalate delivery posture a mission that reads as a small single-file edit is refused (make it directly) unless two red gates say direct edits are not working')
  .option('--acceptance', 'After objective gates pass, judge spec behavioral completeness (LLM) and feed unmet requirements back so the loop completes the spec')
  .option('--executor <mode>', 'Per-turn executor: blind (one completion), agentic (tool-using read/list/bash/write loop), or auto (agentic when there is repo context/gates to inspect)', 'auto')
  .option('--allow-bash', "Permit the agentic executor's run_bash tool when NOT running under `uap sandbox`. Off by default: an unsandboxed shell is not contained to the workdir. Auto-enabled under `uap sandbox`.")
  .option('--evaluator-model <preset>', 'Author + judge the acceptance gate with a DIFFERENT model than the implementer (separate generator from evaluator; pairs with the barbell strategy). Default: same as --model')
  .option('--evaluator-endpoint <url>', 'Endpoint override for --evaluator-model')
  .option('--reference <path>', 'Reference target anchoring the vision critique (U-B): an image, an image directory, or a video of a comparable flagship build — frames are extracted and the rendered output is scored AGAINST that bar (ambition and craft), instead of in a vacuum. Also .uap.json fidelity.reference or $UAP_DELIVER_REFERENCE')
  .option('--no-fleet-critic', 'Disable automatic routing of the blueprint + critic passes to a measured stronger zero-cost arm (U-C). Default: auto when fleet telemetry (deliver outcomes) shows a clear edge for a FREE arm; explicit --evaluator-model / env / config routing always wins')
  .option('--keep-best', 'Never regress (DEFAULT ON): snapshot the project and roll back if deliver ends with a worse required-gate score than its best turn (real gates only)')
  .option('--no-keep-best', 'Disable never-regress: keep whatever the final turn produced, even if an earlier turn scored better')
  .option('--units', 'Unit mode (OFF by default): build ONE object at a time, sequenced from the blueprint — each unit is measured on its own scene assertions and only changes that beat its last version are kept')
  .option('--no-units', 'Disable unit mode: build the whole task in one pass (the behavior before unit mode existed)')
  .option('--unit-block', 'With --units: revert a unit turn that regresses its own measurement (a unit that regresses twice relaxes itself to shadow)')
  .option('--no-unit-block', 'With --units: sequence and report units without ever reverting (shadow mode)')
  .option('--unit-turns <n>', 'With --units: turn budget per unit before it is cut as incomplete with its gap reported (default 3)')
  .option('--candidates <n>', 'Best-of-N exploration: candidates per turn (2-8)')
  .option('--critic', 'Structured critique of failed turns (extra model call per failure)')
  .option('--practices', 'Inject learned best-practice cards and record new ones on success')
  .option('--no-semantic', 'Use keyword (not embedding) retrieval for practice cards')
  .option('--escalate', 'Escalation ladder on stagnation (widen exploration -> critic -> stronger model)')
  .option('--escalate-model <preset>', 'Stronger model preset for escalation (default: $UAP_ESCALATE_MODEL)')
  .option('--ideate', 'Divergent ideation: generate task-specific strategy seeds for exploration')
  .option('--ideate-project <name>', 'Seed exploration from a curated open-collider project (projects/<name>)')
  .option('--halo', 'Emit HALO spans for this run (analyze with `uap harness analyze`)')
  .option('--coordinate', 'Register the run with the coordination layer (`uap agent`): announce, heartbeat, overlap detection')
  .option('--deploy', 'On success, queue a commit of applied files into the deploy batcher (`uap deploy flush`)')
  .option('--optimize', 'Enable every convergence aid: exploration, critic, practices, escalation, ideation, HALO, coordination')
  .option('--no-auto', 'Disable dynamic optimization (by default the task is classified and matching aids enable automatically)')
  .option('--no-protect-tests', 'Allow the model to modify pre-existing test files (protected by default)')
  .option('--protect-iac', 'Refuse model writes to deploy/IaC files (Dockerfile, compose, *.tf, pulumi, serverless) — permissive by default; also settable via .uap.json delivery.protectIac')
  .option('--guidance-file <path>', 'Poll this file each turn for operator guidance; steer a running mission (write to the file) without stopping it')
  .option('--no-until-delivered', 'Disable loop-until-delivered (ON by default: extends past --max-turns to a ceiling, stopping on stagnation)')
  .option('--ceiling <n>', 'Hard turn ceiling for until-delivered (1-50, default 30)')
  .option('--resume <id>', "Resume an interrupted durable run: a run id or 'latest' (.uap/deliver-runs)")
  .option(
    '--await-run',
    'Follow the deliver run already in flight for this project and report its result. ' +
      'Starts nothing and takes no lock — this is how a caller whose tool call timed out gets back ' +
      "to its own mission (--resume CONTINUES a run, which would start a second copy of a live one)."
  )
  .option(
    '--await-timeout <sec>',
    'How long --await-run waits before reporting the run as still in flight (default 900)'
  )
  .option(
    '--allow-gateless-root',
    'Proceed even when this --project-root has no compile/test gate while a subdirectory does. ' +
      'That combination is refused by default: rooted above the real project a run cannot verify ' +
      'its own work, so an LLM judge becomes its only convergence target and rollback is sized ' +
      'against the whole tree.'
  )
  .option('--no-lazy', 'Skip the lazy bare first attempt (by default one bare turn runs before the convergence aids engage)')
  .option('--decompose', 'Decompose the mission into sequential phases, each converged by its own loop (auto for long complex tasks)')
  .option('--no-decompose', 'Never decompose, even for epic-shaped instructions')
  .option('--orchestrate', 'Run decomposed tasks through the blackboard orchestrator with MINIMAL per-task context (each task sees only its goal + direct-dependency outputs) — for small-context models on large builds. Implies --decompose.')
  .option('--no-orchestrate', 'Disable the blackboard orchestrator for this run (decomposed missions fall back to the sequential phase runner)')
  .option('--epics', 'Run a MASSIVE mission as a sequence of epics: each epic is a fresh mission (only prior epics\' summaries injected), looped with fresh sessions until accepted. Auto for very long complex missions.')
  .option('--no-epics', 'Disable the epic controller for this run')
  .option('--team-solve', 'Run the mission through the team-solve-deliver workflow: team roles (plan, parallel ideations, fresh review) direct the convergence loop, with solve/repair as gates-driven loops and a gates-only verify verdict. Auto-engages for high/critical complexity.')
  .option('--no-team-solve', 'Never engage team-solve for this run (even on high/critical complexity; env UAP_DELIVER_TEAM_SOLVE=0 and .uap.json deliver.teamSolve:"off" do the same persistently)')
  .option('--no-integration', 'Skip the integration tier (on by default when a test:integration/e2e suite or pytest integration marker is detected)')
  .option('--deploy-dev', 'Run a local dev deploy + smoke tier (bring up compose / start server, smoke-check, tear down) after the fast tier passes')
  .option('--no-deploy-dev', 'Disable the local dev deploy tier even when auto/optimize would enable it')
  .option('--watch-ci', 'After local-green, commit + push the worktree branch and watch the CI run; re-converge on CI/deploy failure (never pushes master/main)')
  .option('--until-deployed', 'Imply --watch-ci and require the CI run plus staging/prod deploy jobs to be green before exiting 0')
  .option('--tiers <list>', 'Explicit comma list of local tiers to run (fast,integration,deploy-dev), overriding auto-detection')
  .option('--ci-passes <n>', 'Max CI re-converge passes on failure (1-10, default 2)')
  .option('--ci-timeout <minutes>', 'CI watch budget in minutes (1-120, default 20)')
  .option('--dry-run', 'Show detected gates and plan without calling the model')
  .option('--json', 'Emit JSON result')
  .action(async (instructionParts: string[] | undefined, options, command) => {
    // Explicit --max-turns is a hard cap downstream; the commander default
    // ('5') is indistinguishable by value, so record the option's source.
    options.maxTurnsExplicit = command.getOptionValueSource?.('maxTurns') === 'cli';
    // Commander exposes --self-gate-timeout as a string; deliver wants ms.
    // Fail FAST on a non-numeric/non-positive value (review security F8): a
    // silent fallback to the 300s default would leave the operator believing
    // their 30s budget was in force.
    if (options.selfGateTimeout !== undefined) {
      const ms = Number(options.selfGateTimeout);
      if (!Number.isFinite(ms) || ms <= 0) {
        console.error(`--self-gate-timeout must be a positive number of milliseconds (got '${String(options.selfGateTimeout)}')`);
        process.exitCode = 1;
        process.exit(1);
      }
      options.selfGateTimeoutMs = ms;
    }
    const cmd = await lazy.deliver();
    await cmd((instructionParts ?? []).join(' '), options);
  });

program
  .command('handsfree [subcommand] [arg]')
  .alias('hf')
  .description('Hands-free persistence: status | on | off | init | complete <id> | fail <id> | remaining | stop-check. Auto-on; drives any model to loop until the multi-epic build ledger is 100% complete.')
  .option('--mission <text>', 'Mission text for `init`')
  .option('--items <json>', 'JSON array of ledger items for `init`')
  .action(async (subcommand, arg, options) => {
    const cmd = await lazy.handsfree();
    await cmd(subcommand, arg, options);
  });

program
  .command('workflow [action] [name] [step]')
  .description('Declarative workflows: static YAML step DAGs (agent | command | gate) over the blackboard orchestrator. list | show <name> | run <name> [--input <dir>] | status [runId] | resume <runId> | approve <runId> <step>. Exit 0 ok / 1 step failed / 2 gate blocked / 3 invalid.')
  .option('--input <dir>', 'Directory copied into the run (the task files a workflow reads)')
  .option('--model <preset>', 'Model preset pin (default: per step, then workflow defaultModel, then the local fleet default)')
  .option('--endpoint <url>', 'Override the model endpoint (OpenAI-compatible /v1)')
  .option('--run-id <id>', 'Name the run directory under .uap/workflow-runs/')
  .option('--mission <text>', 'One-line objective assembled into every step context')
  .option('--parallel <n>', 'Concurrency override for independent steps (1-16; default: the workflow\'s parallel:)')
  .option('--temperature <t>', 'Sampling temperature for agent steps (default 0.7)')
  .option('--dry-run', 'Validate and print the execution plan; run nothing')
  .option('--json', 'JSON output for `status`')
  .action(async (action, name, step, options) => {
    const cmd = await lazy.workflow();
    await cmd(action ?? 'status', name, step, options);
  });

program
  .command('orchestrator [state]')
  .description('Toggle the long multi-turn deliver orchestrator: on | off | auto (default) | status. Persists to .uap.json (deliver.orchestrate).')
  .action(async (state) => {
    const cmd = await lazy.orchestratorToggle();
    await cmd(state);
  });

program
  .command('verify')
  .description('Run the project\'s completion gates (incl. the runtime execution gate) against the current files and report pass/fail')
  .option('-d, --dir <path>', 'Project directory to verify (default: cwd)')
  .option('--strict', 'Treat "no verifiable gates" as a failure (fail-closed); used by the Stop hook')
  .option('--runtime-only', 'Run ONLY the runtime execution gate (cheap; proves the artifact runs)')
  .option('--full', 'Also run the expensive integration / deploy-dev tiers')
  .option('--gates <ids>', 'Comma-separated rung-id subset (e.g. build,test,execution)')
  .option('--timeout <ms>', 'Per-rung timeout override in milliseconds')
  .option('--acceptance <specfile>', 'Judge behavioral completeness against a spec file (LLM acceptance gate; --strict to gate on it)')
  .option('--acceptance-auto', 'DONE-gate mode: judge requirements-completeness against an auto-discovered spec (.uap/acceptance.md → REQUIREMENTS.md → the completion-ledger/TodoWrite plan); fails open if no spec/model, blocks under max/strict fidelity')
  .option('--no-visual', 'Skip the visual gate (renders entry pages headlessly, checks blank/static/errors, saves screenshots to .uap/visual)')
  .option('--no-interaction', 'Skip the interaction gate (drives the artifact with real input and asserts its promised behaviour, before the visual pass)')
  .option('--approve-visual', 'Approve the current render as the visual regression baseline (.uap/visual/baseline) instead of gating on drift')
  .option('--approve-capability', 'Pin the current runtime capability reading as the baseline (.uap/capability/baseline.json) — use when a simplification is intentional')
  .option('--user-paths', 'Run the user-path validation gate: execute .uap/user-paths.json journeys through the real client (headless browser / HTTP / built CLI)')
  .option('--user-paths-auto', 'Stop-hook mode: run the user-path gate only when delivery.userValidation is on and the last report is missing/stale/failed for the current tree')
  .option('--critic', 'Run the clean-context thinking-ON adversarial critic (5-axis rubric + prioritized defect tickets)')
  .option('-m, --model <preset>', 'Model preset for the acceptance/critic gate (default: $UAP_DELIVER_MODEL or local-auto)')
  .option('--endpoint <url>', 'Override the model endpoint for the acceptance/critic gate')
  .option('--json', 'Emit JSON result')
  .action(async (options) => {
    const cmd = await lazy.verify();
    await cmd({
      dir: options.dir,
      strict: Boolean(options.strict),
      runtimeOnly: Boolean(options.runtimeOnly),
      full: Boolean(options.full),
      gates: options.gates,
      json: Boolean(options.json),
      timeoutMs: options.timeout ? Number(options.timeout) : undefined,
      acceptanceFile: options.acceptance,
      acceptanceAuto: Boolean(options.acceptanceAuto),
      critic: Boolean(options.critic),
      model: options.model,
      endpoint: options.endpoint,
      visual: options.visual,
      approveVisual: Boolean(options.approveVisual),
      approveCapability: Boolean(options.approveCapability),
      userPaths: Boolean(options.userPaths),
      userPathsAuto: Boolean(options.userPathsAuto),
      interaction: options.interaction,
    });
  });

program
  .command('interaction')
  .description('Interaction gate: derive probes from the requirements and play the artifact through them')
  .argument('[action]', 'mine | run | status (omit to show status)')
  .option('-d, --dir <path>', 'Project directory (default: cwd)')
  .option('--spec <file>', 'Requirements file to mine probes from (default: auto-discovered)')
  .option('--modes <list>', 'Comma-separated probe modes to run: core,soak,accelerated (default: core)')
  .option('--strict-coverage', 'Fail when a requirement has no probe')
  .option('-m, --model <preset>', 'Model preset used to mine artifact-specific probes')
  .option('--endpoint <url>', 'Override the model endpoint for mining')
  .option('--json', 'Emit JSON')
  .action(async (action, options) => {
    const cmd = await lazy.interaction();
    await cmd(action, {
      dir: options.dir,
      spec: options.spec,
      modes: options.modes,
      strictCoverage: Boolean(options.strictCoverage),
      model: options.model,
      endpoint: options.endpoint,
      json: Boolean(options.json),
    });
  });

program
  .command('fidelity')
  .description('Inspect or set the maximum-fidelity verification mode (raised gates + always-on visual/vision review)')
  .argument('[action]', 'max | standard (omit to show status)')
  .option('--json', 'Emit JSON')
  .action(async (action, options) => {
    const cmd = await lazy.fidelity();
    await cmd(action, { json: Boolean(options.json) });
  });

program
  .command('plan')
  .description('Validate + record plan validation (validate-plan-on-change gate): `uap plan validate [file]` reviews the plan, then stamps')
  .argument('[action]', 'validate | status | clear (omit to show status)')
  .argument(
    '[file]',
    'validate: plan artifact to review (default: newest plan-like .md). clear: a single unreachable pending entry (default: all of them)'
  )
  .option('--json', 'Emit JSON')
  .option('--no-review', 'Skip the model review (stamp only)')
  .option('--force', 'Stamp even when the review verdict is fail (justify in the PR)')
  .action(async (action, file, options) => {
    const cmd = await lazy.plan();
    await cmd(action, { json: Boolean(options.json), file, review: options.review, force: Boolean(options.force) });
  });

// S2 self-knowledge card — UAP's own manual, built offline from shipped docs
program
  .command('self')
  .description('Self-knowledge card: the version-pinned digest of UAP\'s own commands/features, and offline search over it')
  .argument('[action]', 'card | query <question> (default: card)')
  .argument('[question]', 'query: the question to answer from the card')
  .option('--json', 'Emit JSON')
  .option('--refresh', 'card: rebuild even when the version pin still matches')
  .option('--limit <n>', 'query: max results (default 5)')
  .action(async (action, question, options) => {
    const cmd = await lazy.self();
    await cmd(action, question, {
      json: Boolean(options.json),
      refresh: Boolean(options.refresh),
      limit: options.limit !== undefined ? Number(options.limit) : undefined,
    });
  });

// Attention queue — the ask-instead-of-stop rail
program
  .command('attention')
  .description('Operator attention queue: items needing your decision, with AFK safe-default adoption')
  .argument('[action]', 'list | ack <id> | decide <id> <decision> | sweep (default: list)')
  .argument('[id]', 'ack/decide: the item id')
  .argument('[decision]', 'decide: your decision text')
  .option('--status <s>', 'list: pending | acknowledged | decided | auto-decided | escalated (default: pending)')
  .option('--json', 'Emit JSON')
  .action(async (action, id, decision, options) => {
    const cmd = await lazy.attention();
    await cmd(action, id, decision, {
      json: Boolean(options.json),
      status: typeof options.status === 'string' ? options.status : undefined,
    });
  });

// Paired UAP benchmark — controlled UAP-on vs UAP-off A/B
const bench = program
  .command('bench')
  .description('Benchmark UAP impact with a controlled paired (UAP-on vs UAP-off) experiment');
bench
  .command('paired')
  .description('Run the paired A/B over a real-gate suite; reports accuracy + efficiency deltas with CIs')
  .option('--suite <dir>', 'Task suite directory (default: benchmarks/suites/real-gate)')
  .option('--adapter <name>', 'Agent adapter: mock | opencode | claude | mini | raw | deliver', 'mock')
  .option('-m, --model <id>', 'Model id passed to the adapter (default: $UAP_BENCH_MODEL or qwen35-a3b)')
  .option('--epochs <n>', 'Paired seeds per (task, condition) — research recommends >=5', '5')
  .option('--concurrency <n>', 'Max concurrent runs', '4')
  .option('--ablation', 'Run the leave-one-out component ablation matrix instead of baseline-vs-full')
  .option('--lazy', 'Add a uap-lazy condition: bare first attempt, UAP engages only on gate failure')
  .option('--seed <n>', 'RNG seed for bootstrap/permutation (reproducible reports)', '1')
  .option('--iterations <n>', 'Bootstrap/permutation iterations', '10000')
  .option('--rope-margin <x>', 'Practical-equivalence margin: a correctness delta within ±x (success-rate units) is a TIE, not a win', '0')
  .option('--out <dir>', 'Artifact output directory (default: benchmark-results/paired-<ts>)')
  .option('--json', 'Emit JSON to stdout instead of the Markdown report')
  .option(
    '--allow-no-signal',
    'Exit 0 even when the run could not measure anything (default: exit 3, so a no-signal run cannot be mistaken for a null result)'
  )
  .option(
    '--min-detectable-effect <x>',
    'Smallest correctness delta the run must be able to resolve, in success-rate units (default 0.25)'
  )
  .action(async (options) => {
    const cmd = await lazy.benchPaired();
    await cmd(options);
  });
bench
  .command('report')
  .description('Read the latest paired report (or --dir); --compare shows run-to-run delta drift. Deltas always carry their discrimination status')
  .option('--dir <dir>', 'A specific paired-run dir (default: newest under benchmark-results)')
  .option('--compare', 'Compare the two newest runs: which deltas held, flipped, narrowed')
  .option('--full', 'Print the stored report.md instead of the compact delta summary')
  .option('--json', 'Emit the raw report JSON')
  .action(async (options) => {
    const cmd = await lazy.benchReport();
    await cmd(options);
  });

// Measured pace — the agent's own EWMA ETA over its recorded attempts (P5: S1b)
program
  .command('eta')
  .description('Measured pace: the EWMA ETA for a (model, taskType, complexity) key, from this project\'s own recorded attempts')
  .option('-m, --model <id>', 'Model id (default: the active/executor model)')
  .option('--task-type <t>', "Sample key: task type (default 'orchestrated')")
  .option('--complexity <c>', 'Sample key: complexity tier (default medium)')
  .option('--all', 'List every key with history (estimates + too-thin keys)')
  .option('--limit <n>', 'Sample window size (default 50)')
  .option('--half-life <n>', 'EWMA half-life in samples (default 10)')
  .option('--db <path>', 'Pin the analytics DB path (tests, odd layouts)')
  .option('--json', 'Emit JSON')
  .action(async (options) => {
    const cmd = await lazy.eta();
    await cmd(options);
  });

// Local diff view — what the agent changed around here (P5: S3)
program
  .command('diff')
  .description('Local diff view: uncommitted + unpushed changes at a glance, with per-file deltas and inspection commands')
  .option('--base <ref>', 'Base ref for the unpushed view (default: master)')
  .option('--max <n>', 'Per-section file cap (default 40)')
  .option('--json', 'Emit the raw facts as JSON')
  .action(async (options) => {
    const cmd = await lazy.diff();
    await cmd(options);
  });

// HALO harness-optimization commands
const harness = program
  .command('harness')
  .description('HALO harness optimization: analyze execution traces for systemic failures');
harness
  .command('analyze')
  .description('Run the HALO engine over collected traces (wraps the `halo` CLI)')
  .option('-t, --traces <file>', 'Trace JSONL file (default: $UAP_HALO_TRACE_PATH or .uap/halo/traces.jsonl)')
  .option('-p, --prompt <prompt>', 'Question to ask HALO about the traces')
  .option('--json', 'Request JSON output from HALO')
  .action(async (options) => {
    const cmd = await lazy.harness();
    await cmd('analyze', options);
  });
harness
  .command('status')
  .description('Show HALO trace collection state (enabled, path, span count)')
  .option('--json', 'Emit JSON instead of a human-readable report')
  .action(async (options) => {
    const cmd = await lazy.harness();
    await cmd('status', options);
  });
harness
  .command('evidence')
  .description('Per-tool-call evidence corpus: failure classes, component attribution, edit-tool health')
  .option('--run <id>', 'Scope to a single deliver run id')
  .option('--json', 'Emit JSON instead of a human-readable report')
  .action(async (options) => {
    const cmd = await lazy.harness();
    await cmd('evidence', options);
  });
harness
  .command('card')
  .description('ETCSOVG harness disclosure card for the current configuration (arXiv 2605.23950)')
  .option('--json', 'Emit JSON instead of Markdown')
  .action(async (options) => {
    const cmd = await lazy.harness();
    await cmd('card', options);
  });

// Self-Harness — self-improving harness (arXiv:2606.09498)
const selfHarness = program
  .command('self-harness')
  .description('Self-improving harness: mine model-specific failures and propose harness modifications');
selfHarness
  .command('analyze')
  .description('Mine weaknesses from a paired-bench records.jsonl and propose candidate Mods (read-only)')
  .option('--records <path>', 'Paired-bench output dir or records.jsonl to mine')
  .option('--env <path>', 'Env file for the current harness profile (default ~/.config/uap/llama-server.env)')
  .option('--transfer <path>', 'Cross-model transfer store to seed proposals from (default ~/.uap/self-harness/transfer.json)')
  .option('--json', 'Emit JSON instead of a human-readable report')
  .action(async (options) => {
    const cmd = await lazy.selfHarness();
    await cmd('analyze', options);
  });
selfHarness
  .command('run')
  .description('Autonomous loop: mine -> propose -> validate (real paired bench per Mod) -> decide -> (with --apply) commit + versioned snapshot')
  .option('--records <path>', 'Baseline paired-bench output dir or records.jsonl to mine')
  .option('--suite <dir>', 'Validation task suite (required)')
  .option('--heldout <dir>', 'Held-out regression suite (disjoint tasks)')
  .option('--env <path>', 'Env file for the current harness profile (default ~/.config/uap/llama-server.env)')
  .option('--adapter <name>', 'Agent adapter: mock | opencode | claude | mini | raw | deliver (default mock)')
  .option('--model <id>', 'Model id (default: inferred from records)')
  .option('--epochs <n>', 'Paired seeds per (task, arm) (default 5)')
  .option('--concurrency <n>', 'Max concurrent cells (default 4)')
  .option('--max-candidates <n>', 'Max candidate Mods to validate this iteration (default 3)')
  .option('--seed <n>', 'Paired-statistics seed (default 1)')
  .option('--transfer <path>', 'Cross-model transfer store to seed proposals from')
  .option('--snapshot <path>', 'Versioned profile snapshot path (default ~/.uap/self-harness/profile.json)')
  .option('--history <path>', 'History JSONL path (default ~/.uap/self-harness/history.jsonl)')
  .option('--restart-cmd <cmd>', 'Shell command to restart the inference server after committing env Mods (--apply only)')
  .option('--apply', 'Physically commit accepted env Mods + restart + persist snapshot (default: dry-run)')
  .option('--json', 'Emit JSON instead of a human-readable report')
  .action(async (options) => {
    const cmd = await lazy.selfHarness();
    await cmd('run', options);
  });
selfHarness
  .command('transfer')
  .description('List the cross-model transfer store (accepted/rejected Mods keyed by failure signature)')
  .option('--transfer <path>', 'Transfer store path (default ~/.uap/self-harness/transfer.json)')
  .option('--json', 'Emit JSON instead of a human-readable report')
  .action(async (options) => {
    const cmd = await lazy.selfHarness();
    await cmd('transfer', options);
  });
selfHarness
  .command('mine-prod')
  .description('Mine weaknesses from production traces (HALO + proxy log) and ENQUEUE proposals for gated validation (never applies)')
  .option('--traces <path>', 'HALO traces.jsonl (default ~/.uap/halo/traces.jsonl)')
  .option('--unit <name>', 'Proxy journal unit to mine, e.g. uap-anthropic-proxy.service')
  .option('--since <when>', 'journalctl --since window for proxy-log mining (default "24 hours ago")')
  .option('--model <id>', 'Model family stamp (default qwen3.8-27b)')
  .option('--transfer <path>', 'Transfer store to seed proposals from')
  .option('--pending <path>', 'Pending queue path (default ~/.uap/self-harness/pending.json)')
  .option('--json', 'Emit JSON instead of a human-readable report')
  .action(async (options) => {
    const cmd = await lazy.selfHarness();
    await cmd('mine-prod', options);
  });
selfHarness
  .command('pending')
  .description('List queued proposals awaiting validation + gate (from mine-prod)')
  .option('--pending <path>', 'Pending queue path (default ~/.uap/self-harness/pending.json)')
  .option('--json', 'Emit JSON instead of a human-readable report')
  .action(async (options) => {
    const cmd = await lazy.selfHarness();
    await cmd('pending', options);
  });
selfHarness
  .command('prune')
  .description('Ablation-prune: drop stale / no-longer-paying-off transfer + pending entries')
  .option('--transfer <path>', 'Transfer store path')
  .option('--pending <path>', 'Pending queue path')
  .option('--json', 'Emit JSON instead of a human-readable report')
  .action(async (options) => {
    const cmd = await lazy.selfHarness();
    await cmd('prune', options);
  });

// LLM Self-Tuning — raise a small model toward Opus by tuning UAP flags with a
// benchmark-validated, LLM-guided (or GP-BO) closed loop.
function addTuneOptions(cmd: import('commander').Command): import('commander').Command {
  return cmd
    .option('--model <id>', 'Executor model family to tune (default qwen38-27b)')
    .option('--suite <dir>', 'Real-gate task suite (default benchmarks/suites/real-gate)')
    .option('--adapter <name>', 'Agent adapter: mock | opencode | claude | mini | raw | deliver (default mock)')
    .option('--judge <id>', 'Judge/tuner model id (else recipes.judge.model, else GP-only)')
    .option('--epochs <n>', 'Paired seeds per (task, arm) (default 5)')
    .option('--concurrency <n>', 'Max concurrent cells (default 4)')
    .option('--max-iterations <n>', 'Max tuning-loop iterations (default 6)')
    .option('--phase <name>', 'Force one search phase: coarse | medium | fine | combinatorial')
    .option('--iterations <n>', 'Bootstrap/permutation iterations for the paired stats (default 10000)')
    .option('--seed <n>', 'RNG/statistics seed (default 1)')
    .option('--apply', 'Commit accepted configs to .uap.json / proxy.env + save the profile (default: dry-run)')
    .option('--json', 'Emit JSON instead of a human-readable report');
}
addTuneOptions(
  program
    .command('tune')
    .description('Self-tune UAP flags to raise a small model toward Opus (propose -> validate -> decide -> learn)'),
).action(async (options) => {
  const cmd = await lazy.tune();
  await cmd(options);
});
addTuneOptions(
  selfHarness
    .command('tune')
    .description('Alias of `uap tune`: the LLM/GP flag self-tuning loop'),
).action(async (options) => {
  const cmd = await lazy.tune();
  await cmd(options);
});

// Open-collider divergent-ideation commands
const ideate = program
  .command('ideate')
  .description('Divergent ideation (open-collider): generate non-trivial ideas for hard problems');
ideate
  .command('setup')
  .description('Scaffold an ideation project under projects/<name>/')
  .argument('<name>', 'Project name')
  .option('--force', 'Overwrite an existing project')
  .option('--json', 'Emit JSON instead of a human-readable report')
  .action(async (name: string, options) => {
    const cmd = await lazy.ideate();
    await cmd('setup', name, options);
  });
ideate
  .command('run')
  .description('Drive the brainstorm flow for a project (Skill mode is free)')
  .argument('<name>', 'Project name')
  .action(async (name: string, options) => {
    const cmd = await lazy.ideate();
    await cmd('run', name, options);
  });
ideate
  .command('ideas')
  .description('Print the curated ideas produced for a project')
  .argument('<name>', 'Project name')
  .option('--json', 'Emit JSON instead of a human-readable report')
  .option('--render', 'Print as the measurable ideation-outcome Markdown (one ## section per candidate) — pipe to a file, then `uap quality anchor ideation-outcome --file`')
  .option('--corpus', 'Also measure each candidate\'s distance from the fleet\'s prior art (the embedding seam — the retread axis)')
  .action(async (name: string, options) => {
    const cmd = await lazy.ideate();
    await cmd('ideas', name, options);
  });

// Agent Coordination Commands
program
  .command('coord')
  .description('Agent coordination and status')
  .addCommand(
    new Command('status')
      .description('Show coordination status (agents, claims, deploys)')
      .option('-v, --verbose', 'Show detailed information')
      .action(async (options) => {
        (await lazy.coord())('status', options);
      })
  )
  .addCommand(
    new Command('flush')
      .description('Force execute all pending deploys')
      .action(async (options) => {
        (await lazy.coord())('flush', options);
      })
  )
  .addCommand(
    new Command('cleanup')
      .description('Clean up stale agents and expired data')
      .action(async (options) => {
        (await lazy.coord())('cleanup', options);
      })
  )
  .addCommand(
    new Command('post')
      .description('Post a message to the shared collaboration board')
      .argument('<text>', 'Message text')
      .option('-k, --kind <kind>', 'note | finding | dead-end | flag | handoff | norm', 'note')
      .option('--agent <id>', 'Posting agent id (default: $UAP_AGENT_ID)')
      .action(async (text, options) => {
        (await lazy.coord())('post', { ...options, text });
      })
  )
  .addCommand(
    new Command('dead-end')
      .description('Record a tried-and-failed approach so peers don\'t repeat it')
      .argument('<text>', 'What was tried and why it failed')
      .option('--agent <id>', 'Posting agent id (default: $UAP_AGENT_ID)')
      .action(async (text, options) => {
        (await lazy.coord())('dead-end', { ...options, text });
      })
  )
  .addCommand(
    new Command('board')
      .description('Read the shared collaboration board (peer findings, dead-ends, flags)')
      .option('-n, --limit <n>', 'Max posts (default 15)')
      .option('--since <minutes>', 'Only posts newer than N minutes')
      .option('-k, --kind <kind>', 'Filter by kind')
      .option('--json', 'Emit JSON')
      .action(async (options) => {
        (await lazy.coord())('board', options);
      })
  )
  .addCommand(
    new Command('finding')
      .description('Findings ledger: propose | confirm | reverse | list tracked claims')
      .argument('<action>', 'propose | confirm | reverse | list')
      .argument('[value]', 'claim text (propose) or finding id (confirm/reverse)')
      .option('--evidence <text>', 'Supporting evidence (propose)')
      .option('--supersedes <id>', 'This finding supersedes/reverses finding #id (lineage)')
      .option('--resolution <text>', 'Ruling text (confirm/reverse)')
      .option('--status <status>', 'Filter list by proposed|confirmed|reversed|disputed')
      .option('-n, --limit <n>', 'Max rows (list)')
      .option('--agent <id>', 'Acting agent id')
      .option('--json', 'Emit JSON (list)')
      .action(async (action, value, options) => {
        const opts: Record<string, unknown> = { ...options, sub: action };
        if (action === 'propose') opts.text = value;
        else opts.id = value;
        (await lazy.coord())('finding', opts);
      })
  )
  .addCommand(
    new Command('flag')
      .description('Raise an integrity flag on a finding for peer/human ruling (disputes it)')
      .argument('<id>', 'Finding id to flag')
      .requiredOption('--reason <text>', 'Why the claim is suspect')
      .option('--agent <id>', 'Acting agent id')
      .action(async (id, options) => {
        (await lazy.coord())('flag', { ...options, id });
      })
  )
  .addCommand(
    new Command('stage')
      .description('Stage an artifact + acceptance spec for any capable agent (relay/quota pool); "list" to view')
      .argument('<title>', 'Work title, or "list" to view the staged pool')
      .option('--artifact <ref>', 'Path/ref to the staged artifact')
      .option('--acceptance <spec>', 'How a picker verifies it is done')
      .option('--needs <cap>', 'Capability/resource the picker needs (e.g. gpu, quota, deploy)')
      .option('--status <status>', 'Filter list: staged|claimed|completed|abandoned')
      .option('-n, --limit <n>', 'Max rows (list)')
      .option('--agent <id>', 'Acting agent id')
      .option('--json', 'Emit JSON (list)')
      .action(async (title, options) => {
        (await lazy.coord())('stage', { ...options, text: title });
      })
  )
  .addCommand(
    new Command('claim')
      .description('Claim a staged item to run it (atomic; fails if already taken)')
      .argument('<id>', 'Staged work id')
      .option('--agent <id>', 'Acting agent id')
      .action(async (id, options) => {
        (await lazy.coord())('claim', { ...options, id });
      })
  )
  .addCommand(
    new Command('complete')
      .description('Mark staged work complete and credit the originator on the board')
      .argument('<id>', 'Staged work id')
      .option('--result <text>', 'Outcome / result summary')
      .option('--agent <id>', 'Acting agent id')
      .action(async (id, options) => {
        (await lazy.coord())('complete', { ...options, id });
      })
  )
  .addCommand(
    new Command('collaboration')
      .description('Get/set collaboration auto-activation (auto|always|off|status)')
      .argument('[mode]', 'auto | always | off | status', 'status')
      .action(async (mode, options) => {
        (await lazy.coord())('collaboration', { ...options, sub: mode });
      })
  )
  .addCommand(
    new Command('slots')
      .description('Show the model-slot concurrency budget (probes the inference endpoint)')
      .option('--json', 'Emit JSON')
      .action(async (options) => {
        (await lazy.coord())('slots', options);
      })
  )
  .addCommand(
    new Command('ownership')
      .description('Show path-ownership lanes, or which lanes given paths fall into')
      .argument('[paths...]', 'Paths to resolve to lanes')
      .action(async (paths: string[]) => {
        (await lazy.coord())('ownership', { text: (paths || []).join(' ') });
      })
  );



program
  .command('agent')
  .description('Agent lifecycle, work coordination, and communication')
  .addCommand(
    new Command('register')
      .description('Register a new agent (each agent works in isolated worktree)')
      .option('-n, --name <name>', 'Agent name (required)')
      .option('-i, --id <id>', 'Stable agent ID (optional; generated if omitted). Use a known ID so other agents can address this one directly.')
      .option('-c, --capabilities <caps>', 'Comma-separated capabilities')
      .option('-w, --worktree <branch>', 'Git worktree branch this agent is using')
      .action(async (options) => {
        (await lazy.agent())('register', options);
      })
  )
  .addCommand(
    new Command('heartbeat')
      .description('Send heartbeat for an agent')
      .option('-i, --id <id>', 'Agent ID (required)')
      .action(async (options) => {
        (await lazy.agent())('heartbeat', options);
      })
  )
  .addCommand(
    new Command('status')
      .description('Show agent status')
      .option('-i, --id <id>', 'Agent ID (optional, shows all if omitted)')
      .option('--no-board', 'Do not append collaboration-board handoffs to the output')
      .action(async (options) => {
        (await lazy.agent())('status', options);
      })
  )
  .addCommand(
    new Command('announce')
      .description(
        'Announce intent to work on a resource (informational, enables overlap detection)'
      )
      .option('-i, --id <id>', 'Agent ID (required)')
      .option('-r, --resource <resource>', 'Resource path (file/directory) to work on')
      .option(
        '--intent <intent>',
        'Work intent: editing, reviewing, refactoring, testing, documenting'
      )
      .option('-d, --description <desc>', 'Description of planned changes')
      .option('-f, --files <files>', 'Comma-separated list of files that will be affected')
      .option('--minutes <minutes>', 'Estimated time to complete (in minutes)')
      .action(async (options) => {
        (await lazy.agent())('announce', options);
      })
  )
  .addCommand(
    new Command('complete')
      .description('Mark work as complete on a resource (notifies other agents)')
      .option('-i, --id <id>', 'Agent ID (required)')
      .option('-r, --resource <resource>', 'Resource that work is complete on')
      .action(async (options) => {
        (await lazy.agent())('complete', options);
      })
  )
  .addCommand(
    new Command('overlaps')
      .description('Check for overlapping work (merge conflict risk assessment)')
      .option('-r, --resource <resource>', 'Resource to check (omit to show all active work)')
      .action(async (options) => {
        (await lazy.agent())('overlaps', options);
      })
  )
  .addCommand(
    new Command('broadcast')
      .description('Broadcast a message to all agents')
      .option('-i, --id <id>', 'Agent ID (required)')
      .option('-c, --channel <channel>', 'Channel: broadcast, deploy, review, coordination')
      .option('-m, --message <message>', 'Message payload (JSON or string)')
      .option('-p, --priority <priority>', 'Priority 1-10', '5')
      .action(async (options) => {
        (await lazy.agent())('broadcast', options);
      })
  )
  .addCommand(
    new Command('send')
      .description('Send a direct message to another agent')
      .option('-i, --id <id>', 'Sender agent ID (required)')
      .option('-t, --to <to>', 'Recipient agent ID (required)')
      .option('-m, --message <message>', 'Message payload (JSON or string)')
      .option('-p, --priority <priority>', 'Priority 1-10', '5')
      .action(async (options) => {
        (await lazy.agent())('send', options);
      })
  )
  .addCommand(
    new Command('receive')
      .description('Receive pending messages')
      .option('-i, --id <id>', 'Agent ID (required)')
      .option('-c, --channel <channel>', 'Filter by channel')
      .option('--no-mark-read', 'Do not mark messages as read')
      .action(async (options) => {
        (await lazy.agent())('receive', options);
      })
  )
  .addCommand(
    new Command('deregister')
      .description('Deregister an agent')
      .option('-i, --id <id>', 'Agent ID (required)')
      .action(async (options) => {
        (await lazy.agent())('deregister', options);
      })
  );

program
  .command('connect')
  .description('Point this repo at a UAP control plane tenant (writes .uap/plane.env, verifies the key)')
  .requiredOption('-u, --url <url>', 'Control plane base URL')
  .requiredOption('--org-key <key>', 'Org key (uapok_…) for this tenant')
  .option('-r, --repo <dir>', 'Repo root to write .uap/plane.env into (default cwd)')
  .action(async (options) => {
    (await lazy.connect())(options);
  });

program
  .command('syndicate')
  .description('Push local artifacts to a UAP control plane for judged syndication')
  .addCommand(
    new Command('push')
      .description('Collect and push memories, patterns, skills, droids, policies')
      .option('-u, --url <url>', 'Control plane base URL (default UAP_PLANE_URL or .uap/plane.env)')
      .option('--user-token <key>', 'User key (uapuk_…) that drafts the registry entries')
      .option('-t, --team <team>', 'Team scope for pushed drafts')
      .option('--types <list>', 'Comma-separated collectors: memory,pattern,skill,droid,policy')
      .option('--memory-limit <n>', 'Max recent memories to push', '20')
      .option('-r, --repo <dir>', 'Repo root to collect from (default cwd)')
      .option('--dry-run', 'List what would be pushed without calling the plane')
      .action(async (options) => {
        (await lazy.syndicate())('push', options);
      })
  )
  .addCommand(
    new Command('status')
      .description('Show the syndication queue and recent decisions')
      .option('-u, --url <url>', 'Control plane base URL')
      .option('--token <key>', 'Org/agent token with syndication:read')
      .option('--verdict <verdict>', 'Filter decisions by verdict')
      .option('-r, --repo <dir>', 'Repo holding .uap/plane.env')
      .action(async (options) => {
        (await lazy.syndicate())('status', options);
      })
  )
  .addCommand(
    new Command('queue')
      .description('Trigger a judge run on the plane, then show verdict counts')
      .option('-u, --url <url>', 'Control plane base URL')
      .option('--token <key>', 'Org token with syndication:judge')
      .option('--limit <n>', 'Max entries to judge', '50')
      .option('-r, --repo <dir>', 'Repo holding .uap/plane.env')
      .action(async (options) => {
        (await lazy.syndicate())('queue', options);
      })
  )
  .addCommand(
    new Command('apply')
      .description('Sign off an org/global verdict (signed-in admin user only)')
      .argument('<namespace-id>', 'Registry entry id to sign off')
      .option('-u, --url <url>', 'Control plane base URL')
      .option('--user-token <key>', 'Admin user key (uapuk_…)')
      .option('-r, --repo <dir>', 'Repo holding .uap/plane.env')
      .action(async (namespaceId, options) => {
        (await lazy.syndicate())('apply', { ...options, namespace: namespaceId });
      })
  )
  .addCommand(
    new Command('override')
      .description('Admin override of a syndication verdict')
      .argument('<namespace-id>', 'Registry entry id')
      .argument('<verdict>', 'private | team | org | global | blocked')
      .requiredOption('--reason <text>', 'Why the verdict is overridden')
      .option('-u, --url <url>', 'Control plane base URL')
      .option('--token <key>', 'Org token with syndication:override')
      .option('-r, --repo <dir>', 'Repo holding .uap/plane.env')
      .action(async (namespaceId, verdict, options) => {
        (await lazy.syndicate())('override', { ...options, namespace: namespaceId, verdict });
      })
  )
  .addCommand(
    new Command('install')
      .description('Install the plane-approved share bundle into this repo (skills, droids, policies, patterns, memories)')
      .option('-u, --url <url>', 'Control plane base URL (default UAP_PLANE_URL or .uap/plane.env)')
      .option('--token <key>', 'Org key (uapok_…) with syndication:read')
      .option('--width <width>', 'Bundle width: team | org | global', 'global')
      .option('--types <list>', 'Comma-separated types: skill,droid,policy,pattern,memory')
      .option('-r, --repo <dir>', 'Repo root to install into (default cwd)')
      .option('--dry-run', 'Print what would be installed without writing')
      .option('--force', 'Overwrite files even when the on-disk hash already matches')
      .action(async (options) => {
        (await lazy.syndicateInstall())(options);
      })
  )
  .command('deploy')
  .description('Deployment batching and execution')
  .addCommand(
    new Command('queue')
      .description('Queue a deploy action for batching')
      .option('-a, --agent-id <id>', 'Agent ID (required)')
      .option('-t, --action-type <type>', 'Action type: commit, push, merge, deploy, workflow')
      .option('--target <target>', 'Target (branch, environment, workflow name)')
      .option('-m, --message <message>', 'Commit message (for commit action)')
      .option('-f, --files <files>', 'Comma-separated files (for commit action)')
      .option('-r, --remote <remote>', 'Git remote (for push action)', 'origin')
      .option('--force', 'Force push (for push action)')
      .option('--ref <ref>', 'Git ref (for workflow action)')
      .option('--inputs <inputs>', 'Workflow inputs as JSON (for workflow action)')
      .option('-p, --priority <priority>', 'Priority 1-10', '5')
      .action(async (options) => {
        (await lazy.deploy())('queue', options);
      })
  )
  .addCommand(
    new Command('batch')
      .description('Create a batch from pending deploy actions')
      .option('-v, --verbose', 'Show detailed batch info')
      .action(async (options) => {
        (await lazy.deploy())('batch', options);
      })
  )
  .addCommand(
    new Command('execute')
      .description('Execute a deploy batch')
      .option('-b, --batch-id <id>', 'Batch ID (required)')
      .option('--dry-run', 'Show what would be executed without running')
      .action(async (options) => {
        (await lazy.deploy())('execute', options);
      })
  )
  .addCommand(
    new Command('status')
      .description('Show deploy queue status')
      .option('-v, --verbose', 'Show detailed status')
      .action(async (options) => {
        (await lazy.deploy())('status', options);
      })
  )
  .addCommand(
    new Command('flush')
      .description('Flush all pending deploys (batch and execute)')
      .option('-v, --verbose', 'Show detailed results')
      .option('--dry-run', 'Show what would be executed without running')
      .action(async (options) => {
        (await lazy.deploy())('flush', options);
      })
  )
  .addCommand(
    new Command('config')
      .description('Show deploy batch configuration (window settings)')
      .action(async (options) => {
        (await lazy.deploy())('config', options);
      })
  )
  .addCommand(
    new Command('set-config')
      .description('Set deploy batch configuration (window settings)')
      .option(
        '--message <json>',
        'JSON object with window settings, e.g. {"commit":60000,"push":3000}'
      )
      .action(async (options) => {
        (await lazy.deploy())('set-config', options);
      })
  )
  .addCommand(
    new Command('urgent')
      .description('Enable or disable urgent mode (fast batch windows)')
      .option('--on', 'Enable urgent mode')
      .option('--off', 'Disable urgent mode (default)')
      .action(async (options) => {
        (await lazy.deploy())('urgent', { force: options.on, remote: options.off });
      })
  );

// Task Management
program
  .command('incident')
  .description('Ops incident lifecycle: declare, scaffold reviews, close (Post Incident Review policy)')
  .addCommand(
    new Command('declare')
      .description('Declare an incident (opens the Post Incident Review gate)')
      .argument('[title...]', 'What went wrong')
      .option('-t, --text <text>', 'What went wrong')
      .option('--grace <minutes>', 'Grace window before ship actions block (default 120)')
      .action(async (title, options) => {
        (await lazy.incident())('declare', { ...options, _positional: title });
      })
  )
  .addCommand(
    new Command('review')
      .description('Scaffold the post-incident review (root cause / preventive policy / validation)')
      .option('-i, --id <id>', 'Incident ID (required)')
      .action(async (options) => {
        (await lazy.incident())('review', options);
      })
  )
  .addCommand(
    new Command('close')
      .description('Close an incident (refuses without a complete review unless --force)')
      .option('-i, --id <id>', 'Incident ID (required)')
      .option('--force', 'Close without a complete review (defeats the policy)')
      .action(async (options) => {
        (await lazy.incident())('close', options);
      })
  )
  .addCommand(
    new Command('list')
      .description('List open and closed incidents')
      .option('--json', 'Output as JSON')
      .action(async (options) => {
        (await lazy.incident())('list', options);
      })
  );

// Task Management
program
  .command('task')
  .description('Task management (superior alternative to Beads)')
  .addCommand(
    new Command('create')
      .description('Create a new task')
      .option('-t, --title <title>', 'Task title (required)')
      .option('-d, --description <desc>', 'Task description')
      .option('--type <type>', 'Type: task, bug, feature, epic, chore, story', 'task')
      .option('-p, --priority <priority>', 'Priority: 0-4 (P0=critical, P4=backlog)', '2')
      .option('-l, --labels <labels>', 'Comma-separated labels')
      .option('--parent <parent>', 'Parent task ID (for hierarchy)')
      .option('-n, --notes <notes>', 'Markdown notes')
      .option('--json', 'Output as JSON')
      .action(async (options) => {
        (await lazy.task())('create', options);
      })
  )
  .addCommand(
    new Command('list')
      .description('List tasks')
      .option('-s, --filter-status <status>', 'Filter by status (comma-separated)')
      .option('--status <status>', 'Alias for --filter-status')
      .option('--filter-type <type>', 'Filter by type (comma-separated)')
      .option('--filter-priority <priority>', 'Filter by priority (comma-separated)')
      .option('-a, --filter-assignee <assignee>', 'Filter by assignee')
      .option('-l, --filter-labels <labels>', 'Filter by labels (comma-separated)')
      .option('--search <search>', 'Search in title/description')
      .option('--show-blocked', 'Show only blocked tasks')
      .option('--show-ready', 'Show only ready tasks')
      .option('--no-board', 'Do not append collaboration-board handoffs to the list')
      .option('-v, --verbose', 'Show more details')
      .option('--json', 'Output as JSON')
      .action(async (options) => {
        const filterStatus = options.filterStatus ?? options.status;
        (await lazy.task())('list', { ...options, filterStatus });
      })
  )
  .addCommand(
    new Command('show')
      .description('Show task details')
      .argument('<id>', 'Task ID')
      .option('-v, --verbose', 'Show history')
      .option('--json', 'Output as JSON')
      .action(async (id, options) => {
        (await lazy.task())('show', { id, ...options });
      })
  )
  .addCommand(
    new Command('update')
      .description('Update a task')
      .argument('<id>', 'Task ID')
      .option('-t, --title <title>', 'New title')
      .option('-d, --description <desc>', 'New description')
      .option('--type <type>', 'New type')
      .option('-s, --status <status>', 'New status: open, in_progress, blocked, done, wont_do')
      .option('-p, --priority <priority>', 'New priority (0-4)')
      .option('-a, --assignee <assignee>', 'Assign to agent (use "none" to unassign)')
      .option('-w, --worktree <worktree>', 'Set worktree branch')
      .option('-l, --labels <labels>', 'New labels (comma-separated)')
      .option('-n, --notes <notes>', 'New notes')
      .action(async (id, options) => {
        (await lazy.task())('update', { id, ...options });
      })
  )
  .addCommand(
    new Command('close')
      .description('Close a task (mark as done)')
      .argument('<id>', 'Task ID')
      .option('-r, --reason <reason>', 'Closure reason')
      .action(async (id, options) => {
        (await lazy.task())('close', { id, ...options });
      })
  )
  .addCommand(
    new Command('delete')
      .description('Delete a task')
      .argument('<id>', 'Task ID')
      .action(async (id) => {
        (await lazy.task())('delete', { id });
      })
  )
  .addCommand(
    new Command('ready')
      .description('List tasks ready to work on (no blockers)')
      .option('--json', 'Output as JSON')
      .action(async (options) => {
        (await lazy.task())('ready', options);
      })
  )
  .addCommand(
    new Command('blocked')
      .description('List blocked tasks')
      .option('--json', 'Output as JSON')
      .action(async (options) => {
        (await lazy.task())('blocked', options);
      })
  )
  .addCommand(
    new Command('dep')
      .description('Add a dependency between tasks')
      .option('-f, --from <from>', 'Dependent task (the task that is blocked)')
      .option('-t, --to <to>', 'Blocking task (the task that must complete first)')
      .option('--dep-type <type>', 'Dependency type: blocks, related, discovered_from', 'blocks')
      .action(async (options) => {
        (await lazy.task())('dep', options);
      })
  )
  .addCommand(
    new Command('undep')
      .description('Remove a dependency between tasks')
      .option('-f, --from <from>', 'Dependent task')
      .option('-t, --to <to>', 'Blocking task')
      .action(async (options) => {
        (await lazy.task())('undep', options);
      })
  )
  .addCommand(
    new Command('claim')
      .description('Claim a task (assign + announce work + create worktree)')
      .argument('<id>', 'Task ID')
      .option('-b, --branch <branch>', 'Worktree branch name')
      .action(async (id, options) => {
        (await lazy.task())('claim', { id, ...options });
      })
  )
  .addCommand(
    new Command('release')
      .description('Release a task (mark complete + announce)')
      .argument('<id>', 'Task ID')
      .option('-r, --reason <reason>', 'Completion reason')
      .action(async (id, options) => {
        (await lazy.task())('release', { id, ...options });
      })
  )
  .addCommand(
    new Command('stats')
      .description('Show task statistics')
      .option('--json', 'Output as JSON')
      .action(async (options) => {
        (await lazy.task())('stats', options);
      })
  )
  .addCommand(
    new Command('board')
      .description('Show tasks as a kanban board')
      .action(async (options) => {
        (await lazy.task())('board', options);
      })
  )
  .addCommand(
    new Command('sync')
      .description('Sync tasks with JSONL file (for git versioning)')
      .action(async (options) => {
        (await lazy.task())('sync', options);
      })
  )
  .addCommand(
    new Command('compact')
      .description('Compact old closed tasks into summaries')
      .option('--days <days>', 'Compact tasks older than N days', '90')
      .action(async (options) => {
        (await lazy.task())('compact', options);
      })
  )
  .addCommand(
    new Command('reap')
      .description('Revert stale in_progress tasks (untouched > N days) back to open')
      .option('--days <days>', 'Staleness threshold in days', '14')
      .option('--json', 'Output as JSON')
      .action(async (options) => {
        (await lazy.task())('reap', options);
      })
  )
  .addCommand(
    new Command('sync-beads')
      .description('Import/refresh issues from a legacy .beads tracker into the task DB (idempotent)')
      .option('--json', 'Output as JSON')
      .action(async (options) => {
        (await lazy.task())('sync-beads', options);
      })
  );

// Compliance - protocol verification and auto-fix
program
  .command('compliance')
  .description('UAP protocol compliance checking, auditing, and auto-fix')
  .addCommand(
    new Command('check')
      .description('Run compliance check (schema, memory, Qdrant, worktrees, secrets)')
      .option('-v, --verbose', 'Show detailed information')
      .action(async (options) => {
        (await lazy.compliance())('check', options);
      })
  )
  .addCommand(
    new Command('report')
      .description('Generate detailed compliance report')
      .option('-o, --output <path>', 'Output file path')
      .option('-f, --format <format>', 'Format: text, markdown, json', 'text')
      .option('-v, --verbose', 'Show detailed information')
      .action(async (options) => {
        (await lazy.compliance())('report', options);
      })
  )
  .addCommand(
    new Command('audit')
      .description('Deep compliance audit with verbose output')
      .option('-v, --verbose', 'Show detailed information')
      .action(async (options) => {
        (await lazy.compliance())('audit', options);
      })
  )
  .addCommand(
    new Command('fix')
      .description(
        'Auto-fix compliance issues (schema migrations, Qdrant collections, worktree cleanup)'
      )
      .option('-v, --verbose', 'Show detailed information')
      .action(async (options) => {
        (await lazy.compliance())('fix', options);
      })
  );

program
  .command('coordination')
  .description('Coordination overlap checks and resolution')
  .addCommand(
    new Command('check')
      .description('Check for overlapping work between agents')
      .option('--agents <agents>', 'Comma-separated agent ids or names')
      .option('-r, --resource <resource>', 'Resource to check')
      .option('-v, --verbose', 'Show detailed overlap analysis')
      .option('--json', 'Output as JSON')
      .action(async (options) => {
        (await lazy.coord())('check', options);
      })
  )
  .addCommand(
    new Command('resolve')
      .description('Resolve identified overlaps')
      .argument('<overlapId>', 'Overlap identifier (resource path)')
      .option('--action <action>', 'Resolution action: assign, merge, delegate')
      .option('--json', 'Output as JSON')
      .action(async (overlapId, options) => {
        (await lazy.coord())('resolve', { overlapId, ...options });
      })
  );

program
  .command('skill')
  .description('Skill management and loading')
  .addCommand(
    new Command('list')
      .description('List available skills')
      .option('-c, --category <category>', 'Filter by category')
      .option('--json', 'Output as JSON')
      .action(async (options) => {
        (await lazy.skill())('list', options);
      })
  )
  .addCommand(
    new Command('load')
      .description('Load a specific skill for current session')
      .argument('<skill>', 'Skill name')
      .option('-c, --category <category>', 'Filter by category')
      .action(async (skill, options) => {
        (await lazy.skill())('load', { skill, ...options });
      })
  );

program
  .command('update')
  .description('Update CLAUDE.md, memory system, and all related components')
  .option('--dry-run', 'Show what would be updated without making changes')
  .option('--skip-memory', 'Skip memory system updates')
  .option('--skip-qdrant', 'Skip Qdrant collection updates')
  .option(
    '--pipeline-only',
    'Enforce pipeline-only infrastructure changes (no direct kubectl/terraform)'
  )
  .option('-v, --verbose', 'Show detailed update information')
  .action(async (options) => {
    const { updateCommand } = await import('../cli/update.js');
    await updateCommand(options);
  });

// Dashboard - rich data visualisation and progress tracking
program
  .command('dashboard')
  .alias('dash')
  .description('Rich data visualisation dashboard for tasks, agents, memory, and progress')
  .addCommand(
    new Command('overview')
      .description('Full system overview with charts and progress bars')
      .option('-v, --verbose', 'Show detailed information')
      .option('--compact', 'Compact output for narrow terminals')
      .action(async (options) => {
        (await lazy.dashboard())('overview', options);
      })
  )
  .addCommand(
    new Command('tasks')
      .description('Task breakdown with charts, progress bars, and hierarchy trees')
      .option('-v, --verbose', 'Show detailed information')
      .option('--compact', 'Compact output')
      .action(async (options) => {
        (await lazy.dashboard())('tasks', options);
      })
  )
  .addCommand(
    new Command('agents')
      .description('Agent activity, resource claims, and coordination status')
      .option('-v, --verbose', 'Show detailed information')
      .action(async (options) => {
        (await lazy.dashboard())('agents', options);
      })
  )
  .addCommand(
    new Command('memory')
      .description('Memory system health, capacity, and layer architecture')
      .option('-v, --verbose', 'Show detailed information')
      .action(async (options) => {
        (await lazy.dashboard())('memory', options);
      })
  )
  .addCommand(
    new Command('progress')
      .description('Completion tracking with per-priority and per-type progress')
      .option('-v, --verbose', 'Show detailed information')
      .action(async (options) => {
        (await lazy.dashboard())('progress', options);
      })
  )
  .addCommand(
    new Command('serve')
      .description('Start web-based dashboard server with real-time updates')
      .option('-p, --port <number>', 'Port to listen on (default: 3847)', '3847')
      .option('--host <host>', 'Interface to bind (default: localhost; use 0.0.0.0 for LAN/remote access)', 'localhost')
      .option(
        '--refresh <seconds>',
        'Live snapshot push/poll interval in seconds (min 0.25; default 2, or UAP_DASH_REFRESH_MS)'
      )
      .action(async (options) => {
        (await lazy.dashboard())('serve', {
          port: parseInt(options.port),
          host: options.host,
          refresh: options.refresh,
        });
      })
  )
  .addCommand(
    new Command('stats')
      .description('Session context consumption stats with per-tool breakdown')
      .option('-v, --verbose', 'Show detailed information')
      .action(async (options) => {
        (await lazy.dashboard())('stats', options);
      })
  )
  .addCommand(
    new Command('session')
      .description('Live UAP session state: infrastructure, patterns, skills, git, policies')
      .option('-v, --verbose', 'Show detailed information')
      .option('--compact', 'Compact summary box (for post-task / pre-compact)')
      .action(async (options) => {
        (await lazy.dashboard())('session', options);
      })
  )
  .addCommand(
    new Command('benchmark')
      .description('Benchmark results and performance comparison dashboard')
      .option('-v, --verbose', 'Show detailed information')
      .action(async (options) => {
        (await lazy.dashboard())('benchmark', options);
      })
  )
  .addCommand(
    new Command('policies')
      .description('Policy enforcement status and compliance dashboard')
      .option('-v, --verbose', 'Show detailed information')
      .action(async (options) => {
        (await lazy.dashboard())('policies', options);
      })
  )
  .addCommand(
    new Command('models')
      .description('Multi-model architecture status and routing analytics')
      .option('-v, --verbose', 'Show detailed information')
      .action(async (options) => {
        (await lazy.dashboard())('models', options);
      })
  )
  .addCommand(
    new Command('export')
      .description('Export dashboard data as JSON for external analysis')
      .option('-o, --output <path>', 'Output file path')
      .action(async (options) => {
        (await lazy.dashboard())('export', options);
      })
  )
  .addCommand(
    new Command('history')
      .description('Session history and trend analysis')
      .option('-v, --verbose', 'Show detailed information')
      .action(async (options) => {
        (await lazy.dashboard())('history', options);
      })
  );

// Client folder fleet — registry CLI behind the dashboard's Clients tab
program
  .command('clients')
  .description('Client folder fleet: list, add, remove, scan (feeds the dashboard Clients tab)')
  .addCommand(
    new Command('list')
      .description('Fleet summary for every discovered client (live reads)')
      .action(async () => {
        (await lazy.clients())('list', undefined, {});
      })
  )
  .addCommand(
    new Command('add')
      .description('Pin a client folder manually')
      .argument('<path>', 'Path to the client project root')
      .option('--name <name>', 'Display name (defaults to the folder name)')
      .option('--port <port>', 'Dashboard port for spawn-on-demand (default: 3861+)')
      .action(async (path, options) => {
        (await lazy.clients())('add', path, options);
      })
  )
  .addCommand(
    new Command('remove')
      .description('Unpin a manually added client')
      .argument('<path>', 'Path that was pinned with `add`')
      .action(async (path) => {
        (await lazy.clients())('remove', path, {});
      })
  )
  .addCommand(
    new Command('scan')
      .description('Show what auto-scan discovers')
      .action(async () => {
        (await lazy.clients())('scan', undefined, {});
      })
  )
  .addCommand(
    new Command('stop')
      .description("Stop a client's spawned dashboard (pid ownership-verified)")
      .argument('<path>', 'Path to the client project root')
      .action(async (path) => {
        (await lazy.clients())('stop', path, {});
      })
  );

// Multi-Model Architecture commands - visible in --help, loaded on demand
{
  const modelCmd = program
    .command('model')
    .description(
      'Multi-model architecture management (status, route, plan, compare, presets, select, export, health)'
    )
    // The real subcommands (with their own options like --save) are lazily
    // registered inside the action below, then argv is re-parsed. Allow unknown
    // options/args through the FIRST parse so they survive to the re-parse.
    .allowUnknownOption(true)
    .allowExcessArguments(true)
    .action(async () => {
      // Re-register with full subcommands and re-parse
      const cmds = program.commands as unknown as Command[];
      const idx = cmds.findIndex((c) => c.name() === 'model');
      if (idx >= 0) cmds.splice(idx, 1);
      const registerModelFn = await lazy.model();
      registerModelFn(program);
      await program.parseAsync(process.argv);
    });
  // Show help for model subcommands when invoked without action
  modelCmd.addHelpText('after', '\n  Run `uap model <subcommand>` for details.');
}

// MCP Router - Lightweight hierarchical router for 98%+ token reduction
program
  .command('mcp-router')
  .description('MCP Router - hierarchical router for 98%+ token reduction')
  .addCommand(
    new Command('start')
      .description('Start the MCP router as a stdio server')
      .option('-c, --config <path>', 'Path to mcp.json config file')
      .option('-v, --verbose', 'Enable verbose logging')
      .action(async (options) => {
        (await lazy.mcpRouter())('start', options);
      })
  )
  .addCommand(
    new Command('stats')
      .description('Show router statistics (servers, tools, token savings)')
      .option('-c, --config <path>', 'Path to mcp.json config file')
      .option('-v, --verbose', 'Enable verbose logging')
      .option('--json', 'Output as JSON')
      .action(async (options) => {
        (await lazy.mcpRouter())('stats', options);
      })
  )
  .addCommand(
    new Command('discover')
      .description('Discover tools matching a query')
      .option('-q, --query <query>', 'Search query (required)')
      .option('-s, --server <server>', 'Filter to specific server')
      .option('-l, --limit <limit>', 'Max results', '10')
      .option('-c, --config <path>', 'Path to mcp.json config file')
      .option('-v, --verbose', 'Enable verbose logging')
      .option('--json', 'Output as JSON')
      .action(async (options) => {
        (await lazy.mcpRouter())('discover', options);
      })
  )
  .addCommand(
    new Command('list')
      .description('List configured MCP servers')
      .option('-c, --config <path>', 'Path to mcp.json config file')
      .option('--json', 'Output as JSON')
      .action(async (options) => {
        (await lazy.mcpRouter())('list', options);
      })
  );

// Session Hooks - automatic memory injection and pre-compaction flush
program
  .command('hooks')
  .description(
    'Manage session hooks for Claude Code, Factory.AI, Cursor, VSCode, OpenCode, Codex, ForgeCode, Oh-My-Pi, Hermes, Gambit'
  )
  .addCommand(
    new Command('install')
      .description('Install UAP session hooks')
      .option(
        '-t, --target <target>',
        'Target platform: claude, factory, cursor, vscode, opencode, codex, forgecode, omp, hermes, gambit (default: all)'
      )
      .option(
        '-p, --platform <platform>',
        'Alias for --target (claude, factory, cursor, vscode, opencode, codex, forgecode, omp, hermes, gambit)'
      )
      .option(
        '-g, --global',
        'gambit only: write the global hook set (~/.gambit) instead of the project one'
      )
      .action((options) =>
        lazy
          .hooks()
          .then((m) =>
            m.hooksCommand('install', {
              target: (options.target ?? options.platform) as HooksTarget | undefined,
              global: !!options.global,
            })
          )
      )
  )
  .addCommand(
    new Command('status')
      .description('Show hooks installation status')
      .option(
        '-t, --target <target>',
        'Target platform: claude, factory, cursor, vscode, opencode, codex, forgecode, omp, hermes, gambit (default: all)'
      )
      .option(
        '-p, --platform <platform>',
        'Alias for --target (claude, factory, cursor, vscode, opencode, codex, forgecode, omp, hermes, gambit)'
      )
      .action((options) =>
        lazy
          .hooks()
          .then((m) =>
            m.hooksCommand('status', {
              target: (options.target ?? options.platform) as HooksTarget | undefined,
              global: !!options.global,
            })
          )
      )
  )
  .addCommand(
    new Command('doctor')
      .description('Audit policy-gate coverage across platforms (exit non-zero on gaps)')
      .option('-t, --target <target>', 'Audit a single platform (default: all)')
      .option('-p, --platform <platform>', 'Alias for --target')
      .action((options) =>
        lazy
          .hooks()
          .then((m) =>
            m.hooksCommand('doctor', {
              target: (options.target ?? options.platform) as HooksTarget | undefined,
            })
          )
      )
  );

// Qwen3.5 Tool Call Fixes - performance optimizations for tool calling
const toolCallsCmd = new Command('tool-calls');
toolCallsCmd.description('Manage Qwen3.5 tool call fixes and chat templates');
toolCallsCmd.addCommand(
  new Command('setup').description('Install chat templates and Python scripts').action(async () => {
    (await lazy.toolCalls())('setup');
  })
);
toolCallsCmd.addCommand(
  new Command('test')
    .description('Run reliability test suite')
    .addOption(new Option('--verbose', 'Verbose output'))
    .action(async () => {
      (await lazy.toolCalls())('test');
    })
);
toolCallsCmd.addCommand(
  new Command('status').description('Check current configuration').action(async () => {
    (await lazy.toolCalls())('status');
  })
);
toolCallsCmd.addCommand(
  new Command('fix').description('Apply template fixes to existing templates').action(async () => {
    (await lazy.toolCalls())('fix');
  })
);
program.addCommand(toolCallsCmd);

// MCP Setup - Configure MCP Router for all platforms
program
  .command('mcp-setup')
  .description('Configure MCP Router for all AI harnesses (Claude, Factory, VSCode, Cursor)')
  .option('--force', 'Force replace existing MCP configurations')
  .option('--verbose', 'Enable verbose output')
  .action(async (options) => {
    const fn = await lazy.setupMcpRouter();
    await fn({ force: !!options.force, verbose: !!options.verbose });
  });

// Printing Press - discover and wire up agent-native CLIs from printingpress.dev
const ppCmd = program
  .command('pp')
  .description('Printing Press: find agent-native CLIs and register their MCP servers');
ppCmd
  .command('search')
  .description('Search the printingpress.dev catalog')
  .option('-q, --query <query>', 'Free-text search term')
  .option('-c, --category <category>', 'Category slug (see uap pp categories)')
  .option('-m, --mcp-ready <level>', 'Filter: full | partial | none')
  .option('-l, --limit <limit>', 'Max results', '25')
  .option('--json', 'Output as JSON')
  .action(async (options) => {
    (await lazy.printingPress()).pressSearch(options);
  });
ppCmd
  .command('categories')
  .description('List catalog categories with counts')
  .option('--json', 'Output as JSON')
  .action(async (options) => {
    (await lazy.printingPress()).pressCategories(options);
  });
ppCmd
  .command('show <slug>')
  .description('Show one CLI: install command, MCP binary, required env vars')
  .option('--json', 'Output as JSON')
  .action(async (slug, options) => {
    (await lazy.printingPress()).pressShow(slug, options);
  });
ppCmd
  .command('install <slug>')
  .description('Install a catalog CLI (runs npm; needs --yes)')
  .option('--yes', 'Confirm running the third-party installer')
  .option('--cli-only', 'Install the binary without its skill bundle')
  .action(async (slug, options) => {
    (await lazy.printingPress()).pressInstall(slug, options);
  });
ppCmd
  .command('register <slug>')
  .description('Add a catalog CLI MCP server to the router config')
  .option('-c, --config <path>', 'Config file to write (default ./mcp.json)')
  .option('-g, --global', 'Write ~/.factory/mcp.json instead')
  .option('--json', 'Output as JSON')
  .action(async (slug, options) => {
    (await lazy.printingPress()).pressRegister(slug, options);
  });
ppCmd
  .command('unregister <slug>')
  .description('Remove a catalog CLI MCP server from the router config')
  .option('-c, --config <path>', 'Config file to write (default ./mcp.json)')
  .option('-g, --global', 'Write ~/.factory/mcp.json instead')
  .action(async (slug, options) => {
    (await lazy.printingPress()).pressUnregister(slug, options);
  });
ppCmd
  .command('sync')
  .description('Register every MCP-ready CLI in scope (dry run without --yes)')
  .option('-q, --query <query>', 'Restrict to a search term')
  .option('--category <category>', 'Restrict to a category slug')
  .option('-l, --limit <limit>', 'Max catalog matches', '50')
  .option('--yes', 'Actually write the entries')
  .option('--config <path>', 'Config file to write (default ./mcp.json)')
  .option('-g, --global', 'Write ~/.factory/mcp.json instead')
  .action(async (options) => {
    (await lazy.printingPress()).pressSync(options);
  });
// Schema-diff and policy commands - visible in --help, loaded on demand
program
  .command('schema-diff')
  .description('Detect breaking schema changes between branches')
  .option('-b, --base <branch>', 'Base branch/commit to compare against', 'HEAD~1')
  // The stub only exists to defer the import; the REAL command owns the flag
  // set. Without these, commander rejects any flag the stub does not itself
  // declare ("unknown option '--json'") before the action can swap in the real
  // one — so every new schema-diff flag would silently 404 for callers,
  // including the gate. Same reason the `policy` stub below allows them.
  .allowUnknownOption(true)
  .allowExcessArguments(true)
  .action(async (_options: { base: string }) => {
    const { registerSchemaDiffCommand } = await import('../cli/schema-diff.js');
    // Remove stub and register real command
    const cmds = program.commands as unknown as Command[];
    const idx = cmds.findIndex((c) => c.name() === 'schema-diff');
    if (idx >= 0) cmds.splice(idx, 1);
    registerSchemaDiffCommand(program);
    await program.parseAsync(process.argv);
  });

{
  // The policy command is lazy-loaded but needs to accept arbitrary sub-flags
  // like `-p <id> -c <file>` without strict validation — otherwise commander
  // rejects them before the action can register the real subcommands.
  const policyCmd = program
    .command('policy')
    .description('UAP policy management (list, install, enable, disable, status, add-tool, check, audit, toggle, stage, level)')
    .allowUnknownOption(true)
    .allowExcessArguments(true)
    .action(async () => {
      const cmds = program.commands as unknown as Command[];
      const idx = cmds.findIndex((c) => c.name() === 'policy');
      if (idx >= 0) cmds.splice(idx, 1);
      const registerPolicyFn = await lazy.policy();
      registerPolicyFn(program);
      await program.parseAsync(process.argv);
    });
  policyCmd.addHelpText('after', '\n  Run `uap policy <subcommand>` for details.');
}

// `uap config` — inspect, learn, and set every UAP setting from the registry.
registerConfigCommands(program);

// UAP for Oh-My-Pi - dashboard and controls for omp users
const uapOmpCmd = new Command('uap-omp');
uapOmpCmd.description('UAP integration commands for oh-my-pi (omp) users');

// Dashboard command
uapOmpCmd.addCommand(
  new Command('dashboard')
    .description('Show UAP dashboard with tasks, agents, memory, and worktrees')
    .action(async () => {
      try {
        const uapOmpDir = process.env.HOME + '/.uap/omp';
        const dashboardScript = `${uapOmpDir}/commands/uap-dashboard.sh`;
        if (existsSync(dashboardScript)) {
          // Argv array, never a shell: the path interpolates into a command
          // string at the old call site (prepass debt) and a hostile HOME
          // must not become a shell metacharacter.
          execFileSync('bash', [dashboardScript], { stdio: 'inherit' });
        } else {
          console.error('UAP dashboard not installed. Run: uap-omp install');
        }
      } catch (error: unknown) {
        const err = error as Error;
        console.error('Error showing dashboard:', err.message);
      }
    })
);

// Memory command
uapOmpCmd.addCommand(
  new Command('memory')
    .description('Manage UAP memory for oh-my-pi')
    .addCommand(
      new Command('status').description('Show memory status').action(async () => {
        try {
          const uapOmpDir = process.env.HOME + '/.uap/omp';
          const dbPath = `${uapOmpDir}/memory/short_term.db`;
          if (existsSync(dbPath)) {
            // The omp memory DB is better-sqlite3's own format: read it with
            // the library (lazy — keeps `uap --help` fast), never the sqlite3
            // CLI through a shell. The old call interpolated the path into
            // `execSync` (prepass debt).
            const { default: Database } = await import('better-sqlite3');
            const db = new Database(dbPath, { readonly: true, fileMustExist: true });
            try {
              const row = db
                .prepare('SELECT COUNT(*) as total, COUNT(DISTINCT type) as types FROM memories')
                .get() as { total: number; types: number };
              console.log(`total: ${row.total}\ntypes: ${row.types}`);
            } finally {
              db.close();
            }
          } else {
            console.log('No memory database found. Run: uap-omp install');
          }
        } catch (error: unknown) {
          const err = error as Error;
          console.error('Error checking memory:', err.message);
        }
      })
    )
    .addCommand(
      new Command('query')
        .description('Query memory for relevant context')
        .argument('<search>', 'Search term')
        .option('-n, --limit <number>', 'Max results', '5')
        .action(async (search, options) => {
          try {
            const uapOmpDir = process.env.HOME + '/.uap/omp';
            const dbPath = `${uapOmpDir}/memory/short_term.db`;
            if (existsSync(dbPath)) {
              // Parameterized LIKE + bound LIMIT: the search term is
              // user/LLM-controlled and must never reach a shell or be
              // spliced into SQL text (the old `execSync` call was a real
              // injection surface — `$()` inside its double quotes executed).
              // LIKE wildcards in the TERM are escaped too: a literal `%`
              // search is a literal-% search, not "dump the whole table".
              const { default: Database } = await import('better-sqlite3');
              const parsedLimit = parseInt(options.limit, 10);
              const limit = Number.isFinite(parsedLimit) ? parsedLimit : 5;
              const db = new Database(dbPath, { readonly: true, fileMustExist: true });
              try {
                const rows = db
                  .prepare(
                    "SELECT content, type, importance FROM memories WHERE content LIKE ? ESCAPE '\\' ORDER BY importance DESC LIMIT ?"
                  )
                  .all(`%${String(search).replace(/[\\%_]/g, (m) => `\\${m}`)}%`, Math.max(1, limit)) as Array<{
                  content: string;
                  type: string;
                  importance: number;
                }>;
                for (const r of rows) {
                  console.log(`[${r.type}] (i${r.importance}) ${r.content}`);
                }
              } finally {
                db.close();
              }
            } else {
              console.log('No memory database found. Run: uap-omp install');
            }
          } catch (error: unknown) {
            const err = error as Error;
            console.error('Error querying memory:', err.message);
          }
        })
    )
);

// Worktree command
uapOmpCmd.addCommand(
  new Command('worktree')
    .description('Manage UAP worktrees for oh-my-pi')
    .addCommand(
      new Command('list').description('List active worktrees').action(() => {
        try {
          const uapOmpDir = process.env.HOME + '/.uap/omp';
          const worktreesFile = `${uapOmpDir}/worktrees.json`;
          if (existsSync(worktreesFile)) {
            // Pretty-print it ourselves: no shell, no `cat | jq` dependency
            // (the old pipe interpolated the path through execSync).
            console.log(JSON.stringify(JSON.parse(readFileSync(worktreesFile, 'utf-8')), null, 2));
          } else {
            console.log('No worktrees tracked. Run: uap-omp install');
          }
        } catch (error: unknown) {
          const err = error as Error;
          console.error('Error listing worktrees:', err.message);
        }
      })
    )
    .addCommand(
      new Command('create')
        .description('Create a new worktree')
        .argument('<slug>', 'Worktree slug')
        .action((slug) => {
          try {
            // execFileSync + arg array: the slug is user/LLM-controlled input
            // and must never reach a shell (found by the review pre-pass).
            // The `--` keeps a dash-prefixed slug from being parsed as a flag.
            execFileSync('uap', ['worktree', 'create', '--', slug], { stdio: 'inherit' });
          } catch (error: unknown) {
            const err = error as Error;
            console.error('Error creating worktree:', err.message);
          }
        })
    )
);

// Hooks command
uapOmpCmd.addCommand(
  new Command('hooks')
    .description('Manage UAP hooks for oh-my-pi')
    .addCommand(
      new Command('install').description('Install UAP hooks for oh-my-pi').action(() => {
        try {
          const scriptPath = join(__dirname, '../../scripts/omp/uap-omp.sh');
          if (existsSync(scriptPath)) {
            // Argv array, never a shell (prepass debt: the path used to
            // interpolate into an execSync command string).
            execFileSync('bash', [scriptPath, 'install'], { stdio: 'inherit' });
          } else {
            console.error('UAP hooks script not found. Please rebuild with: npm run build');
          }
        } catch (error: unknown) {
          const err = error as Error;
          console.error('Error installing hooks:', err.message);
        }
      })
    )
    .addCommand(
      new Command('status').description('Show hook installation status').action(() => {
        try {
          const scriptPath = join(__dirname, '../../scripts/omp/uap-omp.sh');
          if (existsSync(scriptPath)) {
            execFileSync('bash', [scriptPath, 'status'], { stdio: 'inherit' });
          } else {
            console.error('UAP hooks script not found. Please rebuild with: npm run build');
          }
        } catch (error: unknown) {
          const err = error as Error;
          console.error('Error checking hook status:', err.message);
        }
      })
    )
);

program.addCommand(uapOmpCmd);

program.parse();
