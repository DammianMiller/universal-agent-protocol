/**
 * Hands-free persistence (Options A-D): completion ledger, model-aware
 * persistence profile, the Stop-hook decision state machine (block while
 * incomplete, never wedge), and the reactor persistence injection.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  initLedger,
  loadLedger,
  markItem,
  remainingItems,
  isComplete,
  progress,
  formatRemaining,
  syncLedgerFromTodos,
  loadLedger,
} from '../../src/delivery/completion-ledger.js';
import {
  classifyModelFamily,
  resolvePersistenceProfile,
} from '../../src/delivery/persistence-profile.js';
import { decideStopCheck } from '../../src/cli/handsfree.js';
import { maybePersistenceInjection } from '../../src/coordination/persistence-inject.js';

const items = [
  { id: 'e1', title: 'Design' },
  { id: 'e2', title: 'Build' },
  { id: 'e3', title: 'Ship' },
];

describe('completion ledger (B)', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'uap-ledger-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('init creates all items pending; isComplete only when every item done', () => {
    initLedger(dir, 'mission', items);
    const l = loadLedger(dir)!;
    expect(l.items).toHaveLength(3);
    expect(isComplete(l)).toBe(false);
    expect(remainingItems(l)).toHaveLength(3);
    markItem(dir, 'e1', 'done');
    markItem(dir, 'e2', 'done');
    expect(isComplete(loadLedger(dir)!)).toBe(false);
    markItem(dir, 'e3', 'done');
    expect(isComplete(loadLedger(dir)!)).toBe(true);
  });

  it('progress + formatRemaining reflect state', () => {
    initLedger(dir, 'mission', items);
    markItem(dir, 'e1', 'done');
    const p = progress(loadLedger(dir)!);
    expect(p).toMatchObject({ total: 3, done: 1, pct: 33 });
    expect(formatRemaining(loadLedger(dir)!)).toContain('e2');
  });

  it('re-init preserves prior item status (non-destructive re-plan)', () => {
    initLedger(dir, 'mission', items);
    markItem(dir, 'e1', 'done');
    initLedger(dir, 'mission', [...items, { id: 'e4', title: 'Extra' }]);
    const l = loadLedger(dir)!;
    expect(l.items.find((i) => i.id === 'e1')!.status).toBe('done');
    expect(l.items).toHaveLength(4);
  });

  /**
   * Structured (deliver-run) ledgers are owned by their mission: the
   * todo-sync hook runs in every session sharing the repo, and a foreign
   * session's TodoWrite must not replace the run's ledger (2026-11-29
   * defect class).
   */
  it('init stamps the mission as owner; foreign todo syncs cannot replace it', () => {
    const l = initLedger(dir, 'My deliver mission', items);
    expect(l.owner).toBe('My deliver mission');
    const blocked = syncLedgerFromTodos(
      dir,
      [{ content: 'Unrelated session todo' }],
      undefined,
      'session-X'
    )!;
    expect(blocked.items.map((i) => i.title)).toEqual(['Design', 'Build', 'Ship']);
  });
});

describe('persistence profile (C)', () => {
  it('classifies model families by name', () => {
    expect(classifyModelFamily('claude-fable-5')).toBe('fable');
    expect(classifyModelFamily('qwen35-a3b')).toBe('local');
    expect(classifyModelFamily('opus-4.8')).toBe('frontier');
  });

  it('scales forcing intensity inversely with intrinsic persistence', () => {
    expect(resolvePersistenceProfile('claude-fable-5').intensity).toBe('light');
    expect(resolvePersistenceProfile('opus-4.8').intensity).toBe('moderate');
    const local = resolvePersistenceProfile('qwen35-a3b');
    expect(local.intensity).toBe('aggressive');
    expect(local.maxBlocks).toBeGreaterThan(resolvePersistenceProfile('opus-4.8').maxBlocks);
  });

  it('(#4d) local aggressive profile has the raised runway (maxBlocks 12, stagnation 4)', () => {
    const p = resolvePersistenceProfile('qwen35-a3b');
    expect(p.maxBlocks).toBe(12);
    expect(p.stagnationLimit).toBe(4);
  });

  it('(#4d) env caps raise the hands-free runway (clamped, still finite)', () => {
    const prev = {
      b: process.env.UAP_HANDSFREE_MAX_BLOCKS,
      s: process.env.UAP_HANDSFREE_STAGNATION_LIMIT,
    };
    process.env.UAP_HANDSFREE_MAX_BLOCKS = '20';
    process.env.UAP_HANDSFREE_STAGNATION_LIMIT = '7';
    try {
      const p = resolvePersistenceProfile('qwen35-a3b');
      expect(p.maxBlocks).toBe(20);
      expect(p.stagnationLimit).toBe(7);
      // clamp: a runaway value is bounded, never infinite
      process.env.UAP_HANDSFREE_MAX_BLOCKS = '9999';
      expect(resolvePersistenceProfile('qwen35-a3b').maxBlocks).toBe(50);
    } finally {
      if (prev.b === undefined) delete process.env.UAP_HANDSFREE_MAX_BLOCKS;
      else process.env.UAP_HANDSFREE_MAX_BLOCKS = prev.b;
      if (prev.s === undefined) delete process.env.UAP_HANDSFREE_STAGNATION_LIMIT;
      else process.env.UAP_HANDSFREE_STAGNATION_LIMIT = prev.s;
    }
  });

  it('disabled config yields an off profile that never blocks', () => {
    const p = resolvePersistenceProfile('opus-4.8', { enabled: false });
    expect(p.intensity).toBe('off');
    expect(p.stopHookBlocks).toBe(false);
  });
});

