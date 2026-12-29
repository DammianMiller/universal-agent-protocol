/**
 * Unit measurement — grade ONE object, and decide whether it got better.
 *
 * The whole-page gates already exist (visual-gate, scene contracts, tier gate)
 * and they are good at what they were built for: refusing a blank canvas or a
 * static rAF scene. They cannot answer the question one-object-at-a-time work
 * actually asks, which is "is THIS object better than it was last turn?" A
 * single weak object hides inside a frame that passes on the strength of
 * everything around it, so the loop gets no gradient and the model iterates on
 * whatever it happened to notice.
 *
 * This module narrows the same evidence to one unit and reduces it to a
 * comparable verdict. Two rules keep it honest:
 *
 *  1. An unmeasured unit is never a good verdict. No captures, or a capture
 *     whose report probe errored, scores 0 — the same fail-closed posture as
 *     the ladder's degenerate-evidence guard. A missing measurement that reads
 *     as "no regression" would let a unit silently disappear.
 *  2. Ranking is a total order with no ties between different states, so a
 *     re-run of the same evidence reproduces the same verdict byte-for-byte.
 *     The comparator mirrors rankMeasurements in quality/tier-ladder.ts (pass,
 *     then fewer failing, then lower severity, then name) so the two ranking
 *     sites cannot disagree about which artifact is better.
 */
import type { SceneAssertionContract, SceneContract } from './scene-contract.js';
import type { SceneCaptureEvidence } from './visual-gate.js';

/**
 * Capture scores below this are treated as "this object is not on screen".
 * The visual gate's own blank-frame floor is 3 distinct colors out of a 24x24
 * grid; a capture that reaches the scheduled-capture stage with a near-empty
 * frame carries no evidence about the unit, and adopting it as a baseline
 * would set the bar at "nothing rendered".
 */
export const BLANK_CAPTURE_SCORE = 0.05;

/** One unit's measurement for one turn. Comparable across turns. */
export interface UnitMeasurement {
  /** Fraction of the unit's applicable assertions passing, across captures. */
  score: number;
  /** Assertions failing in the latest capture (0 when nothing was measured). */
  failing: number;
  /** Total assertions in scope for the unit. */
  applicable: number;
  /** Screenshots the verdict was measured from (evidence for the reviewer). */
  captures: string[];
  /** True when there was no usable capture at all. */
  unmeasured: boolean;
  /** Ids still failing, for the feedback line. */
  failedIds: string[];
  /** Why the unit could not be measured, when it could not. */
  reason?: string;
}

/**
 * The subset of a scene contract that belongs to one unit.
 *
 * Captures are kept whenever the contract has unit-scoped assertions: a capture
 * is a moment in time, not an object, so dropping the ones the unit does not
 * name would remove the frames the unit's assertions are evaluated in. When the
 * unit has no assertions of its own there is nothing to scope, and the caller
 * falls back to whole-page evidence.
 */
export function scopeSceneContract(
  contract: SceneContract | undefined,
  unitAssertions: SceneAssertionContract[]
): SceneContract | undefined {
  if (!contract || unitAssertions.length === 0) return undefined;
  const scoped = new Set(unitAssertions.map((a) => a.id));
  // Only assertions that really exist in the contract may be scoped: a plan
  // built from a stale blueprint would otherwise grade against ids the runtime
  // never declares, and every capture would fail on "not observed".
  const live = contract.assertions.filter((a) => scoped.has(a.id));
  if (live.length === 0) return undefined;
  const usedViews = new Set(live.map((a) => a.view).filter((v): v is string => Boolean(v)));
  const views = contract.views.filter((v) => usedViews.size === 0 || usedViews.has(v.id));
  return {
    ...contract,
    views: views.length > 0 ? views : contract.views,
    assertions: live,
    ...(contract.captures ? { captures: contract.captures } : {}),
  };
}

/**
 * Score one unit from the visual gate's scheduled-capture evidence.
 *
 * The worst capture wins, not the mean. A unit that renders correctly at t=400ms
 * and collapses at t=4000ms is a broken unit, and averaging would let a strong
 * first frame pay for it — which is exactly the class of defect the temporal
 * samples exist to catch.
 */
