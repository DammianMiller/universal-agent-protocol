/**
 * Version-tolerant vector search for the Qdrant JS client.
 *
 * WHY THIS EXISTS. `@qdrant/js-client-rest` **removed `.search()` in 1.19** in
 * favour of `.query()`. The repo's lockfile resolves 1.17, so tests and CI pass;
 * a global install resolves 1.19, where every `client.search(...)` throws
 * `TypeError: client.search is not a function`.
 *
 * That alone would be loud. What made it silent is that the caller wrapped each
 * per-collection search in a bare `catch {}` — there to tolerate a collection
 * built at a different vector width — so a missing METHOD was swallowed exactly
 * like an incompatible dimension. The store path uses `upsert()`, which still
 * exists, so writes kept succeeding.
 *
 * Net effect, observed 2026-08-06: `uap memory store` reported success while
 * `uap memory query` returned "No results in long-term memory" for text stored
 * seconds earlier. Memory was WRITE-ONLY, and nothing in the output said so.
 *
 * Pinning the dependency would fix today and rot tomorrow; supporting both
 * shapes is what survives the next rename.
 */

/**
 * One scored hit, in the shape both client versions ultimately return.
 *
 * `id` and `vector` are carried even though the memory-query path ignores them:
 * the cloud backend builds MemoryEntry.id from the POINT id, and normalising
 * them away silently turned every entry's id into an empty string.
 */
export interface QdrantHit {
  id?: string | number;
  score: number;
  payload?: Record<string, unknown> | null;
  vector?: number[] | null;
}

/**
 * The slice of the client this module needs. Typed loosely on purpose: the two
 * client versions declare incompatible parameter types for these methods, so a
 * structural interface cannot accept both. The whole point here is to survive
 * that difference, and the shape is verified at runtime before either is called.
 */
type SearchFn = (collection: string, params: never) => Promise<unknown>;
export interface QdrantSearchCapable {
  search?: SearchFn;
  query?: SearchFn;
}

export class QdrantSearchUnsupportedError extends Error {
  constructor() {
    super(
      'Qdrant client exposes neither query() nor search(). The installed ' +
        '@qdrant/js-client-rest is incompatible with this build.'
    );
    this.name = 'QdrantSearchUnsupportedError';
  }
}

/** True when the failure is a collection whose vector width differs — expected. */
export function isDimensionMismatch(error: unknown): boolean {
  const msg = String((error as { message?: string })?.message ?? error);
  return /dimension error|expected dim|Bad Request|Wrong input/i.test(msg);
}

function normalize(raw: unknown): QdrantHit[] {
  // 1.19 `query()` -> { points: [...] }; 1.17 `search()` -> [...]
  const rows = Array.isArray(raw)
    ? raw
    : ((raw as { points?: unknown[] } | null)?.points ?? []);
  type Row = {
    id?: string | number;
    score?: number;
    payload?: Record<string, unknown> | null;
    vector?: unknown;
  };
  return (rows as Row[]).map((r) => ({
    id: r.id,
    score: typeof r.score === 'number' ? r.score : 0,
    payload: r.payload ?? null,
    vector: Array.isArray(r.vector) ? (r.vector as number[]) : null,
  }));
}

/**
 * Search `collection` by vector, using whichever API the client provides.
 *
 * Throws QdrantSearchUnsupportedError when neither exists — deliberately NOT
 * returning an empty array, because "no method" and "no matches" are different
 * facts and conflating them is what hid this bug for a day.
 */
export async function searchByVector(
  client: QdrantSearchCapable,
  collection: string,
  vector: number[],
  limit: number,
  scoreThreshold?: number
): Promise<QdrantHit[]> {
  // Kept server-side rather than filtering the results here: Qdrant applies the
  // threshold BEFORE `limit`, so filtering afterwards would silently return
  // fewer than `limit` relevant hits. Both client versions accept the field.
  const extra = scoreThreshold === undefined ? {} : { score_threshold: scoreThreshold };
  const call = (fn: SearchFn, params: Record<string, unknown>): Promise<unknown> =>
    fn.call(client, collection, params as never);

  if (typeof client.query === 'function') {
    // 1.19+ : the vector goes in `query`.
    return normalize(
      await call(client.query, { query: vector, limit, with_payload: true, ...extra })
    );
  }
  if (typeof client.search === 'function') {
    // <=1.18 : the vector goes in `vector`.
    return normalize(await call(client.search, { vector, limit, with_payload: true, ...extra }));
  }
  throw new QdrantSearchUnsupportedError();
}

