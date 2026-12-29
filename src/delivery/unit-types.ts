/**
 * Unit-mode vocabulary: the shapes every unit module speaks, plus the ledger
 * summarizer. Split out of unit-controller.ts so the CLI and the probe can
 * depend on the types and the summary without pulling in the state machine.
 */
import type { UnitMeasurement, UnitVerdict } from './unit-measure.js';
import type { UnitPlan, UnitPlanEntry } from './unit-plan.js';

export type { UnitVerdict };

export type UnitMode = 'shadow' | 'block';

export type UnitOutcome = 'accepted' | 'incomplete' | 'unmeasured' | 'relaxed';

/** What happened to ONE TURN. 'kept' means nothing was reverted — not that the
 *  unit passed; only a settlement record's `outcome` answers that. */
export type UnitTurnOutcome = UnitOutcome | 'kept';

/** One line in .uap/quality/unit-ledger.jsonl. */
export interface UnitLedgerRecord {
  unit: string;
  index: number;
  turn: number;
  outcome: UnitTurnOutcome;
  /**
   * True on the ONE record per unit that reports its final state. Per-turn
   * records are trajectory only: their `outcome` says what happened to THAT TURN
   * ('kept' when nothing was reverted, 'relaxed' once the unit stopped being
   * reverted), never whether the unit succeeded. Consumers that count units must
   * filter on this field.
   */
  settlement?: boolean;
  verdict: UnitVerdict['kind'] | 'advanced';
  score: number;
  failing: number;
  applicable: number;
  unmeasured: boolean;
  mode: UnitMode;
  /** True when this unit's blocking mode was relaxed after repeated regressions. */
  relaxed?: boolean;
  /** True when a blocking regression reverted this turn's writes. */
  reverted?: boolean;
  /** Files the turn wrote (attribution evidence for the ledger). */
  files?: string[];
  endedAt: string;
}

/** What the loop must do differently this turn because of the unit plan. */
export interface UnitTurnDirective {
  /** The contract text for the current unit ('' when the plan is exhausted). */
  contract: string;
  /** Files this unit owns; undefined means "do not narrow writes this turn". */
  writeRestriction?: string[];
  /** The unit being built, for logging. */
  unit?: UnitPlanEntry;
}

export interface UnitObserveInput {
  projectRoot: string;
  turn: number;
  /** Files this turn wrote. */
  filesApplied: string[];
  /** The unit's measurement for this turn, or null when nothing measured it. */
  measurement: UnitMeasurement | null;
}

export interface UnitObserveResult {
  /** Feedback line to append to the loop's feedback (empty when nothing to say). */
  feedback: string;
  /** True when the controller reverted this turn's writes. */
  reverted: boolean;
  verdict: UnitVerdict['kind'] | 'advanced';
  /** The unit this verdict is about. */
  unit: string;
  /** True when this call advanced to the next unit. */
  advanced: boolean;
}

/**
 * The loop-facing adapter.
 *
 * The loop cannot measure a unit by itself: that needs the visual gate, which
 * lives in the CLI (it owns the browser, the timeout budget, and the scene
 * contract wiring). So the CLI injects the probe and the loop only says "this
 * turn is over, here is what it wrote". The adapter is async because the probe
 * is; the loop awaits it at the turn boundary.
 */
export interface UnitLoopAdapter {
  readonly plan: UnitPlan;
  /** Directive for the turn about to run (contract text + writable set). */
  directive(): UnitTurnDirective;
  /** True when the controller is on a unit and can act. */
  readonly armed: boolean;
  /**
   * True when a gates-green turn may end the run: every unit settled. This is
   * SEQUENCING, not enforcement mode — shadow and blocking runs both hold the
   * run open until the units are done. What the modes differ on is whether a
   * regressing turn is reverted (see AttachUnitControllerOptions.revert).
   */
  allowPass(): boolean;
  /** Fold one finished turn in; returns the verdict to record, or null when disarmed. */
  observeTurn(input: {
    turn: number;
    filesApplied: string[];
    projectRoot: string;
  }): Promise<UnitObserveResult | null>;
  /** Settle the rest without measuring (the run is ending for another reason). */
  settleRemaining(reason: UnitOutcome): void;
  /** Records written so far, for the run summary. */
  records(): UnitLedgerRecord[];
}

/** Aggregate the ledger for the run summary. */
export function summarizeUnitRecords(records: readonly UnitLedgerRecord[]): {
  units: number;
  accepted: number;
  incomplete: number;
  unmeasured: number;
  reverts: number;
  relaxations: number;
} {
  const settled = records.filter((r) => r.settlement);
  const byUnit = new Map<string, UnitLedgerRecord>();
  let reverts = 0;
  let relaxations = 0;
  for (const r of records) {
    if (r.reverted) reverts += 1;
    if (r.relaxed) relaxations += 1;
  }
  for (const r of settled) byUnit.set(r.unit, r);
  let accepted = 0;
  let incomplete = 0;
  let unmeasured = 0;
  for (const r of byUnit.values()) {
    if (r.outcome === 'accepted') accepted += 1;
    else if (r.outcome === 'incomplete') incomplete += 1;
    else if (r.outcome === 'unmeasured') unmeasured += 1;
  }
  return { units: byUnit.size, accepted, incomplete, unmeasured, reverts, relaxations };
}
