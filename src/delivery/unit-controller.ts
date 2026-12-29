/**
 * Unit controller — the state machine that walks the unit plan.
 *
 * Three jobs, and deliberately nothing else:
 *
 *  1. SEQUENCE. Hold the current unit, hand the loop its contract, and advance
 *     when it is settled. The loop's pass-break consults allowPass(), so a
 *     gates-green turn with units still open keeps building instead of declaring
 *     done. That one hook is what turns "one object at a time" from advice into
 *     behavior.
 *  2. ATTRIBUTION. Say which files this unit owns, so the existing write-narrowing
 *     seam (writeAllowlistRef + the applier's allowlist) keeps a turn inside one
 *     object. No new enforcement path: the narrowing already exists and already
 *     refuses out-of-scope writes.
 *  3. NEVER REGRESS A UNIT. In blocking mode a turn that measures worse than the
 *     unit's survivor is reverted and retried once; a second regression relaxes
 *     THAT unit to shadow and says so. Per-unit rather than global, because one
 *     mis-measured axis must not wedge the whole mission — the operator's rule was
 *     "block, and relax if it wedges".
 *
 * Budget exhaustion cuts honestly, the way the tier ladder does: the unit is
 * marked incomplete WITH its gap attached and the plan advances. A unit nobody
 * measured is recorded as unmeasured, never as done.
 */
import { appendFileSync, mkdirSync } from 'fs';
import { dirname, join } from 'path';
import {
  compareUnitMeasurements,
  decideUnitVerdict,
  formatUnitScore,
  type UnitMeasurement,
} from './unit-measure.js';
import { unitContractSection, type UnitPlan, type UnitPlanEntry } from './unit-plan.js';
import type {
  UnitLedgerRecord,
  UnitLoopAdapter,
  UnitMode,
  UnitObserveInput,
  UnitObserveResult,
  UnitOutcome,
  UnitTurnDirective,
} from './unit-types.js';

export type { UnitLoopAdapter } from './unit-types.js';

export interface UnitControllerDeps {
  plan: UnitPlan;
  mode: UnitMode;
  /** Turns allowed on one unit before it is cut as incomplete. */
  unitTurns?: number;
  /** Snapshot the tree before a turn that might be reverted. */
  snapshot?: (root: string) => string | null;
  /** Restore the snapshot, scoped to the given files. Returns files restored. */
  restore?: (root: string, snap: string, files: string[]) => number;
  /** Dispose a snapshot once it is no longer needed. */
  dispose?: (snap: string) => void;
  /** Ledger path; default `<projectRoot>/.uap/quality/unit-ledger.jsonl`. */
  ledgerPath?: string;
  /** Append hook for tests; defaults to a real JSONL append. */
  onRecord?: (record: UnitLedgerRecord) => void;
}

const DEFAULT_UNIT_TURNS = 3;

/**
 * Per-unit state. `best` is the survivor: the best measurement the unit has
 * produced, which is what a later turn is compared against. `snapshot` is the
 * tree state that survivor was produced in, so a revert restores the survivor
 * rather than the run's starting point.
 */
interface UnitState {
  turns: number;
  best: UnitMeasurement | null;
  snapshot: string | null;
  regressions: number;
  relaxed: boolean;
  settled: boolean;
  outcome: UnitOutcome | null;
}

/** The one-object-at-a-time controller. Pure apart from the injected seams. */
export interface UnitController {
  readonly plan: UnitPlan;
  readonly mode: UnitMode;
  /** Current unit index (== plan.units.length when the plan is exhausted). */
  readonly current: number;
  /** True when the controller is on a unit and can act. */
  readonly armed: boolean;
  /** Directive for the turn about to run. */
  directive(): UnitTurnDirective;
  /** Fold one finished turn into the current unit; advances when settled. */
  observe(input: UnitObserveInput): UnitObserveResult;
  /** True when every unit is settled, so a gates-green turn may end the run. */
  allUnitsSettled(): boolean;
  /** Ledger records written so far (for the run summary). */
  records(): UnitLedgerRecord[];
  /** Settle every remaining unit without measuring (the run is ending anyway). */
  settleRemaining(reason: UnitOutcome): void;
}

