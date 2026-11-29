/**
 * Completion Ledger (Option B) — the persistent, objective "definition of done"
 * for a huge multi-epic build.
 *
 * A single deliver run judges one task; a huge build is many epics/tasks that
 * can span many turns and many sessions. The ledger externalizes the whole
 * build's DAG + per-item status to `.uap/completion-ledger.json`, so the
 * hands-free machinery (Stop-hook block, reactor injection) can answer one
 * question at any moment: "is the WHOLE build 100% done, and if not, what
 * remains?" — independent of any model's self-assessment.
 *
 * Pure + fail-soft: every reader tolerates a missing/corrupt file by returning
 * null, so the ledger can never wedge a session on its own.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'fs';
import { dirname, join } from 'path';

export type LedgerStatus = 'pending' | 'in_progress' | 'done' | 'failed';
export type LedgerKind = 'epic' | 'task' | 'criterion';

export interface LedgerItem {
  id: string;
  title: string;
  kind: LedgerKind;
  status: LedgerStatus;
  /** ids this item depends on (informational; the build order lives upstream). */
  deps?: string[];
  /** acceptance criteria for this item (used by the judge / reporting). */
  criteria?: string[];
  /** last status note (e.g. a failure summary). */
  note?: string;
  updatedAt?: string;
}

export interface CompletionLedger {
  mission: string;
  createdAt: string;
  updatedAt: string;
  items: LedgerItem[];
  /**
   * Who owns this ledger: the seeding session's id, or the deliver mission
   * that initLedger'd it. The todo-sync hook runs in EVERY session sharing a
   * repo, so a foreign session's TodoWrite must not replace the live
   * build's items — see the ownership guard in syncLedgerFromTodos.
   */
  owner?: string;
}

/** Where the ledger lives for a project. */
export function ledgerPath(cwd: string = process.cwd()): string {
  return join(cwd, '.uap', 'completion-ledger.json');
}

export function ledgerExists(cwd: string = process.cwd()): boolean {
  return existsSync(ledgerPath(cwd));
}

/**
 * Void the ledger (best-effort). Used when the only items ever seeded were
 * harness placeholders — see syncLedgerFromTodos for the phantom-ledger class.
 */
export function deleteLedger(cwd: string = process.cwd()): void {
  try {
    rmSync(ledgerPath(cwd), { force: true });
  } catch {
    /* best-effort: a stale file is not fatal — readers are fail-soft */
  }
}

/** Load the ledger, or null when absent/unreadable/corrupt (fail-soft). */
export function loadLedger(cwd: string = process.cwd()): CompletionLedger | null {
  try {
    const p = ledgerPath(cwd);
    if (!existsSync(p)) return null;
    const raw = JSON.parse(readFileSync(p, 'utf-8')) as CompletionLedger;
    if (!raw || !Array.isArray(raw.items)) return null;
    return raw;
  } catch {
    return null;
  }
}

export function saveLedger(cwd: string, ledger: CompletionLedger): void {
  const p = ledgerPath(cwd);
  mkdirSync(dirname(p), { recursive: true });
  ledger.updatedAt = nowISO();
  writeFileSync(p, JSON.stringify(ledger, null, 2) + '\n');
}

export function clearLedger(cwd: string = process.cwd()): void {
  try {
    const p = ledgerPath(cwd);
    if (existsSync(p)) rmSync(p);
  } catch {
    /* best-effort */
  }
}

export interface NewItem {
  id: string;
  title: string;
  kind?: LedgerKind;
  deps?: string[];
  criteria?: string[];
}

export interface InitLedgerOptions {
  /**
   * Carry a same-id item's status over from the previous ledger.
   *
   * True is right for re-planning INSIDE a run (that is what makes re-planning
   * non-destructive) and for resume, where the prior marks describe work this
   * same run already did.
   *
   * False is right for a fresh run, where carrying them over is a lie about
   * work this run has not done. Ids collide across runs far more often than the
   * original "re-planning mints new slugs" assumption allowed: every short
   * mission is now the single epic `mission` (see decompose.singleEpicFor), so
   * relaunching one inherited a ledger that was already 100% done — and
   * `isComplete` is what the hands-free Stop hook reads to decide a build is
   * finished. It would report "build complete" for a run that had done nothing.
   */
  carryPriorStatus?: boolean;
}

