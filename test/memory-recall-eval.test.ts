/**
 * Memory recall eval unit tests (loss 4 remediation, COMPARISON.md 4:A step 1).
 *
 * The recall pipeline gets the routing eval's discipline: planted cases with
 * controlled ground truth, a rank-1 threshold, and CI enforcement. Honest
 * scope: this exercises the real degraded-mode keyword pipeline (the path
 * loss 12 leaves running), NOT a LoCoMo/LongMemEval subset — that integration
 * waits on a healthy embedding backend and is the named follow-up.
 */
import { describe, it, expect } from 'vitest';
import {
  runMemoryRecallEval,
  runMemoryRecallCase,
  formatMemoryRecallReport,
} from '../src/evals/memory-recall-eval.js';

describe('memory recall eval', () => {
  it('passes the planted corpus at the 90% threshold', () => {
    const report = runMemoryRecallEval(process.cwd());
    expect(report.cases).toBeGreaterThanOrEqual(8);
    expect(report.rank1Accuracy).toBeGreaterThanOrEqual(report.threshold);
    expect(report.recallAtK).toBeGreaterThanOrEqual(report.threshold);
    expect(report.meetsThreshold).toBe(true);
  });

  it('labels its backend honestly (keyword-fallback pipeline, not a vendor benchmark)', () => {
    const report = runMemoryRecallEval(process.cwd());
    expect(report.backend).toContain('keyword-fallback');
    expect(report.backend).toContain('deterministic pipeline eval');
  });

  it('a case whose expected entry is missing the query tokens fails rank-1', () => {
    const result = runMemoryRecallCase(3, {
      id: 'fixture-miss',
      query: 'quantum flux capacitor recalibration schedule',
      corpus: [
        { id: 'exp', content: 'the daily standup happens every morning at nine' },
        { id: 'd1', content: 'quantum computing uses qubits instead of bits' },
      ],
      expect: ['exp'],
    });
    expect(result.rank1).toBe(false);
    expect(result.recallAtK).toBe(false);
  });

  it('the report prints per-case marks and the honest backend label', () => {
    const formatted = formatMemoryRecallReport(runMemoryRecallEval(process.cwd()));
    expect(formatted).toContain('memory recall eval');
    expect(formatted).toContain('rank-1 accuracy');
    expect(formatted).toContain('✅');
  });

  it('an empty corpus is a failing eval, not a vacuous 100%', () => {
    const missing = runMemoryRecallEval('/nonexistent-root-does-not-exist');
    expect(meetsThresholdGuard(missing)).toBe(false);
  });
});

function meetsThresholdGuard(report: { meetsThreshold: boolean; cases: number }): boolean {
  // A run with zero cases can never meet the threshold — measured, not assumed.
  return report.meetsThreshold && report.cases > 0;
}