describe('stop-check decision (A + anti-spin)', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'uap-stopcheck-'));
    writeFileSync(join(dir, '.uap.json'), JSON.stringify({ multiModel: { roles: { executor: 'qwen35-a3b' } } }));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('blocks while incomplete, allows on stop_hook_active, allows when complete', () => {
    initLedger(dir, 'mission', items);
    expect(decideStopCheck(dir, false).block).toBe(true);
    expect(decideStopCheck(dir, true).block).toBe(false); // stop_hook_active
    markItem(dir, 'e1', 'done');
    markItem(dir, 'e2', 'done');
    markItem(dir, 'e3', 'done');
    expect(decideStopCheck(dir, false).block).toBe(false); // complete
  });

  it('no ledger + nudge disabled => never blocks (casual sessions unaffected)', () => {
    const prev = process.env.UAP_HANDSFREE_PRELEDGER;
    process.env.UAP_HANDSFREE_PRELEDGER = '0';
    try {
      expect(decideStopCheck(dir, false).block).toBe(false);
    } finally {
      if (prev === undefined) delete process.env.UAP_HANDSFREE_PRELEDGER;
      else process.env.UAP_HANDSFREE_PRELEDGER = prev;
    }
  });

  it('Fix C: no ledger + driven model => nudges up to 3 times, then gives up (never wedges)', () => {
    // executor is qwen35-a3b (aggressive/injectAutonomy) per beforeEach.
    const first = decideStopCheck(dir, false);
    expect(first.block).toBe(true);
    expect(first.message).toMatch(/no build plan exists yet|TodoWrite/);
    // Small local models often spend the first nudge still orienting; the cap
    // is 3 so a slow starter is not abandoned at the first turn boundary.
    const second = decideStopCheck(dir, false);
    expect(second.block).toBe(true);
    const third = decideStopCheck(dir, false);
    expect(third.block).toBe(true);
    const fourth = decideStopCheck(dir, false);
    expect(fourth.block).toBe(false); // bounded by PRE_LEDGER_MAX (default 3)
    expect(fourth.giveUp).toBe(true);
  });

  it('Fix C: pre-ledger nudge honors stop_hook_active (never re-blocks)', () => {
    expect(decideStopCheck(dir, true).block).toBe(false);
  });

  it('Fix C: Fable (trusted intrinsic persistence) is never pre-ledger blocked', () => {
    const prev = process.env.UAP_ACTIVE_MODEL;
    process.env.UAP_ACTIVE_MODEL = 'claude-fable-5';
    try {
      // Fable is light/injectAutonomy=false -> no planning nudge.
      expect(decideStopCheck(dir, false).block).toBe(false);
    } finally {
      if (prev === undefined) delete process.env.UAP_ACTIVE_MODEL;
      else process.env.UAP_ACTIVE_MODEL = prev;
    }
  });

  it('Fix C: casual frontier session is NOT pre-ledger blocked (local-only scope)', () => {
    const prev = process.env.UAP_ACTIVE_MODEL;
    process.env.UAP_ACTIVE_MODEL = 'opus-4.8'; // frontier -> post-ledger blocker only
    try {
      expect(decideStopCheck(dir, false).block).toBe(false);
    } finally {
      if (prev === undefined) delete process.env.UAP_ACTIVE_MODEL;
      else process.env.UAP_ACTIVE_MODEL = prev;
    }
  });

  it('Fix C: a ledger appearing after a pre-ledger nudge does not corrupt the main counters', () => {
    // executor qwen35-a3b (local) per beforeEach -> first no-ledger call nudges.
    const first = decideStopCheck(dir, false);
    expect(first.block).toBe(true);
    expect(first.message).toMatch(/no build plan exists yet|TodoWrite/);
    // The model then lays out the plan -> ledger exists. The main path must block
    // on the real remaining items (not carry the pre-ledger block count).
    initLedger(dir, 'mission', items);
    const afterLedger = decideStopCheck(dir, false);
    expect(afterLedger.block).toBe(true);
    expect(afterLedger.message).toMatch(/multi-epic build is incomplete/);
  });

  it('gives up (allows stop) after stagnation with no progress — never wedges', () => {
    initLedger(dir, 'mission', [{ id: 'e1', title: 'A' }]);
    const outcomes: boolean[] = [];
    for (let i = 0; i < 5; i++) outcomes.push(decideStopCheck(dir, false).block);
    // aggressive profile: blocks a few times, then a give-up (false)
    expect(outcomes.slice(0, 3).every((b) => b)).toBe(true);
    expect(outcomes).toContain(false);
  });

  it('(#1) routes a large stalled build to `uap deliver --epics` on give-up', () => {
    initLedger(dir, 'mission', items); // 3 items => large multi-item build
    let giveUpMsg = '';
    for (let i = 0; i < 30; i++) {
      const r = decideStopCheck(dir, false);
      if (r.giveUp) { giveUpMsg = r.message; break; }
    }
    expect(giveUpMsg).toContain('uap deliver --epics');
    expect(giveUpMsg).toContain('FRESH session');
  });

  it('(#1) small builds keep the plain escalate/split guidance', () => {
    initLedger(dir, 'mission', [{ id: 'only', title: 'One' }]); // single item
    let giveUpMsg = '';
    for (let i = 0; i < 30; i++) {
      const r = decideStopCheck(dir, false);
      if (r.giveUp) { giveUpMsg = r.message; break; }
    }
    expect(giveUpMsg).toContain('escalating the model or splitting');
    expect(giveUpMsg).not.toContain('uap deliver --epics');
  });
});

