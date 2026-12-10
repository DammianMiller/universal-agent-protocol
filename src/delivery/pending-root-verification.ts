import { mkdirSync, rmSync } from 'node:fs';
import { join, relative } from 'node:path';
import type { ExecutionResult } from './execution-gate.js';
import { synthesizeExecutionRung } from './execution-gate.js';
import type { PendingReplayOutcome, PendingVerificationStage } from './pending-intents.js';
import { detectRungs, tierOf, type LadderRunFn } from './verifier-ladder.js';

export interface PendingRootVerification {
  fast: PendingVerificationStage;
  execution: PendingVerificationStage;
  fastOutcome: PendingReplayOutcome['gates'];
  failures: string[];
}

/** Run required fast and execution gates independently for every pending root. */
export async function verifyPendingRoots(options: {
  projectRoot: string;
  roots: readonly string[];
  runner: LadderRunFn;
  readResult: (path: string | null) => ExecutionResult | null;
}): Promise<PendingRootVerification> {
  const { projectRoot, roots, runner, readResult } = options;
  mkdirSync(join(projectRoot, '.uap'), { recursive: true });
  const plans = roots.map((root, index) => {
    const fastRungs = detectRungs(root).filter((rung) => rung.required && tierOf(rung) === 'fast');
    const executionRung = synthesizeExecutionRung(root);
    const rungs = [...fastRungs];
    let resultPath: string | null = null;
    if (executionRung) {
      resultPath = join(projectRoot, '.uap', `pending-execution-${process.pid}-${Date.now()}-${index}.json`);
      executionRung.args = [...executionRung.args, resultPath];
      rungs.push(executionRung);
    }
    return { root, fastRungs, executionRung, rungs, resultPath };
  });
  const fastCount = plans.reduce((sum, plan) => sum + plan.fastRungs.length, 0);
  const executionCount = plans.filter((plan) => plan.executionRung).length;
  const failures: string[] = [];
  const fastFeedback: string[] = [];
  const executionFeedback: string[] = [];
  const vias = new Set<NonNullable<ExecutionResult['via']>>();
  let allFastPassed = true;
  let executionFailed = false;
  let executionUnavailable = false;

  for (const plan of plans) {
    const label = relative(projectRoot, plan.root) || '.';
    let ladder: Awaited<ReturnType<LadderRunFn>> | null = null;
    let runnerFailure = '';
    if (plan.rungs.length > 0) {
      try {
        ladder = await runner(plan.rungs, plan.root);
      } catch (error) {
        runnerFailure = error instanceof Error ? error.message : String(error);
      }
    }
    let executionResult: ExecutionResult | null = null;
    let evidenceFailure = '';
    if (plan.executionRung && !runnerFailure) {
      try {
        executionResult = readResult(plan.resultPath);
      } catch (error) {
        evidenceFailure = error instanceof Error ? error.message : String(error);
      }
    }
    if (plan.resultPath) rmSync(plan.resultPath, { force: true });

    const fastResults = ladder?.results.filter((result) => result.id !== 'execution') ?? [];
    const fastPassed = plan.fastRungs.length === 0 ||
      (!runnerFailure && fastResults.length === plan.fastRungs.length &&
        fastResults.every((result) => result.passed && !result.skipped));
    if (!fastPassed) {
      allFastPassed = false;
      const feedback = `[${label}] ${runnerFailure || ladder?.feedback || 'required fast gate did not pass'}`;
      failures.push(`fast: ${feedback}`);
      fastFeedback.push(feedback);
    }

    if (!plan.executionRung) continue;
    const rungResult = ladder?.results.find((result) => result.id === 'execution');
    if (executionResult?.via) vias.add(executionResult.via);
    const unavailable = !runnerFailure && !evidenceFailure && rungResult?.passed === true &&
      (Boolean(executionResult?.failureReason) ||
        (executionResult?.via !== 'vm-dom' && executionResult?.via !== 'browser' &&
          executionResult?.via !== 'child-process'));
    const failed = Boolean(runnerFailure || evidenceFailure || executionResult?.passed === false ||
      (!unavailable && rungResult?.passed !== true));
    const feedback = runnerFailure || evidenceFailure || executionResult?.failureReason ||
      rungResult?.outputTail || (unavailable ? 'execution result unavailable or inconclusive' : '');
    if (feedback) executionFeedback.push(`[${label}] ${feedback}`);
    if (failed) {
      executionFailed = true;
      failures.push(`execution: [${label}] ${feedback || 'execution gate did not pass'}`);
    } else if (unavailable) {
      executionUnavailable = true;
    }
  }

  const onlyVia = vias.size === 1 ? [...vias][0] : undefined;
  return {
    fast: {
      status: fastCount === 0 ? 'not-applicable' : allFastPassed ? 'passed' : 'failed',
      feedback: fastFeedback.join('\n').slice(0, 800),
      rungs: fastCount,
    },
    execution: {
      status: executionCount === 0 ? 'not-applicable'
        : executionFailed ? 'failed' : executionUnavailable ? 'unavailable' : 'passed',
      feedback: executionFeedback.join('\n').slice(0, 800),
      rungs: executionCount,
      ...(onlyVia ? { via: onlyVia } : {}),
      ...(executionUnavailable && !executionFailed ? { skipped: true } : {}),
    },
    fastOutcome: fastCount > 0
      ? { passed: allFastPassed, rungs: fastCount, feedback: fastFeedback.join('\n').slice(0, 800) }
      : null,
    failures,
  };
}
