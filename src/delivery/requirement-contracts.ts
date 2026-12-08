/**
 * Generation-time requirement contracts (loss 10:C remediation).
 *
 * The P6 lesson (paradigm-bench T4, 2026-12-08): a requirement that exists
 * only as a verification check arrives too late. fn11's own authored gate
 * asserted the exact no-input-death contract, the artifact still shipped
 * gameState=STATE_MENU on load — the auto-start requirement was never
 * DECLARED at generation time, so the builder never built for it and the
 * judge could only discover the gap after the fact.
 *
 * Two directions, both compiled HERE at plan/generation time:
 *  1. compileRequirementContracts: every DECLARED criterion becomes a
 *     generation-time contract the builder sees before the first build turn
 *     — build for it now, acceptance will verify it later.
 *  2. findUndeclaredRequirements: every requirement acceptance will check
 *     must trace to a declared criterion; one that does not is reported at
 *     generation time so the plan declares it, instead of silently passing
 *     or silently failing at acceptance.
 */
import { lintCriteria } from './criteria-lint.js';

export interface RequirementContract {
  /** The declared criterion, verbatim. */
  requirement: string;
  /** The compiled generation-time gate: what the builder must make true NOW. */
  gate: string;
  /** How acceptance will verify it later. */
  howVerified: string;
}

/** Criterion classes that already carry a machine-checkable anchor. */
const EXECUTABLE_ANCHOR =
  /\b(test|assert|expect|exit code|exit 0|build (?:passes|succeeds)|compiles|lint|typecheck|tsc|vitest|pytest|cargo test|runtime|console|HTTP|status code|file exists|grep)\b/i;

export function compileRequirementContracts(criteria: string[]): RequirementContract[] {
  // Behavioral criteria (no executable anchor) get the criteria-lint evidence
  // clause appended HERE, at plan time — the same rewrite acceptance would
  // have applied after the fact, moved to where the builder can still act on
  // it. A contract that only names a vibe ("feels responsive") is not a gate.
  const linted = lintCriteria(criteria);
  return linted.criteria
    .filter((c) => c.trim().length > 0)
    .map((c) => ({
      requirement: c,
      gate: EXECUTABLE_ANCHOR.test(c)
        ? c
        : `${c} — make this true IN the built artifact now; a check alone does not satisfy it`,
      howVerified: 'acceptance gate grades the built artifact against this criterion',
    }));
}

/** The prompt block the builder sees before the first build turn. */
export function formatRequirementContractBlock(contracts: RequirementContract[]): string {
  if (contracts.length === 0) return '';
  const lines = ['REQUIREMENT CONTRACTS (generation-time — build these in NOW):'];
  contracts.forEach((c, i) => lines.push(`  ${i + 1}. ${c.gate}`));
  lines.push('   Each contract is verified by the acceptance gate against the built artifact.');
  return lines.join('\n');
}

/** Normalize a criterion to comparable keyword tokens (drop stopwords). */
function tokens(text: string): Set<string> {
  const stop = new Set([
    'the', 'a', 'an', 'and', 'or', 'to', 'of', 'in', 'on', 'at', 'is', 'are',
    'it', 'its', 'with', 'for', 'when', 'that', 'this', 'be', 'as', 'by',
    'user', 'can', 'must', 'should', 'their', 'from', 'into', 'not', 'no',
  ]);
  return new Set(
    text
      .toLowerCase()
      .replace(/[^a-z0-9\s-]/g, ' ')
      .split(/\s+/)
      .filter((t) => t.length > 2 && !stop.has(t))
  );
}

function coverageOverlap(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const t of a) if (b.has(t)) shared++;
  return shared / a.size;
}

/**
 * The inverse direction (the P6 contract): acceptance checks with no declared
 * criterion covering them. A check nothing declared is exactly the gap that
 * shipped STATE_MENU — it can only be closed by declaring it BEFORE
 * generation, so the report belongs at plan time, not in the verdict.
 */
export function findUndeclaredRequirements(
  acceptanceChecks: string[],
  declaredCriteria: string[]
): Array<{ check: string; bestCoverage: number }> {
  const declared = declaredCriteria.map(tokens);
  return acceptanceChecks
    .map((check) => {
      const t = tokens(check);
      const bestCoverage = declared.reduce((max, d) => Math.max(max, coverageOverlap(t, d)), 0);
      return { check, bestCoverage };
    })
    .filter((r) => r.bestCoverage < 0.5);
}
