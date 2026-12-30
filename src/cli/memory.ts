import chalk from 'chalk';
import ora from 'ora';
import Database from 'better-sqlite3';
import { createHash } from 'crypto';
import { existsSync, mkdirSync, writeFileSync, statSync, readdirSync, readFileSync, appendFileSync } from 'fs';
import { join, dirname } from 'path';
import { execSync } from 'child_process';
// QdrantClient lazy-loaded via shared utility (saves ~100ms startup)
import { getQdrantClientClass } from '../utils/lazy-imports.js';
import { loadUapConfig } from '../utils/config-loader.js';
import { inspectQdrantContainer } from '../memory/qdrant-diagnostics.js';
import { DEFAULT_EMBEDDING_ENDPOINT, generateEmbedding, generateEmbeddings } from '../memory/embeddings.js';
import { ensureEmbeddingServer, stopEmbedServer, embedHealthEndpoint } from '../memory/embed-server.js';
import { prepopulateMemory } from '../memory/prepopulate.js';
import { SQLiteShortTermMemory } from '../memory/short-term/sqlite.js';
import { ensureSessionSchema } from '../memory/short-term/schema.js';
import type { AgentContextConfig } from '../types/index.js';
import type { MemoryEntry } from '../memory/backends/base.js';
import type { DiscoveredSkill } from '../memory/prepopulate.js';
import { statusBadge, miniGauge, divider, keyValue, tree, type TreeNode } from './visualize.js';
import { evaluateWriteGate, formatGateResult } from '../memory/write-gate.js';
import { DailyLog, DailyLogEntry } from '../memory/daily-log.js';
import { memoryRoot, qdrantDataPath, shortTermDbPath } from '../memory/paths.js';
import { storeLongTerm, dimensionedName } from '../memory/long-term.js';
import { searchByVector, isDimensionMismatch } from '../memory/qdrant-search.js';
import { propagateCorrection } from '../memory/correction-propagator.js';
import { runMaintenance } from '../memory/memory-maintenance.js';
import {
  formatRecallBanner,
  isQdrantReachable,
  keywordRecallLongTerm,
  planRecall,
  probeRecallHealth,
  recordRecallHealthEvent,
  type RecallPlan,
} from '../memory/recall-health.js';
import { collectDeliverOutcomes } from '../memory/outcome-aggregation.js';

// CRITICAL: Memory databases are NEVER deleted or overwritten.
// They persist with the project for its entire lifecycle.
// Users can manually delete if absolutely necessary.

type MemoryAction =
  | 'status'
  | 'start'
  | 'stop'
  | 'query'
  | 'recall-health'
  | 'store'
  | 'prepopulate'
  | 'promote'
  | 'correct'
  | 'maintain'
  | 'bridge'
  | 'sync-files'
  | 'graph-build'
  | 'graph-status'
  | 'outcomes';

interface MemoryOptions {
  search?: string;
  limit?: string;
  topK?: string;
  threshold?: string;
  content?: string;
  tags?: string;
  importance?: string;
  docs?: boolean;
  git?: boolean;
  since?: string;
  verbose?: boolean;
  /** `outcomes --json`: machine-readable dataset (rows, aggregates, coverage). */
  json?: boolean;
  force?: boolean;
  all?: boolean;
  correction?: string;
  reason?: string;
  dir?: string;
  /** `query --active`: recall by traversing the cue-tag-content graph. */
  active?: boolean;
  /** `query --active`: max reconstruction steps. */
  steps?: string;
  /** `graph build --rebuild`: re-ingest every source. */
  rebuild?: boolean;
  /** `recall-health --quiet`: print nothing when healthy (banner still shows when degraded). */
  quiet?: boolean;
}

export async function memoryCommand(
  action: MemoryAction,
  options: MemoryOptions = {}
): Promise<void> {
  const cwd = process.cwd();

  switch (action) {
    case 'status':
      await showStatus(cwd);
      break;
    case 'recall-health': {
      // Loud degradation (loss 12): the semantic tier can silently fall back
      // to keyword recall. This subcommand is the machine-consumable probe —
      // banner on stdout, exit 1 when degraded — that session-start and
      // `uap doctor` consume so degradation is SEEN, not just recorded.
      const config = loadUapConfig(cwd) ?? {
        version: '1.0.0',
        project: { name: 'project', defaultBranch: 'main' },
      };
      const health = await probeRecallHealth(cwd, config);
      if (health.degraded.length > 0) {
        for (const line of formatRecallBanner(health)) console.log(line);
        recordRecallHealthEvent(health);
        process.exitCode = 1;
      } else if (!options.quiet) {
        console.log(
          'Memory recall healthy: short-term store present, Qdrant reachable, semantic embeddings active.'
        );
      }
      break;
    }
    case 'start':
      await startServices(cwd);
      break;
    case 'stop':
      await stopServices(cwd);
      break;
    case 'graph-build':
      await buildGraph(cwd, options);
      break;
    case 'graph-status':
      await graphStatus(cwd);
      break;
    case 'outcomes':
      await showDeliverOutcomes(cwd, options);
      break;
    case 'query':
      if (!options.search) {
        console.log(chalk.red('Search query is required. Usage: uap memory query <search>'));
        return;
      }
      // Record the consultation before retrieval, so BOTH the active-recall
      // early return and the passive path leave evidence for memory-before-plan.
      recordMemoryQuery(cwd, options.search);
      // Active reconstruction (harness plan E). Opt-in: --active, or
      // UAP_MEMORY_ACTIVE=1 with a non-empty graph. Falls through to the
      // passive path otherwise, so the default behaviour is unchanged.
      if (options.active || (await shouldUseActiveRecallSafe(cwd))) {
        // Falls back to the passive path when reconstruction finds nothing or
        // throws — active recall must never turn a query that WOULD have been
        // answered into silence.
        const answered = await queryActive(cwd, options.search, options);
        if (answered) return;
        console.log(chalk.dim('\n  Falling back to passive retrieval...\n'));
      }
      await queryMemory(
        cwd,
        options.search,
        parseInt(options.limit || options.topK || '10'),
        options.threshold ? parseFloat(options.threshold) : undefined
      );
      break;
    case 'store':
      if (!options.content) {
        console.log(chalk.red('Content is required. Usage: uap memory store <content>'));
        return;
      }
      await storeMemory(
        cwd,
        options.content,
        options.tags,
        parseInt(options.importance || '5'),
        options.force
      );
      break;
    case 'prepopulate':
      await prepopulateFromSources(cwd, options);
      break;
    case 'promote':
      await promoteFromDailyLog(cwd, options);
      break;
    case 'correct':
      await correctMemory(cwd, options);
      break;
    case 'maintain':
      await maintainMemory(cwd, options);
      break;
    case 'sync-files':
      await syncMemoryFiles(cwd, options);
      break;
    case 'bridge': {
      const { bridgeMemory } = await import('../memory/bridge.js');
      const results = bridgeMemory(cwd, { all: options.all });
      console.log(chalk.cyan("\nMemory bridge — native agent memory now points at the UAP store:"));
      for (const r of results) {
        const err = String(r.action).startsWith('error');
        console.log(`  ${err ? chalk.red('\u2717') : chalk.green('\u2713')} ${r.label} (${r.action})  ${chalk.dim(r.file)}`);
      }
      if (results.length === 0) {
        console.log(chalk.yellow('  No coding-agent memory files detected. Re-run with --all to write them anyway.'));
      } else {
        const changed = results.filter((r) => r.action === 'created' || r.action === 'updated').length;
        console.log(chalk.dim(`\n  ${changed} file(s) updated. Agents reading these now recall UAP memory. Refresh anytime: uap memory bridge`));
      }
      break;
    }
  }
}

