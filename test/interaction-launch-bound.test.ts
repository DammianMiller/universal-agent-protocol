import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInteractionGate } from '../src/delivery/interaction-gate.js';
import { WebInteractionDriver } from '../src/delivery/interaction/web-driver.js';
import type { PointerBrowser } from '../src/delivery/interaction/web-driver.js';
import type { InteractionManifest } from '../src/delivery/interaction/types.js';

const webProject = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'uap-interaction-'));
  writeFileSync(join(dir, 'index.html'), '<!doctype html><canvas id="c"></canvas>');
  return dir;
};

const manifest = (): InteractionManifest => ({
  version: 1,
  kind: 'web',
  entry: 'index.html',
  specHash: 'abc',
  generatedAt: '2026-07-26T00:00:00.000Z',
  requirements: [{ id: 'R1', text: 'the thing works' }],
  probes: [
    {
      id: 'P1',
      requirementIds: ['R1'],
      mode: 'core',
      description: 'it works',
      steps: [{ do: 'wait', ms: 1 }],
      asserts: [{ expect: 'truthy', expr: 'ok' }],
    },
  ],
});

/** A browser whose launch NEVER resolves — the exact hang this bound exists for. */
const hungLaunchBrowser = (): PointerBrowser =>
  ({
    launch: () => new Promise(() => undefined),
    close: vi.fn(async () => undefined),
  }) as unknown as PointerBrowser;

describe('interaction gate launch bound', () => {
  it('start() rejects — not hangs — when the browser launch never resolves', async () => {
    const driver = new WebInteractionDriver({
      projectRoot: webProject(),
      launchTimeoutMs: 300,
      browserFactory: async () => hungLaunchBrowser(),
    });
    const started = Date.now();
    await expect(driver.start()).rejects.toThrow(/launch timed out after 300ms/);
    // The bound fired, not the 20s default and certainly not an unbounded wait.
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it('closes the static server when the launch fails, leaving nothing listening', async () => {
    let closes = 0;
    const driver = new WebInteractionDriver({
      projectRoot: webProject(),
      launchTimeoutMs: 300,
      browserFactory: async () => hungLaunchBrowser(),
      serverFactory: async () => ({ url: 'http://127.0.0.1:1/', close: () => closes++ }),
    });
    await expect(driver.start()).rejects.toThrow(/launch timed out/);
    expect(closes).toBe(1);
  });

  it('the gate reports a hung launch as an infrastructure skip, not an artifact defect', async () => {
    const v = await runInteractionGate(webProject(), {
      manifest: manifest(),
      driverFactory: () =>
        new WebInteractionDriver({
          projectRoot: webProject(),
          launchTimeoutMs: 300,
          browserFactory: async () => hungLaunchBrowser(),
        }),
    });
    expect(v.skipped).toBe(true);
    expect(v.passed).toBe(true);
    expect(v.skipReason).toContain('driver unavailable');
    expect(v.skipReason).toContain('launch timed out');
    expect(v.feedback).not.toContain('failed to load');
  });
});
