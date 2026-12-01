import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebInteractionDriver } from '../src/delivery/interaction/web-driver.js';

/**
 * Regression: the `wheel` step used to pass an ALREADY-INVOKED IIFE string
 * (`(() => { ... })()`) to browser.evaluate. The CloakBrowser wrapper compiles
 * string scripts as `new Function('return (' + script + ')()')` — it appends
 * its OWN invocation — so the trailing `()` made the wrapper call the arrow's
 * return value (`undefined()`), and every wheel probe failed with
 * `TypeError: (intermediate value)(intermediate value)(...) is not a function`
 * (seen live 2026-11-29 on a three.js/OrbitControls artifact).
 *
 * The contract every evaluate call site must follow (read/inject/click/reset
 * already did): pass a FUNCTION EXPRESSION — `(function(){...})` or
 * `(() => {...})` — with no trailing invocation. This fake browser implements
 * exactly the wrapper's string contract so the bug cannot come back silently.
 */

interface DispatchedEvent {
  type: string;
  init: Record<string, unknown>;
}

class FakeCloakBrowser {
  launched = false;
  initScripts: string[] = [];
  dispatched: DispatchedEvent[] = [];

  async launch(): Promise<void> {
    this.launched = true;
  }
  async addInitScript(script: string): Promise<void> {
    this.initScripts.push(script);
  }
  async goto(): Promise<void> {}
  async waitForLoadState(): Promise<void> {}
  async viewportSize(): Promise<{ width: number; height: number }> {
    return { width: 1280, height: 720 };
  }
  // The CloakBrowser string contract from dist/browser/web-browser.js: a
  // string is wrapped as `new Function('return (' + script + ')()')`.
  async evaluate(script: string | Function): Promise<unknown> {
    const func =
      typeof script === 'string' ? new Function('return (' + script + ')()') : script;
    return func();
  }
}

describe('wheel step script shape (CloakBrowser evaluate contract)', () => {
  const target: { dispatchEvent: (e: DispatchedEvent) => boolean } = {
    dispatchEvent: (e: DispatchedEvent) => {
      browser.dispatched.push(e);
      return true;
    },
  };

  let browser: FakeCloakBrowser;
  let driver: WebInteractionDriver;
  const originalDocument = (globalThis as Record<string, unknown>).document;
  const originalWheelEvent = (globalThis as Record<string, unknown>).WheelEvent;

  beforeEach(() => {
    browser = new FakeCloakBrowser();
    driver = new WebInteractionDriver({
      entry: 'index.html',
      projectRoot: '.',
      browserFactory: async () => browser as unknown as never,
      serverFactory: () => ({ url: 'http://127.0.0.1:0/', close: async () => {} }) as never,
    });
    (globalThis as Record<string, unknown>).document = {
      elementFromPoint: () => target,
      body: { dispatchEvent: target.dispatchEvent },
    };
    (globalThis as Record<string, unknown>).WheelEvent = class {
      type: string;
      init: Record<string, unknown>;
      constructor(type: string, init: Record<string, unknown>) {
        this.type = type;
        this.init = init;
      }
    };
  });

  afterEach(() => {
    (globalThis as Record<string, unknown>).document = originalDocument;
    (globalThis as Record<string, unknown>).WheelEvent = originalWheelEvent;
  });

  it('dispatches exactly one wheel event through the wrapper contract', async () => {
    await driver.start();
    await driver.runStep({ do: 'wheel', deltaY: -480 });
    expect(browser.dispatched.length).toBe(1);
    expect(browser.dispatched[0].type).toBe('wheel');
    expect(browser.dispatched[0].init.deltaY).toBe(-480);
    await driver.stop();
  });

  it('passes a function expression, not an invoked IIFE (double-call guard)', async () => {
    await driver.start();
    // An already-invoked IIFE would throw here — the wrapper adds its own ().
    await expect(driver.runStep({ do: 'wheel', deltaY: 120, deltaX: 5 })).resolves.not.toThrow();
    expect(browser.dispatched.length).toBe(1);
    expect(browser.dispatched[0].init.deltaX).toBe(5);
    await driver.stop();
  });
});