/**
 * Create (or replace) the ledger for a mission from a set of items. By default
 * existing items with the same id preserve their status, so re-planning within
 * a run is non-destructive; pass `carryPriorStatus: false` for a fresh run.
 */
export function initLedger(
  cwd: string,
  mission: string,
  items: NewItem[],
  options: InitLedgerOptions = {}
): CompletionLedger {
  const carry = options.carryPriorStatus !== false;
  const prior = loadLedger(cwd);
  const priorById = carry
    ? new Map((prior?.items ?? []).map((i) => [i.id, i]))
    : new Map<string, LedgerItem>();
  const ledger: CompletionLedger = {
    mission: mission.slice(0, 500),
    // A structurally-initialized ledger belongs to its mission: foreign
    // sessions' TodoWrite syncs must not replace it (syncLedgerFromTodos).
    owner: mission.slice(0, 500),
    // A fresh run's ledger is a new ledger, so it is not backdated to the one
    // it replaced — `createdAt` reads as "when this build started".
    createdAt: (carry ? prior?.createdAt : undefined) ?? nowISO(),
    updatedAt: nowISO(),
    items: items.map((it) => {
      const existing = priorById.get(it.id);
      return {
        id: it.id,
        title: it.title.slice(0, 200),
        kind: it.kind ?? 'epic',
        status: existing?.status ?? 'pending',
        ...(it.deps && it.deps.length ? { deps: it.deps } : {}),
        ...(it.criteria && it.criteria.length ? { criteria: it.criteria } : {}),
        ...(existing?.note ? { note: existing.note } : {}),
        updatedAt: existing?.updatedAt ?? nowISO(),
      };
    }),
  };
  saveLedger(cwd, ledger);
  return ledger;
}

/** Update one item's status. No-op (returns false) if the ledger/item is absent. */
export function markItem(cwd: string, id: string, status: LedgerStatus, note?: string): boolean {
  const ledger = loadLedger(cwd);
  if (!ledger) return false;
  const item = ledger.items.find((i) => i.id === id);
  if (!item) return false;
  item.status = status;
  item.updatedAt = nowISO();
  if (note !== undefined) item.note = note.slice(0, 300);
  saveLedger(cwd, ledger);
  return true;
}

/** Items that are not yet done (pending / in_progress / failed). */
export function remainingItems(ledger: CompletionLedger): LedgerItem[] {
  return ledger.items.filter((i) => i.status !== 'done');
}

/** The whole build is complete only when EVERY item is done. */
export function isComplete(ledger: CompletionLedger): boolean {
  return ledger.items.length > 0 && ledger.items.every((i) => i.status === 'done');
}

export interface LedgerProgress {
  total: number;
  done: number;
  failed: number;
  pending: number;
  pct: number;
}

export function progress(ledger: CompletionLedger): LedgerProgress {
  const total = ledger.items.length;
  const done = ledger.items.filter((i) => i.status === 'done').length;
  const failed = ledger.items.filter((i) => i.status === 'failed').length;
  const pending = total - done - failed;
  return { total, done, failed, pending, pct: total ? Math.round((done / total) * 100) : 0 };
}

/** A compact, model-facing summary of what still needs doing. */
export function formatRemaining(ledger: CompletionLedger, max = 12): string {
  const rem = remainingItems(ledger);
  if (rem.length === 0) return 'All ledger items complete.';
  const p = progress(ledger);
  const lines = rem.slice(0, max).map((i) => {
    const mark = i.status === 'failed' ? 'x' : i.status === 'in_progress' ? '~' : ' ';
    return `  [${mark}] ${i.id}: ${i.title}${i.note ? ` (${i.note})` : ''}`;
  });
  const more = rem.length > max ? `\n  ...and ${rem.length - max} more` : '';
  return `Build progress ${p.done}/${p.total} (${p.pct}%). REMAINING:\n${lines.join('\n')}${more}`;
}