async function showStatus(cwd: string): Promise<void> {
  console.log('');
  console.log(chalk.bold.cyan('  Memory System Status'));
  console.log(divider(50));
  console.log('');

  let sqliteActive = false;
  let qdrantActive = false;

  // Short-term memory
  const shortTermPath = join(cwd, 'agents/data/memory/short_term.db');
  if (existsSync(shortTermPath)) {
    sqliteActive = true;
    const stats = statSync(shortTermPath);
    const sizeKB = Math.round(stats.size / 1024);

    let entryCount = 0;
    try {
      // count() filters on project_id, and this status view has no project
      // context — a fixed projectId would count rows for a project that does
      // not exist and report 0 on a populated database. Count the store as it
      // is, across every project.
      const db = new Database(shortTermPath, { readonly: true });
      try {
        entryCount = (db.prepare('SELECT COUNT(*) as count FROM memories').get() as {
          count: number;
        }).count;
      } finally {
        db.close();
      }
    } catch {
      /* ignore */
    }

    console.log(`  ${statusBadge('active')} ${chalk.bold('Short-term Memory')}`);
    for (const line of keyValue(
      [
        ['Size', `${sizeKB} KB`],
        ['Entries', entryCount],
        ['Modified', stats.mtime.toLocaleDateString()],
      ],
      { indent: 4 }
    ))
      console.log(line);
    console.log(
      `    ${'Capacity'.padEnd(18)} ${miniGauge(entryCount, 50, 15)} ${chalk.dim(`${entryCount}/50`)}`
    );
  } else {
    console.log(
      `  ${statusBadge('not_available')} ${chalk.bold('Short-term Memory')} ${chalk.dim('Not initialized')}`
    );
  }
  console.log('');

  // Qdrant — via the diagnostics module: a container that is up, absent, or
  // down-and-looping (with the panic cause and the known-fix remediation).
  const qdrant = inspectQdrantContainer();
  if (qdrant.state === 'up') {
    qdrantActive = true;
    console.log(`  ${statusBadge('running')} ${chalk.bold('Qdrant')} ${chalk.dim(qdrant.statusLine)}`);
    console.log(chalk.dim('    Endpoint: http://localhost:6333'));
  } else if (qdrant.state === 'absent') {
    console.log(
      `  ${statusBadge('stopped')} ${chalk.bold('Qdrant')} ${chalk.dim('Container not running')}`
    );
  } else if (qdrant.state === 'unavailable') {
    console.log(
      `  ${statusBadge('not_available')} ${chalk.bold('Qdrant')} ${chalk.dim('Docker not available')}`
    );
  } else {
    // restarting / exited: down and looping — show WHY, and the fix when known.
    // (Found live 2026-11-21: the status badge showed RUNNING over a container
    // panic-looping on a poisoned shard WAL, with no cause and no remediation.)
    console.log(
      `  ${statusBadge('stopped')} ${chalk.bold('Qdrant')} ${chalk.dim(
        `${qdrant.statusLine}${qdrant.exitCode !== undefined ? ` (exit ${qdrant.exitCode})` : ''}`,
      )}`
    );
    if (qdrant.panicLine) {
      console.log(chalk.dim(`    ${qdrant.panicLine.slice(0, 200)}`));
    }
    if (qdrant.knownFix) {
      console.log(chalk.yellow(`    Known fix — ${qdrant.knownFix.label}:`));
      for (const step of qdrant.knownFix.steps) {
        console.log(chalk.yellow(`      ${step}`));
      }
    } else if (qdrant.panicLine) {
      console.log(chalk.dim('    Inspect with: docker logs <qdrant-container>'));
    }
  }
  console.log('');

  // Embeddings (llama.cpp server)
  const embeddingEndpoint = process.env.UAP_EMBEDDING_ENDPOINT || DEFAULT_EMBEDDING_ENDPOINT;
  try {
    const embedResponse = await fetch(`${embeddingEndpoint}/health`, {
      method: 'GET',
      signal: AbortSignal.timeout(2000),
    });

    if (embedResponse.ok) {
      console.log(`  ${statusBadge('active')} ${chalk.bold('Embeddings')}`);
      console.log(`    ${chalk.cyan('nomic-embed-text-v2-moe')} ${chalk.dim(`(llama.cpp @ ${embeddingEndpoint})`)}`);
    } else {
      console.log(
        `  ${statusBadge('stopped')} ${chalk.bold('Embeddings')} ${chalk.dim('Not responding')}`
      );
      console.log(chalk.dim(`    Endpoint: ${embeddingEndpoint}`));
    }
  } catch {
    console.log(
      `  ${statusBadge('not_available')} ${chalk.bold('Embeddings')} ${chalk.dim('Embedding server not running')}`
    );
    console.log(chalk.dim(`    Expected at: ${embeddingEndpoint}`));
  }

  // Architecture tree
  console.log('');
  const layers: TreeNode = {
    label: chalk.bold('Memory Layers'),
    children: [
      {
        label: 'L1 Working',
        status: sqliteActive ? chalk.green('ON') : chalk.red('--'),
        meta: 'SQLite, <1ms',
      },
      {
        label: 'L2 Session',
        status: sqliteActive ? chalk.green('ON') : chalk.red('--'),
        meta: 'SQLite, <5ms',
      },
      {
        label: 'L3 Semantic',
        status: qdrantActive ? chalk.green('ON') : chalk.yellow('--'),
        meta: 'Qdrant, ~50ms',
      },
      {
        label: 'L4 Graph',
        status: sqliteActive ? chalk.green('ON') : chalk.red('--'),
        meta: 'SQLite entities',
      },
    ],
  };
  for (const line of tree(layers)) console.log(line);
  console.log('');
}

export function buildQdrantCompose(bindPath: string): string {
  return `version: '3.8'

services:
  qdrant:
    image: qdrant/qdrant:latest
    container_name: uap-qdrant
    ports:
      - "6333:6333"
      - "6334:6334"
    volumes:
      - ${bindPath}:/qdrant/storage
    environment:
      - QDRANT__SERVICE__GRPC_PORT=6334
    restart: unless-stopped
`;
}

/**
 * The default compose for the singleton `uap-qdrant` container. `bindPath`
 * is ALWAYS absolute (qdrantDataPath()) — a cwd-relative bind tied the
 * vector store to a workspace that a mission re-scaffold deleted on
 * 2026-11-19, and the semantic layer (every embed) 500'd for hours. See
 * qdrantDataPath() for the durable-home doctrine.
 */
export async function startServices(cwd: string): Promise<void> {
  const spinner = ora('Starting memory services...').start();

  // Check for docker-compose file
  const composePaths = [
    join(cwd, 'agents/docker-compose.yml'),
    join(cwd, 'docker/docker-compose.yml'),
  ];

  let composePath: string | null = null;
  for (const path of composePaths) {
    if (existsSync(path)) {
      composePath = path;
      break;
    }
  }

  if (!composePath) {
    // Create default docker-compose
    spinner.text = 'Creating docker-compose.yml...';
    const bindPath = qdrantDataPath();
    // The bind source must exist when docker resolves it at container
    // create — make it here so the generated compose is runnable as-is.
    mkdirSync(bindPath, { recursive: true });
    const defaultCompose = buildQdrantCompose(bindPath);
    const agentsDir = join(cwd, 'agents');
    if (!existsSync(agentsDir)) {
      mkdirSync(agentsDir, { recursive: true });
    }
    composePath = join(agentsDir, 'docker-compose.yml');
    writeFileSync(composePath, defaultCompose);
  }

  try {
    execSync(`docker-compose -f "${composePath}" up -d`, { encoding: 'utf-8', stdio: 'pipe' });
    spinner.succeed('Memory services started');
    // "Started" is not "healthy": a crash-looping container reports started
    // and then dies (observed live: docker status "Restarting (101)"). Verify
    // the endpoint actually answers before promising it works.
    const reachable = await isQdrantReachable('http://localhost:6333', 15000);
    if (reachable) {
      console.log(chalk.green('  ✓ Qdrant healthy at http://localhost:6333'));
    } else {
      console.log(
        chalk.yellow(
          '  ⚠ Qdrant container started but is NOT answering on :6333 — it may be crash-looping. Check: docker logs uap-qdrant'
        )
      );
    }
  } catch (error) {
    spinner.fail('Failed to start memory services');
    console.error(chalk.red('Make sure Docker is installed and running'));
    console.error(error);
  }

  // Qdrant alone is not "memory services": without the embedding server on
  // :8081 every recall silently degrades to keyword search. Start the user
  // unit when present and verify health before claiming it is up.
  const embed = await ensureEmbeddingServer();
  if (embed.healthy) {
    console.log(
      embed.started
        ? chalk.green(`  ✓ Embedding server started and healthy at ${embedHealthEndpoint()}`)
        : chalk.green(`  ✓ Embedding server already healthy at ${embedHealthEndpoint()}`)
    );
  } else if (!embed.unitPresent) {
    console.log(
      chalk.yellow(
        '  ⚠ No uap-embed-server.service unit found — semantic recall stays degraded to keyword search until an embedding server is installed on :8081.'
      )
    );
  } else {
    console.log(
      chalk.yellow(
        `  ⚠ uap-embed-server.service did not answer ${embedHealthEndpoint()}/health — common cause: the model drive is not mounted yet. It will come up on its own; check: systemctl --user status uap-embed-server.service`
      )
    );
  }
}

// isQdrantReachable moved to src/memory/recall-health.ts (shared with the
// recall-health probe). Re-exported here so existing importers
// (src/cli/init.ts) and test mocks keep working unchanged.
export { isQdrantReachable };

async function stopServices(cwd: string): Promise<void> {
  const spinner = ora('Stopping memory services...').start();

  // Mirror of the start path: stop the embedding unit too. It stays ENABLED,
  // so it autostarts at next login; `systemctl --user disable` is the
  // deliberate opt-out.
  if (stopEmbedServer()) {
    console.log(chalk.dim('  Embedding server stopped (unit stays enabled — autostarts next login).'));
  }

  const composePaths = [
    join(cwd, 'agents/docker-compose.yml'),
    join(cwd, 'docker/docker-compose.yml'),
  ];

  let composePath: string | null = null;
  for (const path of composePaths) {
    if (existsSync(path)) {
      composePath = path;
      break;
    }
  }

  if (!composePath) {
    spinner.fail('No docker-compose.yml found');
    return;
  }

  try {
    execSync(`docker-compose -f "${composePath}" down`, { encoding: 'utf-8', stdio: 'pipe' });
    spinner.succeed('Memory services stopped');
  } catch (error) {
    spinner.fail('Failed to stop memory services');
    console.error(error);
  }
}

