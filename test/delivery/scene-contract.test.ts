import { describe, expect, it } from 'vitest';
import {
  formatSceneContract,
  parseSceneContract,
  resolveSceneViewport,
  type SceneContract,
  type SceneJsonValue,
} from '../../src/delivery/scene-contract.js';
import { evaluateSceneContract, readScenePath } from '../../src/delivery/scene-assertions.js';

function contract(): SceneContract {
  const parsed = parseSceneContract(JSON.parse(JSON.stringify({
    reportGlobal: '__uapSceneReport',
    viewGlobal: '__uapSceneView',
    views: [
      { id: 'overview', description: 'Three glass observatory domes remain inside the safe frame.' },
      { id: 'interior', description: 'A diver and kelp lamps are visible through the glass.' },
    ],
    assertions: [
      { id: 'dome-count', path: 'structures.domes', operator: 'eq', expected: 3 },
      { id: 'kelp-lamps', path: 'lights.kelpLamps', operator: 'gte', expected: 12 },
      { id: 'no-sharks', path: 'wildlife.sharks', operator: 'eq', expected: 0 },
      { id: 'diver-present', path: 'occupants', operator: 'includes', expected: 'diver', view: 'interior' },
    ],
  })) as SceneJsonValue);
  if (!parsed) throw new Error('fixture contract did not parse');
  return parsed;
}

