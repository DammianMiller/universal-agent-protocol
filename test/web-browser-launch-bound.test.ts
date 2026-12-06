import { describe, expect, it, vi } from 'vitest';

// cloakbrowser is imported dynamically inside WebBrowser.launch; the mock
// intercepts that dynamic import too.
const launchImpl = vi.fn<() => Promise<unknown>>();
vi.mock('cloakbrowser', () => ({
  launch: (...args: unknown[]) => launchImpl(...(args as [])),
  launchPersistentContext: vi.fn(async () => ({})),
}));

import { WebBrowser } from '../src/browser/web-browser.js';

describe('WebBrowser launch bound (launchTimeoutMs)', () => {
  it('rejects at the bound when cloakbrowser launch hangs, instead of hanging forever', async () => {
    launchImpl.mockImplementation(() => new Promise(() => undefined));
    const browser = new WebBrowser();
    const started = Date.now();
    await expect(browser.launch({ headless: true, launchTimeoutMs: 150 })).rejects.toThrow(
      /browser launch timed out after 150ms/,
    );
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it('reaps a late-arriving browser: the stalled launch resolving after the bound is closed, not leaked', async () => {
    const close = vi.fn(async () => undefined);
    const fakeBrowser = {
      close,
      newContext: vi.fn(async () => ({ newPage: vi.fn(async () => ({})) })),
    };
    launchImpl.mockImplementation(
      () =>
        new Promise((resolve) => {
          // The stall-then-arrive shape: cloakbrowser resumes a hung first-run
          // download and returns AFTER the caller has already given up.
          setTimeout(() => resolve(fakeBrowser), 400);
        }),
    );
    const browser = new WebBrowser();
    await expect(browser.launch({ headless: true, launchTimeoutMs: 100 })).rejects.toThrow(
      /browser launch timed out after 100ms/,
    );
    // The reap is asynchronous (it closes whatever the abandoned acquisition
    // eventually builds). Wait for it instead of leaking the assertion.
    const deadline = Date.now() + 5_000;
    while (close.mock.calls.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(close).toHaveBeenCalled();
  });

  it('stays unbounded (exact prior behavior) when no launchTimeoutMs is passed', async () => {
    launchImpl.mockImplementation(async () => ({
      close: vi.fn(async () => undefined),
      newContext: vi.fn(async () => ({ newPage: vi.fn(async () => ({})) })),
    }));
    const browser = new WebBrowser();
    await expect(browser.launch({ headless: true })).resolves.toBeInstanceOf(WebBrowser);
    await browser.close();
  });
});
