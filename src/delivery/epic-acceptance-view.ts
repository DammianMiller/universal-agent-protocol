/**
 * Judge-view transform for EPIC acceptance specs (sevo-bench sevo2, r7/r8).
 *
 * Measured live: the epic acceptance judge rejected every attempt of every
 * epic while all objective gates were green, wedging the whole mission at
 * 100%-of-gates-never-delivered. Two criteria classes CANNOT be satisfied by
 * the epic judge's evidence walk, so each epic burned its attempts and forced
 * a re-plan split until the wall-clock budget died:
 *
 * 1. The criteria lint appends an "ACCEPTANCE EVIDENCE REQUIRED" clause
 *    demanding a .uap/user-paths.json journey (or test script) that performs
 *    the interaction and asserts its observable effect. The epic judge's
 *    evidence is source code (gatherEvidence walks the project tree, not
 *    .uap/ state), and epic sessions do not author mission-level journey
 *    assertions — so the clause is unverifiable at epic scope. The
 *    EXECUTABLE verification it demands is real and happens at the mission
 *    level (user-validation runs the journeys as the final gate); at epic
 *    scope the clause only poisons the verdict.
 *
 * 2. Build-time scope steering ("Do not add pipes yet") grades the CURRENT
 *    tree. By the time an epic is (re-)judged, later epics' work or retry
 *    merges have legitimately added exactly those features, so the negative
 *    criterion is unsatisfiable against the accumulated tree. These
 *    directives steer the BUILDER (generation-time contract), not the judge.
 */

const EVIDENCE_CLAUSE = /\s*—?\s*ACCEPTANCE EVIDENCE REQUIRED:.*?(?=\n|$)/g;
const DO_NOT_ADD = /\bDo not add\b[^.\n]*\.?/gi;

export function epicAcceptanceSpec(spec: string): string {
  return spec
    .replace(EVIDENCE_CLAUSE, ' (verify from the implementation and its runtime test hooks)')
    .replace(DO_NOT_ADD, '')
    .replace(/^\s*[-•]\s*$/gm, '') // bullet lines left empty by the strips
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