export function measureUnitFromCaptures(
  unitAssertions: SceneAssertionContract[],
  captureEvidence: readonly SceneCaptureEvidence[]
): UnitMeasurement {
  const applicable = unitAssertions.length;
  const usable = captureEvidence.filter((c) => !c.error);
  if (usable.length === 0) {
    const firstError = captureEvidence.find((c) => c.error)?.error;
    return {
      score: 0,
      failing: applicable,
      applicable,
      captures: [],
      unmeasured: true,
      failedIds: unitAssertions.map((a) => a.id),
      ...(firstError ? { reason: firstError } : { reason: 'no scheduled capture for this unit' }),
    };
  }
  let worst = usable[0];
  for (const c of usable) if (c.score < worst.score) worst = c;
  const screenshots = usable.map((c) => c.screenshot).filter((s): s is string => Boolean(s));
  if (worst.score <= BLANK_CAPTURE_SCORE && screenshots.length === 0) {
    return {
      score: 0,
      failing: applicable,
      applicable,
      captures: [],
      unmeasured: true,
      failedIds: unitAssertions.map((a) => a.id),
      reason: 'unit capture rendered nothing measurable',
    };
  }
  const failedIds = worst.failedIds;
  return {
    score: worst.score,
    failing: failedIds.length,
    applicable,
    captures: screenshots,
    unmeasured: false,
    failedIds,
  };
}

/**
 * Total order: better first. 0 means a beats b, 1 means b beats a, 0 tie.
 *
 * Unmeasured sorts LAST — a unit nobody measured must never outrank a unit that
 * rendered. Below that, fewer failing assertions, then a higher pass fraction,
 * then more captures (thicker evidence wins a tie), then the failing-id set for
 * determinism.
 */
export function compareUnitMeasurements(
  a: UnitMeasurement,
  b: UnitMeasurement
): number {
  if (a.unmeasured !== b.unmeasured) return a.unmeasured ? 1 : -1;
  if (a.failing !== b.failing) return a.failing - b.failing;
  if (a.score !== b.score) return b.score - a.score;
  if (a.captures.length !== b.captures.length) return b.captures.length - a.captures.length;
  const ak = a.failedIds.join(',');
  const bk = b.failedIds.join(',');
  if (ak !== bk) return ak < bk ? -1 : 1;
  return 0;
}

export type UnitVerdictKind = 'baseline' | 'better' | 'equal' | 'regression';

export interface UnitVerdict {
  kind: UnitVerdictKind;
  /** Human line for the loop's feedback and the ledger. */
  note: string;
}

/**
 * Decide what to do with this turn's measurement of the current unit.
 *
 * `previous` is the unit's best-so-far measurement (its survivor), null when
 * the unit has never been measured. The first usable measurement becomes the
 * baseline even when it is imperfect: without that, a unit that starts at 2/3
 * could never be adopted, and the loop would refuse to accept its own progress.
 * An unmeasured turn is never a regression — the tree may be fine and the
 * capture path may have failed, and reverting good work over a harness gap is
 * worse than not scoring that turn.
 */
export function decideUnitVerdict(
  previous: UnitMeasurement | null,
  current: UnitMeasurement
): UnitVerdict {
  if (current.unmeasured) {
    return { kind: 'equal', note: 'unit not measurable this turn (' + (current.reason ?? 'no capture') + ') — held' };
  }
  if (!previous || previous.unmeasured) {
    return {
      kind: 'baseline',
      note: 'unit baseline set at ' + formatUnitScore(current) + (current.failing > 0 ? ` (${current.failing} check(s) failing)` : ''),
    };
  }
  const cmp = compareUnitMeasurements(current, previous);
  if (cmp < 0) {
    return { kind: 'better', note: 'unit improved ' + formatUnitScore(previous) + ' -> ' + formatUnitScore(current) };
  }
  if (cmp > 0) {
    return {
      kind: 'regression',
      note: 'unit regressed ' + formatUnitScore(previous) + ' -> ' + formatUnitScore(current) +
        (current.failedIds.length > 0 ? ' (failing: ' + current.failedIds.slice(0, 5).join(', ') + ')' : ''),
    };
  }
  return { kind: 'equal', note: 'unit unchanged at ' + formatUnitScore(current) };
}

/** Compact score rendering shared by feedback and the ledger. */
export function formatUnitScore(m: UnitMeasurement): string {
  if (m.unmeasured) return 'unmeasured';
  if (m.applicable === 0) return (m.score * 100).toFixed(0) + '% (no scoped checks)';
  return (m.score * 100).toFixed(0) + '% (' + (m.applicable - m.failing) + '/' + m.applicable + ')';
}
