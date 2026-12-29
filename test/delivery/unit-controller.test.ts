/**
 * Unit controller: sequencing, honest cuts, and the revert policy. The three
 * behaviors worth pinning are the ones a sloppy implementation gets wrong:
 * an unmeasured unit must never read as done, a revert must restore the
 * SURVIVOR (not the run's start), and blocking must never wedge a mission.
 */

import { describe, it, expect } from 'vitest';
import {
  attachUnitController,
  createUnitController,
  unitLedgerPath,
} from '../../src/delivery/unit-controller.js';
import { summarizeUnitRecords, type UnitLedgerRecord } from '../../src/delivery/unit-types.js';
import type { UnitMeasurement } from '../../src/delivery/unit-measure.js';
import type { UnitPlan, UnitPlanEntry } from '../../src/delivery/unit-plan.js';

function unit(id: string, artifacts: string[] = []): UnitPlanEntry {
  return { id, name: id, purpose: '', artifacts, assertions: [] };
}

function plan(ids: string[], artifacts: Record<string, string[]> = {}): UnitPlan {
  return { units: ids.map((id) => unit(id, artifacts[id] ?? [])) };
}

function m(score: number, failing: number, failedIds: string[] = []): UnitMeasurement {
  return {
    score,
    failing,
    applicable: 4,
    captures: failing === 0 ? ['/tmp/ok.png'] : [],
    unmeasured: false,
    failedIds,
  };
}

interface Harness {
  controller: ReturnType<typeof createUnitController>;
  records: UnitLedgerRecord[];
  snapshots: number;
  restores: Array<{ snap: string; files: string[] }>;
  disposed: string[];
}

function harness(opts: {
  ids?: string[];
  mode?: 'shadow' | 'block';
  unitTurns?: number;
  snapshotOk?: boolean;
} = {}): Harness {
  const records: UnitLedgerRecord[] = [];
  const restores: Array<{ snap: string; files: string[] }> = [];
  const disposed: string[] = [];
  let snapshots = 0;
  let seq = 0;
  const controller = createUnitController({
    plan: plan(opts.ids ?? ['alpha', 'beta']),
    mode: opts.mode ?? 'shadow',
    ...(opts.unitTurns ? { unitTurns: opts.unitTurns } : {}),
    snapshot: () => {
      if (opts.snapshotOk === false) return null;
      snapshots += 1;
      return 'snap-' + seq++;
    },
    restore: (_root, snap, files) => {
      restores.push({ snap, files });
      return files.length;
    },
    dispose: (snap) => disposed.push(snap),
    onRecord: (r) => records.push(r),
  });
  return { controller, records, get snapshots() { return snapshots; }, restores, disposed };
}

const observe = (
  c: ReturnType<typeof createUnitController>,
  measurement: UnitMeasurement | null,
  filesApplied: string[] = ['src/a.js'],
  turn = 1
) => c.observe({ projectRoot: '/tmp/proj', turn, filesApplied, measurement });

describe('sequencing', () => {
  it('holds the first unit and refuses a pass until every unit is settled', () => {
    const { controller } = harness();
    expect(controller.armed).toBe(true);
    expect(controller.current).toBe(0);
    expect(controller.allUnitsSettled()).toBe(false);
    expect(controller.directive().contract).toContain('BUILD UNIT 1/2: alpha');
  });

  it('narrows writes to the unit\'s artifacts, and not at all when it has none', () => {
    const c = createUnitController({
      plan: plan(['alpha', 'beta'], { alpha: ['src/a.js', 'src/a.css'] }),
      mode: 'shadow',
      onRecord: () => {},
    });
    expect(c.directive().writeRestriction).toEqual(['src/a.js', 'src/a.css']);
    observe(c, m(1, 0)); // alpha complete
    // beta declared no artifacts: narrowing to an empty set would forbid every
    // write and wedge the run, so the turn runs unscoped.
    expect(c.directive().writeRestriction).toBeUndefined();
  });

  it('advances when a unit\'s own checks all pass', () => {
    const { controller } = harness();
    const r = observe(controller, m(1, 0));
    expect(r.advanced).toBe(true);
    expect(r.feedback).toContain('unit complete');
    expect(r.feedback).toContain('next unit: beta');
    expect(controller.current).toBe(1);
  });

  it('settles the plan and then allows the pass', () => {
    const { controller } = harness();
    observe(controller, m(1, 0));
    observe(controller, m(1, 0), ['src/b.js'], 2);
    expect(controller.allUnitsSettled()).toBe(true);
    expect(controller.armed).toBe(false);
    expect(controller.directive().contract).toBe('');
  });

  it('reports already-built units in the next unit\'s contract', () => {
    const { controller } = harness();
    observe(controller, m(1, 0));
    expect(controller.directive().contract).toContain('alpha (accepted)');
  });
});

