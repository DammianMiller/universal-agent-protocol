/**
 * Unit measurement: narrow the scene evidence to one object, and rank two
 * measurements of it. The two properties that matter are fail-closed scoring
 * (an unmeasured unit is never a good verdict) and a total order with no
 * ambiguity, because a verdict that is not reproducible is not a gate.
 */

import { describe, it, expect } from 'vitest';
import {
  compareUnitMeasurements,
  decideUnitVerdict,
  formatUnitScore,
  measureUnitFromCaptures,
  scopeSceneContract,
  BLANK_CAPTURE_SCORE,
  type UnitMeasurement,
} from '../../src/delivery/unit-measure.js';
import { rankMeasurements, type TierLadderMeasurement } from '../../src/quality/tier-ladder.js';
import type { SceneAssertionContract, SceneContract, SceneJsonValue } from '../../src/delivery/scene-contract.js';
import type { SceneCaptureEvidence } from '../../src/delivery/visual-gate.js';

function assertion(id: string, over: Partial<SceneAssertionContract> = {}): SceneAssertionContract {
  return { id, path: 'objects.count', operator: 'gte', expected: 1 as SceneJsonValue, ...over };
}

const assertions = [assertion('a'), assertion('b'), assertion('c'), assertion('d')];

const contract: SceneContract = {
  reportGlobal: '__uapSceneReport',
  views: [
    { id: 'canonical', description: 'wide' },
    { id: 'top', description: 'overhead' },
  ],
  assertions,
  captures: [{ id: 'c1', atMs: 0 }],
};

function capture(over: Partial<SceneCaptureEvidence> = {}): SceneCaptureEvidence {
  return {
    id: 'c1',
    requestedAtMs: 0,
    actualAtMs: 10,
    screenshot: '/tmp/shot.png',
    score: 1,
    failedIds: [],
    ...over,
  };
}

function measurement(over: Partial<UnitMeasurement> = {}): UnitMeasurement {
  return {
    score: 1,
    failing: 0,
    applicable: 4,
    captures: ['/tmp/shot.png'],
    unmeasured: false,
    failedIds: [],
    ...over,
  };
}

describe('scopeSceneContract', () => {
  it('keeps only the unit\'s assertions', () => {
    const scoped = scopeSceneContract(contract, [assertions[1]]);
    expect(scoped!.assertions.map((a) => a.id)).toEqual(['b']);
  });

  it('ignores assertion ids the contract never declared', () => {
    const scoped = scopeSceneContract(contract, [assertion('ghost')]);
    expect(scoped).toBeUndefined();
  });

  it('returns undefined when the unit has nothing to scope', () => {
    expect(scopeSceneContract(contract, [])).toBeUndefined();
    expect(scopeSceneContract(undefined, assertions)).toBeUndefined();
  });

  it('keeps the report global so the probe reads the same live state', () => {
    expect(scopeSceneContract(contract, [assertions[0]])!.reportGlobal).toBe('__uapSceneReport');
  });
});

describe('measureUnitFromCaptures', () => {
  it('scores the worst capture, not the mean', () => {
    // Renders at t=0, collapses at t=4000: an average would hide the defect the
    // temporal samples exist to catch.
    const m = measureUnitFromCaptures(assertions, [
      capture({ score: 1, failedIds: [] }),
      capture({ score: 0.25, failedIds: ['b', 'c', 'd'] }),
    ]);
    expect(m.score).toBe(0.25);
    expect(m.failing).toBe(3);
    expect(m.failedIds).toEqual(['b', 'c', 'd']);
  });

  it('treats a probe error as unmeasured, never as a pass', () => {
    const m = measureUnitFromCaptures(assertions, [capture({ error: 'page did not load', score: 0, failedIds: [] })]);
    expect(m.unmeasured).toBe(true);
    expect(m.score).toBe(0);
    expect(m.failing).toBe(4);
    expect(m.reason).toContain('page did not load');
  });

  it('treats no captures at all as unmeasured', () => {
    const m = measureUnitFromCaptures(assertions, []);
    expect(m.unmeasured).toBe(true);
    expect(m.failedIds).toEqual(['a', 'b', 'c', 'd']);
  });

  it('treats a blank frame with no screenshot as unmeasured', () => {
    const m = measureUnitFromCaptures(assertions, [
      capture({ score: 0, failedIds: ['a', 'b', 'c', 'd'], screenshot: null }),
    ]);
    expect(m.unmeasured).toBe(true);
  });

  it('keeps a low-but-real capture that has a screenshot', () => {
    const m = measureUnitFromCaptures(assertions, [
      capture({ score: BLANK_CAPTURE_SCORE, failedIds: ['a'], screenshot: '/tmp/weak.png' }),
    ]);
    expect(m.unmeasured).toBe(false);
    expect(m.captures).toEqual(['/tmp/weak.png']);
  });
});

