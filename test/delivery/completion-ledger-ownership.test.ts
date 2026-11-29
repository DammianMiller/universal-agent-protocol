import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  loadLedger,
  saveLedger,
  syncLedgerFromTodos,
  statusFromContentMarkers,
  type CompletionLedger,
} from '../../src/delivery/completion-ledger.js';

/**
 * Live incident 2026-11-29: a peer session whose harness cwd resolved to this
 * repo synced ITS TodoWrite list into the monitor's .uap/completion-ledger.json,
 * replacing five real items with the peer's CIRU tasks — and one peer item
 * titled "[1. [completed] Resolve ..." synced as forever-pending because only
 * the loose status field was consulted. The sync now binds ownership to the
 * session and lets content-embedded status markers win.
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
    expect(refused).toBeNull();
    expect(loadLedger(root)).toEqual(before);
    expect(loadLedger(root)?.items.every((i) => i.title.startsWith('mine'))).toBe(true);
  });

  it('the owning session keeps syncing, and the owner is stamped on creation', () => {
    syncLedgerFromTodos(root, todosOf('mine'), undefined, 'session-A');
    const second = syncLedgerFromTodos(root, [ ...todosOf('mine'), { content: 'mine task four', status: 'pending' } ], undefined, 'session-A');
    expect(second?.owner).toBe('session-A');
    expect(second?.items).toHaveLength(4);
  });

  it('legacy owner-less ledgers still sync and gain an owner stamp', () => {
    const legacy: CompletionLedger = {
      mission: 'legacy build',
      createdAt: '2026-11-28T00:00:00.000Z',
      updatedAt: '2026-11-28T00:00:00.000Z',
      items: [{ id: 'legacy-1', title: 'legacy item', kind: 'task', status: 'in_progress' }],
    };
    saveLedger(root, legacy);
    const synced = syncLedgerFromTodos(root, todosOf('mine'), undefined, 'session-C');
    expect(synced?.owner).toBe('session-C');
    expect(synced?.mission).toBe('legacy build'); // preserved across syncs
  });

  it('content-embedded status markers are authoritative over the loose field', () => {
    expect(statusFromContentMarkers('[1. [completed] Resolve the outcome]')).toBe('done');
    expect(statusFromContentMarkers('[2. [in_progress] Wire the seam]')).toBe('in_progress');
    expect(statusFromContentMarkers('[3. [pending] Later work]')).toBe('pending');
    expect(statusFromContentMarkers('plain content, no markers')).toBeNull();

    // The exact peer shape: status field missing/loose, marker in the text.
    const synced = syncLedgerFromTodos(
      root,
      [{ content: '[1. [completed] Resolve third bring-up test outcome', status: 'pending' }],
      undefined,
      'session-D'
    );
    expect(synced?.items[0].status).toBe('done');
  });

  it('the ledger file round-trips the owner field', () => {
    syncLedgerFromTodos(root, todosOf('mine'), undefined, 'session-E');
    const raw = JSON.parse(readFileSync(join(root, '.uap', 'completion-ledger.json'), 'utf-8')) as CompletionLedger;
    expect(raw.owner).toBe('session-E');
  });
});