describe('budget and honest cuts', () => {
  it('cuts a stuck unit as incomplete with its gap attached, then advances', () => {
    const { controller, records } = harness({ unitTurns: 2 });
    const first = observe(controller, m(0.5, 2, ['c', 'd']));
    expect(first.advanced).toBe(false);
    const second = observe(controller, m(0.5, 2, ['c', 'd']), ['src/a.js'], 2);
    expect(second.advanced).toBe(true);
    expect(second.feedback).toContain('incomplete');
    expect(second.feedback).toContain('2 check(s) still failing');
    expect(controller.current).toBe(1);
    const cut = records.filter((r) => r.settlement).at(-1);
    expect(cut!.outcome).toBe('incomplete');
    expect(cut!.score).toBe(0.5);
  });

  it('cuts an unmeasured unit as unmeasured, never as accepted', () => {
    const { controller, records } = harness({ unitTurns: 1 });
    const r = observe(controller, null);
    expect(r.advanced).toBe(true);
    expect(r.feedback).toContain('unmeasured');
    const settlement = records.filter((x) => x.settlement).at(-1)!;
    expect(settlement.outcome).toBe('unmeasured');
    expect(settlement.unmeasured).toBe(true);
  });

  it('counts unmeasured turns against the budget instead of waiting forever', () => {
    const { controller } = harness({ unitTurns: 3 });
    expect(observe(controller, null).advanced).toBe(false);
    expect(observe(controller, null, [], 2).advanced).toBe(false);
    expect(observe(controller, null, [], 3).advanced).toBe(true);
  });

  it('settleRemaining closes every unit without measuring', () => {
    const { controller, records } = harness();
    controller.settleRemaining('incomplete');
    expect(controller.allUnitsSettled()).toBe(true);
    expect(records.filter((r) => r.settlement)).toHaveLength(2);
  });
});

describe('regression handling', () => {
  it('shadow mode measures and reports but never reverts', () => {
    const { controller, restores } = harness({ mode: 'shadow' });
    observe(controller, m(1, 0)); // baseline, complete -> advances
    expect(restores).toHaveLength(0);
  });

  it('blocking mode reverts a regressing turn to the survivor snapshot', () => {
    const { controller, restores } = harness({ mode: 'block', unitTurns: 5 });
    observe(controller, m(0.75, 1, ['a'])); // baseline
    const r = observe(controller, m(0.25, 3, ['a', 'b', 'c']), ['src/bad.js'], 2);
    expect(r.reverted).toBe(true);
    expect(restores).toHaveLength(1);
    expect(restores[0].files).toEqual(['src/bad.js']);
    // The survivor was measured at snapshot 0, so that is what gets restored.
    expect(restores[0].snap).toBe('snap-0');
  });

  it('adopts only a strictly better turn as the new survivor', () => {
    const h = harness({ mode: 'block', unitTurns: 5 });
    const { controller, restores } = h;
    observe(controller, m(0.5, 2, ['c', 'd'])); // baseline -> snap-0 becomes the survivor
    const afterBaseline = h.snapshots;
    observe(controller, m(0.5, 2, ['c', 'd']), ['src/x.js'], 2); // equal
    // An equal turn does not move the survivor: the pointer still names snap-0,
    // so a later revert restores the state the survivor was actually measured in.
    expect(h.snapshots).toBe(afterBaseline);
    expect(controller.records().at(-1)!.verdict).toBe('equal');
    observe(controller, m(0.75, 1, ['c']), ['src/y.js'], 3); // better -> new survivor
    expect(h.snapshots).toBe(afterBaseline + 1);
    observe(controller, m(0.25, 3, ['a', 'b', 'c']), ['src/z.js'], 4); // worse than 0.75
    expect(restores.at(-1)!.snap).toBe('snap-' + (h.snapshots - 1));
  });

  it('relaxes a unit to shadow after two regressions and says so', () => {
    const { controller, restores, records } = harness({ mode: 'block', unitTurns: 9 });
    observe(controller, m(0.75, 1, ['a']));
    observe(controller, m(0.25, 3, ['a', 'b', 'c']), ['src/1.js'], 2); // regression 1: reverted
    expect(restores).toHaveLength(1);
    const third = observe(controller, m(0.25, 3, ['a', 'b', 'c']), ['src/2.js'], 3); // regression 2
    expect(third.feedback).toContain('relaxed');
    // After relaxing, the same unit stops being reverted: one bad measurement
    // must not wedge the mission.
    observe(controller, m(0.25, 3, ['a', 'b', 'c']), ['src/3.js'], 4);
    expect(restores).toHaveLength(2); // the second regression still reverted, the third did not
    expect(records.some((r) => r.relaxed)).toBe(true);
  });

  it('degrades to no-revert when no snapshot is available', () => {
    const { controller, restores } = harness({ mode: 'block', unitTurns: 5, snapshotOk: false });
    observe(controller, m(0.75, 1, ['a']));
    const r = observe(controller, m(0.25, 3, ['a', 'b', 'c']), ['src/bad.js'], 2);
    expect(r.reverted).toBe(false);
    expect(restores).toHaveLength(0);
  });

  it('does not revert when the turn wrote nothing', () => {
    const { controller, restores } = harness({ mode: 'block', unitTurns: 5 });
    observe(controller, m(0.75, 1, ['a']));
    const r = observe(controller, m(0.25, 3, ['a', 'b', 'c']), [], 2);
    expect(r.reverted).toBe(false);
    expect(restores).toHaveLength(0);
  });
});