// ---------------------------------------------------------------------------
// Embedding-free cross-project payload recall
// ---------------------------------------------------------------------------

type ScrollFn = (collection: string, params: never) => Promise<unknown>;

/** Minimal injectable client surface for embedding-free payload recall. */
export interface QdrantScrollCapable {
  getCollections: () => Promise<unknown>;
  scroll: ScrollFn;
}

export type QdrantIncompleteReason =
  | 'collection-list-failed'
  | 'malformed-page'
  | 'scroll-failed'
  | 'repeated-offset'
  | 'deadline-exceeded'
  | 'budget-exhausted';

/** One payload hit recovered by the non-semantic cross-project scan. */
export interface QdrantKeywordHit {
  id?: string | number;
  content: string;
  type: string;
  timestamp: string;
  score: number;
  project?: string;
  collection: string;
  source: 'qdrant';
  tags: string[];
}

/** Scan budgets. Every field is optional; the defaults bound a single CLI query. */
export interface QdrantKeywordRecallOptions {
  pageSize?: number;
  maxPages?: number;
  maxPoints?: number;
  /** Overall wall-clock budget, including collection discovery. */
  deadlineMs?: number;
}

export interface QdrantKeywordRecallResult {
  hits: QdrantKeywordHit[];
  complete: boolean;
  incompleteReasons: QdrantIncompleteReason[];
}

const DEFAULT_KEYWORD_DEADLINE_MS = 1500;
const DEADLINE = Symbol('keyword-recall-deadline');

/** Select base, prepopulated, and every width-pinned sibling, in stable order. */
export function qdrantCollectionFamily(configured: string, available: readonly string[]): string[] {
  const escaped = configured.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const dimensioned = new RegExp(`^${escaped}_v\\d+$`);
  const rank = (name: string): number => name === configured ? 0 : name === `${configured}_prepopulated` ? 1 : 2;
  return [...new Set(available)]
    .filter((name) => name === configured || name === `${configured}_prepopulated` || dimensioned.test(name))
    .sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0));
}

function isPayloadRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function textField(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function boundedScanOption(value: number | undefined, fallback: number, maximum: number): number {
  return Number.isFinite(value) ? Math.max(1, Math.min(maximum, Math.floor(value ?? fallback))) : fallback;
}

function boundedDeadlineOption(value: number | undefined): number {
  return Number.isFinite(value) ? Math.max(0, Math.min(600_000, Math.floor(value ?? 0))) : DEFAULT_KEYWORD_DEADLINE_MS;
}

function compareKeywordHits(a: QdrantKeywordHit, b: QdrantKeywordHit): number {
  return b.score - a.score || compareText(b.timestamp, a.timestamp) ||
    compareText(a.content, b.content) || compareText(a.project ?? '', b.project ?? '') ||
    compareText(a.collection, b.collection) || compareText(String(a.id ?? ''), String(b.id ?? ''));
}

/** Await one operation without ever leaving its deadline timer armed. */
async function awaitBeforeDeadline<T>(operation: Promise<T>, deadline: number): Promise<T | typeof DEADLINE> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) {
    // Attach a rejection handler even when no race is needed.
    void operation.catch(() => undefined);
    return DEADLINE;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<typeof DEADLINE>((resolve) => {
      timer = setTimeout(() => resolve(DEADLINE), remaining);
      timer.unref?.();
    });
    return await Promise.race([operation, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Stable JSON for object offsets and collision-free structural dedup keys. */
function structuralJson(value: unknown): string | null {
  const ancestors = new Set<object>();
  const visit = (current: unknown): unknown => {
    if (current === null || typeof current === 'string' || typeof current === 'boolean') return current;
    if (typeof current === 'number') return Number.isFinite(current) ? current : null;
    if (typeof current === 'bigint') return current.toString();
    if (Array.isArray(current)) {
      if (ancestors.has(current)) throw new Error('cyclic structural value');
      ancestors.add(current);
      const result = current.map(visit);
      ancestors.delete(current);
      return result;
    }
    if (isPayloadRecord(current)) {
      if (ancestors.has(current)) throw new Error('cyclic structural value');
      ancestors.add(current);
      const result: Record<string, unknown> = {};
      for (const key of Object.keys(current).sort()) {
        const normalized = visit(current[key]);
        if (normalized !== undefined) result[key] = normalized;
      }
      ancestors.delete(current);
      return result;
    }
    return undefined;
  };
  try {
    const normalized = visit(value);
    return normalized === undefined ? null : JSON.stringify(normalized) ?? null;
  } catch {
    return null;
  }
}

interface CollectionListing {
  collections: string[];
  malformed: boolean;
}

function usableCollections(configured: string, raw: unknown): CollectionListing {
  if (!isPayloadRecord(raw) || !Array.isArray(raw.collections)) {
    return { collections: [], malformed: true };
  }
  let malformed = false;
  const names: string[] = [];
  for (const entry of raw.collections) {
    const name = isPayloadRecord(entry) ? textField(entry.name) : undefined;
    if (name) names.push(name);
    else malformed = true;
  }
  return { collections: qdrantCollectionFamily(configured, names), malformed };
}

function toKeywordHit(
  point: unknown,
  collection: string,
  query: string,
  scoreOf: (query: string, content: string) => number,
): QdrantKeywordHit | null {
  if (!isPayloadRecord(point) || !isPayloadRecord(point.payload)) return null;
  const payload = point.payload;
  const content = textField(payload.content);
  if (!content) return null;
  const project = textField(payload.project);
  const tags = Array.isArray(payload.tags)
    ? payload.tags.filter((tag): tag is string => typeof tag === 'string')
    : [];
  const timestamp = textField(payload.timestamp) ?? textField(payload.stored_at) ?? '';
  const score = scoreOf(query, [content, tags.join(' '), project ?? ''].join(' '));
  if (score <= 0) return null;
  const id = typeof point.id === 'string' || typeof point.id === 'number' ? point.id : undefined;
  return {
    ...(id === undefined ? {} : { id }),
    content,
    type: textField(payload.type) ?? 'unknown',
    timestamp,
    score,
    ...(project === undefined ? {} : { project }),
    collection,
    source: 'qdrant',
    tags,
  };
}

interface ScanCursor {
  offset: unknown;
  seenOffsets: Set<string>;
  done: boolean;
}

/** Scan one page per collection in rotation, sharing every global budget fairly. */
async function scanCollections(
  client: QdrantScrollCapable,
  collections: readonly string[],
  query: string,
  options: QdrantKeywordRecallOptions,
  deadline: number,
  reasons: Set<QdrantIncompleteReason>,
): Promise<QdrantKeywordHit[]> {
  const pageSize = boundedScanOption(options.pageSize, 128, 512);
  const maxPages = boundedScanOption(options.maxPages, 32, 256);
  const maxPoints = boundedScanOption(options.maxPoints, 4096, 100_000);
  const imported = await awaitBeforeDeadline(import('./recall-health.js'), deadline);
  if (imported === DEADLINE) {
    reasons.add('deadline-exceeded');
    return [];
  }
  const { keywordOverlapScore } = imported;
  const deduped = new Map<string, QdrantKeywordHit>();
  const cursors = collections.map<ScanCursor>(() => ({ offset: undefined, seenOffsets: new Set(), done: false }));
  let cursorIndex = 0;
  let pages = 0;
  let scanned = 0;

  while (cursors.some((cursor) => !cursor.done)) {
    if (Date.now() >= deadline) {
      reasons.add('deadline-exceeded');
      break;
    }
    if (pages >= maxPages) {
      reasons.add('budget-exhausted');
      break;
    }
    if (scanned >= maxPoints) {
      reasons.add('budget-exhausted');
      break;
    }

    let index = -1;
    for (let step = 0; step < cursors.length; step++) {
      const candidate = (cursorIndex + step) % cursors.length;
      if (!cursors[candidate].done) {
        index = candidate;
        break;
      }
    }
    if (index < 0) break;

    const cursor = cursors[index];
    const collection = collections[index];
    const activeCount = cursors.filter((candidate) => !candidate.done).length;
    const remainingPoints = maxPoints - scanned;
    const fairShare = Math.max(1, Math.floor(remainingPoints / activeCount));
    const requestLimit = Math.min(pageSize, remainingPoints, fairShare);
    let page: unknown;
    try {
      const outcome = await awaitBeforeDeadline(client.scroll.call(client, collection, {
        limit: requestLimit,
        with_payload: true,
        with_vector: false,
        ...(cursor.offset === undefined ? {} : { offset: cursor.offset }),
      } as never), deadline);
      if (outcome === DEADLINE) {
        reasons.add('deadline-exceeded');
        break;
      }
      page = outcome;
    } catch {
      reasons.add('scroll-failed');
      cursor.done = true;
      cursorIndex = (index + 1) % cursors.length;
      continue;
    }

    pages++;
    cursorIndex = (index + 1) % cursors.length;
    if (!isPayloadRecord(page) || !Array.isArray(page.points)) {
      reasons.add('malformed-page');
      cursor.done = true;
      continue;
    }

    const points = page.points.slice(0, maxPoints - scanned);
    scanned += points.length;
    for (const point of points) {
      const hit = toKeywordHit(point, collection, query, keywordOverlapScore);
      if (!hit) continue;
      // JSON tuple identity cannot collide on embedded NUL characters.
      const key = JSON.stringify([hit.project ?? null, hit.content]);
      const prior = deduped.get(key);
      if (!prior || compareKeywordHits(hit, prior) < 0) deduped.set(key, hit);
    }

    const next = page.next_page_offset;
    if (next === null || next === undefined) {
      cursor.done = true;
      continue;
    }
    if (points.length === 0) {
      reasons.add('malformed-page');
      cursor.done = true;
      continue;
    }
    const nextKey = structuralJson(next);
    if (!nextKey) {
      reasons.add('malformed-page');
      cursor.done = true;
      continue;
    }
    if (cursor.seenOffsets.has(nextKey)) {
      reasons.add('repeated-offset');
      cursor.done = true;
      continue;
    }
    cursor.seenOffsets.add(nextKey);
    cursor.offset = next;
  }

  return [...deduped.values()];
}

/** Recall payloads across projects with scroll only: no vectors or embedding calls. */
export async function keywordRecallQdrant(
  client: QdrantScrollCapable,
  configuredCollection: string,
  query: string,
  limit: number,
  options: QdrantKeywordRecallOptions = {},
): Promise<QdrantKeywordRecallResult> {
  const deadline = Date.now() + boundedDeadlineOption(options.deadlineMs);
  const reasons = new Set<QdrantIncompleteReason>();
  const resultLimit = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : 0;
  let collections: string[] = [];

  if (resultLimit > 0) {
    if (typeof client.getCollections !== 'function' || typeof client.scroll !== 'function') {
      reasons.add('collection-list-failed');
    } else {
      try {
        const outcome = await awaitBeforeDeadline(client.getCollections(), deadline);
        if (outcome === DEADLINE) {
          reasons.add('deadline-exceeded');
        } else {
          const usable = usableCollections(configuredCollection, outcome);
          collections = usable.collections;
          if (usable.malformed) reasons.add('collection-list-failed');
        }
      } catch {
        reasons.add('collection-list-failed');
      }
    }
  }

  const found = resultLimit === 0 || collections.length === 0 || reasons.has('deadline-exceeded')
    ? []
    : await scanCollections(client, collections, query, options, deadline, reasons);
  const hits = [...found].sort(compareKeywordHits).slice(0, resultLimit);
  const incompleteReasons = [...reasons];
  return { hits, complete: incompleteReasons.length === 0, incompleteReasons };
}
