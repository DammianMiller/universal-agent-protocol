/** Browser sampling and temporal aggregation for renderer-agnostic scene contracts. */

import { evaluateSceneContract } from './scene-assertions.js';
import {
  type SceneAssertionResult,
  type SceneCaptureObservation,
  type SceneContract,
  type SceneJsonValue,
  type SceneProbeReport,
  type SceneViewContract,
} from './scene-contract.js';

export interface SceneProbeBrowser {
  evaluate<T>(script: string): Promise<T>;
}

interface SceneEnvelope {
  report?: SceneJsonValue;
  error?: string;
}

function reportProbe(reportGlobal: string): string {
  const key = JSON.stringify(reportGlobal);
  return `(() => { try { const candidate = window[${key}]; ` +
    `if (candidate === undefined || candidate === null) return JSON.stringify({ error: ${JSON.stringify(`window.${reportGlobal} is missing`)} }); ` +
    `const report = typeof candidate === 'function' ? candidate() : candidate; ` +
    `return JSON.stringify({ report }); } catch (error) { return JSON.stringify({ error: String(error) }); } })()`;
}

function viewProbe(viewGlobal: string, viewId: string): string {
  const key = JSON.stringify(viewGlobal);
  const id = JSON.stringify(viewId);
  return `(async () => { const selector = window[${key}]; ` +
    `if (typeof selector !== 'function') throw new Error(${JSON.stringify(`window.${viewGlobal} is missing`)}); ` +
    `await Promise.resolve(selector(${id})); return true; })()`;
}

async function evaluateWithTimeout<T>(
  browser: SceneProbeBrowser,
  script: string,
  timeoutMs: number,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      browser.evaluate<T>(script),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`scene probe timed out after ${timeoutMs}ms`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Select a canonical view (when declared) and read one live report snapshot. */
export async function sampleSceneContract(
  browser: SceneProbeBrowser,
  contract: SceneContract,
  view?: SceneViewContract,
  timeoutMs = 5000,
  capture?: SceneCaptureObservation,
): Promise<SceneProbeReport> {
  let viewError = '';
  const boundedMs = Math.max(1, Math.floor(timeoutMs));
  if (view && contract.viewGlobal) {
    try {
      await evaluateWithTimeout(browser, viewProbe(contract.viewGlobal, view.id), boundedMs);
    } catch (error) {
      viewError = error instanceof Error ? error.message : String(error);
    }
  } else if (view) {
    viewError = `scene view ${view.id} cannot be selected: viewGlobal is not declared`;
  }
  try {
    const raw = await evaluateWithTimeout<string>(browser, reportProbe(contract.reportGlobal), boundedMs);
    const envelope = JSON.parse(raw) as SceneEnvelope;
    const error = [viewError, envelope.error].filter(Boolean).join('; ');
    const report = evaluateSceneContract(contract, envelope.report, view?.id, error || undefined);
    return capture ? { ...report, capture } : report;
  } catch (error) {
    const reportError = error instanceof Error ? error.message : String(error);
    const report = evaluateSceneContract(
      contract,
      undefined,
      view?.id,
      [viewError, reportError].filter(Boolean).join('; ') || 'scene report probe failed',
    );
    return capture ? { ...report, capture } : report;
  }
}

/** Combine temporal samples without losing assertions scoped to earlier views. */
export function mergeSceneProbeReports(
  contract: SceneContract,
  samples: SceneProbeReport[],
): SceneProbeReport {
  const latest = new Map<string, SceneAssertionResult>();
  const errors: string[] = [];
  for (const sample of samples) {
    for (const result of sample.results) {
      const previous = latest.get(result.id);
      if (!previous || previous.passed) latest.set(result.id, result);
    }
    if (sample.error && !errors.includes(sample.error)) errors.push(sample.error);
  }
  const results = contract.assertions.map((assertion) => {
    const observed = latest.get(assertion.id);
    if (observed) return observed;
    return {
      id: assertion.id,
      path: assertion.path,
      passed: false,
      message: `${assertion.id}: not observed; declare and sample view ${assertion.view ?? '(unscoped)'}`,
    };
  });
  const captures = samples.flatMap((sample) => sample.capture ? [sample.capture] : []);
  return {
    passed: errors.length === 0 && results.every((result) => result.passed),
    reportGlobal: contract.reportGlobal,
    results,
    ...(errors.length > 0 ? { error: errors.join('; ') } : {}),
    ...(captures.length > 0 ? { captures } : {}),
  };
}

/** Requirement-specific feedback suitable for a repair turn. */
export function sceneProbeProblems(report: SceneProbeReport | undefined): string[] {
  if (!report || report.passed) return [];
  const problems = report.results.filter((result) => !result.passed).map((result) => result.message);
  if (report.error) problems.unshift(`scene report ${report.reportGlobal}: ${report.error}`);
  return problems.slice(0, 8);
}