describe('compareUnitMeasurements', () => {
  it('sorts unmeasured LAST, always', () => {
    const bad = measurement({ unmeasured: true, score: 0, failing: 0 });
    const good = measurement({ score: 0, failing: 99 });
    expect(compareUnitMeasurements(bad, good)).toBeGreaterThan(0);
    expect(compareUnitMeasurements(good, bad)).toBeLessThan(0);
  });

  it('prefers fewer failing assertions over a higher raw score', () => {
    const few = measurement({ failing: 1, score: 0.75 });
    const many = measurement({ failing: 2, score: 0.9 });
    expect(compareUnitMeasurements(few, many)).toBeLessThan(0);
  });

  it('is a total order: antisymmetric and deterministic', () => {
    const a = measurement({ failing: 1, score: 0.75, failedIds: ['a'] });
    const b = measurement({ failing: 1, score: 0.75, failedIds: ['b'] });
    const ab = compareUnitMeasurements(a, b);
    const ba = compareUnitMeasurements(b, a);
    expect(Math.sign(ab)).toBe(-Math.sign(ba));
    expect(ab).not.toBe(0);
    // Same inputs, same answer, every time.
    expect(compareUnitMeasurements(a, b)).toBe(ab);
  });

  it('ties identical measurements', () => {
    expect(compareUnitMeasurements(measurement(), measurement())).toBe(0);
  });

  it('agrees with the tier ladder\'s ranking on shared inputs', () => {
    // The two ranking sites must not disagree about which artifact is better:
    // pass state first, then fewer failing, then severity, then the name. The
    // ladder compares MEASUREMENTS, so the parity check is on the comparator —
    // and the unmeasured case is excluded, because the ladder has no notion of
    // "could not measure" (its degenerate-evidence guard drops those rows).
    const asLadder = (m: UnitMeasurement): TierLadderMeasurement => ({
      id: m.failedIds.join(','),
      file: 'index.html',
      pass: !m.unmeasured && m.failing === 0,
      failing: m.failing,
      severity: m.failing,
      problems: m.failedIds,
    });
    const pool = [
      measurement({ failing: 0, score: 1, failedIds: [] }),
      measurement({ failing: 2, score: 0.5, failedIds: ['b', 'c'] }),
      measurement({ failing: 1, score: 0.75, failedIds: ['a'] }),
      measurement({ failing: 1, score: 0.5, failedIds: ['d'] }),
    ];
    const mine = [...pool].sort(compareUnitMeasurements).map((m) => m.failedIds.join(','));
    const theirs = [...pool.map(asLadder)].sort(rankMeasurements).map((m) => m.id);
    expect(mine).toEqual(theirs);
  });
});

describe('decideUnitVerdict', () => {
  it('sets a baseline on the first usable measurement, even an imperfect one', () => {
    const v = decideUnitVerdict(null, measurement({ score: 0.5, failing: 2, failedIds: ['c', 'd'] }));
    expect(v.kind).toBe('baseline');
    expect(v.note).toContain('2 check(s) failing');
  });

  it('never calls an unmeasured turn a regression', () => {
    // Reverting good work because the harness could not see it is worse than
    // not scoring the turn.
    const v = decideUnitVerdict(measurement(), measurement({ unmeasured: true, score: 0, failing: 4 }));
    expect(v.kind).toBe('equal');
    expect(v.note).toContain('not measurable');
  });

  it('reports better, equal, and regression', () => {
    const prev = measurement({ score: 0.75, failing: 1, failedIds: ['a'] });
    expect(decideUnitVerdict(prev, measurement({ score: 1, failing: 0 })).kind).toBe('better');
    expect(decideUnitVerdict(prev, measurement({ score: 0.75, failing: 1, failedIds: ['a'] })).kind).toBe('equal');
    expect(
      decideUnitVerdict(prev, measurement({ score: 0.5, failing: 2, failedIds: ['a', 'b'] })).kind
    ).toBe('regression');
  });

  it('names the failing checks in a regression so the feedback is actionable', () => {
    const v = decideUnitVerdict(measurement(), measurement({ score: 0.5, failing: 2, failedIds: ['a', 'b'] }));
    expect(v.note).toContain('a, b');
  });

  it('replaces a previous unmeasured state with a usable baseline', () => {
    const v = decideUnitVerdict(measurement({ unmeasured: true, score: 0, failing: 4 }), measurement());
    expect(v.kind).toBe('baseline');
  });
});

describe('formatUnitScore', () => {
  it('renders measured, unmeasured, and unscoped states distinctly', () => {
    expect(formatUnitScore(measurement({ score: 0.75, failing: 1, applicable: 4 }))).toBe('75% (3/4)');
    expect(formatUnitScore(measurement({ unmeasured: true }))).toBe('unmeasured');
    expect(formatUnitScore(measurement({ applicable: 0, failing: 0 }))).toContain('no scoped checks');
  });
});
