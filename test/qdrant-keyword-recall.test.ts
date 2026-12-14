import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  keywordRecallQdrant,
  qdrantCollectionFamily,
  type QdrantScrollCapable,
} from '../src/memory/qdrant-search.js';

const embedding = vi.hoisted(() => vi.fn());
vi.mock('../src/memory/embeddings.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/memory/embeddings.js')>();
  return { ...actual, generateEmbedding: embedding, generateEmbeddings: embedding };
});

type Page = { points: unknown[]; next_page_offset?: unknown };
function clientFor(
  collections: string[],
  pages: Record<string, Page[]>,
): { client: QdrantScrollCapable; scroll: ReturnType<typeof vi.fn> } {
  const calls = new Map<string, number>();
  const scroll = vi.fn(async (collection: string, _params: Record<string, unknown>) => {
    const index = calls.get(collection) ?? 0;
    calls.set(collection, index + 1);
    return pages[collection]?.[index] ?? { points: [] };
  });
  return {
    client: {
      getCollections: async () => ({ collections: collections.map((name) => ({ name })) }),
      scroll,
    },
    scroll,
  };
}

afterEach(() => {
  embedding.mockReset();
});

describe('Qdrant payload keyword recall', () => {
  it('selects only base, prepopulated, and dimensioned siblings in stable order', () => {
    expect(qdrantCollectionFamily('agent_memory', [
      'agent_memory_v768', 'other_v768', 'agent_memory_v768_extra',
      'agent_memory_prepopulated', 'agent_memory_v384', 'agent_memory', 'agent_memory_v384',
    ])).toEqual([
      'agent_memory', 'agent_memory_prepopulated', 'agent_memory_v384', 'agent_memory_v768',
    ]);
  });

  it('recalls across projects and collection families without embeddings', async () => {
    const collections = [
      'agent_memory', 'agent_memory_prepopulated', 'agent_memory_v384',
      'agent_memory_v768', 'agent_memory_v768_extra', 'other_v768',
    ];
    const { client, scroll } = clientFor(collections, {
      agent_memory: [{ points: [
        { id: 'a', payload: { content: 'checkpoint recovery base', type: 'lesson', project: 'project-b', stored_at: '2026-12-01T00:00:00Z' } },
        null,
        { id: 'bad', payload: null },
        { id: 'bad-type', payload: { content: 42 } },
      ] }],
      agent_memory_prepopulated: [{ points: [
        { id: 'a', payload: { content: 'checkpoint recovery base', type: 'lesson', project: 'project-b', timestamp: '2026-12-03T00:00:00Z', stored_at: '2026-12-01T00:00:00Z' } },
      ] }],
      agent_memory_v384: [{ points: [
        { id: 'c', payload: { content: 'unrelated body', tags: ['checkpoint', 'recovery', 9], project: 'project-c', timestamp: '2026-12-04T00:00:00Z' } },
      ] }],
      agent_memory_v768: [{ points: [
        { id: 'd', payload: { content: 'stored-at-only recovery', project: 'project-a', stored_at: '2026-12-02T00:00:00Z' } },
      ] }],
      agent_memory_v768_extra: [{ points: [
        { id: 'x', payload: { content: 'checkpoint recovery excluded', project: 'excluded' } },
      ] }],
    });

    // Generous explicit deadline: the mocked client is instant, but under a
    // full parallel vitest run (32 workers) the DEFAULT wall-clock budget
    // can be starved by CPU contention and flip `complete` to false with
    // reason deadline-exceeded — a machine-speed artifact this test must
    // not assert on (the deadline path has its own dedicated tests below).
    const result = await keywordRecallQdrant(client, 'agent_memory', 'checkpoint recovery', 10, {
      deadlineMs: 120000,
    });
    expect(result.complete).toBe(true);
    expect(result.incompleteReasons).toEqual([]);
    expect(result.hits).toHaveLength(3);
    expect(result.hits[0]).toMatchObject({ project: 'project-c', collection: 'agent_memory_v384', score: 1 });
    expect(result.hits[1]).toMatchObject({
      project: 'project-b', collection: 'agent_memory_prepopulated', score: 1,
      timestamp: '2026-12-03T00:00:00Z',
    });
    expect(result.hits[2]).toMatchObject({
      project: 'project-a', collection: 'agent_memory_v768', score: 0.5,
      timestamp: '2026-12-02T00:00:00Z',
    });
    expect(result.hits.filter((hit) => hit.content === 'checkpoint recovery base')).toHaveLength(1);
    expect(scroll.mock.calls.map(([collection]) => collection)).toEqual([
      'agent_memory', 'agent_memory_prepopulated', 'agent_memory_v384', 'agent_memory_v768',
    ]);
    for (const [, params] of scroll.mock.calls) {
      expect(params).toMatchObject({ with_payload: true, with_vector: false });
      expect(params).not.toHaveProperty('filter');
      expect(params).not.toHaveProperty('vector');
      expect(params).not.toHaveProperty('query');
    }
    expect(embedding).not.toHaveBeenCalled();
  });

  it('enforces page and point caps and stops repeated offsets', async () => {
    const { client, scroll } = clientFor(['agent_memory'], {
      agent_memory: [
        { points: [{ id: 1, payload: { content: 'checkpoint one' } }], next_page_offset: 1 },
        { points: [{ id: 2, payload: { content: 'checkpoint two' } }], next_page_offset: 1 },
      ],
    });
    const result = await keywordRecallQdrant(client, 'agent_memory', 'checkpoint', 10, {
      pageSize: 1, maxPages: 1, maxPoints: 1,
    });
    expect(result.hits).toHaveLength(1);
    expect(result.complete).toBe(false);
    expect(result.incompleteReasons).toContain('budget-exhausted');
    expect(scroll).toHaveBeenCalledTimes(1);
    expect(scroll.mock.calls[0][1]).toMatchObject({ limit: 1, with_vector: false });
    expect(embedding).not.toHaveBeenCalled();
  });

  it('fails open with explicit reasons on malformed collection responses and backend errors', async () => {
    const malformed: QdrantScrollCapable = {
      getCollections: async () => ({ collections: [null, { name: 7 }] }),
      scroll: async () => { throw new Error('must not scroll'); },
    };
    const malformedResult = await keywordRecallQdrant(malformed, 'agent_memory', 'checkpoint', 5);
    expect(malformedResult.hits).toEqual([]);
    expect(malformedResult.complete).toBe(false);
    expect(malformedResult.incompleteReasons).toContain('collection-list-failed');

    const unavailable: QdrantScrollCapable = {
      getCollections: async () => { throw new Error('offline'); },
      scroll: async () => ({ points: [] }),
    };
    const unavailableResult = await keywordRecallQdrant(unavailable, 'agent_memory', 'checkpoint', 5);
    expect(unavailableResult.hits).toEqual([]);
    expect(unavailableResult.complete).toBe(false);
    expect(unavailableResult.incompleteReasons).toContain('collection-list-failed');
  });

  it('shares a small point budget fairly across unfinished collections', async () => {
    const { client, scroll } = clientFor(['agent_memory', 'agent_memory_v384'], {
      agent_memory: [
        { points: [{ id: 'a1', payload: { content: 'checkpoint a one' } }], next_page_offset: 1 },
        { points: [{ id: 'a2', payload: { content: 'checkpoint a two' } }], next_page_offset: 2 },
      ],
      agent_memory_v384: [
        { points: [{ id: 'b1', payload: { content: 'checkpoint b one' } }], next_page_offset: 1 },
        { points: [{ id: 'b2', payload: { content: 'checkpoint b two' } }] },
      ],
    });
    const result = await keywordRecallQdrant(client, 'agent_memory', 'checkpoint', 10, {
      pageSize: 8, maxPages: 8, maxPoints: 3,
    });
    expect(result.hits.map((hit) => hit.content).sort()).toEqual([
      'checkpoint a one', 'checkpoint a two', 'checkpoint b one',
    ]);
    expect(scroll.mock.calls.map(([collection]) => collection)).toEqual([
      'agent_memory', 'agent_memory_v384', 'agent_memory',
    ]);
    expect(scroll.mock.calls.map(([, params]) => params.limit)).toEqual([1, 1, 1]);
    expect(result.complete).toBe(false);
    expect(result.incompleteReasons).toContain('budget-exhausted');
  });

  it('retains partial hits while reporting failed and non-progressing collections', async () => {
    const client: QdrantScrollCapable = {
      getCollections: async () => ({ collections: [
        { name: 'agent_memory' },
        { name: 'agent_memory_prepopulated' },
        { name: 'agent_memory_v384' },
      ] }),
      scroll: async (collection: string) => {
        if (collection === 'agent_memory_v384') throw new Error('collection offline');
        if (collection === 'agent_memory_prepopulated') return { points: [], next_page_offset: 7 };
        return { points: [{ id: 'kept', payload: { content: 'checkpoint retained' } }] };
      },
    };
    const result = await keywordRecallQdrant(client, 'agent_memory', 'checkpoint', 5);
    expect(result.hits.map((hit) => hit.id)).toEqual(['kept']);
    expect(result.complete).toBe(false);
    expect(result.incompleteReasons).toEqual(expect.arrayContaining(['scroll-failed', 'malformed-page']));
  });

  it('compares object offsets structurally and reports a repeated cursor', async () => {
    const { client, scroll } = clientFor(['agent_memory'], {
      agent_memory: [
        { points: [{ id: 1, payload: { content: 'checkpoint first' } }], next_page_offset: { b: 2, a: 1 } },
        { points: [{ id: 2, payload: { content: 'checkpoint second' } }], next_page_offset: { a: 1, b: 2 } },
      ],
    });
    const result = await keywordRecallQdrant(client, 'agent_memory', 'checkpoint', 5);
    expect(result.hits).toHaveLength(2);
    expect(result.complete).toBe(false);
    expect(result.incompleteReasons).toContain('repeated-offset');
    expect(scroll).toHaveBeenCalledTimes(2);
  });

  it('uses structural dedup keys that cannot collide on embedded separators', async () => {
    const { client } = clientFor(['agent_memory'], {
      agent_memory: [{ points: [
        { id: 'left', payload: { project: 'project', content: 'checkpoint\0lesson' } },
        { id: 'right', payload: { project: 'project\0checkpoint', content: 'lesson' } },
      ] }],
    });
    // Same explicit-deadline rationale as the cross-collection test above:
    // assert logic here, not machine speed under a parallel suite.
    const result = await keywordRecallQdrant(client, 'agent_memory', 'checkpoint', 5, {
      deadlineMs: 120000,
    });
    expect(result.complete).toBe(true);
    expect(result.hits.map((hit) => hit.id).sort()).toEqual(['left', 'right']);
  });

  it('bounds collection discovery by the overall deadline and cleans up timers', async () => {
    vi.useFakeTimers();
    try {
      const scroll = vi.fn();
      const pending = keywordRecallQdrant({
        getCollections: () => new Promise<never>(() => undefined),
        scroll,
      }, 'agent_memory', 'checkpoint', 5, { deadlineMs: 25 });
      await vi.advanceTimersByTimeAsync(25);
      const result = await pending;
      expect(result.hits).toEqual([]);
      expect(result.complete).toBe(false);
      expect(result.incompleteReasons).toContain('deadline-exceeded');
      expect(scroll).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('bounds a hung scroll, preserves earlier hits, and cleans up timers', async () => {
    vi.useFakeTimers();
    try {
      const scroll = vi.fn()
        .mockResolvedValueOnce({
          points: [{ id: 'kept', payload: { content: 'checkpoint retained' } }],
          next_page_offset: 1,
        })
        .mockImplementationOnce(() => new Promise<never>(() => undefined));
      const pending = keywordRecallQdrant({
        getCollections: async () => ({ collections: [{ name: 'agent_memory' }] }),
        scroll,
      }, 'agent_memory', 'checkpoint', 5, { deadlineMs: 50 });
      for (let turn = 0; turn < 8 && scroll.mock.calls.length < 2; turn++) {
        await vi.advanceTimersByTimeAsync(0);
      }
      expect(scroll).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(50);
      const result = await pending;
      expect(result.hits.map((hit) => hit.id)).toEqual(['kept']);
      expect(result.complete).toBe(false);
      expect(result.incompleteReasons).toContain('deadline-exceeded');
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves no deadline armed after fast synchronous completion', async () => {
    vi.useFakeTimers();
    try {
      const { client } = clientFor(['agent_memory'], {
        agent_memory: [{ points: [{ id: 'done', payload: { content: 'checkpoint complete' } }] }],
      });
      const result = await keywordRecallQdrant(client, 'agent_memory', 'checkpoint', 5);
      expect(result.complete).toBe(true);
      expect(result.hits.map((hit) => hit.id)).toEqual(['done']);
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(1500);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
