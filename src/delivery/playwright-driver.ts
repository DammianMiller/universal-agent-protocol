/**
 * A BrowserDriver backed by playwright-core.
 *
 * WHY THIS EXISTS. The execution gate's browser rung runs on cloakbrowser, and
 * when that cannot start the gate falls back to the vm-dom harness — a set of
 * stubbed browser globals with no graphics implementation behind them. For an
 * ordinary DOM app that fallback is fine. For a WebGL app it is actively
 * misleading: `getContext('webgl2')` yields a stub, every shader "fails" to
 * compile, and `getShaderInfoLog()` returns undefined.
 *
 * Measured (octopus_invaders_v4, 2026-08-18): a run logged
 * `Shader compile error: undefined` FIFTY times — all byte-identical, because
 * the string came from the page's own error handler and the info log it printed
 * was empty. The model was told its shaders were broken, given no diagnostic to
 * act on, and asked to fix them again. It cannot converge on that: the failure
 * is an artefact of the harness, not of the code under test.
 *
 * playwright-core is already a dependency and its bundled Chromium does real
 * WebGL2. Verified on this machine before writing any of this:
 *   { ctx: true, compiled: true, log: "", renderer: "WebKit WebGL",
 *     floatFBO: true }   for a `#version 300 es` shader, with NO extra flags —
 * so the SwiftShader arguments this was first assumed to need are unnecessary.
 *
 * Used as the rung BETWEEN cloakbrowser and vm-dom: a real browser is always a
 * better oracle than a stub, and the stub stays as the last resort so a machine
 * with no browser at all still gets a verdict.
 */
import type { BrowserDriver } from './execution-gate.js';

type PageLike = {
  goto(url: string, opts?: Record<string, unknown>): Promise<unknown>;
  waitForLoadState(state?: string): Promise<void>;
  evaluate<T>(fn: unknown, arg?: unknown): Promise<T>;
  addInitScript(script: unknown): Promise<void>;
  on(event: string, handler: (arg: never) => void): void;
};

/**
 * Build a driver, or null when playwright-core is unavailable.
 *
 * Never throws: an absent optional dependency must degrade to the next rung,
 * not take the gate down with it.
 */
/**
 * Make a probe string behave the same on both drivers: evaluate the expression,
 * and CALL it when it turns out to be a function.
 *
 * Deciding by pattern-matching the source is where this goes wrong -- `() => 1`
 * and `(() => 1)()` both start with `(`, and wrapping the second one calls a
 * number. Letting the page decide handles every form: a plain expression
 * (`1+1`), a function expression, and one that is already invoked. A returned
 * promise still resolves, since playwright awaits the outer call.
 */
function asCallable(script: string | ((arg: unknown) => unknown)): string | ((arg: unknown) => unknown) {
  if (typeof script !== 'string') return script;
  return `(() => { const __uapProbe = (${script}); return typeof __uapProbe === 'function' ? __uapProbe() : __uapProbe; })()`;
}

export async function loadPlaywrightDriver(): Promise<BrowserDriver | null> {
  let chromium: { launch(opts?: Record<string, unknown>): Promise<unknown> };
  try {
    ({ chromium } = (await import('playwright-core')) as never);
  } catch {
    return null;
  }

  let browser: { newPage(): Promise<PageLike>; close(): Promise<void> } | null = null;
  let page: PageLike | null = null;
  const errors: Array<{ kind: string; message: string }> = [];

  return {
    async launch(opts: Record<string, unknown> = {}) {
      // UAP_PLAYWRIGHT_LAUNCH_JSON overrides the launch options (an object:
      // {executablePath, channel, args, headless}). On some hosts the default
      // CDP-launched Chromium has no WebGL backend at all (measured 2026-12-28:
      // NVIDIA 620.x driver — getContext('webgl2') is null under playwright
      // for every Chromium build, while headed mode gets real GL). The gate's
      // supportsWebGl2 probe declines such a browser, so the operator can
      // point the rung at one that answers (a system Chrome with the GL flags
      // its desktop session uses, for example) without a code change.
      const override = (() => {
        const raw = process.env.UAP_PLAYWRIGHT_LAUNCH_JSON;
        if (!raw) return null;
        try {
          const parsed = JSON.parse(raw) as Record<string, unknown>;
          return parsed && typeof parsed === 'object' ? parsed : null;
        } catch {
          return null;
        }
      })();
      browser = (await chromium.launch({
        headless: opts.headless !== false,
        ...(override ?? {}),
      })) as {
        newPage(): Promise<PageLike>;
        close(): Promise<void>;
      };
      const p = await browser.newPage();
      page = p;
      // Console errors and uncaught exceptions are the signal the gate reads.
      // A WebGL app reports shader problems through console.error, so losing
      // these would reproduce the very blindness this driver exists to fix.
      p.on('console', (m: never) => {
        const msg = m as unknown as { type(): string; text(): string };
        if (msg.type() === 'error') errors.push({ kind: 'console', message: msg.text() });
      });
      p.on('pageerror', (e: never) => {
        errors.push({ kind: 'pageerror', message: String((e as unknown as Error)?.message ?? e) });
      });
      return browser;
    },
    async goto(url: string) {
      // Return the HTTP status, not the URL. runWeb regex-matches this value
      // against ^2\d\d$ to decide "entry did not load", and WebBrowser's goto
      // answers the same question ('0' when the engine hands back no Response)
      // — returning the URL made every rung this driver served fail as
      // `entry did not load (HTTP <url>)`. Measured on voxel-pagoda-basalt-
      // inkling-1 (2026-11-28): the WebGL upgrade to this driver fired
      // correctly, the page rendered headlessly, and the rung still failed on
      // a contract violation no page could see.
      const resp = (await page?.goto(url, { waitUntil: 'load' })) as
        | { status?: unknown }
        | null
        | undefined;
      const status =
        resp && typeof resp.status === 'function' ? (resp.status as () => number)() : undefined;
      return String(status ?? '0');
    },
    async waitForLoadState(state: 'load' | 'domcontentloaded' | 'networkidle' = 'load') {
      await page?.waitForLoadState(state);
    },
    getErrors() {
      return errors.slice();
    },
    async evaluate<T>(script: string | ((arg: unknown) => unknown)): Promise<T> {
      if (!page) throw new Error('playwright driver: evaluate before launch');
      // Playwright evaluates a STRING as an expression and returns its value.
      // The gate's probes are function SOURCE (`() => new Promise(...)`), so the
      // value of that expression is a function object, which is not
      // serialisable: playwright hands back `undefined` without throwing. The
      // other driver CALLS such a string, so every probe silently returned
      // undefined here and the whole canvas-liveness rung -- blank canvas,
      // frozen loop -- was inert for exactly the WebGL pages this driver was
      // introduced to judge. Only getErrors() still worked, which is why the
      // rung looked alive.
      //
      // Measured: '1+1' -> 2, '() => 1+1' -> undefined, '(() => 1+1)()' -> 2.
      return page.evaluate<T>(asCallable(script) as never);
    },
    async addInitScript(script: string) {
      await page?.addInitScript(script as never);
    },
    async close() {
      try {
        await browser?.close();
      } catch {
        /* a browser that will not close must not fail the gate */
      }
      browser = null;
      page = null;
    },
  };
}
