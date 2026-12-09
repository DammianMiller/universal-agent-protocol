/** Dotted-path reads and comparison operators for live scene reports. */
import type {
  SceneAssertionOperator,
  SceneContract,
  SceneJsonValue,
  SceneProbeReport,
} from './scene-contract.js';

type SceneRecord = { [key: string]: SceneJsonValue };
function isRecord(value: SceneJsonValue | undefined): value is SceneRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Read dotted paths; numeric segments and bracketed indices address arrays. */
export function readScenePath(report: SceneJsonValue | undefined, path: string): SceneJsonValue | undefined {
  const segments = path.replace(/\[(\d+)\]/g, '.$1').split('.').filter(Boolean);
  let current: SceneJsonValue | undefined = report;
  for (const segment of segments) {
    if (Array.isArray(current) && /^\d+$/.test(segment)) current = current[Number(segment)];
    else if (isRecord(current)) {
      if (!Object.prototype.hasOwnProperty.call(current, segment)) return undefined;
      current = current[segment];
    }
    else return undefined;
  }
  return current;
}
function equal(actual: SceneJsonValue | undefined, expected: SceneJsonValue): boolean {
  return JSON.stringify(actual) === JSON.stringify(expected);
}
function compare(actual: SceneJsonValue | undefined, op: SceneAssertionOperator, expected: SceneJsonValue): boolean {
  if (op === 'exists') return (actual !== undefined) === expected;
  if (op === 'eq') return equal(actual, expected);
  if (op === 'neq') return actual !== undefined && !equal(actual, expected);
  if (op === 'includes') {
    if (typeof actual === 'string') return actual.includes(String(expected));
    return Array.isArray(actual) && actual.some((item) => equal(item, expected));
  }
  if (typeof actual !== 'number' || typeof expected !== 'number') return false;
  if (op === 'gt') return actual > expected;
  if (op === 'gte') return actual >= expected;
  if (op === 'lt') return actual < expected;
  return actual <= expected;
}
function actualText(actual: SceneJsonValue | undefined): string {
  if (actual === undefined) return 'missing';
  const rendered = JSON.stringify(actual);
  return rendered.length <= 100 ? rendered : `${rendered.slice(0, 97)}...`;
}

/** Evaluate one report snapshot. Missing reports fail declared requirements. */
export function evaluateSceneContract(
  contract: SceneContract,
  report: SceneJsonValue | undefined,
  activeView?: string,
  reportError?: string,
): SceneProbeReport {
  const results = contract.assertions.filter((a) => !a.view || a.view === activeView).map((assertion) => {
    const actual = readScenePath(report, assertion.path);
    const passed = report !== undefined && compare(actual, assertion.operator, assertion.expected);
    const expectation = `${assertion.operator} ${JSON.stringify(assertion.expected)}`;
    return {
      id: assertion.id,
      path: assertion.path,
      passed,
      ...(actual !== undefined ? { actual } : {}),
      message: passed ? `${assertion.id}: ${assertion.path} ${expectation}`
        : `${assertion.id}: ${assertion.description ?? assertion.path}; expected ${expectation}, got ${actualText(actual)}`,
    };
  });
  return {
    passed: results.every((result) => result.passed),
    reportGlobal: contract.reportGlobal,
    results,
    ...(reportError ? { error: reportError } : {}),
  };
}