describe('reactor persistence injection (D)', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'uap-inject-'));
    writeFileSync(join(dir, '.uap.json'), JSON.stringify({ multiModel: { roles: { executor: 'qwen35-a3b' } } }));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('injects keep-going directive when a build is in progress', () => {
    initLedger(dir, 'mission', items);
    const out = maybePersistenceInjection(dir);
    expect(out).toBeTruthy();
    expect(out!).toMatch(/NOT complete|hands-free|REMAINING/i);
  });

  it('carries question discipline: the replacement behavior for asking, not just the prohibition', () => {
    // Observed 2026-11-26 (aerialocean, 9h hands-free build): the bare
    // "do not stop to ask" prohibition still ended turns with
    // "If you want, I can X, or Y first?" — a prohibition with no
    // replacement behavior loses to compaction-decayed turn-boundary
    // habit. The directive must tell the model what to DO instead.
    initLedger(dir, 'mission', items);
    const out = maybePersistenceInjection(dir)!;
    expect(out).toContain('QUESTION DISCIPLINE');
    expect(out).toContain('best-guess decision');
    expect(out).toContain('act on it immediately');
    expect(out).toContain('assumption');
    // And it scopes the genuinely-human decisions so the clause cannot
    // be read as "never surface anything":
    expect(out).toContain("genuinely the human's to make");
  });

  it('injects nothing when there is no ledger or the build is complete', () => {
    expect(maybePersistenceInjection(dir)).toBeNull();
    initLedger(dir, 'mission', [{ id: 'e1', title: 'A' }]);
    markItem(dir, 'e1', 'done');
    expect(maybePersistenceInjection(dir)).toBeNull();
  });
});


