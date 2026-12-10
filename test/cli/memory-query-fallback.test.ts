import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import Database from 'better-sqlite3';
import { ensureDailyLogSchema } from '../../src/memory/daily-log.js';

const state = vi.hoisted(() => ({
  embedding: vi.fn(), scroll: vi.fn(), query: vi.fn(), getCollections: vi.fn(),
  probe: vi.fn(), loadConfig: vi.fn(),
}));
vi.mock('../../src/memory/embeddings.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/memory/embeddings.js')>(),
  generateEmbedding: state.embedding,
  generateEmbeddings: state.embedding,
}));
vi.mock('../../src/utils/lazy-imports.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/utils/lazy-imports.js')>(),
  getQdrantClientClass: async () => class {
    getCollections(...args: unknown[]): Promise<unknown> { return state.getCollections(...args); }
    scroll(...args: unknown[]): Promise<unknown> { return state.scroll(...args); }
    query(...args: unknown[]): Promise<unknown> { return state.query(...args); }
  },
}));
vi.mock('../../src/utils/config-loader.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/utils/config-loader.js')>(),
  loadUapConfig: state.loadConfig,
}));
vi.mock('../../src/memory/recall-health.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/memory/recall-health.js')>(),
  probeRecallHealth: state.probe,
  recordRecallHealthEvent: vi.fn(),
}));

import { memoryCommand, mergeKeywordRecallEntries } from '../../src/cli/memory.js';