/**
 * Check Qdrant health and offer to auto-start if not running.
 * Exported for use by other CLI commands and session hooks.
 */
export async function checkQdrantHealth(
  cwd: string,
  options: { autoStart?: boolean; verbose?: boolean } = {}
): Promise<{ healthy: boolean; started: boolean }> {
  let endpoint = 'http://localhost:6333';
  try {
    const config = loadUapConfig(cwd);
    const ep = config?.memory?.longTerm?.endpoint || 'localhost:6333';
    endpoint = ep.startsWith('http') ? ep : `http://${ep}`;
  } catch {
    // use default
  }

  const healthy = await isQdrantReachable(endpoint, 3000);
  if (healthy) {
    if (options.verbose) {
      console.log(`Qdrant is healthy at ${endpoint}`);
    }
    return { healthy: true, started: false };
  }

  if (options.verbose) {
    console.log(`Qdrant not reachable at ${endpoint}`);
  }

  if (options.autoStart) {
    try {
      await startServices(cwd);
      const nowHealthy = await isQdrantReachable(endpoint, 15000);
      if (nowHealthy) {
        if (options.verbose) {
          console.log('Qdrant auto-started successfully');
        }
        return { healthy: true, started: true };
      }
    } catch {
      // Auto-start failed
    }
  }

  return { healthy: false, started: false };
}

async function queryMemory(
  cwd: string,
  search: string,
  limit: number,
  threshold?: number
): Promise<void> {
  console.log(chalk.bold(`\n🔍 Searching for: "${search}" (limit: ${limit})\n`));

  // Load config via shared utility
  const config: AgentContextConfig = loadUapConfig(cwd) ?? {
    version: '1.0.0',
    project: { name: 'project', defaultBranch: 'main' },
  };

  // Recall health first: a degraded backend (Qdrant down, embedding chain
  // on its fallback tier) must present as a LOUD degraded banner plus
  // keyword recall, never as a healthy-looking "No results" — the store
  // may hold the answer while the backend cannot retrieve it.
  const health = await probeRecallHealth(cwd, config);
  if (health.degraded.length > 0) {
    for (const line of formatRecallBanner(health)) console.log(chalk.yellow(line));
    console.log('');
    recordRecallHealthEvent(health);
  }
  const plan = planRecall(health);

  // Query short-term memory (SQLite) first. shortTermDbPath resolves a
  // relative configured path against the MAIN checkout, not the cwd —
  // inside a worktree the join(cwd, ...) form read the worktree's private
  // DB instead of the shared one, silently emptying short-term recall.
  const dbPath = shortTermDbPath(cwd, config.memory?.shortTerm?.path);
  if (existsSync(dbPath)) {
    try {
      const shortTermDb = new SQLiteShortTermMemory({
        dbPath,
        projectId: config.project.name,
        maxEntries: config.memory?.shortTerm?.maxEntries || 50,
      });

      const results = await shortTermDb.query(search, limit);
      await shortTermDb.close();

      if (results.length > 0) {
        console.log(chalk.green(`Found ${results.length} results in short-term memory:\n`));
        for (const r of results) {
          const typeColor =
            r.type === 'action'
              ? chalk.blue
              : r.type === 'observation'
                ? chalk.cyan
                : r.type === 'thought'
                  ? chalk.magenta
                  : chalk.yellow;
          console.log(`  ${typeColor(`[${r.type}]`)} ${chalk.dim(r.timestamp.slice(0, 10))}`);
          console.log(`    ${r.content.slice(0, 150)}${r.content.length > 150 ? '...' : ''}\n`);
        }
      } else {
        console.log(chalk.dim('No results in short-term memory'));
      }
    } catch (error) {
      console.log(chalk.yellow('Could not query short-term memory:'), error);
    }
  }

  // Query long-term memory (Qdrant) when the semantic path is viable
  await queryQdrant(cwd, config, search, limit, threshold, plan);

  // Degraded-mode recall: deterministic keyword scan over the daily-log
  // store, clearly labeled as non-semantic. When the health probe already
  // answered that Qdrant is unreachable, the shared payload scan is skipped
  // too — it would pay a connect timeout to learn what we already know. The
  // daily-log scan still runs, because it is local and it does answer.
  if (plan.useKeywordFallback) {
    await printKeywordRecallFallback(cwd, config, search, limit, {
      skipShared: health.qdrant === 'unreachable',
    });
  }
}

/**
 * Merge local and shared keyword hits deterministically. Duplicate content in
 * the same project keeps the strongest/newest source record.
 */
type KeywordRecallEntry = import('../memory/recall-health.js').KeywordRecallEntry;

function compareKeywordEntries(a: KeywordRecallEntry, b: KeywordRecallEntry): number {
  const text = (left: string, right: string): number => left < right ? -1 : left > right ? 1 : 0;
  return b.score - a.score || text(b.timestamp, a.timestamp) || text(a.content, b.content) ||
    text(a.source ?? 'daily-log', b.source ?? 'daily-log') || text(a.collection ?? '', b.collection ?? '');
}

export function mergeKeywordRecallEntries(
  local: readonly KeywordRecallEntry[],
  shared: readonly KeywordRecallEntry[],
  currentProject: string,
  limit: number,
): KeywordRecallEntry[] {
  const decorated: KeywordRecallEntry[] = [
    ...local.map((hit) => ({
      ...hit,
      project: hit.project ?? currentProject,
      source: hit.source ?? 'daily-log' as const,
    })),
    ...shared.map((hit) => ({
      ...hit,
      project: hit.project ?? 'unknown-project',
      source: hit.source ?? 'qdrant' as const,
    })),
  ];
  const deduped = new Map<string, KeywordRecallEntry>();
  for (const hit of decorated) {
    const key = `${hit.project ?? currentProject}\u0000${hit.content}`;
    const prior = deduped.get(key);
    if (!prior || compareKeywordEntries(hit, prior) < 0) deduped.set(key, hit);
  }
  const resultLimit = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : 0;
  return [...deduped.values()].sort(compareKeywordEntries).slice(0, resultLimit);
}

/** Print non-semantic daily-log and cross-project Qdrant payload matches. */
async function printKeywordRecallFallback(
  cwd: string,
  config: AgentContextConfig,
  search: string,
  limit: number,
  options: { skipShared?: boolean } = {}
): Promise<void> {
  const local = keywordRecallLongTerm(cwd, config, search, limit);
  let shared: KeywordRecallEntry[] = [];
  let incompleteReasons: string[] = [];
  if (options.skipShared) {
    // Nothing to try: the probe already proved the endpoint is not answering,
    // so a scroll would only burn a connect timeout. Daily-log recall below
    // is local and still runs.
  } else {
    try {
      const endpoint = config.memory?.longTerm?.endpoint || 'localhost:6333';
      const url = endpoint.startsWith('http://') || endpoint.startsWith('https://')
        ? endpoint
        : `http://${endpoint}`;
      const apiKey = config.memory?.longTerm?.qdrantCloud?.apiKey || process.env.QDRANT_API_KEY;
      const collection = config.memory?.longTerm?.collection || 'agent_memory';
      const QdrantClientClass = await getQdrantClientClass();
      const client = new QdrantClientClass({ url, apiKey, checkCompatibility: false });
      const { keywordRecallQdrant } = await import('../memory/qdrant-search.js');
      const result = await keywordRecallQdrant(client, collection, search, limit);
      shared = result.hits;
      incompleteReasons = result.incompleteReasons;
    } catch {
      // Local recall remains useful when the shared backend is unavailable.
    }
  }
  const hits = mergeKeywordRecallEntries(local, shared, config.project.name, limit);
  if (incompleteReasons.length > 0) {
    // ONE line, not one per collection: the scan covered less than it was
    // asked to, and silence here would read as "the store is empty".
    console.log(
      chalk.yellow(
        `\n\u26a0 Shared Qdrant keyword scan was incomplete (${incompleteReasons.join(', ')}) — shown results may be partial.`
      )
    );
  }
  if (hits.length > 0) {
    console.log(
      chalk.yellow(
        `\n⚠ Keyword recall (degraded, non-semantic): ${hits.length} daily-log + Qdrant payload entries:\n`
      )
    );
    for (const h of hits) {
      const project = h.project ?? config.project.name;
      const source = h.source === 'qdrant' ? `qdrant:${h.collection ?? 'unknown'}` : 'daily-log';
      console.log(
        `  ${chalk.yellow(`[${h.type}]`)} ${chalk.dim(`(${(h.score * 100).toFixed(0)}% overlap)`)} ${chalk.dim(h.timestamp.slice(0, 10))} ${chalk.dim(`[${project} · ${source}]`)}`
      );
      console.log(`    ${h.content.slice(0, 150)}${h.content.length > 150 ? '...' : ''}\n`);
    }
  } else {
    console.log(chalk.yellow('\n⚠ Keyword recall found no matching daily-log or Qdrant payload entries.'));
  }
}