export function createUnitController(deps: UnitControllerDeps): UnitController {
  const { plan } = deps;
  const unitTurns = Math.max(1, deps.unitTurns ?? DEFAULT_UNIT_TURNS);
  const states: UnitState[] = plan.units.map(() => ({
    turns: 0,
    best: null,
    snapshot: null,
    regressions: 0,
    relaxed: false,
    settled: false,
    outcome: null,
  }));
  const written: UnitLedgerRecord[] = [];
  let cursor = 0;

  const unitOf = (i: number): UnitPlanEntry | undefined => plan.units[i];
  const stateOf = (i: number): UnitState | undefined => states[i];

  function releaseSnapshot(st: UnitState): void {
    if (st.snapshot && deps.dispose) {
      try {
        deps.dispose(st.snapshot);
      } catch {
        /* a leaked snapshot is reaped by snapshotTree's stale sweep */
      }
    }
    st.snapshot = null;
  }

  /** Point the survivor's snapshot at the tree as it stands right now. */
  function captureSurvivor(st: UnitState, root: string): void {
    if (!deps.snapshot) return;
    try {
      const snap = deps.snapshot(root);
      if (snap) {
        releaseSnapshot(st);
        st.snapshot = snap;
      }
    } catch {
      /* no snapshot: blocking reverts degrade to shadow for this unit */
    }
  }

  function advance(): void {
    const st = stateOf(cursor);
    if (st) releaseSnapshot(st);
    cursor += 1;
  }

  function record(partial: Omit<UnitLedgerRecord, 'endedAt'>): void {
    const full: UnitLedgerRecord = { ...partial, endedAt: new Date().toISOString() };
    written.push(full);
    if (deps.onRecord) {
      try {
        deps.onRecord(full);
      } catch {
        /* an observer must never break the run */
      }
      return;
    }
    if (!deps.ledgerPath) return;
    try {
      mkdirSync(dirname(deps.ledgerPath), { recursive: true });
      appendFileSync(deps.ledgerPath, JSON.stringify(full) + '\n');
    } catch {
      /* telemetry never breaks delivery */
    }
  }

  /** The settled-outcome map for the contract's "already built" line. */
  function settledMap(): Map<string, string> {
    const done = new Map<string, string>();
    states.forEach((st, i) => {
      if (i < cursor && st.outcome) done.set(plan.units[i].id, st.outcome);
    });
    return done;
  }

  /** Cut the current unit with a reason and move to the next. */
  function cut(
    outcome: UnitOutcome,
    note: string,
    measurement: UnitMeasurement | null,
    extra?: Partial<UnitObserveResult>
  ): UnitObserveResult {
    const st = stateOf(cursor);
    const unit = unitOf(cursor);
    if (!st || !unit) {
      return { feedback: '', reverted: false, verdict: 'equal', unit: '', advanced: false, ...extra };
    }
    st.settled = true;
    st.outcome = outcome;
    record({
      unit: unit.id,
      index: cursor,
      turn: 0,
      outcome,
      settlement: true,
      verdict: 'advanced',
      score: measurement?.score ?? 0,
      failing: measurement?.failing ?? 0,
      applicable: measurement?.applicable ?? 0,
      unmeasured: measurement?.unmeasured ?? true,
      mode: deps.mode,
    });
    const id = unit.id;
    advance();
    const next = unitOf(cursor);
    return {
      feedback:
        `unit ${id}: ${outcome} — ${note}` + (next ? `\nnext unit: ${next.name}` : '\nall units settled'),
      reverted: false,
      verdict: 'advanced',
      unit: id,
      advanced: true,
      ...extra,
    };
  }

  return {
    plan,
    get mode() {
      return deps.mode;
    },
    get current() {
      return cursor;
    },
    get armed() {
      return cursor < plan.units.length;
    },
    records() {
      return [...written];
    },
    directive(): UnitTurnDirective {
      const unit = unitOf(cursor);
      if (!unit) return { contract: '' };
      // A unit with no declared artifacts cannot be write-narrowed: narrowing to
      // an empty set would refuse every write and wedge the run. Let the turn run
      // unscoped rather than make it impossible.
      return {
        contract: unitContractSection(plan, cursor, settledMap()),
        writeRestriction: unit.artifacts.length > 0 ? unit.artifacts : undefined,
        unit,
      };
    },
    observe(input: UnitObserveInput): UnitObserveResult {
      const st = stateOf(cursor);
      const unit = unitOf(cursor);
      if (!st || !unit) {
        return { feedback: '', reverted: false, verdict: 'equal', unit: '', advanced: false };
      }
      st.turns += 1;
      const measurement = input.measurement;

      if (!measurement) {
        // Nothing measured this unit. Count it against the budget: a unit the
        // harness cannot see does not become visible by waiting.
        if (st.turns >= unitTurns) {
          return cut('unmeasured', 'no measurement was available for this unit', null);
        }
        return {
          feedback: `unit ${unit.id}: not measured this turn (${st.turns}/${unitTurns})`,
          reverted: false,
          verdict: 'equal',
          unit: unit.id,
          advanced: false,
        };
      }

      const verdict = decideUnitVerdict(st.best, measurement);
      let reverted = false;

      if (verdict.kind === 'baseline' || verdict.kind === 'better') {
        // Only a baseline or a strictly-better turn replaces the survivor, so the
        // snapshot always describes the state the survivor was measured in. An
        // EQUAL turn must not re-snapshot: the tree it describes is already
        // described by the survivor's snapshot, and churning it would make the
        // revert target drift on turns that changed nothing measurable.
        st.best = measurement;
        captureSurvivor(st, input.projectRoot);
      } else if (verdict.kind === 'regression') {
        const effectiveMode: UnitMode = st.relaxed ? 'shadow' : deps.mode;
        const canRestore =
          effectiveMode === 'block' && !!st.snapshot && !!deps.restore && input.filesApplied.length > 0;
        if (canRestore) {
          try {
            reverted = (deps.restore!(input.projectRoot, st.snapshot!, input.filesApplied)) > 0;
          } catch {
            reverted = false;
          }
        }
        st.regressions += 1;
        // Two regressions on one unit: the measurement or the unit is not
        // revertible in practice. Keep sequencing, stop reverting, say so.
        if (st.regressions >= 2 && !st.relaxed) st.relaxed = true;
      }

      // A trajectory record, not a verdict on the unit: `settlement` is absent
      // and `outcome` describes only this turn.
      record({
        unit: unit.id,
        index: cursor,
        turn: input.turn,
        outcome: st.relaxed ? 'relaxed' : 'kept',
        verdict: verdict.kind,
        score: measurement.score,
        failing: measurement.failing,
        applicable: measurement.applicable,
        unmeasured: measurement.unmeasured,
        mode: deps.mode,
        ...(st.relaxed ? { relaxed: true } : {}),
        ...(reverted ? { reverted: true } : {}),
        ...(input.filesApplied.length > 0 ? { files: input.filesApplied } : {}),
      });

      const base: UnitObserveResult = {
        feedback: verdict.note,
        reverted,
        verdict: verdict.kind,
        unit: unit.id,
        advanced: false,
      };

      // Every scoped check passing means the unit is done; otherwise the budget
      // decides. Both paths advance, so the loop always has a next step.
      const complete = !measurement.unmeasured && measurement.failing === 0;
      if (complete) {
        st.settled = true;
        st.outcome = 'accepted';
        record({
          unit: unit.id,
          index: cursor,
          turn: input.turn,
          outcome: 'accepted',
          settlement: true,
          verdict: 'advanced',
          score: measurement.score,
          failing: 0,
          applicable: measurement.applicable,
          unmeasured: false,
          mode: deps.mode,
          ...(st.relaxed ? { relaxed: true } : {}),
        });
        const next = unitOf(cursor + 1);
        const tail = next ? `\nnext unit: ${next.name}` : '\nall units settled';
        advance();
        return {
          ...base,
          feedback: `${verdict.note} — unit complete${tail}`,
          verdict: 'advanced',
          advanced: true,
        };
      }
      if (st.turns >= unitTurns) {
        return cut(
          measurement.unmeasured ? 'unmeasured' : 'incomplete',
          'budget exhausted at ' + formatUnitScore(st.best ?? measurement) +
            (st.best && st.best.failing > 0 ? ` (${st.best.failing} check(s) still failing)` : ''),
          st.best ?? measurement,
          { reverted }
        );
      }
      if (st.relaxed) {
        return {
          ...base,
          feedback:
            verdict.note +
            '\nthis unit is relaxed to shadow after repeated regressions — its current state is kept as-is',
        };
      }
      if (reverted) {
        return {
          ...base,
          feedback:
            verdict.note +
            '\nthis turn was reverted to the unit\u2019s best state — rebuild the unit without losing what already worked',
        };
      }
      return base;
    },
    allUnitsSettled(): boolean {
      return cursor >= plan.units.length;
    },
    settleRemaining(reason: UnitOutcome): void {
      while (cursor < plan.units.length) {
        const st = stateOf(cursor);
        const unit = unitOf(cursor);
        if (st && unit) {
          st.settled = true;
          st.outcome = reason;
          record({
            unit: unit.id,
            index: cursor,
            turn: 0,
            outcome: reason,
            settlement: true,
            verdict: 'advanced',
            score: st.best?.score ?? 0,
            failing: st.best?.failing ?? 0,
            applicable: st.best?.applicable ?? 0,
            unmeasured: st.best ? st.best.unmeasured : true,
            mode: deps.mode,
          });
        }
        advance();
      }
    },
  };
}