describe('memory query keyword fallback', () => {
  let cwd: string;
  let lines: string[];
  let priorActive: string | undefined;
  const health = {
    shortTermDb: 'ok', shortTermDbPath: '/tmp/test.db', qdrant: 'ok',
    qdrantEndpoint: 'http://localhost:6333', embeddings: 'fallback',
    activeEmbeddingProvider: 'tfidf-enhanced',
    degraded: [{ component: 'embeddings', state: 'fallback', detail: 'tfidf-enhanced' }],
  };

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'uap-memory-fallback-'));
    lines = [];
    priorActive = process.env.UAP_MEMORY_ACTIVE;
    delete process.env.UAP_MEMORY_ACTIVE;
    vi.spyOn(process, 'cwd').mockReturnValue(cwd);
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(' '));
    });
    for (const mock of [state.embedding, state.scroll, state.query, state.getCollections, state.probe]) {
      mock.mockReset();
    }
    state.loadConfig.mockReturnValue({
      version: '1.0.0', project: { name: 'current-project', defaultBranch: 'main' },
      memory: { longTerm: { collection: 'agent_memory' } },
    });
    state.probe.mockResolvedValue(health);
    state.getCollections.mockResolvedValue({ collections: [{ name: 'agent_memory_v384' }] });
    state.scroll.mockResolvedValue({ points: [{
      id: 'shared', payload: {
        content: 'cross-project continuity lesson', type: 'lesson', project: 'other-project',
        stored_at: '2026-12-03T00:00:00Z',
      },
    }] });
  });
  afterEach(() => {
    if (priorActive === undefined) delete process.env.UAP_MEMORY_ACTIVE;
    else process.env.UAP_MEMORY_ACTIVE = priorActive;
    vi.restoreAllMocks();
    rmSync(cwd, { recursive: true, force: true });
  });

  it('merges local daily-log and another project’s Qdrant-only lesson with zero embeddings', async () => {
    const dbPath = join(cwd, 'agents', 'data', 'memory', 'short_term.db');
    mkdirSync(dirname(dbPath), { recursive: true });
    const db = new Database(dbPath);
    ensureDailyLogSchema(db);
    db.prepare('INSERT INTO daily_log (date, timestamp, content, type, gate_score) VALUES (?, ?, ?, ?, 1)')
      .run('2026-12-02', '2026-12-02T00:00:00Z', 'local continuity lesson', 'lesson');
    db.close();

    await memoryCommand('query', { search: 'continuity lesson', limit: '5' });
    const output = lines.join('\n');
    expect(output).toContain('local continuity lesson');
    expect(output).toContain('cross-project continuity lesson');
    expect(output).toContain('current-project · daily-log');
    expect(output).toContain('other-project · qdrant:agent_memory_v384');
    expect(output).toContain('non-semantic');
    expect(state.embedding).not.toHaveBeenCalled();
    expect(state.scroll).toHaveBeenCalledWith('agent_memory_v384', expect.objectContaining({
      with_payload: true, with_vector: false,
    }));
  });

  it('reuses payload recall after a healthy semantic query fails mid-request', async () => {
    state.probe.mockResolvedValue({ ...health, embeddings: 'ok', activeEmbeddingProvider: 'llama-cpp', degraded: [] });
    state.getCollections.mockResolvedValue({ collections: [{ name: 'agent_memory' }] });
    state.embedding.mockResolvedValue([0.1, 0.2]);
    state.query.mockRejectedValue(new TypeError('client.query failed'));

    await memoryCommand('query', { search: 'continuity lesson', limit: '5' });
    const output = lines.join('\n');
    expect(output).toContain('Long-term search failed');
    expect(output).toContain('cross-project continuity lesson');
    expect(output).toContain('other-project · qdrant:agent_memory');
    expect(state.embedding).toHaveBeenCalledTimes(1);
  });

  it('keeps local recall when shared Qdrant is known unreachable', async () => {
    state.probe.mockResolvedValue({
      ...health,
      qdrant: 'unreachable',
      degraded: [...health.degraded, { component: 'qdrant', state: 'unreachable', detail: 'offline' }],
    });
    const dbPath = join(cwd, 'agents', 'data', 'memory', 'short_term.db');
    mkdirSync(dirname(dbPath), { recursive: true });
    const db = new Database(dbPath);
    ensureDailyLogSchema(db);
    db.prepare('INSERT INTO daily_log (date, timestamp, content, type, gate_score) VALUES (?, ?, ?, ?, 1)')
      .run('2026-12-02', '2026-12-02T00:00:00Z', 'local continuity lesson', 'lesson');
    db.close();

    await memoryCommand('query', { search: 'continuity lesson', limit: '5' });
    const output = lines.join('\n');
    expect(output).toContain('local continuity lesson');
    expect(output).toContain('non-semantic');
    expect(output).toContain('qdrant: offline');
    expect(state.getCollections).not.toHaveBeenCalled();
    expect(state.scroll).not.toHaveBeenCalled();
    expect(state.query).not.toHaveBeenCalled();
    expect(state.embedding).not.toHaveBeenCalled();
  });

  it('dedupes project-scoped local and Qdrant hits by strength before applying order and limit', () => {
    const local = [{
      content: 'shared continuity lesson', type: 'lesson', score: 0.5,
      timestamp: '2026-12-01T00:00:00Z', project: 'current-project', source: 'daily-log' as const,
    }, {
      content: 'local-only continuity lesson', type: 'lesson', score: 0.7,
      timestamp: '2026-12-04T00:00:00Z', project: 'current-project', source: 'daily-log' as const,
    }];
    const shared = [{
      content: 'shared continuity lesson', type: 'lesson', score: 0.5,
      timestamp: '2026-12-03T00:00:00Z', project: 'current-project', source: 'qdrant' as const,
      collection: 'agent_memory_newer',
    }, {
      content: 'shared continuity lesson', type: 'lesson', score: 0.9,
      timestamp: '2026-12-02T00:00:00Z', project: 'current-project', source: 'qdrant' as const,
      collection: 'agent_memory_strongest',
    }, {
      content: 'shared continuity lesson', type: 'lesson', score: 0.8,
      timestamp: '2026-12-05T00:00:00Z', project: 'other-project', source: 'qdrant' as const,
      collection: 'agent_memory_other',
    }];

    const hits = mergeKeywordRecallEntries(local, shared, 'current-project', 3);
    expect(hits).toHaveLength(3);
    expect(hits.map((hit) => [hit.project, hit.score, hit.collection])).toEqual([
      ['current-project', 0.9, 'agent_memory_strongest'],
      ['other-project', 0.8, 'agent_memory_other'],
      ['current-project', 0.7, undefined],
    ]);
    expect(mergeKeywordRecallEntries(local, shared, 'current-project', 2)).toEqual(hits.slice(0, 2));

    const newest = mergeKeywordRecallEntries([local[0]!], [shared[0]!], 'current-project', 1);
    expect(newest).toHaveLength(1);
    expect(newest[0]).toMatchObject({ collection: 'agent_memory_newer', timestamp: '2026-12-03T00:00:00Z' });
  });

  it('prints exactly one concise warning for an incomplete shared scan', async () => {
    state.getCollections.mockResolvedValue({ collections: [
      { name: 'agent_memory' },
      { name: 'agent_memory_prepopulated' },
      { name: 'agent_memory_v384' },
    ] });
    state.scroll.mockResolvedValue({ points: [], next_page_offset: 9 });

    await memoryCommand('query', { search: 'continuity lesson', limit: '5' });
    const warnings = lines.filter((line) => line.includes('Shared Qdrant keyword scan was incomplete'));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('malformed-page');
    expect(warnings[0]).toContain('shown results may be partial');
  });
});
