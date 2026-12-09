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

function pixels(frame = 0): string {
  return JSON.stringify({
    canvas: true,
    readable: true,
    cells: Array.from({ length: 16 }, (_, i) => `c${(i + frame) % 8}`),
    distinctColors: 10,
    dominantRatio: 0.4,
  });
}

interface FakeBrowserOptions {
  launches?: Array<{ viewport?: { width: number; height: number } }>;
  screenshots?: string[];
  failScheduledScreenshot?: boolean;
  probeDelayMs?: number;
  screenshotDelayMs?: number;
  animatePixels?: boolean;
}

function fakeBrowser(
  report: () => string,
  scripts: string[],
  options: FakeBrowserOptions = {},
): () => VisualBrowserDriver {
  let pixelProbe = 0;
  return () => ({
    launch: async (launchOptions) => {
      options.launches?.push(launchOptions?.viewport ? { viewport: launchOptions.viewport } : {});
    },
    goto: async () => '200',
    waitForLoadState: async () => undefined,
    evaluate: async <T>(script: string): Promise<T> => {
      scripts.push(script);
      if (script.includes('__sceneView')) return true as T;
      if (script.includes('__scene')) {
        if (options.probeDelayMs) await new Promise((resolve) => setTimeout(resolve, options.probeDelayMs));
        return report() as T;
      }
      return pixels(options.animatePixels ? pixelProbe++ : 0) as T;
    },
    screenshot: async (path: string) => {
      options.screenshots?.push(path);
      if (options.failScheduledScreenshot && path.includes('-capture-')) throw new Error('capture failed');
      if (options.screenshotDelayMs) await new Promise((resolve) => setTimeout(resolve, options.screenshotDelayMs));
      writeFileSync(path, 'png');
    },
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
    const launches: FakeBrowserOptions['launches'] = [];
    const verdict = await runVisualGate(root, {
      browserFactory: fakeBrowser(() => JSON.stringify({ report: goodReport }), scripts, { launches }),
      sceneContract: contract,
      samples: 2,
      intervalMs: 1,
    });
    expect(verdict.passed).toBe(true);
    expect(verdict.pages[0]?.sceneProbe?.passed).toBe(true);
    expect(scripts.filter((script) => script.includes('window["__scene"]'))).toHaveLength(2);
    expect(scripts.some((script) => script.includes('selector("reef")'))).toBe(true);
    expect(scripts.some((script) => script.includes('selector("interior")'))).toBe(true);
    expect(launches?.[0]?.viewport).toEqual({ width: 1440, height: 900 });
    expect(verdict.pages[0]?.captureEvidence).toBeUndefined();
    expect(verdict.pages[0]?.screenshots.some((path) => path.includes('-t0.png'))).toBe(true);
    expect(verdict.pages[0]?.screenshots.some((path) => path.includes('-t1.png'))).toBe(true);
  });

  it('schedules declared views and references by time with paired screenshot evidence', async () => {
    const scripts: string[] = [];
    const launches: FakeBrowserOptions['launches'] = [];
    const screenshots: string[] = [];
    const scheduled: SceneContract = {
      ...contract,
      viewport: { width: 960, height: 960 },
      captures: [
        { id: 'late', view: 'interior', atMs: 2, reference: 'ref-2' },
        { id: 'hero', view: 'reef', atMs: 0, reference: 'ref-1' },
      ],
    };
    const verdict = await runVisualGate(root, {
      browserFactory: fakeBrowser(() => JSON.stringify({ report: goodReport }), scripts, { launches, screenshots }),
      sceneContract: scheduled,
      samples: 9,
      intervalMs: 1,
    });
    const page = verdict.pages[0];
    expect(verdict.passed).toBe(true);
    expect(launches?.[0]?.viewport).toEqual({ width: 960, height: 960 });
    expect(screenshots.filter((path) => path.includes('-capture-')).map((path) => path.split('/').pop()))
      .toEqual(['index-capture-2-hero.png', 'index-capture-1-late.png']);
    expect(page?.captureEvidence?.map((capture) => capture.id)).toEqual(['hero', 'late']);
    expect(page?.captureEvidence?.map((capture) => capture.requestedAtMs)).toEqual([0, 2]);
    expect(page?.captureEvidence?.every((capture) => capture.actualAtMs >= capture.requestedAtMs)).toBe(true);
    expect(page?.captureEvidence?.map((capture) => capture.reference)).toEqual(['ref-1', 'ref-2']);
    expect(page?.captureEvidence?.every((capture) => capture.screenshot && capture.score === 1)).toBe(true);
    expect(page?.sceneProbe?.captures?.map((capture) => capture.id)).toEqual(['hero', 'late']);
    expect(scripts.filter((script) => script.includes('window["__scene"]'))).toHaveLength(2);
    expect(page?.screenshots.filter((path) => path.includes('-capture-'))).toHaveLength(2);
  });

  it('blocks a required scheduled capture when its screenshot is missing', async () => {
    const scheduled: SceneContract = {
      ...contract,
      captures: [{ id: 'hero', view: 'reef', atMs: 0, reference: 'ref-1' }],
    };
    const verdict = await runVisualGate(root, {
      browserFactory: fakeBrowser(
        () => JSON.stringify({ report: goodReport }),
        [],
        { failScheduledScreenshot: true },
      ),
      sceneContract: scheduled,
      intervalMs: 1,
    });
    expect(verdict.passed).toBe(false);
    expect(verdict.feedback).toContain('capture hero: required screenshot is missing');
    expect(verdict.pages[0]?.captureEvidence?.[0]).toMatchObject({
      id: 'hero', screenshot: null, score: 1, failedIds: [],
    });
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

  it('fails a clipped animated pagoda on roof-top-safe and passes the framed fixture', async () => {
    const pagoda: SceneContract = {
      reportGlobal: '__scene',
      viewGlobal: '__sceneView',
      views: [{ id: 'overview', description: 'Whole ornate pagoda and roof finial inside safe margins' }],
      assertions: [
        { id: 'roof-top-safe', path: 'scene.framing.roofTopSafe', operator: 'eq', expected: true },
        { id: 'rich-detail', path: 'scene.detailTier', operator: 'gte', expected: 3 },
        { id: 'water-animation', path: 'animation.current', operator: 'eq', expected: 'flowing' },
      ],
      captures: [{ id: 'hero', view: 'overview', atMs: 0, reference: 'ref-1' }],
    };
    const run = async (roofTopSafe: boolean) => runVisualGate(root, {
      browserFactory: fakeBrowser(() => JSON.stringify({ report: {
        scene: { framing: { roofTopSafe }, detailTier: 4 },
        animation: { current: 'flowing' },
      } }), []),
      sceneContract: pagoda,
      intervalMs: 1,
    });

    const clipped = await run(false);
    const clippedCapture = clipped.pages[0]?.captureEvidence?.[0];
    expect(clipped.passed).toBe(false);
    expect(clipped.feedback).toContain('roof-top-safe');
    expect(clippedCapture?.failedIds).toEqual(['roof-top-safe']);
    expect(clippedCapture?.score).toBeCloseTo(2 / 3);

    const framed = await run(true);
    expect(framed.passed).toBe(true);
    expect(framed.pages[0]?.captureEvidence?.[0]?.failedIds).toEqual([]);
    expect(framed.pages[0]?.captureEvidence?.[0]?.score).toBe(1);
  });

  it('honors the page timeout and retains every unobserved scheduled capture', async () => {
    const screenshots: string[] = [];
    const scheduled: SceneContract = {
      ...contract,
      captures: [
        { id: 'late', view: 'reef', atMs: 60000, reference: 'ref-1' },
        { id: 'later', view: 'interior', atMs: 61000, reference: 'ref-2' },
      ],
    };
    const started = Date.now();
    const verdict = await runVisualGate(root, {
      browserFactory: fakeBrowser(() => JSON.stringify({ report: goodReport }), [], { screenshots }),
      sceneContract: scheduled,
      timeoutMs: 100,
      intervalMs: 1,
    });

    expect(Date.now() - started).toBeLessThan(1000);
    expect(verdict.passed).toBe(false);
    expect(verdict.pages[0]?.captureEvidence).toHaveLength(2);
    expect(verdict.pages[0]?.captureEvidence?.map((capture) => capture.id)).toEqual(['late', 'later']);
    expect(verdict.pages[0]?.captureEvidence?.every((capture) =>
      capture.screenshot === null && capture.score === 0 &&
      capture.failedIds.length === contract.assertions.length && capture.error?.includes('timeout')
    )).toBe(true);
    expect(verdict.feedback).toContain('capture late: required screenshot is missing');
    expect(verdict.feedback).toContain('capture later: required screenshot is missing');
    expect(screenshots.filter((path) => path.includes('-capture-'))).toHaveLength(0);
  }, 2000);

  it('takes a supplemental playing sample for one capture without hiding static scenes', async () => {
    writeFileSync(join(root, 'index.html'), '<canvas></canvas><script>requestAnimationFrame(() => {});</script>');
    const scheduled: SceneContract = {
      ...contract,
      captures: [{ id: 'hero', view: 'reef', atMs: 0 }],
    };
    const run = (animatePixels: boolean) => runVisualGate(root, {
      browserFactory: fakeBrowser(() => JSON.stringify({ report: goodReport }), [], { animatePixels }),
      sceneContract: scheduled,
      intervalMs: 1,
    });

    const animated = await run(true);
    expect(animated.passed).toBe(true);
    expect(animated.pages[0]?.motionRatio).toBeGreaterThan(0);
    expect(animated.pages[0]?.captureEvidence).toHaveLength(1);
    expect(animated.pages[0]?.screenshots.some((path) => path.includes('-motion.png'))).toBe(true);

    const staticScene = await run(false);
    expect(staticScene.passed).toBe(false);
    expect(staticScene.feedback).toContain('not animating enough');
  });

  it('records screenshot time after delayed probes and screenshot completion', async () => {
    const scheduled: SceneContract = {
      ...contract,
      captures: [{ id: 'hero', view: 'reef', atMs: 0 }],
    };
    const verdict = await runVisualGate(root, {
      browserFactory: fakeBrowser(
        () => JSON.stringify({ report: goodReport }),
        [],
        { probeDelayMs: 40, screenshotDelayMs: 25 },
      ),
      sceneContract: scheduled,
      intervalMs: 1,
    });

    const capture = verdict.pages[0]?.captureEvidence?.[0];
    expect(capture?.screenshot).not.toBeNull();
    expect(capture?.actualAtMs).toBeGreaterThanOrEqual(60);
    expect(verdict.pages[0]?.sceneProbe?.captures?.[0]?.actualAtMs).toBe(capture?.actualAtMs);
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