async function queryQdrant(
  cwd: string,
  config: AgentContextConfig,
  search: string,
  limit: number,
  threshold?: number,
  plan?: RecallPlan
): Promise<void> {
  // Degraded recall: the banner above already said why semantic search is
  // skipped — running it anyway would only produce a misleading "No
  // results in long-term memory" against an unreachable backend, or a
  // fallback-tier vector (384-dim TF-IDF) searched against 768-dim
  // nomic-built collections.
  if (plan && !plan.useVectorSearch) return;

  const endpoint = config.memory?.longTerm?.endpoint || 'localhost:6333';
  const url =
    endpoint.startsWith('http://') || endpoint.startsWith('https://')
      ? endpoint
      : `http://${endpoint}`;
  const apiKey = config.memory?.longTerm?.qdrantCloud?.apiKey || process.env.QDRANT_API_KEY;
  const collection = config.memory?.longTerm?.collection || 'agent_memory';

  try {
    const QdrantClientClass = await getQdrantClientClass();
    // checkCompatibility:false — tolerate client/server minor-version skew
    // (e.g. client 1.18 vs server 1.16); the hard check silently breaks recall.
    const client = new QdrantClientClass({ url, apiKey, checkCompatibility: false });
    await client.getCollections();

    // Real semantic embedding (nomic-embed-text-v2 via llama.cpp). The
    // 'search_query:' prefix is nomic's asymmetric-retrieval counterpart to
    // documents stored with 'search_document:'. (Previously this used a
    // deterministic hash placeholder, so scores were ~random and recall failed.)
    //
    // Computed BEFORE the collection list because its width selects which
    // collections can even be searched.
    const searchVector = await generateEmbedding(`search_query: ${search}`);

    // Collection variants: the configured name, the prepopulated corpus, and
    // the width-pinned sibling the write path uses when the configured
    // collection was built with a different embedding model. Without the last
    // one, everything stored since that model changed is unreachable.
    const collections = await client.getCollections();
    const candidates = [
      collection,
      `${collection}_prepopulated`,
      dimensionedName(collection, searchVector.length),
    ];
    const availableCollections = candidates.filter((c: string) =>
      collections.collections.some((col: { name: string }) => col.name === c)
    );

    if (availableCollections.length === 0) {
      console.log(chalk.dim('\nNo Qdrant collections found. Run `uap memory prepopulate` first.'));
      return;
    }

    let allResults: Array<{ content: string; type: string; score: number; tags?: string[] }> = [];
    let searchFailure: unknown = null;
    for (const col of availableCollections) {
      try {
        const results = await searchByVector(client, col, searchVector, limit);
        for (const r of results) {
          const payload = r.payload;
          if (payload) {
            allResults.push({
              content: (payload.content as string) || '',
              type: (payload.type as string) || 'unknown',
              score: r.score,
              tags: payload.tags as string[] | undefined,
            });
          }
        }
      } catch (error) {
        // A width mismatch is EXPECTED — an older collection built by a
        // different embedding model cannot be searched with this vector, and
        // the width-pinned sibling in the candidate list is the one that can.
        // Anything else is a real fault and must not be swallowed: a bare
        // `catch {}` here hid `client.search is not a function` for a full day,
        // during which every store succeeded and every query returned nothing.
        if (!isDimensionMismatch(error)) searchFailure = error;
      }
    }
    if (allResults.length === 0 && searchFailure) {
      console.log(
        chalk.yellow('\n⚠ Long-term search failed (not "no matches"):') +
          `\n  ${String((searchFailure as { message?: string })?.message ?? searchFailure).slice(0, 200)}`
      );
      await printKeywordRecallFallback(cwd, config, search, limit);
      return;
    }

    // Deduplicate and sort by score
    const seen = new Set<string>();
    allResults = allResults
      .filter((r) => {
        const key = r.content.slice(0, 100);
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .filter((r) => (threshold !== undefined ? r.score >= threshold : true))
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);

    if (allResults.length > 0) {
      console.log(
        chalk.green(`\nFound ${allResults.length} results in long-term memory (Qdrant):\n`)
      );
      for (const r of allResults) {
        const typeColor =
          r.type === 'action'
            ? chalk.blue
            : r.type === 'observation'
              ? chalk.cyan
              : r.type === 'thought'
                ? chalk.magenta
                : chalk.yellow;
        const scoreStr = chalk.dim(`(${(r.score * 100).toFixed(0)}%)`);
        console.log(`  ${typeColor(`[${r.type}]`)} ${scoreStr}`);
        console.log(`    ${r.content.slice(0, 150)}${r.content.length > 150 ? '...' : ''}`);
        if (r.tags && r.tags.length > 0) {
          console.log(`    ${chalk.dim(`tags: ${r.tags.join(', ')}`)}`);
        }
        console.log('');
      }
    } else {
      console.log(chalk.dim('\nNo results in long-term memory'));
    }
  } catch {
    // The probe was healthy but the call failed (backend died mid-query,
    // or the client errored). Say so loudly and degrade to keyword recall
    // instead of a dim "not available" that reads as an empty store.
    console.log(
      chalk.yellow('\n⚠ Qdrant failed during long-term search — semantic recall unavailable.')
    );
    await printKeywordRecallFallback(cwd, config, search, limit);
  }
}

async function storeMemory(
  cwd: string,
  content: string,
  tags?: string,
  importance: number = 5,
  force: boolean = false
): Promise<void> {
  // Apply write gate unless --force is used
  if (!force) {
    const gateResult = evaluateWriteGate(content);
    if (!gateResult.passed) {
      console.log(chalk.bold('\n🚫 Write Gate: REJECTED\n'));
      console.log(chalk.dim(formatGateResult(gateResult)));
      console.log('');
      console.log(chalk.yellow('  This memory does not meet the write gate criteria.'));
      console.log(chalk.yellow('  Use --force to bypass the write gate.'));
      console.log('');
      return;
    }
    console.log(
      chalk.bold('\n✓ Write Gate: PASSED') + chalk.dim(` (score: ${gateResult.score.toFixed(2)})`)
    );
    const matchedCriteria = gateResult.criteria.filter((c) => c.matched);
    if (matchedCriteria.length > 0) {
      console.log(chalk.dim(`  Matched: ${matchedCriteria.map((c) => c.name).join(', ')}`));
    }
  } else {
    console.log(chalk.dim('\n  Write gate bypassed (--force)'));
  }

  console.log(chalk.bold('\n💾 Storing memory...\n'));
  console.log(chalk.dim(`Content: ${content}`));
  console.log(chalk.dim(`Tags: ${tags || 'none'}`));
  console.log(chalk.dim(`Importance: ${importance}/10`));

  // Load config via shared utility
  const config: AgentContextConfig = loadUapConfig(cwd) ?? {
    version: '1.0.0',
    project: { name: 'project', defaultBranch: 'main' },
  };

  // Determine memory type based on importance and tags
  const memoryType: 'action' | 'observation' | 'thought' | 'goal' | 'lesson' | 'decision' =
    tags?.includes('lesson')
      ? 'lesson'
      : tags?.includes('decision')
        ? 'decision'
        : importance >= 8
          ? 'goal'
          : importance >= 6
            ? 'thought'
            : tags?.includes('observation')
              ? 'observation'
              : 'action';

  // Always write to daily log first (staging area).
  //
  // Anchored to the MAIN checkout: the configured path is relative and used to
  // resolve against cwd, so a store issued from inside a worktree — which the
  // worktree policy makes the normal case for anyone doing work — landed in
  // that worktree's private DB that nothing else reads.
  const dbPath = shortTermDbPath(cwd, config.memory?.shortTerm?.path);
  const gateScore = force ? 1.0 : evaluateWriteGate(content).score;
  try {
    const dailyLog = new DailyLog(dbPath);
    dailyLog.write(content, memoryType, gateScore);
    dailyLog.close();
    console.log(chalk.green('\n✓ Written to daily log (staging area)'));
  } catch (error) {
    console.log(chalk.yellow('Could not write to daily log:'), error);
  }

  // Also store in short-term memory (SQLite) for immediate availability
  try {
    const shortTermDb = new SQLiteShortTermMemory({
      dbPath,
      projectId: config.project.name,
      maxEntries: config.memory?.shortTerm?.maxEntries || 50,
    });

    // `importance` was not passed here, so every memory stored at the default
    // of 5 no matter what --importance said. That is the value prune() orders
    // by, so the flag silently did the opposite of its purpose: entries meant
    // to be kept were the first evicted.
    await shortTermDb.store(memoryType, content, importance);
    await shortTermDb.close();

    console.log(chalk.green('✓ Stored in short-term memory (SQLite)'));
    console.log(chalk.dim(`  Type: ${memoryType}`));
    console.log(chalk.dim(`  Path: ${dbPath}`));
  } catch (error) {
    console.log(chalk.red('Failed to store in short-term memory:'), error);
  }

  // Long-term (semantic) storage — the durable tier. Short-term is a rolling
  // window pruned on every write, so without this a memory survives only until
  // the window fills. Every memory that passed the write gate is worth keeping;
  // the gate is what decides that, not a separate importance threshold here.
  const longTerm = await storeLongTerm(config, {
    content,
    type: memoryType,
    importance,
    tags: tags ? tags.split(',').map((t) => t.trim()).filter(Boolean) : [],
    project: config.project.name,
  });
  if (longTerm.stored) {
    console.log(chalk.green('✓ Stored in long-term memory (Qdrant)'));
    console.log(chalk.dim(`  Collection: ${longTerm.collection}`));
  } else {
    // Say so plainly. Reporting a durable write that did not happen is how
    // knowledge gets silently lost.
    console.log(chalk.yellow('⚠ Not stored long-term — this memory is not durable'));
    console.log(chalk.dim(`  ${longTerm.reason}`));
  }
}

async function prepopulateFromSources(cwd: string, options: MemoryOptions): Promise<void> {
  console.log(chalk.bold('\n🧠 Prepopulating Memory from Project Sources\n'));

  // Load config via shared utility
  const config: AgentContextConfig = loadUapConfig(cwd) ?? {
    version: '1.0.0',
    project: { name: 'project', defaultBranch: 'main' },
  };

  const sources: string[] = [];
  if (options.docs) sources.push('documentation');
  if (options.git) sources.push('git history');
  if (sources.length === 0) sources.push('documentation', 'git history');

  console.log(chalk.dim(`Sources: ${sources.join(', ')}`));
  if (options.limit) console.log(chalk.dim(`Git commit limit: ${options.limit}`));
  if (options.since) console.log(chalk.dim(`Git commits since: ${options.since}`));
  console.log('');

  const spinner = ora('Extracting knowledge from project...').start();

  try {
    const { shortTerm, longTerm, skills } = await prepopulateMemory(cwd, {
      docs: options.docs || (!options.docs && !options.git),
      git: options.git || (!options.docs && !options.git),
      skills: true, // Always discover skills
      limit: options.limit ? parseInt(options.limit) : 500,
      since: options.since,
      verbose: options.verbose,
    });

    spinner.succeed(
      `Extracted ${shortTerm.length} short-term, ${longTerm.length} long-term memories, ${skills.length} skills/artifacts`
    );

    // Store short-term memories to SQLite
    if (shortTerm.length > 0) {
      const stSpinner = ora('Storing short-term memories...').start();
      try {
        const dbPath =
          config.memory?.shortTerm?.path || join(cwd, 'agents/data/memory/short_term.db');
        const shortTermDb = new SQLiteShortTermMemory({
          dbPath,
          projectId: config.project.name,
          maxEntries: config.memory?.shortTerm?.maxEntries || 50,
        });

        // Store memories in batch
        const entries = shortTerm.map((m) => ({
          type: m.type,
          content: m.content,
          timestamp: m.timestamp,
        }));
        await shortTermDb.storeBatch?.(entries);
        await shortTermDb.close();

        stSpinner.succeed(`Stored ${shortTerm.length} short-term memories to SQLite`);
        console.log(chalk.dim(`  Database: ${dbPath}`));
      } catch (error) {
        stSpinner.fail('Failed to store short-term memories');
        console.error(chalk.red(error));
      }
    }

    let sessionInserted = 0;
    let graphStats: { entities: number; relationships: number } = { entities: 0, relationships: 0 };

    if (shortTerm.length > 0 || longTerm.length > 0) {
      const sessionSpinner = ora('Storing session memories...').start();
      try {
        const dbPath =
          config.memory?.shortTerm?.path || join(cwd, 'agents/data/memory/short_term.db');
        sessionInserted = storeSessionMemories(dbPath, config.project.name, shortTerm, longTerm);
        sessionSpinner.succeed(`Stored ${sessionInserted} session memories`);
      } catch (error) {
        sessionSpinner.fail('Failed to store session memories');
        console.error(chalk.red(error));
      }
    }

    if (longTerm.length > 0 || skills.length > 0) {
      const graphSpinner = ora('Building knowledge graph...').start();
      try {
        const dbPath =
          config.memory?.shortTerm?.path || join(cwd, 'agents/data/memory/short_term.db');
        graphStats = await storeKnowledgeGraph(dbPath, config.project.name, longTerm, skills);
        graphSpinner.succeed(
          `Stored ${graphStats.entities} entities, ${graphStats.relationships} relationships`
        );
      } catch (error) {
        graphSpinner.fail('Failed to build knowledge graph');
        console.error(chalk.red(error));
      }
    }

    // Store long-term memories (Qdrant + export)
    if (longTerm.length > 0) {
      console.log(chalk.dim(`\n  Long-term memories ready: ${longTerm.length} entries`));
      const ltSpinner = ora('Storing long-term memories to Qdrant...').start();
      const ltResult = await storeLongTermToQdrant(longTerm, config);
      if (ltResult.stored > 0) {
        ltSpinner.succeed(`Stored ${ltResult.stored} long-term memories to ${ltResult.backend}`);
      } else {
        ltSpinner.warn(`Skipped long-term store: ${ltResult.reason || 'Qdrant not available'}`);
      }

      // Save long-term memories as JSON for manual import or Qdrant storage
      const ltPath = join(cwd, 'agents/data/memory/long_term_prepopulated.json');
      const ltDir = join(cwd, 'agents/data/memory');
      if (!existsSync(ltDir)) {
        mkdirSync(ltDir, { recursive: true });
      }
      writeFileSync(ltPath, JSON.stringify(longTerm, null, 2));
      console.log(chalk.dim(`  Exported to: ${ltPath}`));
    }

    // Summary by type
    console.log(chalk.bold('\n📊 Memory Summary:\n'));
    const byType = {
      observations: longTerm.filter((m) => m.type === 'observation').length,
      thoughts: longTerm.filter((m) => m.type === 'thought').length,
      actions: longTerm.filter((m) => m.type === 'action').length,
      goals: longTerm.filter((m) => m.type === 'goal').length,
    };
    console.log(chalk.dim(`  Observations: ${byType.observations}`));
    console.log(chalk.dim(`  Thoughts: ${byType.thoughts}`));
    console.log(chalk.dim(`  Actions: ${byType.actions}`));
    console.log(chalk.dim(`  Goals: ${byType.goals}`));
    console.log(chalk.dim(`  Session memories: ${sessionInserted}`));
    console.log(chalk.dim(`  Graph entities: ${graphStats.entities}`));
    console.log(chalk.dim(`  Graph relationships: ${graphStats.relationships}`));

    // Show sample memories
    if (options.verbose && shortTerm.length > 0) {
      console.log(chalk.bold('\n📝 Sample Memories:\n'));
      for (const mem of shortTerm.slice(0, 3)) {
        console.log(
          chalk.cyan(`  [${mem.type}] `) + chalk.dim(mem.content.substring(0, 100) + '...')
        );
      }
    }

    console.log(chalk.green('\n✅ Memory prepopulation complete!\n'));
  } catch (error) {
    spinner.fail('Failed to prepopulate memory');
    console.error(chalk.red(error));
  }
}

/**
 * Record that a memory query ran, so the `memory-before-plan` gate has the
 * evidence it looks for.
 *
 * That enforcer requires a recent `session_memories` row of type
 * `memory_query` (or content mentioning `uap memory query`) and, finding none,
 * tells the agent to "run `uap memory query`" — but nothing ever wrote that
 * row, so its own remedy could not clear it and the gate blocked planning
 * outright. Writing the row here closes that loop.
 *
 * Best-effort by design: recording is bookkeeping, and must never make a
 * memory query fail.
 */
export function recordMemoryQuery(cwd: string, search: string): void {
  // Protected evidence first. The DB row below is an ordinary row in a database
  // the agent writes to constantly, so it proves little on its own; this file
  // lives under .uap/evidence/, which self-protect refuses agent writes to.
  // The CLI is not an agent tool call, so it is not gated writing here.
  //
  // Anchored to the MAIN checkout, not cwd. The gate reads evidence relative to
  // its own cwd and repo_root(), both of which are the main checkout — so a
  // query run from inside a worktree (which the worktree policy MANDATES) wrote
  // evidence the gate could not see, and it silently fell through to the "db
  // row" branch. That is the weak route this evidence exists to replace, so the
  // hardening was inert in the exact workflow the repo requires. Verified by
  // running the enforcer with cwd+roots set the way the hook sets them.
  try {
    const evidenceDir = join(memoryRoot(cwd), '.uap', 'evidence');
    mkdirSync(evidenceDir, { recursive: true });
    const line = `${Math.floor(Date.now() / 1000)}\t${search.replace(/[\t\n\r]/g, ' ')}\n`;
    appendFileSync(join(evidenceDir, 'memory-queries.log'), line);
  } catch {
    // Evidence is best-effort; never fail the query over bookkeeping.
  }

  try {
    const config = loadUapConfig(cwd);
    const dbPath = shortTermDbPath(cwd, config?.memory?.shortTerm?.path);
    mkdirSync(dirname(dbPath), { recursive: true });

    const db = new Database(dbPath);
    ensureSessionSchema(db);
    // (session_id, content) is UNIQUE, so re-running the same query must
    // REFRESH the timestamp. INSERT OR IGNORE would keep the original one and
    // leave the evidence stale — the exact failure this function exists to fix.
    db.prepare(
      `INSERT INTO session_memories (session_id, timestamp, type, content, importance)
       VALUES (?, ?, 'memory_query', ?, 5)
       ON CONFLICT(session_id, content) DO UPDATE SET timestamp = excluded.timestamp`
    ).run(
      config?.project?.name || 'default',
      new Date().toISOString(),
      `uap memory query: ${search}`
    );
    db.close();
  } catch {
    // Never let bookkeeping break the query the user actually asked for.
  }
}

function storeSessionMemories(
  dbPath: string,
  projectId: string,
  shortTerm: MemoryEntry[],
  longTerm: MemoryEntry[]
): number {
  const db = new Database(dbPath);
  ensureSessionSchema(db);

  const entries = [...shortTerm, ...longTerm.filter((m) => (m.importance || 0) >= 7)];
  const unique = new Map(entries.map((m) => [m.content, m]));
  const stmt = db.prepare(`
    INSERT OR IGNORE INTO session_memories (session_id, timestamp, type, content, importance)
    VALUES (?, ?, ?, ?, ?)
  `);
  const insertMany = db.transaction((items: MemoryEntry[]) => {
    let inserted = 0;
    for (const entry of items) {
      inserted += stmt.run(
        projectId,
        entry.timestamp,
        entry.type,
        entry.content,
        entry.importance ?? 5
      ).changes;
    }
    return inserted;
  });

  const inserted = insertMany([...unique.values()]);
  db.close();
  return inserted;
}

async function storeKnowledgeGraph(
  dbPath: string,
  projectName: string,
  longTerm: MemoryEntry[],
  skills: DiscoveredSkill[]
): Promise<{ entities: number; relationships: number }> {
  // Use the KnowledgeGraph class for graph operations
  const { KnowledgeGraph } = await import('../memory/knowledge-graph.js');
  const graph = new KnowledgeGraph(dbPath);

  let entities = 0;
  let relationships = 0;

  // Create project entity
  const projectEntity = graph.upsertEntity('project', projectName);
  if (projectEntity.id) entities++;

  // Extract file paths from long-term memories
  const filePaths = new Set<string>();
  for (const entry of longTerm) {
    const file = entry.metadata?.file;
    if (typeof file === 'string') filePaths.add(file);
    const files = entry.metadata?.files;
    if (Array.isArray(files)) {
      for (const item of files) {
        if (typeof item === 'string') filePaths.add(item);
      }
    }
  }

  // Create file entities and relationships
  for (const file of filePaths) {
    const fileEntity = graph.upsertEntity('file', file);
    if (fileEntity.id) entities++;
    if (projectEntity.id && fileEntity.id) {
      graph.addRelationship(projectEntity.id, fileEntity.id, 'contains');
      relationships++;
    }
  }

  // Create skill entities and relationships
  for (const skill of skills) {
    const skillEntity = graph.upsertEntity(skill.type, skill.name);
    if (skillEntity.id) entities++;
    if (projectEntity.id && skillEntity.id) {
      graph.addRelationship(projectEntity.id, skillEntity.id, 'contains');
      relationships++;
    }
  }

  graph.close();
  return { entities, relationships };
}

// upsertEntity and insertRelationship removed — now delegated to KnowledgeGraph class

function toDeterministicUuid(value: string): string {
  const hash = createHash('sha256').update(value).digest('hex');
  const timeLow = hash.slice(0, 8);
  const timeMid = hash.slice(8, 12);
  const timeHighAndVersion = `5${hash.slice(13, 16)}`;
  const clockSeq = ((parseInt(hash.slice(16, 18), 16) & 0x3f) | 0x80).toString(16).padStart(2, '0');
  const clockSeqLow = hash.slice(18, 20);
  const node = hash.slice(20, 32);
  return `${timeLow}-${timeMid}-${timeHighAndVersion}-${clockSeq}${clockSeqLow}-${node}`;
}

/**
 * Sync Claude Code memory topic files (markdown + frontmatter) into the Qdrant
 * long-term store so `uap memory query` recalls them. The plain `store` path only
 * reaches SQLite / working memory; this embeds + upserts each file (deterministic,
 * idempotent id) through the same pipeline prepopulate uses.
 */
async function syncMemoryFiles(cwd: string, options: MemoryOptions): Promise<void> {
  const { claudeMemoryIndexPath } = await import('../memory/bridge.js');
  const dir = options.dir || dirname(claudeMemoryIndexPath(cwd));
  if (!existsSync(dir)) {
    console.log(chalk.yellow(`No memory directory at ${dir}. Nothing to sync.`));
    return;
  }
  const files = readdirSync(dir).filter((f) => f.endsWith('.md') && f !== 'MEMORY.md');
  if (files.length === 0) {
    console.log(chalk.yellow(`No memory topic files in ${dir}.`));
    return;
  }

  const typeMap: Record<string, MemoryEntry['type']> = {
    feedback: 'lesson',
    project: 'decision',
    reference: 'observation',
    user: 'observation',
  };

  const entries: MemoryEntry[] = [];
  for (const file of files) {
    const slug = file.replace(/\.md$/, '');
    const full = join(dir, file);
    const raw = readFileSync(full, 'utf-8');
    let name = slug;
    let description = '';
    let fmType = 'lesson';
    let body = raw;
    if (raw.startsWith('---')) {
      const end = raw.indexOf('\n---', 3);
      if (end !== -1) {
        const fm = raw.slice(3, end);
        body = raw.slice(end + 4).trim();
        for (const line of fm.split('\n')) {
          const m = /^(name|description|type):\s*(.*)$/.exec(line.trim());
          if (m) {
            if (m[1] === 'name') name = m[2];
            else if (m[1] === 'description') description = m[2];
            else fmType = m[2];
          }
        }
      }
    }
    const content = `${name} \u2014 ${description}\n\n${body}`.slice(0, 1500).trim();
    entries.push({
      id: `memfile:${slug}`,
      timestamp: statSync(full).mtime.toISOString(),
      type: typeMap[fmType] || 'lesson',
      content,
      tags: ['claude-memory', fmType, slug],
      importance: fmType === 'feedback' || fmType === 'project' ? 8 : 6,
      metadata: { source: 'memory-file', file, docTitle: name, section: 'memory' },
    });
  }

  const spinner = ora(`Embedding + upserting ${entries.length} memory files...`).start();
  const config: AgentContextConfig =
    loadUapConfig(cwd) ??
    ({ version: '1.0.0', project: { name: 'project', defaultBranch: 'main' } } as AgentContextConfig);
  const result = await storeLongTermToQdrant(entries, config);
  if (result.stored > 0) {
    spinner.succeed(`Synced ${result.stored} memory files \u2192 ${result.backend}`);
  } else {
    spinner.fail(`Sync failed: ${result.reason || 'unknown'} (${result.backend})`);
  }
}

async function storeLongTermToQdrant(
  longTerm: MemoryEntry[],
  config: AgentContextConfig
): Promise<{ stored: number; backend: string; reason?: string }> {
  if (longTerm.length === 0) {
    return { stored: 0, backend: 'qdrant', reason: 'No long-term entries' };
  }
  if (config.memory?.longTerm?.provider === 'github') {
    return { stored: 0, backend: 'github', reason: 'Long-term provider set to github' };
  }
  const endpoint = config.memory?.longTerm?.endpoint || 'localhost:6333';
  const url =
    endpoint.startsWith('http://') || endpoint.startsWith('https://')
      ? endpoint
      : `http://${endpoint}`;
  const apiKey = config.memory?.longTerm?.qdrantCloud?.apiKey || process.env.QDRANT_API_KEY;
  const collection = config.memory?.longTerm?.collection || 'agent_memory';

  const QdrantClientClass = await getQdrantClientClass();
  const client = new QdrantClientClass({ url, apiKey });
  try {
    await client.getCollections();
  } catch {
    return { stored: 0, backend: 'qdrant', reason: 'Qdrant not reachable' };
  }

  try {
    // Probe the active embedder once to learn the real vector dimension (768 for
    // nomic-embed-text-v2-moe) so the collection matches what we and the query path embed.
    const vectorDim = (await generateEmbedding('search_document: probe')).length;

    const collections = await client.getCollections();
    let collectionName = collection;
    const exists = collections.collections.some((c: { name: string }) => c.name === collectionName);
    if (exists) {
      const info = await client.getCollection(collectionName);
      const size = (info.config as { params?: { vectors?: { size?: number } } }).params?.vectors
        ?.size;
      if (size && size !== vectorDim) {
        collectionName = `${collectionName}_prepopulated`;
      }
    }

    const finalExists = collections.collections.some(
      (c: { name: string }) => c.name === collectionName
    );
    if (!finalExists) {
      await client.createCollection(collectionName, {
        vectors: { size: vectorDim, distance: 'Cosine' },
      });
    }

    const batchSize = 64;
    for (let i = 0; i < longTerm.length; i += batchSize) {
      const batch = longTerm.slice(i, i + batchSize);
      const vectors = await generateEmbeddings(
        batch.map((e) => `search_document: ${e.content} ${e.tags?.join(' ') || ''}`)
      );
      const points = batch.map((entry, j) => ({
        id: toDeterministicUuid(entry.id),
        vector: vectors[j],
        payload: {
          timestamp: entry.timestamp,
          type: entry.type,
          content: entry.content,
          tags: entry.tags,
          importance: entry.importance,
          ...entry.metadata,
        },
      }));

      await client.upsert(collectionName, { points });
    }

    return { stored: longTerm.length, backend: `qdrant (${url}, ${collectionName})` };
  } catch (error) {
    return {
      stored: 0,
      backend: `qdrant (${url})`,
      reason: error instanceof Error ? error.message : 'Qdrant error',
    };
  }
}

/** Memory types the promote path accepts (shared by working + semantic tiers). */
const PROMOTE_TYPES = ['goal', 'action', 'observation', 'thought', 'lesson', 'decision'] as const;
type PromoteType = (typeof PROMOTE_TYPES)[number];

/**
 * E.3 (wave 2.3): map daily-log entries marked for semantic storage into the
 * MemoryEntry shape the long-term collection consumes — the same shape
 * prepopulate and sync-files upsert, so promoted history queries identically.
 * Pure; exported for tests.
 */
export function semanticEntriesFor(pending: DailyLogEntry[]): MemoryEntry[] {
  return pending.map((e) => ({
    id: String(e.id),
    timestamp: e.timestamp || new Date(e.date).toISOString(),
    type: (PROMOTE_TYPES.includes(e.type as PromoteType) ? e.type : 'observation') as MemoryEntry['type'],
    content: e.content,
    tags: ['daily-log', 'promoted'],
    importance: Math.round(e.gateScore * 10),
    metadata: { source: 'daily-log-promote', gateScore: e.gateScore },
  }));
}

export async function promoteFromDailyLog(cwd: string, _options: MemoryOptions): Promise<void> {
  console.log(chalk.bold('\n📋 Daily Log Promotion Review\n'));

  const config: AgentContextConfig = loadUapConfig(cwd) ?? {
    version: '1.0.0',
    project: { name: 'project', defaultBranch: 'main' },
  };

  const dbPath = config.memory?.shortTerm?.path || join(cwd, 'agents/data/memory/short_term.db');

  try {
    const dailyLog = new DailyLog(dbPath);
    const candidates = dailyLog.getPromotionCandidates();

    if (candidates.length === 0) {
      console.log(
        chalk.dim(
          '  No candidates for promotion. All entries are either already promoted or below threshold.'
        )
      );
      dailyLog.close();
      return;
    }

    console.log(chalk.dim(`  Found ${candidates.length} candidates for promotion:\n`));

    const shortTermDb = new SQLiteShortTermMemory({
      dbPath,
      projectId: config.project.name,
      maxEntries: config.memory?.shortTerm?.maxEntries || 50,
    });

    let promoted = 0;
    // E.3 (wave 2.3): the semantic branch used to only MARK entries — nothing
    // ever embedded them, so "Marked for semantic storage" was a promise the
    // pipeline never kept. Collect them here, embed + upsert below.
    const semanticPending: DailyLogEntry[] = [];

    for (const candidate of candidates) {
      const { entry, suggestedTier, reason } = candidate;
      console.log(
        `  ${chalk.cyan(`[${entry.date}]`)} ${entry.content.slice(0, 100)}${entry.content.length > 100 ? '...' : ''}`
      );
      console.log(
        chalk.dim(`    → ${suggestedTier} (score: ${entry.gateScore.toFixed(2)}) - ${reason}`)
      );

      // Auto-promote based on score
      if (suggestedTier === 'working') {
        const memType: PromoteType = PROMOTE_TYPES.includes(entry.type as PromoteType)
          ? (entry.type as PromoteType)
          : 'observation';
        await shortTermDb.store(
          memType as import('../memory/short-term/sqlite.js').ShortTermMemoryType,
          entry.content,
          Math.round(entry.gateScore * 10)
        );
        dailyLog.markPromoted(entry.id, 'working');
        promoted++;
        console.log(chalk.green(`    ✓ Promoted to working memory`));
      } else {
        semanticPending.push(entry);
        dailyLog.markPromoted(entry.id, 'semantic');
        promoted++;
        console.log(chalk.green(`    ✓ Marked for semantic storage`));
      }
      console.log('');
    }

    await shortTermDb.close();

    // E.3: keep the promise — embed the semantic tier into the long-term
    // collection on the same batch-upsert path prepopulate and sync-files use,
    // so promoted history is recall-able, not just labeled.
    if (semanticPending.length > 0) {
      const entries = semanticEntriesFor(semanticPending);
      const spinner = ora(`Embedding ${entries.length} semantic entr(y/ies)...`).start();
      const result = await storeLongTermToQdrant(entries, config);
      if (result.stored > 0) {
        spinner.succeed(`Embedded ${result.stored} semantic entr(y/ies) → ${result.backend}`);
      } else {
        // Say so plainly: a promoted-but-not-embedded entry is lost to recall.
        spinner.fail(`Semantic embedding FAILED: ${result.reason || 'unknown'} (${result.backend})`);
        console.log(chalk.yellow('  The entries are marked promoted but remain unrecall-able.'));
      }
    }

    dailyLog.close();
    console.log(chalk.bold.green(`\n  Promoted ${promoted} entries.\n`));
  } catch (error) {
    console.log(chalk.red('Failed to promote:'), error);
  }
}

async function correctMemory(cwd: string, options: MemoryOptions): Promise<void> {
  console.log(chalk.bold('\n🔄 Correction Propagation\n'));

  if (!options.search || !options.correction) {
    console.log(
      chalk.red('  Usage: uap memory correct <search> --correction <corrected> [--reason <reason>]')
    );
    return;
  }

  const config: AgentContextConfig = loadUapConfig(cwd) ?? {
    version: '1.0.0',
    project: { name: 'project', defaultBranch: 'main' },
  };

  const dbPath = config.memory?.shortTerm?.path || join(cwd, 'agents/data/memory/short_term.db');
  const result = propagateCorrection(
    dbPath,
    options.search,
    options.correction,
    options.reason || 'user correction'
  );

  if (result.originalFound) {
    console.log(chalk.green(`  ✓ Found and corrected across ${result.tiersUpdated.length} tiers`));
    console.log(chalk.dim(`    Tiers updated: ${result.tiersUpdated.join(', ')}`));
    console.log(chalk.dim(`    Superseded entries: ${result.supersededCount}`));
    if (result.originalContent) {
      console.log(chalk.dim(`    Original: ${result.originalContent.slice(0, 100)}...`));
    }
    console.log(chalk.dim(`    Corrected: ${options.correction}`));
  } else {
    console.log(chalk.yellow(`  No matching entries found for: "${options.search}"`));
    console.log(chalk.dim('  The correction was still logged to the daily log for reference.'));
  }
  console.log('');
}

async function maintainMemory(cwd: string, _options: MemoryOptions): Promise<void> {
  console.log(chalk.bold('\n🔧 Memory Maintenance\n'));

  const config: AgentContextConfig = loadUapConfig(cwd) ?? {
    version: '1.0.0',
    project: { name: 'project', defaultBranch: 'main' },
  };

  const dbPath = config.memory?.shortTerm?.path || join(cwd, 'agents/data/memory/short_term.db');
  const spinner = ora('Running maintenance cycle...').start();

  const result = runMaintenance(dbPath);
  spinner.succeed('Maintenance complete');

  console.log('');
  console.log(chalk.dim(`  Decayed entries updated: ${result.decayedEntriesUpdated}`));
  console.log(chalk.dim(`  Stale entries pruned: ${result.staleEntriesPruned}`));
  console.log(chalk.dim(`  Daily logs archived: ${result.dailyLogsArchived}`));
  console.log(chalk.dim(`  Duplicates removed: ${result.duplicatesRemoved}`));
  if (result.staleWorktrees.length > 0) {
    console.log(chalk.yellow(`  Stale worktrees: ${result.staleWorktrees.length}`));
  }
  console.log('');

  if (result.recommendations.length > 0) {
    console.log(chalk.bold('  Recommendations:'));
    for (const rec of result.recommendations) {
      console.log(`    ${chalk.yellow('•')} ${rec}`);
    }
  }
  console.log('');
}


// ---------------------------------------------------------------------------
// Active memory reconstruction (harness plan E3) — the caller area E lacked.
// ---------------------------------------------------------------------------

/** `shouldUseActiveRecall` that can never break the normal query path. */
async function shouldUseActiveRecallSafe(cwd: string): Promise<boolean> {
  try {
    const { shouldUseActiveRecall } = await import('../memory/reconstruct-store.js');
    return shouldUseActiveRecall(cwd);
  } catch {
    return false;
  }
}

/** Positive integer or undefined — never NaN, which silently disables a loop. */
function positiveInt(raw: string | undefined): number | undefined {
  if (raw == null) return undefined;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

/**
 * Recall by traversing the graph. Returns TRUE when it produced an answer, so
 * the caller can fall back to passive retrieval instead of reporting silence.
 */
async function queryActive(cwd: string, search: string, options: MemoryOptions): Promise<boolean> {
  let result;
  try {
    const { recallActive } = await import('../memory/reconstruct-store.js');
    console.log(chalk.bold(`\n🧠 Active reconstruction: "${search}"\n`));
    result = await recallActive(cwd, search, {
      maxSteps: positiveInt(options.steps),
      maxContext: positiveInt(options.limit ?? options.topK),
    });
  } catch (error) {
    // A corrupt graph must not break a command that works passively — and this
    // path auto-engages under UAP_MEMORY_ACTIVE, i.e. when the user did not ask.
    console.log(chalk.yellow(`  Active reconstruction failed: ${String(error).slice(0, 120)}`));
    return false;
  }

  if (result.graphEmpty) {
    // Say so rather than printing "no results" — an empty index and an empty
    // answer are different failures and want different fixes.
    console.log(chalk.yellow('  The memory graph is empty — nothing to traverse.'));
    console.log(chalk.dim('  Populate it: uap memory graph build'));
    return false;
  }

  const cov = result.build?.coverage;
  if (cov) {
    // Coverage up front: recall over a partial corpus is worse than no recall
    // if the reader assumes it is complete.
    console.log(
      chalk.dim(`  corpus: ${cov.shortTerm} short-term + ${cov.longTerm} long-term memories`)
    );
    if (cov.longTerm === 0) {
      console.log(
        chalk.yellow('  long-term store unreachable — this answer covers short-term memory only.')
      );
    }
  }

  for (const [i, step] of result.steps.entries()) {
    const dropped = step.dropped.length > 0 ? `, dropped ${step.dropped.length} (context full)` : '';
    console.log(
      chalk.dim(
        `  step ${i + 1}: expanded ${step.expandedCues.length} cue(s) -> ` +
          `${step.tags.length} tag(s), kept ${step.kept.length}, pruned ${step.pruned.length}${dropped}`
      )
    );
  }
  console.log('');

  if (result.context.length === 0) {
    console.log(chalk.dim('  No evidence survived pruning.'));
    return false;
  }

  console.log(chalk.green(`Reconstructed ${result.context.length} memor(ies):\n`));
  for (const node of result.context) {
    const when = node.occurredAt ? chalk.dim(node.occurredAt.slice(0, 10)) : '';
    console.log(`  ${chalk.cyan(`[${node.layer}]`)} ${when}`);
    console.log(`    ${node.text.slice(0, 200)}${node.text.length > 200 ? '...' : ''}\n`);
  }
  const why = {
    sufficient: '  Stopped: evidence sufficient.',
    'context-full': '  Stopped: context budget full (raise with --limit).',
    exhausted: '  Stopped: no further paths to explore.',
    'step-budget': '  Stopped: step budget reached (raise with --steps).',
  }[result.stopReason];
  console.log(chalk.dim(why));
  return true;
}

/**
 * Proof-plan O1 surface: aggregate the recorded deliver outcomes into the
 * model × outcome × gates table. Descriptive by construction — the coverage
 * lines name which substrates contributed, so a degraded memory backend
 * narrows coverage visibly instead of silently shrinking the dataset.
 */
async function showDeliverOutcomes(cwd: string, options: MemoryOptions): Promise<void> {
  const config = loadUapConfig(cwd);
  const dataset = collectDeliverOutcomes(cwd, config);

  if (options.json) {
    console.log(JSON.stringify(dataset, null, 2));
    return;
  }

  console.log(chalk.bold('\n📊 Deliver outcomes (descriptive, proof-plan O1)\n'));
  for (const c of dataset.coverage) {
    const state = !c.reachable
      ? chalk.yellow('unreachable')
      : c.rows > 0
        ? chalk.green(`${c.rows} rows`)
        : chalk.dim('reachable, no deliver lessons');
    console.log(`  source ${c.source.padEnd(14)} ${state}`);
  }
  if (dataset.aggregates.length === 0) {
    console.log(chalk.dim('\n  No deliver outcomes recorded on any reachable substrate.'));
    console.log(
      chalk.dim('  (Long-term memory down? `uap memory status` names the degraded components.)')
    );
    return;
  }
  console.log(
    `\n  ${'model'.padEnd(14)}${'runs'.padStart(5)}  ${'deliv'.padStart(5)}  ${'not'.padStart(5)}  ` +
      `${'stop'.padStart(5)}  ${'gates-mean'.padStart(10)}  ${'gates-best'.padStart(11)}  turns-mean`
  );
  for (const a of dataset.aggregates) {
    const mean = a.bestGatesMean === null ? '—' : `${a.bestGatesMean.toFixed(0)}%`;
    const best = a.bestGatesBest === null ? '—' : `${a.bestGatesBest}%`;
    console.log(
      `  ${a.model.padEnd(14)}${String(a.runs).padStart(5)}  ${String(a.delivered).padStart(5)}  ` +
        `${String(a.notDelivered).padStart(5)}  ${String(a.stopped).padStart(5)}  ` +
        `${mean.padStart(10)}  ${best.padStart(11)}  ${a.turnsMean.toFixed(1)}`
    );
  }
  console.log(
    chalk.dim(
      '\n  Descriptive only (no controlled arm): it directs where paired runs should spend; it proves nothing about cause.'
    )
  );
  console.log('');
}

async function buildGraph(cwd: string, options: MemoryOptions): Promise<void> {
  const { buildMemoryGraph } = await import('../memory/reconstruct-store.js');
  const config = loadUapConfig(cwd);
  console.log(chalk.bold('\n🧠 Building the cue-tag-content memory graph...\n'));
  const report = await buildMemoryGraph(cwd, {
    limit: positiveInt(options.limit),
    projectId: config?.project?.name,
    rebuild: options.rebuild,
  });
  console.log(
    `  corpus:        ${report.coverage.shortTerm} short-term + ${report.coverage.longTerm} long-term`
  );
  if (report.coverage.longTerm === 0) {
    console.log(
      chalk.yellow('                 long-term store unreachable — the graph covers short-term only')
    );
  }
  if (report.considered === 0) {
    console.log(
      chalk.yellow('\n  Nothing to index. Check the short-term store path and project name in .uap.json.')
    );
  }
  console.log(`  considered:    ${report.considered}`);
  console.log(`  ingested:      ${chalk.green(String(report.ingested))}`);
  console.log(`  skipped:       ${chalk.dim(String(report.skipped))} (already indexed or no cue)`);
  console.log(`  cues:          ${report.cues}`);
  console.log(`  tags:          ${report.tags}`);
  // The number that decides whether this graph is worth traversing at all.
  // Graph-wide, not per-batch: an incremental build that adds one item would
  // otherwise report 0 bridges and warn about a perfectly healthy graph.
  const { openMemoryGraph } = await import('../memory/reconstruct-store.js');
  const g = openMemoryGraph(cwd);
  const graphBridges = (() => {
    try {
      return g.stats().bridgingTags;
    } finally {
      g.close();
    }
  })();
  console.log(`  bridging tags: ${graphBridges} ${chalk.dim('(link >1 memory, <60% of corpus)')}`);
  if (report.ingested > 0 && graphBridges === 0) {
    console.log(
      chalk.yellow(
        '\n  No tag links more than one memory, so traversal cannot associate anything.'
      )
    );
    console.log(chalk.dim('  That is the ~65%-recall shape from the paper; add tags to your memories.'));
  }
  console.log(chalk.dim(`\n  ${report.graphPath}`));
  console.log(chalk.dim('  Query it: uap memory query "<topic>" --active'));
}

async function graphStatus(cwd: string): Promise<void> {
  const { memoryGraphExists, memoryGraphPath, openMemoryGraph } = await import(
    '../memory/reconstruct-store.js'
  );
  const { activeReconstructionEnabled } = await import('../memory/reconstruct.js');
  console.log(chalk.bold('\n🧠 Memory graph\n'));
  if (!memoryGraphExists(cwd)) {
    console.log(chalk.yellow('  Not built yet.'));
    console.log(chalk.dim('  Build it: uap memory graph build'));
    return;
  }
  const graph = openMemoryGraph(cwd);
  try {
    const s = graph.stats();
    console.log(`  contents:      ${s.contents}`);
    console.log(`  cues:          ${s.cues}`);
    console.log(`  tags:          ${s.tags}`);
    console.log(`  triples:       ${s.triples}`);
    console.log(`  bridging tags: ${s.bridgingTags} ${chalk.dim('(link >1 memory)')}`);
  } finally {
    graph.close();
  }
  console.log(
    `\n  default recall: ${
      activeReconstructionEnabled() ? chalk.green('active reconstruction') : chalk.dim('passive (set UAP_MEMORY_ACTIVE=1 to switch)')
    }`
  );
  console.log(chalk.dim(`  ${memoryGraphPath(cwd)}`));
}
