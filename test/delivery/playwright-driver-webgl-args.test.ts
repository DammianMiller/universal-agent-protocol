import { describe, it, expect, vi } from 'vitest';

// Captures every chromium.launch opts the driver passes through.
const launchCalls: Array<Record<string, unknown>> = [];
vi.mock('playwright-core', () => ({
  chromium: {
    launch: vi.fn(async (opts: Record<string, unknown>) => {
      launchCalls.push(opts);
      return {
        newPage: async () => ({
          on: () => {},
          goto: async () => '200',
          close: async () => {},
        }),
        close: async () => {},
      };
    }),
  },
}));

const { loadPlaywrightDriver } = await import('../../src/delivery/playwright-driver.js');

describe('playwright-driver WebGL launch args', () => {
  it('launches headless chromium with the GPU/ANGLE WebGL flags by default', async () => {
    const driver = await loadPlaywrightDriver();
    expect(driver).not.toBeNull();
    await driver!.launch({ headless: true });
    const passed = launchCalls.at(-1)!;
    expect(passed.headless).toBe(true);
    // Headless chromium rejects WebGL contexts on GPU hosts without these —
    // the 2026-12-29 voxel-pagoda stall (five gate failures on an artifact
    // that rendered fine once the flags were present).
    expect(passed.args).toEqual([
      '--use-gl=angle',
      '--ignore-gpu-blocklist',
      '--enable-gpu',
      '--enable-unsafe-swiftshader',
    ]);
  });

  it('lets the caller override the args (opts.args wins)', async () => {
    const driver = await loadPlaywrightDriver();
    await driver!.launch({ headless: true, args: ['--custom-flag'] });
    expect(launchCalls.at(-1)!.args).toEqual(['--custom-flag']);
  });

  it('defaults to headless when the caller omits the flag', async () => {
    const driver = await loadPlaywrightDriver();
    await driver!.launch({});
    expect(launchCalls.at(-1)!.headless).toBe(true);
  });
});