function nowISO(): string {
  // Date.now/new Date are fine at runtime (not inside a workflow script).
  return new Date().toISOString();
}


export interface TodoInput {
  content: string;
  status?: 'pending' | 'in_progress' | 'completed';
}

/** The mission default when a todo sync carries no mission of its own. */
const DEFAULT_MISSION = 'Interactive multi-step build';

/**
 * Coerce the shapes TodoWrite actually arrives in. Some harnesses send the
 * list as ONE rendered string ("1. [pending] a\n2. [completed] b"), some as
 * an array of rendered lines, and only some as structured objects. Callers
 * get a uniform TodoInput[] — real items, not characters (a raw string's
 * `.length` used to count CHARS against the min-todos gate) — so the sync
 * seam can parse the rendered markers instead of seeding them as titles.
 */
export function coerceTodoList(
  todos: string | (string | TodoInput)[] | null | undefined
): TodoInput[] {
  if (!todos) return [];
  if (typeof todos === 'string') {
    return todos.split(/\r?\n/).flatMap((l) => {
      const c = l.trim();
      return c ? [{ content: c }] : [];
    });
  }
  const out: TodoInput[] = [];
  for (const t of todos) {
    if (typeof t === 'string') {
      const c = t.trim();
      if (c) out.push({ content: c });
    } else if (t && typeof t.content === 'string') {
      out.push(t);
    }
  }
  return out;
}

/** Slugify a todo's content into a stable ledger id. */
function todoSlug(content: string, index: number): string {
  const base = content
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return base || `item-${index + 1}`;
}

function mapTodoStatus(s: TodoInput['status']): LedgerStatus {
  if (s === 'completed') return 'done';
  if (s === 'in_progress') return 'in_progress';
  return 'pending';
}

/**
 * Harness placeholder todo forms. Some harnesses emit TodoWrite items whose
 * content is a rendered placeholder — literally "(no description)" — when
 * their plan data has no description field. Those are not plan items; seeded
 * into the ledger they wedge the Stop gate on work nobody can name (the
 * "phantom ledger" class: measured 2026-11-28 on the monitor repo, three
 * recurrences in one evening, each requiring administrative closure or
 * waiting out a dead owner). Filter them at the sync seam.
 */
const PLACEHOLDER_TODO_RE = /^\(?\s*(no description|no title|untitled|no content|placeholder)\s*\)?$/i;

const isPlaceholderText = (s: string): boolean => PLACEHOLDER_TODO_RE.test(s.trim());

function isPlaceholderTodo(t: TodoInput): boolean {
  return typeof t.content === 'string' && isPlaceholderText(t.content);
}

/**
 * Rendered-list marker forms: a line (or a bracket-wrapped line) carrying
 * the todo's status marker inside its content, e.g. "1. [completed] Ship
 * the guard" or "[2. [in_progress] Write tests]". Harnesses that stringify
 * the rendered list lose the structured status field, so seeded raw these
 * become phantom-PENDING items titled with their own markers for work that
 * is already done (observed 2026-11-29: a finished 8-item plan landed as
 * pending phantoms and wedged the Stop gate). The bracketed status is the
 * rendered truth of the same call — parse it back out.
 */
const TODO_MARKER_RE =
  /^\s*\[?\s*(?:\d+[.)]\s*)?\[\s*(pending|in[-_ ]?progress|completed|done|failed)\s*\]\s*(.*?)\s*\]?$/i;