/** Ledger path convention, shared by the CLI and the controller default. */
export function unitLedgerPath(projectRoot: string): string {
  return join(projectRoot, '.uap', 'quality', 'unit-ledger.jsonl');
}

export interface AttachUnitControllerOptions {
  controller: UnitController;
  /**
   * Measure the current unit from the state the turn left behind. Returns null
   * when the unit could not be measured (no browser, no captures, gate error).
   */
  probe: (unit: UnitPlanEntry) => Promise<UnitMeasurement | null>;
  /**
   * Whether a regressing turn may be reverted (default true — the controller's
   * own mode decides). The CLI passes false in shadow mode, where the operator
   * asked for sequencing and reporting but not for reverts.
   */
  revert?: () => boolean;
}

export function attachUnitController(opts: AttachUnitControllerOptions): UnitLoopAdapter {
  const { controller, probe } = opts;
  const revertAllowed = opts.revert ?? (() => true);
  return {
    plan: controller.plan,
    directive: () => controller.directive(),
    get armed() {
      return controller.armed;
    },
    allowPass: () => controller.allUnitsSettled(),
    async observeTurn(input) {
      if (!controller.armed) return null;
      const unit = controller.plan.units[controller.current];
      if (!unit) return null;
      let measurement: UnitMeasurement | null = null;
      try {
        measurement = await probe(unit);
      } catch {
        measurement = null;
      }
      // Shadow mode: measure, report, and sequence — but never revert. The
      // controller still counts the regression, so the ledger shows what
      // blocking WOULD have reverted, which is how an operator decides to arm
      // it. The files are withheld rather than post-filtered: the controller
      // reaches its restore seam only when there is a turn to take back, so a
      // shadow run never touches the tree at all.
      const mayRevert = revertAllowed();
      return controller.observe({
        projectRoot: input.projectRoot,
        turn: input.turn,
        filesApplied: mayRevert ? input.filesApplied : [],
        measurement,
      });
    },
    settleRemaining: (reason) => controller.settleRemaining(reason),
    records: () => controller.records(),
  };
}

/** Reachable for tests that assert order parity with the tier ladder. */
export const __test = { compareUnitMeasurements };
