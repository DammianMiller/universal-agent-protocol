/** Renderer-agnostic scene contract schema, parsing, and prompt rendering. */
export type SceneJsonValue = string | number | boolean | null | SceneJsonValue[] | { [key: string]: SceneJsonValue };
export type SceneAssertionOperator = 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte' | 'includes' | 'exists';
export interface SceneViewContract { id: string; description: string }
export interface SceneViewport { width: number; height: number }
export interface SceneCaptureContract {
  id: string;
  view?: string;
  atMs: number;
  reference?: string;
}
export interface SceneAssertionContract {
  id: string;
  path: string;
  operator: SceneAssertionOperator;
  expected: SceneJsonValue;
  view?: string;
  description?: string;
}
export interface SceneContract {
  reportGlobal: string;
  viewGlobal?: string;
  views: SceneViewContract[];
  assertions: SceneAssertionContract[];
  viewport?: SceneViewport;
  captures?: SceneCaptureContract[];
}
export interface SceneAssertionResult {
  id: string;
  path: string;
  passed: boolean;
  actual?: SceneJsonValue;
  message: string;
}
export interface SceneCaptureObservation {
  id: string;
  view?: string;
  requestedAtMs: number;
  actualAtMs: number;
  reference?: string;
}
export interface SceneProbeReport {
  passed: boolean;
  reportGlobal: string;
  results: SceneAssertionResult[];
  error?: string;
  capture?: SceneCaptureObservation;
  captures?: SceneCaptureObservation[];
}
type SceneRecord = { [key: string]: SceneJsonValue };
const OPERATORS: readonly SceneAssertionOperator[] = ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'includes', 'exists'];
const MAX_SCENE_VIEWS = 256;
const MAX_SCENE_ASSERTIONS = 4096;
const MAX_SCENE_CAPTURES = 4096;
export const DEFAULT_SCENE_VIEWPORT: Readonly<SceneViewport> = { width: 1440, height: 900 };
function isRecord(value: SceneJsonValue | undefined): value is SceneRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function text(value: SceneJsonValue | undefined): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}
function positiveInteger(value: SceneJsonValue | undefined): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}
function parseViewport(value: SceneJsonValue | undefined): SceneViewport | null | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value) || !positiveInteger(value.width) || !positiveInteger(value.height)) return null;
  return { width: value.width, height: value.height };
}
function parseCaptures(
  value: SceneJsonValue | undefined,
  declaredViews: ReadonlySet<string>,
): SceneCaptureContract[] | null | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > MAX_SCENE_CAPTURES) return null;
  const captures: SceneCaptureContract[] = [];
  for (const item of value) {
    if (!isRecord(item)) return null;
    const id = text(item.id);
    const view = text(item.view);
    const reference = text(item.reference);
    if (!id || typeof item.atMs !== 'number' || !Number.isFinite(item.atMs) || item.atMs < 0) return null;
    if ((item.view !== undefined && !view) || (view && !declaredViews.has(view))) return null;
    if (item.reference !== undefined && !reference) return null;
    captures.push({ id, atMs: item.atMs,
      ...(view ? { view } : {}), ...(reference ? { reference } : {}) });
  }
  if (new Set(captures.map((capture) => capture.id)).size !== captures.length) return null;
  return captures;
}

/** Parse without rejecting legacy or nonvisual blueprint payloads. */
export function parseSceneContract(value: SceneJsonValue | undefined): SceneContract | undefined {
  if (!isRecord(value)) return undefined;
  const reportGlobal = text(value.reportGlobal);
  if (!reportGlobal || !/^[A-Za-z_$][\w$]*$/.test(reportGlobal)) return undefined;
  if (!Array.isArray(value.views) || !Array.isArray(value.assertions)) return undefined;
  if (value.views.length > MAX_SCENE_VIEWS || value.assertions.length > MAX_SCENE_ASSERTIONS) return undefined;
  const views: SceneViewContract[] = [];
  for (const item of value.views) {
    if (!isRecord(item)) return undefined;
    const id = text(item.id);
    const description = text(item.description);
    if (!id || !description) return undefined;
    views.push({ id, description });
  }
  const assertions: SceneAssertionContract[] = [];
  for (const item of value.assertions) {
    if (!isRecord(item)) return undefined;
    const id = text(item.id);
    const path = text(item.path);
    const operator = text(item.operator) as SceneAssertionOperator | null;
    const description = text(item.description);
    const view = text(item.view);
    if (!id || !path || !operator || !OPERATORS.includes(operator) || !('expected' in item)) return undefined;
    assertions.push({ id, path, operator, expected: item.expected ?? null,
      ...(description ? { description } : {}), ...(view ? { view } : {}) });
  }
  if (views.length === 0 && assertions.length === 0) return undefined;
  if (new Set(assertions.map((assertion) => assertion.id)).size !== assertions.length) return undefined;
  const viewport = parseViewport(value.viewport);
  const captures = parseCaptures(value.captures, new Set(views.map((view) => view.id)));
  if (viewport === null || captures === null) return undefined;
  const viewGlobal = text(value.viewGlobal);
  return { reportGlobal,
    ...(viewGlobal && /^[A-Za-z_$][\w$]*$/.test(viewGlobal) ? { viewGlobal } : {}),
    views, assertions,
    ...(viewport ? { viewport } : {}),
    ...(captures ? { captures } : {}) };
}

/** Default applies only to scene contracts; non-scene launches stay unchanged. */
export function resolveSceneViewport(contract: SceneContract): SceneViewport {
  return contract.viewport ?? { ...DEFAULT_SCENE_VIEWPORT };
}

/** Render a model-readable contract; undefined keeps legacy blueprints quiet. */
export function formatSceneContract(contract: SceneContract | undefined): string {
  if (!contract) return '';
  const viewport = resolveSceneViewport(contract);
  const lines = ['SCENE CONTRACT — implement the runtime report and satisfy every assertion:',
    `Report: window.${contract.reportGlobal}() (a JSON object property is also accepted).`,
    `Capture viewport: ${viewport.width}x${viewport.height}.`];
  if (contract.viewGlobal) lines.push(`View selector: window.${contract.viewGlobal}(viewId).`);
  for (const view of contract.views) lines.push(`View ${view.id}: ${view.description}`);
  for (const a of contract.assertions) {
    const scope = a.view ? ` [view ${a.view}]` : '';
    lines.push(`- ${a.id}${scope}: ${a.path} ${a.operator} ${JSON.stringify(a.expected)}` +
      (a.description ? ` — ${a.description}` : ''));
  }
  for (const capture of contract.captures ?? []) {
    lines.push(`Capture ${capture.id} at ${capture.atMs}ms` +
      (capture.view ? ` in view ${capture.view}` : '') +
      (capture.reference ? ` paired to reference ${capture.reference}` : ''));
  }
  return lines.join('\n');
}
