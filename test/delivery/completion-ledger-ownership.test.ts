import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  loadLedger,
  saveLedger,
  syncLedgerFromTodos,
  type CompletionLedger,
} from '../../src/delivery/completion-ledger.js';

/**
 * Live incident 2026-11-29: a peer session whose harness cwd resolved to this
 * repo synced ITS TodoWrite list into the monitor's .uap/completion-ledger.json,
 * replacing five real items with the peer's CIRU tasks — and one peer item
 * titled "[1. [completed] Resolve ..." synced as forever-pending because only
 * the loose status field was consulted. Fixed by session ownership + rendered
 * marker parsing (original fix PR #995, hardened by the 065 follow-up).
 *
 * Contract (hardened): a foreign OR identity-less sync against an owned
 * ledger returns the untouched prior ledger (the hook ignores the return);
 * a legacy ledger with a real mission tag is implicitly owned; markers are
 * parsed out of rendered content and stripped from titles.
 */

describe('ledger ownership guard', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'uap-ledger-own-'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const todosOf = (who: string) => [
    { content: `${who} task one`, status: 'completed' as const },
    { content: `${who} task two`, status: 'in_progress' as const },
    { content: `${who} task three`, status: 'pending' as const },
  ];

  it('a peer session cannot overwrite a ledger owned by another session', () => {
    const first = syncLedgerFromTodos(root, todosOf('mine'), 'my mission', 'session-A');
    expect(first?.owner).toBe('session-A');

    const before = loadLedger(root);
    const refused = syncLedgerFromTodos(root, todosOf('peer'), 'peer mission', 'session-B');
    expect(refused).toEqual(before); // untouched prior, not null
    expect(loadLedger(root)).toEqual(before);
    expect(loadLedger(root)?.items.every((i) => i.title.startsWith('mine'))).toBe(true);
  });

  it('an identity-less sync cannot overwrite an owned ledger either', () => {
    syncLedgerFromTodos(root, todosOf('mine'), 'my mission', 'session-A');
    const before = loadLedger(root);
    const refused = syncLedgerFromTodos(root, todosOf('ghost'), 'ghost mission');
    expect(refused).toEqual(before);
    expect(loadLedger(root)).toEqual(before);
  });

  it('the owning session keeps syncing, and the owner is stamped on creation', () => {
    syncLedgerFromTodos(root, todosOf('mine'), undefined, 'session-A');
    const second = syncLedgerFromTodos(root, [ ...todosOf('mine'), { content: 'mine task four', status: 'pending' } ], undefined, 'session-A');
    expect(second?.owner).toBe('session-A');
    expect(second?.items).toHaveLength(4);
  });

  it('a legacy DEFAULT-mission ledger still syncs and gains an owner stamp', () => {
    const legacy: CompletionLedger = {
      mission: 'Interactive multi-step build',
      createdAt: '2026-11-28T00:00:00.000Z',
      updatedAt: '2026-11-28T00:00:00.000Z',
      items: [{ id: 'legacy-1', title: 'legacy item', kind: 'task', status: 'in_progress' }],
    };
    saveLedger(root, legacy);
    const synced = syncLedgerFromTodos(root, todosOf('mine'), undefined, 'session-C');
    expect(synced?.owner).toBe('session-C');
  });

  it('a legacy REAL-mission ledger is implicitly owned and protected', () => {
    const legacy: CompletionLedger = {
      mission: 'operator-named build',
      createdAt: '2026-11-28T00:00:00.000Z',
      updatedAt: '2026-11-28T00:00:00.000Z',
      items: [{ id: 'legacy-1', title: 'legacy item', kind: 'task', status: 'in_progress' }],
    };
    saveLedger(root, legacy);
    const before = loadLedger(root);
    const refused = syncLedgerFromTodos(root, todosOf('peer'), 'peer mission', 'session-D');
    expect(refused).toEqual(before);
    expect(loadLedger(root)).toEqual(before);
  });

  it('rendered markers are authoritative and stripped from titles', () => {
    // The exact peer shape from the live incident.
    const synced = syncLedgerFromTodos(
      root,
      [{ content: '[1. [completed] Resolve third bring-up test outcome', status: 'pending' }],
      undefined,
      'session-E'
    );
    expect(synced?.items[0].status).toBe('done');
    expect(synced?.items[0].title).toBe('Resolve third bring-up test outcome');
    expect(synced?.items[0].title).not.toContain('[completed]');
  });

  it('the ledger file round-trips the owner field', () => {
    syncLedgerFromTodos(root, todosOf('mine'), undefined, 'session-F');
    const raw = JSON.parse(readFileSync(join(root, '.uap', 'completion-ledger.json'), 'utf-8')) as CompletionLedger;
    expect(raw.owner).toBe('session-F');
  });
});