describe('scene contract schema and assertions', () => {
  it('parses and renders a non-pagoda underwater scene with stable requirements', () => {
    const scene = contract();
    expect(scene.views).toHaveLength(2);
    expect(scene.assertions.map((a) => a.id)).toContain('dome-count');
    const rendered = formatSceneContract(scene);
    expect(rendered).toContain('window.__uapSceneReport()');
    expect(rendered).toContain('Three glass observatory domes');
    expect(rendered).toContain('diver-present [view interior]');
    expect(formatSceneContract(undefined)).toBe('');
  });

  it('supports every comparison operator and dotted array paths', () => {
    const scene: SceneContract = { reportGlobal: '__scene', views: [], assertions: [
      { id: 'eq', path: 'counts.domes', operator: 'eq', expected: 3 },
      { id: 'neq', path: 'status', operator: 'neq', expected: 'offline' },
      { id: 'gt', path: 'pressure', operator: 'gt', expected: 10 },
      { id: 'gte', path: 'lamps', operator: 'gte', expected: 12 },
      { id: 'lt', path: 'sharks', operator: 'lt', expected: 1 },
      { id: 'lte', path: 'leaks', operator: 'lte', expected: 0 },
      { id: 'includes', path: 'crew[0].role', operator: 'includes', expected: 'div' },
      { id: 'exists', path: 'animation.current', operator: 'exists', expected: true },
    ] };
    const report = { counts: { domes: 3 }, status: 'online', pressure: 11, lamps: 12,
      sharks: 0, leaks: 0, crew: [{ role: 'diver' }], animation: { current: 'flowing' } };
    expect(readScenePath(report, 'crew[0].role')).toBe('diver');
    const result = evaluateSceneContract(scene, report);
    expect(result.passed).toBe(true);
    expect(result.results).toHaveLength(8);
  });

  it('fails missing values and reports with requirement-specific feedback', () => {
    const scene = contract();
    const missing = evaluateSceneContract(scene, undefined, 'overview', 'report unavailable');
    expect(missing.passed).toBe(false);
    expect(missing.error).toBe('report unavailable');
    expect(missing.results.find((r) => r.id === 'dome-count')?.message).toContain('got missing');
    const wrong = evaluateSceneContract(scene, {
      structures: { domes: 2 }, lights: { kelpLamps: 4 }, wildlife: { sharks: 1 }, occupants: [],
    });
    expect(wrong.results.filter((r) => !r.passed).map((r) => r.id)).toEqual([
      'dome-count', 'kelp-lamps', 'no-sharks',
    ]);
  });

  it('does not let missing or inherited paths satisfy neq', () => {
    const scene: SceneContract = {
      reportGlobal: '__scene', views: [],
      assertions: [
        { id: 'online', path: 'status', operator: 'neq', expected: 'offline' },
        { id: 'own-constructor', path: 'constructor', operator: 'neq', expected: 'offline' },
      ],
    };
    expect(evaluateSceneContract(scene, {}).results.map((result) => result.passed)).toEqual([false, false]);
    expect(evaluateSceneContract(scene, { constructor: 'online' }).results[1]?.passed).toBe(true);
  });

  it('accepts explicit 960x960 captures while defaulting only scenes to 1440x900', () => {
    const scene = parseSceneContract({
      ...contract(),
      viewport: { width: 960, height: 960 },
      captures: [
        { id: 'hero', view: 'overview', atMs: 0, reference: 'ref-1' },
        { id: 'detail', view: 'interior', atMs: 1250 },
      ],
    } as SceneJsonValue);
    expect(scene?.viewport).toEqual({ width: 960, height: 960 });
    expect(scene?.captures).toEqual([
      { id: 'hero', view: 'overview', atMs: 0, reference: 'ref-1' },
      { id: 'detail', view: 'interior', atMs: 1250 },
    ]);
    expect(resolveSceneViewport(contract())).toEqual({ width: 1440, height: 900 });
    expect(formatSceneContract(scene)).toContain('Capture viewport: 960x960');
    expect(formatSceneContract(scene)).toContain('Capture hero at 0ms in view overview paired to reference ref-1');
  });

  it('keeps legacy scene objects unchanged without additive keys', () => {
    const legacy = contract();
    expect(legacy).not.toHaveProperty('viewport');
    expect(legacy).not.toHaveProperty('captures');
    expect(formatSceneContract(legacy)).not.toContain('Scheduled captures:');
  });

  it('rejects invalid viewports, times, duplicate capture IDs, and undeclared views', () => {
    const parseWith = (extra: Record<string, SceneJsonValue>) => parseSceneContract({
      ...contract(),
      ...extra,
    } as SceneJsonValue);
    for (const viewport of [
      { width: 0, height: 960 },
      { width: 960.5, height: 960 },
      { width: 960, height: -1 },
      { width: '960', height: 960 },
    ]) expect(parseWith({ viewport })).toBeUndefined();
    for (const atMs of [-1, Number.POSITIVE_INFINITY, Number.NaN]) {
      expect(parseWith({ captures: [{ id: 'bad-time', atMs }] })).toBeUndefined();
    }
    expect(parseWith({ captures: [{ id: 'same', atMs: 0 }, { id: 'same', atMs: 1 }] })).toBeUndefined();
    expect(parseWith({ captures: [{ id: 'bad-view', view: 'missing', atMs: 0 }] })).toBeUndefined();
  });

  it('rejects over-budget views, assertions, and captures instead of truncating them', () => {
    const assertions = (count: number) => Array.from({ length: count }, (_, index) => ({
      id: `requirement-${index}`, path: `scene.values[${index}]`, operator: 'eq' as const, expected: index,
    }));
    expect(parseSceneContract({
      reportGlobal: '__scene',
      views: Array.from({ length: 257 }, (_, index) => ({ id: `view-${index}`, description: 'Hostile view' })),
      assertions: assertions(1),
    })).toBeUndefined();
    expect(parseSceneContract({ reportGlobal: '__scene', views: [], assertions: assertions(4097) })).toBeUndefined();
    expect(parseSceneContract({
      reportGlobal: '__scene', views: [], assertions: assertions(1),
      captures: Array.from({ length: 4097 }, (_, index) => ({ id: `capture-${index}`, atMs: index })),
    })).toBeUndefined();
  });

  it('fails soft on malformed contracts and duplicate requirement IDs', () => {
    expect(parseSceneContract({ reportGlobal: 'bad-name', views: [], assertions: [] })).toBeUndefined();
    expect(parseSceneContract({ reportGlobal: '__scene', views: [], assertions: [
      { id: 'same', path: 'a', operator: 'eq', expected: 1 },
      { id: 'same', path: 'b', operator: 'eq', expected: 2 },
    ] })).toBeUndefined();
    expect(parseSceneContract({ reportGlobal: '__scene', views: [], assertions: [
      { id: 'bad-op', path: 'a', operator: 'almost', expected: 1 },
    ] })).toBeUndefined();
  });
});
