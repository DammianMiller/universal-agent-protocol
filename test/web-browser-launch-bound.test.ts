import { describe, expect, it, vi } from 'vitest';

// cloakbrowser is imported dynamically inside WebBrowser.launch; the mock
// intercepts that dynamic import too.
const launchImpl = vi.fn<() => Promise<unknown>>();
const persistentImpl = vi.fn<(
  userDataDir: string,
  options: { headless?: boolean; viewport?: { width: number; height: number } },
) => Promise<unknown>>();
vi.mock('cloakbrowser', () => ({
  launch: (...args: unknown[]) => launchImpl(...(args as [])),
  launchPersistentContext: (
    userDataDir: string,
    options: { headless?: boolean; viewport?: { width: number; height: number } },
  ) => persistentImpl(userDataDir, options),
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
    const newContext = vi.fn(async () => ({ newPage: vi.fn(async () => ({})), close: vi.fn(async () => undefined) }));
    launchImpl.mockImplementation(async () => ({
      close: vi.fn(async () => undefined),
      newContext,
    }));
    const browser = new WebBrowser();
    await expect(browser.launch({ headless: true })).resolves.toBeInstanceOf(WebBrowser);
    expect(newContext).toHaveBeenCalledWith();
    await browser.close();
  });

  it('applies a scene viewport to regular context creation, not browser launch options', async () => {
    const viewport = { width: 960, height: 960 };
    const newContext = vi.fn(async (_options?: { viewport: typeof viewport }) => ({
      newPage: vi.fn(async () => ({})), close: vi.fn(async () => undefined),
    }));
    launchImpl.mockImplementation(async () => ({ close: vi.fn(async () => undefined), newContext }));
    const browser = new WebBrowser();
    await browser.launch({ headless: true, viewport });
    expect(newContext).toHaveBeenCalledWith({ viewport });
    expect(launchImpl).toHaveBeenCalledWith({ headless: true });
    await browser.close();
  });

  it('passes a scene viewport through persistent context options', async () => {
    const viewport = { width: 1440, height: 900 };
    persistentImpl.mockResolvedValue({
      newPage: vi.fn(async () => ({})), close: vi.fn(async () => undefined),
    });
    const browser = new WebBrowser();
    await browser.launch({
      persistent: true,
      userDataDir: '/tmp/uap-viewport-test',
      headless: true,
      viewport,
    });
    expect(persistentImpl).toHaveBeenCalledWith('/tmp/uap-viewport-test', { headless: true, viewport });
    await browser.close();
  });
});