describe('ledger', () => {
  it('writes one settlement per unit and one trajectory record per turn', () => {
    const { controller, records } = harness({ unitTurns: 2 });
    observe(controller, m(0.5, 2, ['c', 'd']));
    observe(controller, m(0.5, 2, ['c', 'd']), ['src/a.js'], 2);
    expect(records.filter((r) => r.settlement)).toHaveLength(1);
    expect(records.filter((r) => !r.settlement)).toHaveLength(2);
  });

  it('round-trips through the summarizer', () => {
    const { controller } = harness({ ids: ['alpha', 'beta', 'gamma'], unitTurns: 1 });
    observe(controller, m(1, 0)); // alpha accepted
    observe(controller, null, [], 2); // beta unmeasured
    controller.settleRemaining('incomplete'); // gamma incomplete
    const lines = controller.records().map((r) => JSON.parse(JSON.stringify(r)) as UnitLedgerRecord);
    const s = summarizeUnitRecords(lines);
    expect(s).toMatchObject({ units: 3, accepted: 1, incomplete: 1, unmeasured: 1 });
  });

  it('counts reverts and relaxations', () => {
    const { controller, records } = harness({ mode: 'block', unitTurns: 9 });
    observe(controller, m(0.75, 1, ['a']));
    observe(controller, m(0.25, 3, ['a', 'b', 'c']), ['src/1.js'], 2);
    observe(controller, m(0.25, 3, ['a', 'b', 'c']), ['src/2.js'], 3);
    const s = summarizeUnitRecords(records);
    expect(s.reverts).toBe(2);
    expect(s.relaxations).toBeGreaterThan(0);
  });

  it('names the ledger path under .uap/quality', () => {
    expect(unitLedgerPath('/tmp/proj')).toBe('/tmp/proj/.uap/quality/unit-ledger.jsonl');
  });

  it('releases the survivor snapshot when the unit settles', () => {
    const { controller, disposed } = harness({ mode: 'block' });
    observe(controller, m(1, 0)); // complete -> advance -> dispose snap-0
    expect(disposed).toEqual(['snap-0']);
  });
});

describe('loop adapter', () => {
  it('holds the run open until every unit settles', async () => {
    const { controller } = harness();
    const adapter = attachUnitController({ controller, probe: async () => m(1, 0) });
    expect(adapter.allowPass()).toBe(false);
    await adapter.observeTurn({ turn: 1, filesApplied: ['src/a.js'], projectRoot: '/tmp/proj' });
    expect(adapter.allowPass()).toBe(false);
    await adapter.observeTurn({ turn: 2, filesApplied: ['src/b.js'], projectRoot: '/tmp/proj' });
    expect(adapter.allowPass()).toBe(true);
  });

  it('treats a throwing probe as unmeasured rather than failing the run', async () => {
    const { controller, records } = harness({ unitTurns: 1 });
    const adapter = attachUnitController({
      controller,
      probe: async () => {
        throw new Error('browser died');
      },
    });
    const r = await adapter.observeTurn({ turn: 1, filesApplied: [], projectRoot: '/tmp/proj' });
    expect(r!.advanced).toBe(true);
    expect(records.filter((x) => x.settlement).at(-1)!.outcome).toBe('unmeasured');
  });

  it('never reverts when the caller says reverts are off', async () => {
    const { controller, restores } = harness({ mode: 'block', unitTurns: 5 });
    // Per-TURN, not per-unit: both turns measure the same unit, and the second
    // one has to measure worse for there to be a regression to withhold.
    let probeTurn = 0;
    const adapter = attachUnitController({
      controller,
      revert: () => false,
      probe: async () => (++probeTurn === 1 ? m(0.75, 1, ['a']) : m(0.25, 3, ['a', 'b', 'c'])),
    });
    await adapter.observeTurn({ turn: 1, filesApplied: ['src/a.js'], projectRoot: '/tmp/proj' });
    const r = await adapter.observeTurn({ turn: 2, filesApplied: ['src/bad.js'], projectRoot: '/tmp/proj' });
    expect(r!.reverted).toBe(false);
    expect(restores).toHaveLength(0);
    // The regression is still recorded: shadow mode shows what blocking would
    // have reverted.
    expect(r!.feedback).toContain('regressed');
    // And the ledger says so too, without a revert.
    const traj = controller.records().at(-1)!;
    expect(traj.verdict).toBe('regression');
    expect(traj.reverted).toBeUndefined();
  });

  it('returns null once the plan is exhausted', async () => {
    const { controller } = harness();
    const adapter = attachUnitController({ controller, probe: async () => m(1, 0) });
    await adapter.observeTurn({ turn: 1, filesApplied: [], projectRoot: '/tmp/proj' });
    await adapter.observeTurn({ turn: 2, filesApplied: [], projectRoot: '/tmp/proj' });
    expect(await adapter.observeTurn({ turn: 3, filesApplied: [], projectRoot: '/tmp/proj' })).toBeNull();
  });
});