function normalizeTodoInput(t: TodoInput): TodoInput | null {
  const content = typeof t.content === 'string' ? t.content.trim() : '';
  if (!content) return null;
  const m = TODO_MARKER_RE.exec(content);
  if (!m) return { content, status: t.status };
  const title = m[2].trim();
  if (!title || isPlaceholderText(title)) return null;
  const marker = m[1].toLowerCase().replace(/[-_ ]/g, '');
  const status: TodoInput['status'] =
    marker === 'completed' || marker === 'done'
      ? 'completed'
      : marker === 'inprogress'
        ? 'in_progress'
        : 'pending'; // pending / failed stay visible as open work
  return { content: title, status };
}

/**
 * Mirror a model's plan (Claude Code TodoWrite list) into the completion
 * ledger — the auto-seed for interactive multi-step builds. The todo list IS
 * the plan-in-progress, with authoritative statuses, so the ledger simply
 * tracks it: created on first sync, statuses updated on every sync, and the
 * mission/createdAt preserved across syncs. Duplicate slugs are de-collided.
 * Returns the resulting ledger, or null when there is nothing to seed.
 *
 * OWNERSHIP GUARD (2026-11-29): the todo hook runs in EVERY session sharing a
 * repo, and a foreign session's todos describe a DIFFERENT task in the same
 * checkout. Letting them replace the ledger loses the live build's real items
 * (observed live: an unrelated fleet session's finished plan replaced a
 * monitor build's ledger). The ledger belongs to its seeding session id (or
 * its init mission — a legacy non-default mission tag counts too); a foreign
 * session, or an identity-less sync against an owned ledger, leaves it
 * untouched. Unowned legacy ledgers keep the fail-open behavior.
 *
 * `todos` may be the rendered string form or an array of marker lines; both
 * are coerced and parsed (see coerceTodoList / normalizeTodoInput).
 */
export function syncLedgerFromTodos(
  cwd: string,
  todos: string | (string | TodoInput)[],
  mission?: string,
  session?: string
): CompletionLedger | null {
  const all = coerceTodoList(todos);
  const clean = all
    .map(normalizeTodoInput)
    .filter((t): t is TodoInput => t !== null && !isPlaceholderTodo(t));
  if (clean.length === 0) {
    // A non-empty plan that is ALL placeholders means the harness has no
    // describable plan items. If the existing ledger was itself seeded from
    // exactly that placeholder class (every item a placeholder title), it is
    // phantom: void it rather than leave it wedging the Stop gate on work
    // nobody can name until an administrator clears it. A real plan's ledger
    // (any non-placeholder item) and a truly empty todo list are preserved —
    // a mid-build sync before the plan renders is not a withdrawal.
    const prior = loadLedger(cwd);
    if (
      all.length > 0 &&
      prior &&
      prior.items.length > 0 &&
      prior.items.every((i) => isPlaceholderText(i.title))
    ) {
      deleteLedger(cwd);
    }
    return null;
  }

  const prior = loadLedger(cwd);
  // The effective owner: the explicit owner field, or (legacy) a real —
  // non-default — mission tag standing in for one.
  const priorOwner =
    prior?.owner ??
    (prior && prior.mission && prior.mission !== DEFAULT_MISSION ? prior.mission : undefined);
  const syncOwner = (session || mission || '').trim() || undefined;
  if (prior && priorOwner && syncOwner !== priorOwner) {
    // Foreign or identity-less sync against an owned ledger: leave it be.
    return prior;
  }

  const seen = new Set<string>();
  const items: LedgerItem[] = clean.map((t, i) => {
    let id = todoSlug(t.content, i);
    while (seen.has(id)) id = `${id}-${i}`;
    seen.add(id);
    return {
      id,
      title: t.content.trim().slice(0, 200),
      kind: 'task' as const,
      status: mapTodoStatus(t.status),
      updatedAt: nowISO(),
    };
  });

  const ledger: CompletionLedger = {
    mission: (prior?.mission || mission || DEFAULT_MISSION).slice(0, 500),
    owner: syncOwner ?? prior?.owner,
    createdAt: prior?.createdAt ?? nowISO(),
    updatedAt: nowISO(),
    items,
  };
  saveLedger(cwd, ledger);
  return ledger;
}
