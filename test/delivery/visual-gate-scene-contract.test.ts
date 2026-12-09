import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runVisualGate, type VisualBrowserDriver } from '../../src/delivery/visual-gate.js';
import type { SceneContract, SceneJsonValue } from '../../src/delivery/scene-contract.js';

const contract: SceneContract = {
  reportGlobal: '__scene',
  viewGlobal: '__sceneView',
  views: [
    { id: 'reef', description: 'All domes in frame' },
    { id: 'interior', description: 'Diver and lamps in frame' },
  ],
  assertions: [
    { id: 'dome-count', path: 'scene.domes', operator: 'eq', expected: 3 },
    { id: 'current-animation', path: 'animation.current', operator: 'eq', expected: 'flowing' },
  ],
};
const goodReport = { scene: { domes: 3 }, animation: { current: 'flowing' } };

function pixels(): string {
  return JSON.stringify({
    canvas: true,
    readable: true,
    cells: Array.from({ length: 16 }, (_, i) => `c${i % 8}`),
    distinctColors: 10,
    dominantRatio: 0.4,
  });
}

function fakeBrowser(report: () => string, scripts: string[]): () => VisualBrowserDriver {
  return () => ({
    launch: async () => undefined,
    goto: async () => '200',
    waitForLoadState: async () => undefined,
    evaluate: async <T>(script: string): Promise<T> => {
      scripts.push(script);
      if (script.includes('__sceneView')) return true as T;
      if (script.includes('__scene')) return report() as T;
      return pixels() as T;
    },
    screenshot: async (path: string) => writeFileSync(path, 'png'),
    getErrors: () => [],
    close: async () => undefined,
  });
}

describe('visual gate scene contracts', () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'uap-visual-scene-'));
    writeFileSync(join(root, 'index.html'), '<canvas></canvas>');
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('samples live reports and both canonical views beside temporal frames', async () => {
    const scripts: string[] = [];
    const verdict = await runVisualGate(root, {
      browserFactory: fakeBrowser(() => JSON.stringify({ report: goodReport }), scripts),
      sceneContract: contract,
      samples: 2,
      intervalMs: 1,
    });
    expect(verdict.passed).toBe(true);
    expect(verdict.pages[0]?.sceneProbe?.passed).toBe(true);
    expect(scripts.filter((script) => script.includes('window["__scene"]'))).toHaveLength(2);
    expect(scripts.some((script) => script.includes('selector("reef")'))).toBe(true);
    expect(scripts.some((script) => script.includes('selector("interior")'))).toBe(true);
  });

  it('blocks an exact-count regression with the stable requirement ID', async () => {
    const report: SceneJsonValue = { scene: { domes: 2 }, animation: { current: 'flowing' } };
    const verdict = await runVisualGate(root, {
      browserFactory: fakeBrowser(() => JSON.stringify({ report }), []),
      sceneContract: contract,
      samples: 2,
      intervalMs: 1,
    });
    expect(verdict.passed).toBe(false);
    expect(verdict.feedback).toContain('dome-count');
    expect(verdict.feedback).toContain('expected eq 3');
  });

  it('fails a declared contract cleanly when its report is missing', async () => {
    const verdict = await runVisualGate(root, {
      browserFactory: fakeBrowser(() => JSON.stringify({ error: 'window.__scene is missing' }), []),
      sceneContract: contract,
      samples: 2,
      intervalMs: 1,
    });
    expect(verdict.passed).toBe(false);
    expect(verdict.feedback).toContain('window.__scene is missing');
    expect(verdict.pages[0]?.sceneProbe?.results.every((result) => !result.passed)).toBe(true);
  });
});
