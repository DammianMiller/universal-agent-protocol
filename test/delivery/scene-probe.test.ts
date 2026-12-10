import { describe, expect, it } from 'vitest';
import type { SceneContract } from '../../src/delivery/scene-contract.js';
import { mergeSceneProbeReports, sampleSceneContract, sceneProbeProblems } from '../../src/delivery/scene-probe.js';
import { evaluateSceneContract } from '../../src/delivery/scene-assertions.js';

const scene: SceneContract = {
  reportGlobal: '__scene', viewGlobal: '__sceneView',
  views: [{ id: 'alpha', description: 'front' }, { id: 'beta', description: 'side' }],
  assertions: [
    { id: 'alpha-ready', path: 'ready', operator: 'eq', expected: 'alpha', view: 'alpha' },
    { id: 'beta-ready', path: 'ready', operator: 'eq', expected: 'beta', view: 'beta' },
  ],
};

function browser(report: string, scripts: string[] = []) {
  return {
    evaluate: async <T>(script: string): Promise<T> => {
      scripts.push(script);
      if (script.includes('__sceneView')) return true as T;
      return report as T;
    },
  };
}

describe('scene browser probes', () => {
  it('selects canonical views and preserves earlier view-scoped assertions', async () => {
    const scripts: string[] = [];
    const alpha = await sampleSceneContract(browser(JSON.stringify({ report: { ready: 'alpha' } }), scripts), scene, scene.views[0]);
    const beta = await sampleSceneContract(browser(JSON.stringify({ report: { ready: 'beta' } }), scripts), scene, scene.views[1]);
    const merged = mergeSceneProbeReports(scene, [alpha, beta]);
    expect(merged.passed).toBe(true);
    expect(scripts.filter((script) => script.includes('__sceneView'))).toHaveLength(2);
    expect(sceneProbeProblems(merged)).toEqual([]);
  });

  it('retains ordered requested and actual capture metadata during aggregation', async () => {
    const alpha = await sampleSceneContract(
      browser(JSON.stringify({ report: { ready: 'alpha' } })),
      scene,
      scene.views[0],
      5000,
      { id: 'hero', view: 'alpha', requestedAtMs: 0, actualAtMs: 7, reference: 'ref-1' },
    );
    const beta = await sampleSceneContract(
      browser(JSON.stringify({ report: { ready: 'beta' } })),
      scene,
      scene.views[1],
      5000,
      { id: 'late', view: 'beta', requestedAtMs: 1250, actualAtMs: 1261 },
    );
    const merged = mergeSceneProbeReports(scene, [alpha, beta]);
    expect(merged.captures).toEqual([
      { id: 'hero', view: 'alpha', requestedAtMs: 0, actualAtMs: 7, reference: 'ref-1' },
      { id: 'late', view: 'beta', requestedAtMs: 1250, actualAtMs: 1261 },
    ]);
  });

  it('retains an intermediate assertion failure across pass-fail-pass samples', () => {
    const invariant: SceneContract = {
      reportGlobal: '__scene', views: scene.views,
      assertions: [{ id: 'no-sharks', path: 'wildlife.sharks', operator: 'eq', expected: 0 }],
    };
    const sample = (sharks: number) => evaluateSceneContract(invariant, { wildlife: { sharks } });
    const merged = mergeSceneProbeReports(invariant, [sample(0), sample(1), sample(0)]);
    expect(merged.passed).toBe(false);
    expect(merged.results.find((result) => result.id === 'no-sharks')?.message).toContain('got 1');
  });

  it('fails a declared view when no selector is available', async () => {
    const withoutSelector: SceneContract = {
      reportGlobal: scene.reportGlobal, views: scene.views, assertions: scene.assertions,
    };
    const sampled = await sampleSceneContract(
      browser(JSON.stringify({ report: { ready: 'alpha' } })), withoutSelector, scene.views[0],
    );
    const merged = mergeSceneProbeReports(withoutSelector, [sampled]);
    expect(merged.passed).toBe(false);
    expect(merged.error).toContain('viewGlobal is not declared');
  });

  it('bounds a never-resolving async view selector', async () => {
    const hanging = {
      evaluate: async <T>(script: string): Promise<T> => {
        if (script.includes('__sceneView')) return new Promise<T>(() => {});
        return JSON.stringify({ report: { ready: 'alpha' } }) as T;
      },
    };
    const started = Date.now();
    const sampled = await sampleSceneContract(hanging, scene, scene.views[0], 5);
    expect(Date.now() - started).toBeLessThan(250);
    expect(sampled.error).toContain('timed out after 5ms');
    expect(mergeSceneProbeReports(scene, [sampled]).passed).toBe(false);
  });

  it('turns malformed and missing reports into actionable failures', async () => {
    const malformed = await sampleSceneContract(browser('{broken'), scene, scene.views[0]);
    expect(malformed.passed).toBe(false);
    expect(malformed.error).toBeTruthy();
    const missing = await sampleSceneContract(
      browser(JSON.stringify({ error: 'window.__scene is missing' })), scene, scene.views[0],
    );
    const merged = mergeSceneProbeReports(scene, [missing]);
    expect(merged.passed).toBe(false);
    expect(sceneProbeProblems(merged).join('\n')).toContain('window.__scene is missing');
    expect(sceneProbeProblems(merged).join('\n')).toContain('beta-ready');
  });
});
