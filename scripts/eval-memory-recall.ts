/**
 * CLI: npm run eval:memory [-- --json] [--threshold 0.9] [--k 3]
 *
 * Runs the memory recall eval over evals/memory/cases.json and exits nonzero
 * when rank-1 accuracy or recall@k drops below the threshold. CI-enforced
 * (same discipline as eval:routing — see eval-routing.ts).
 */

import {
  runMemoryRecallEval,
  formatMemoryRecallReport,
  DEFAULT_MEMORY_EVAL_THRESHOLD,
} from '../src/evals/memory-recall-eval.js';

function main(): void {
  const args = process.argv.slice(2);
  const asJson = args.includes('--json');
  const thresholdIdx = args.indexOf('--threshold');
  const kIdx = args.indexOf('--k');
  const threshold =
    thresholdIdx >= 0 ? Number.parseFloat(args[thresholdIdx + 1]) : DEFAULT_MEMORY_EVAL_THRESHOLD;
  const k = kIdx >= 0 ? Number.parseInt(args[kIdx + 1], 10) : undefined;
  if (Number.isNaN(threshold) || threshold <= 0 || threshold > 1) {
    console.error('invalid --threshold value (expected 0 < t <= 1)');
    process.exit(2);
  }

  const report = runMemoryRecallEval(process.cwd(), { threshold, ...(k ? { k } : {}) });

  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatMemoryRecallReport(report));
  }
  process.exit(report.meetsThreshold ? 0 : 1);
}

main();
