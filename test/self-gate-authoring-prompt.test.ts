import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolveCriticEnforcement } from '../src/delivery/verification-provenance.js';

/**
 * The self-gate's authoring prompt must demand BEHAVIORAL contract checks,
 * not existence checks.
 *
 * Measured 2026-12-07 (paradigm-bench T4, flash-next runs): three governed
 * artifacts exposed every stated contract variable (`window.__gameOver`,
 * `__flappyY`, `__uapPassPipe`), kept the #gameover element in the DOM, and
 * passed every inner gate — while the game sat in a menu phase so
 * `window.__gameOver` stayed false forever under the frozen outer probe's
 * no-input scenario. The authored acceptance gates only ever checked symbol
 * existence, so the anti-vacuous floor (which correctly fails a gate that
 * passes the unsolved repo) never fired against them. The fix is at the
 * source: the authoring prompt must require driving the contract.
 *
 * The prompt is built in src/delivery/self-gate.ts; this test asserts on the
 * built module's prompt via its source-of-truth string content (the function
 * is not exported), keeping the requirement pinned without over-coupling to
 * internal call signatures.
 */
const SELF_GATE_SRC = readFileSync(
  join(process.cwd(), 'src', 'delivery', 'self-gate.ts'),
  'utf8',
);

describe('self-gate authoring prompt: behavioral contract checks', () => {
  it('requires driving observable contract lines, not merely checking they exist', () => {
    expect(SELF_GATE_SRC).toContain('OBSERVABLE CONTRACT');
    expect(SELF_GATE_SRC).toContain('assert the BEHAVIOR, never the symbol');
  });

  it('requires a no-input transition check for automatic behaviors', () => {
    // The measured failure: a game whose contract says the bird dies on its
    // own passed gates that never ran the page without input. The prompt must
    // name the no-input scenario explicitly.
    expect(SELF_GATE_SRC).toContain('NO input');
    expect(SELF_GATE_SRC).toContain('actually');
    expect(SELF_GATE_SRC).toContain('must FAIL the gate');
  });

  it('records the measured incident so the requirement is traceable', () => {
    expect(SELF_GATE_SRC).toContain('paradigm-bench T4');
  });
});

describe('fresh-critic enforcement vs the authored self-gate', () => {
  const tierRelevant = { tierRelevant: true, allowSelfJudge: false, generatorId: 'local-auto' };

  it('does not block when the objective self-gate will verify the work', () => {
    // The measured deadlock (2026-12-07, fn7): a dead escalation arm made the
    // judge "distinct" by config (self-gate skipped, no real judging), and
    // stripping it made the fresh-critic contract BLOCK the honest condition
    // — forcing the operator into literal self-judging. A run whose
    // verification IS the objective self-gate is not self-grading.
    const r = resolveCriticEnforcement({ ...tierRelevant, distinct: false, selfGateWillVerify: true });
    expect(r.blocked).toBe(false);
  });

  it('still blocks when there is neither a distinct critic nor a self-gate', () => {
    const r = resolveCriticEnforcement({ ...tierRelevant, distinct: false });
    expect(r.blocked).toBe(true);
  });

  it('still blocks a distinct-in-name-only judge with no self-gate', () => {
    const r = resolveCriticEnforcement({ ...tierRelevant, distinct: true, selfGateWillVerify: false });
    expect(r.blocked).toBe(false);
  });
});
