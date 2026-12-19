/**
 * Adaptive turn budgets (loss 10 remediation, COMPARISON.md option 10:A).
 *
 * The T4 paradigm bench (fn10-fn12) named the flat ~5-turn budget as a
 * compounding cause of the deliver-loop ceiling: every run plateaued at
 * 67-75% of gates and fn10 regressed late — behavioral convergence needs
 * more turns than a flat budget gives on demanding tasks.
 *
 * The scale already exists: the effort profiles (effort-profile.ts) budget
 * turns per complexity tier (high 10, critical 20). This resolver feeds that
 * scale into the convergence loop when the operator did not pin --max-turns.
 *
 * One-sided ON PURPOSE: the measured failure mode was budgets too SMALL, so
 * tiers at or below the flat default keep the flat default (no implicit
 * tightening of trivial tasks). An explicit --max-turns always wins.
 */
import { profileForTier } from '../coordination/effort-profile.js';
import type { Tier } from '../models/complexity.js';

/** Keep in sync with convergence-loop.ts DEFAULT_MAX_TURNS. */
export const FLAT_DEFAULT_TURNS = 5;

export interface AdaptiveBudgetInput {
  /** Operator-provided --max-turns. A hard cap: it always wins. */
  explicitMaxTurns?: number;
  /** Complexity tier of the task, when already classified. */
  tier?: Tier | null;
}

export interface AdaptiveBudget {
  maxTurns: number | undefined;
  source: 'explicit' | 'complexity-tier' | 'flat-default';
}

export function resolveAdaptiveTurnBudget(input: AdaptiveBudgetInput): AdaptiveBudget {
  if (input.explicitMaxTurns !== undefined) {
    return { maxTurns: input.explicitMaxTurns, source: 'explicit' };
  }
  if (input.tier) {
    const scaled = Math.max(profileForTier(input.tier).maxTurns, FLAT_DEFAULT_TURNS);
    if (scaled !== FLAT_DEFAULT_TURNS) {
      return { maxTurns: scaled, source: 'complexity-tier' };
    }
  }
  return { maxTurns: undefined, source: 'flat-default' };
}

/**
 * The `UAP_DELIVER_MAX_TURNS` operator env, parsed. Sits between an explicit
 * `--max-turns` (which always wins) and the adaptive tier heuristic (which it
 * outranks): a measured campaign (sevo-bench sevo1 r4/r5) needed 8 turns on a
 * slow model whose flat 5-turn budget left no recovery runway for per-roll
 * variance. Invalid, non-integer, out-of-range, or absent values are
 * `undefined` — the downstream chain falls through untouched.
 */
export function resolveTurnBudgetEnv(
  envValue: string | undefined,
  limit: number
): number | undefined {
  const n = Number(envValue);
  return Number.isInteger(n) && n >= 1 && n <= limit ? n : undefined;
}
