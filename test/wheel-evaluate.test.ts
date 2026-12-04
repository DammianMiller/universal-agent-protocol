import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { wrapEvaluateScript } from '../src/browser/web-browser.js';
import { WebInteractionDriver } from '../src/delivery/interaction/web-driver.js';
import { manifestNeedsRemine } from '../src/cli/interaction.js';
import { saveManifest, hashSpec } from '../src/delivery/interaction/manifest.js';

/**
 * Regression (voxel-pagoda, 2026-12-04): the wheel step passed a
 * SELF-INVOKED IIFE to a wrapper whose string contract is "an expression
 * evaluating TO a function, which the wrapper then invokes" — the wrapper
 * called the IIFE's undefined return and threw, failing the mined
 * wheel-zoom-clamped probe harness-side on a working artifact.
 */
describe('wrapEvaluateScript', () => {
  it('invokes a bare function expression exactly once', () => {
    const f = wrapEvaluateScript('(function(){ return 42; })');
    expect(f()).toBe(42);
  });

  it('evaluates a self-invoked IIFE as-is instead of calling its undefined return', () => {
    let hits = 0;
    (globalThis as Record<string, unknown>).__wheelHits = { inc: () => { hits++; } };
    const script = '(() => { globalThis.__wheelHits.inc(); })()';
    const f = wrapEvaluateScript(script);
    expect(() => f()).not.toThrow();
    expect(hits).toBe(1);
    delete (globalThis as Record<string, unknown>).__wheelHits;
  });
});

describe('manifestNeedsRemine — stale manifests must not gate on inherited requirements', () => {
  it('re-mines when absent or mined from different requirements; keeps a fresh one', () => {
    const dir = mkdtempSync(join(tmpdir(), 're-mine-'));
    mkdirSync(join(dir, '.uap'), { recursive: true });
    try {
      expect(manifestNeedsRemine(dir, 'the mission')).toBe(true); // absent

      const stale = {
        version: 1,
        kind: 'web',
        specHash: 'old-hash-from-the-blueprint',
        requirements: [{ id: 'R1', text: 'invented target', source: 'requirements' }],
        probes: [],
      };
      saveManifest(dir, stale as never);
      expect(manifestNeedsRemine(dir, 'the mission')).toBe(true); // stale
      expect(manifestNeedsRemine(dir, undefined)).toBe(false); // no spec → never re-mine

      const fresh = { ...stale, specHash: hashSpec('the mission') };
      saveManifest(dir, fresh as never);
      // Fresh against ITS OWN spec (hash of the same text) → no re-mine.
      expect(manifestNeedsRemine(dir, 'the mission')).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('WebInteractionDriver wheel step', () => {
  it('dispatches a WheelEvent through the real wrapper without a harness-side throw', async () => {
    const dispatched: Array<{ type: string; deltaY: number }> = [];
    (globalThis as unknown as { document: object }).document = {
      elementFromPoint: () => null,
      body: {},
    };
    (globalThis as unknown as { WheelEvent: unknown }).WheelEvent = class {
      type: string;
      deltaY: number;
      constructor(type: string, init: { deltaY?: number }) {
        this.type = type;
        this.deltaY = init.deltaY ?? 0;
      }
      dispatchTarget: unknown;
    };
    const ElementProto = (globalThis as unknown as { Element?: unknown }).Element;
    // Minimal dispatchEvent shim on the object the script dispatches into.
    (globalThis as unknown as { document: { body: { dispatchEvent?: (e: unknown) => void } } }).document = {
      elementFromPoint: () => null,
      body: {
        dispatchEvent: (e: { type: string; deltaY: number }) => {
          dispatched.push({ type: e.type, deltaY: e.deltaY });
        },
      },
    };
    void ElementProto;

    const driver = new WebInteractionDriver({ projectRoot: tmpdir() });
    const evaluated: string[] = [];
    (driver as unknown as { browser: object }).browser = {
      evaluate: vi.fn(async (script: string) => {
        evaluated.push(script);
        wrapEvaluateScript(script)();
        return undefined;
      }),
    };
    await driver.runStep({ do: 'wheel', deltaY: -480 } as never);
    expect(evaluated).toHaveLength(1);
    expect(dispatched).toEqual([{ type: 'wheel', deltaY: -480 }]);
    delete (globalThis as unknown as { document?: unknown }).document;
    delete (globalThis as unknown as { WheelEvent?: unknown }).WheelEvent;
  });
});