describe('auto-seed from todos (full automation)', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'uap-todos-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('mirrors a TodoWrite plan into the ledger with mapped statuses', () => {
    const l = syncLedgerFromTodos(dir, [
      { content: 'Design schema', status: 'completed' },
      { content: 'Build API', status: 'in_progress' },
      { content: 'Write tests', status: 'pending' },
    ])!;
    expect(l.items).toHaveLength(3);
    expect(l.items[0].status).toBe('done');
    expect(l.items[1].status).toBe('in_progress');
    expect(l.items[2].status).toBe('pending');
    expect(progress(l).pct).toBe(33);
  });

  it('preserves mission + createdAt across re-syncs and follows todo status', () => {
    const first = syncLedgerFromTodos(dir, [{ content: 'A', status: 'pending' }, { content: 'B', status: 'pending' }])!;
    const created = first.createdAt;
    const second = syncLedgerFromTodos(dir, [{ content: 'A', status: 'completed' }, { content: 'B', status: 'completed' }])!;
    expect(second.createdAt).toBe(created);
    expect(second.items.every((i) => i.status === 'done')).toBe(true);
  });

  it('de-collides duplicate slugs and ignores empty content', () => {
    const l = syncLedgerFromTodos(dir, [
      { content: 'Same task', status: 'pending' },
      { content: 'Same task', status: 'pending' },
      { content: '   ', status: 'pending' },
    ])!;
    expect(l.items).toHaveLength(2);
    expect(new Set(l.items.map((i) => i.id)).size).toBe(2);
  });

  it('returns null for an empty todo list', () => {
    expect(syncLedgerFromTodos(dir, [])).toBeNull();
  });

  /**
   * The "phantom ledger" class (measured 2026-11-28, monitor repo, three
   * recurrences in one evening): a peer harness emits TodoWrite items whose
   * content is the rendered placeholder "(no description)". Seeded into the
   * completion ledger, those items wedge the Stop gate on work nobody can
   * name — each block demands finishing items with no describable content,
   * and a dead owner's placeholder blocks every stop until administratively
   * closed. The sync seam must filter them.
   */
  it('seeds nothing from a placeholder-only todo list (harness "(no description)" items)', () => {
    expect(
      syncLedgerFromTodos(dir, [
        { content: '(no description)', status: 'pending' },
        { content: '(no description)', status: 'in_progress' },
        { content: ' no title ', status: 'pending' },
      ])
    ).toBeNull();
  });

  it('drops placeholder todos from a mixed list, keeping the real plan items', () => {
    const l = syncLedgerFromTodos(dir, [
      { content: '(no description)', status: 'pending' },
      { content: 'Build the pagoda base mesh', status: 'in_progress' },
      { content: '(no description)', status: 'pending' },
      { content: 'Light the lanterns pass', status: 'pending' },
    ])!;
    expect(l.items).toHaveLength(2);
    expect(l.items.map((i) => i.title).sort()).toEqual([
      'Build the pagoda base mesh',
      'Light the lanterns pass',
    ]);
  });

  /**
   * Heal semantics for ledgers seeded BEFORE the filter existed: recurrence
   * #3 on the monitor repo (2026-11-28) wedged every stop on a dead owner's
   * placeholder items until an administrator closed them. An all-placeholder
   * sync from a live owner must VOID such a phantom ledger (the gate then
   * sees no build), while a real plan's ledger survives both a
   * placeholder-only glitch and an empty list.
   */
  it('voids an all-placeholder ledger on an all-placeholder sync, but preserves a real one', () => {
    // Phantom prior in its real shape (the monitor repo's 2026-11-28 ledger,
    // seeded by a pre-filter CLI): every item a placeholder title.
    mkdirSync(join(dir, '.uap'), { recursive: true });
    writeFileSync(
      join(dir, '.uap', 'completion-ledger.json'),
      JSON.stringify({
        mission: 'Interactive multi-step build',
        createdAt: '2026-11-28T08:21:08.302Z',
        updatedAt: '2026-11-28T08:21:08.302Z',
        items: [
          { id: 'no-description', title: '(no description)', kind: 'task', status: 'done', updatedAt: '2026-11-28T08:21:08.302Z' },
          { id: 'no-description-1', title: '(no description)', kind: 'task', status: 'pending', updatedAt: '2026-11-28T08:21:08.302Z' },
        ],
      })
    );
    // A live owner's all-placeholder sync voids the phantom ledger (pre-filter
    // this same sync would have re-seeded phantoms and kept the gate wedged).
    expect(syncLedgerFromTodos(dir, [{ content: '(no description)', status: 'pending' }])).toBeNull();
    expect(loadLedger(dir)).toBeNull();

    // A real plan's ledger survives both an all-placeholder glitch...
    syncLedgerFromTodos(dir, [{ content: 'Ship the voxel pagoda', status: 'in_progress' }]);
    expect(syncLedgerFromTodos(dir, [{ content: '(no description)', status: 'pending' }])).toBeNull();
    const survived = loadLedger(dir)!;
    expect(survived.items).toHaveLength(1);
    expect(survived.items[0].title).toBe('Ship the voxel pagoda');
    // ...and a truly empty list (a sync before the plan renders is not a withdrawal).
    expect(syncLedgerFromTodos(dir, [])).toBeNull();
    expect(loadLedger(dir)!.items).toHaveLength(1);
  });

  /**
   * The "rendered marker line" class (observed 2026-11-29, live): a harness
   * stringifies the rendered todo list, so each item's content IS a marker
   * line ("1. [completed] Stop the server" / "[2. [in_progress] ...]") and
   * the structured status is lost. Seeded raw, a FINISHED plan lands as
   * pending phantoms titled with their own markers and wedges the Stop gate.
   * The sync seam must parse the marker back out: status from the bracket,
   * title from the remainder.
   */
  it('parses rendered marker lines into statuses and clean titles', () => {
    const l = syncLedgerFromTodos(dir, [
      { content: '1. [completed] Stop the server' },
      { content: '[2. [in_progress] Write the guard tests]' },
      { content: '3. [pending] Review the diff' },
    ])!;
    expect(l.items.map((i) => [i.title, i.status])).toEqual([
      ['Stop the server', 'done'],
      ['Write the guard tests', 'in_progress'],
      ['Review the diff', 'pending'],
    ]);
  });

  it('coerces a whole-list string (the rendered TodoWrite payload form)', () => {
    const l = syncLedgerFromTodos(
      dir,
      '1. [completed] Plan the fix\n2. [in_progress] Implement\n3. [pending] Validate'
    )!;
    expect(l.items).toHaveLength(3);
    expect(l.items[0]).toMatchObject({ title: 'Plan the fix', status: 'done' });
    expect(l.items[2]).toMatchObject({ title: 'Validate', status: 'pending' });
  });

  /**
   * The ownership defect (observed live 2026-11-29): the todo hook runs in
   * EVERY session sharing a repo, and an unrelated session's TodoWrite
   * REPLACED the resident build's ledger — its real items were lost. The
   * ledger belongs to its seeding session: a foreign session must leave it
   * untouched, and the same session must still be able to update statuses.
   */
  it('does not let a foreign session replace the seeded ledger', () => {
    const mine = syncLedgerFromTodos(
      dir,
      [{ content: 'Real build item A' }, { content: 'Real build item B' }],
      undefined,
      'session-A'
    )!;
    expect(mine.owner).toBe('session-A');
    const foreign = syncLedgerFromTodos(dir, [{ content: 'Unrelated fleet work' }], undefined, 'session-B')!;
    expect(foreign.items.map((i) => i.title)).toEqual(['Real build item A', 'Real build item B']);
    expect(foreign.owner).toBe('session-A');
    expect(loadLedger(dir)!.items.map((i) => i.title)).toEqual(['Real build item A', 'Real build item B']);
  });

  it('same-session re-sync still updates statuses', () => {
    syncLedgerFromTodos(dir, [{ content: 'Item A', status: 'pending' }], undefined, 'session-A');
    const again = syncLedgerFromTodos(dir, [{ content: 'Item A', status: 'completed' }], undefined, 'session-A')!;
    expect(again.items[0].status).toBe('done');
  });

  it('blocks an identity-less sync against an owned ledger; unowned legacy ledgers stay fail-open', () => {
    syncLedgerFromTodos(dir, [{ content: 'Owned item' }], undefined, 'session-A');
    const ghost = syncLedgerFromTodos(dir, [{ content: 'Ghost item' }])!;
    expect(ghost.items.map((i) => i.title)).toEqual(['Owned item']);
    // Unowned (legacy, pre-guard) ledgers keep today's fail-open behavior:
    // a later identity-less sync in the SAME interactive build still works.
    const other = mkdtempSync(join(tmpdir(), 'uap-todos-'));
    try {
      syncLedgerFromTodos(other, [{ content: 'Legacy seed' }]);
      const updated = syncLedgerFromTodos(other, [{ content: 'Legacy item two' }])!;
      expect(updated.items.map((i) => i.title)).toEqual(['Legacy item two']);
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  /**
   * Legacy protection for deliver-run ledgers seeded BEFORE the owner field
   * existed: a real (non-default) mission tag owns the ledger just like an
   * explicit owner would, so foreign sessions cannot replace it either.
   */
  it('treats a legacy deliver-mission ledger as owned', () => {
    mkdirSync(join(dir, '.uap'), { recursive: true });
    writeFileSync(
      join(dir, '.uap', 'completion-ledger.json'),
      JSON.stringify({
        mission: 'Real deliver mission',
        createdAt: '2026-11-29T00:00:00.000Z',
        updatedAt: '2026-11-29T00:00:00.000Z',
        items: [{ id: 'build-item', title: 'The real build item', kind: 'task', status: 'pending' }],
      })
    );
    const blocked = syncLedgerFromTodos(dir, [{ content: 'Unrelated session work' }], undefined, 'session-B')!;
    expect(blocked.items.map((i) => i.title)).toEqual(['The real build item']);
  });
});
