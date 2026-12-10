interface WebBrowserOptions {
  headless?: boolean;
  viewport?: { width: number; height: number };
  humanize?: boolean;
  proxy?: string;
  persistent?: boolean;
  userDataDir?: string;
  /**
   * Hard bound on the whole browser acquisition (dynamic import, process
   * spawn, context, first page), in ms. Absent: unbounded, exactly as before
   * — callers that already impose their own outer race keep working. When
   * set, a launch that exceeds the bound rejects with a launch-timeout error
   * AND reaps the late arrival: if the underlying launch resolves after the
   * bound fired (cloakbrowser resuming a stalled first-run download, a wedged
   * spawn finally returning), the half-built browser is closed immediately
   * instead of leaking a headless Chromium that holds the Node event loop
   * open — which is how a fail-open gate still left the whole `uap verify`
   * process hanging past its harness timeout.
   */
  launchTimeoutMs?: number;
  [key: string]: unknown;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type BrowserLike = any;

/** A runtime error observed in the page (uncaught throw, console.error, failed request). */
export interface PageError {
  kind: 'pageerror' | 'console' | 'requestfailed';
  message: string;
}

/**
 * Wrap an evaluate STRING for a browser that requires a function.
 *
 * Two caller shapes exist:
 *  - a function EXPRESSION the wrapper must invoke (`(function(){...})`) — the
 *    convention every driver call site follows;
 *  - an already-self-invoked IIFE (`(() => {...})()`) which must be evaluated
 *    as-is. Appending another `()` calls the IIFE's undefined return and throws
 *    "is not a function" harness-side — the exact defect that failed the
 *    wheel-zoom-clamped probe on a working artifact (voxel-pagoda,
 *    2026-12-04).
 */
export function wrapEvaluateScript(script: string): (arg?: unknown) => unknown {
  const trimmed = script.trim();
  if (/\)\s*\(\s*\)\s*;?$/.test(trimmed)) {
    return new Function('return (' + trimmed.replace(/;\s*$/, '') + ')') as (
      arg?: unknown
    ) => unknown;
  }
  return new Function('return (' + script + ')()') as (arg?: unknown) => unknown;
}

export class WebBrowser {
  private browser: BrowserLike | null = null;
  private context: BrowserLike | null = null;
  private page: BrowserLike | null = null;
  private errors: PageError[] = [];

  async launch(options: WebBrowserOptions = {}): Promise<WebBrowser> {
    const {
      persistent = false,
      userDataDir,
      launchTimeoutMs,
      viewport,
      ...launchOptions
    } = options;

    const acquire = async (): Promise<void> => {
      if (persistent && userDataDir) {
        // For persistent contexts, use launchPersistentContext which returns a context directly
        this.context = await this.launchPersistentContext(
          userDataDir,
          viewport ? { ...launchOptions, viewport } : launchOptions,
        );
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        this.page = await (this.context as any).newPage();
      } else {
        // For regular launch, CloakBrowser's launch() returns a Browser
        const { launch } = await import('cloakbrowser');
        this.browser = await launch(launchOptions);
        // Create a context from the browser (CloakBrowser extends Playwright API)
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        this.context = viewport
          ? await (this.browser as any).newContext({ viewport })
          : await (this.browser as any).newContext();
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        this.page = await (this.context as any).newPage();
      }
    };

    if (!launchTimeoutMs) {
      await acquire();
      this.attachErrorCapture();
      return this;
    }

    // Bounded acquisition. When the bound fires, the acquisition keeps
    // running — cloakbrowser cannot be cancelled from the outside — so the
    // loser must be reaped: if the stalled launch eventually lands, close the
    // half-built browser at once. Otherwise a leaked headless Chromium holds
    // the Node event loop open and the whole verify process hangs after every
    // gate has already reported (the observed full-verify timeout).
    let abandoned = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const bound = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => {
          abandoned = true;
          reject(new Error(`browser launch timed out after ${launchTimeoutMs}ms`));
        },
        launchTimeoutMs,
      );
    });
    const inflight = acquire();
    try {
      await Promise.race([inflight, bound]);
    } catch (e) {
      clearTimeout(timer);
      // Late-arrival reap: whatever acquire() managed to build before or
      // after the bound fired is torn down; a still-pending acquire closes
      // what it builds the moment it resolves.
      const reap = async (): Promise<void> => {
        try {
          await this.browser?.close?.();
        } catch { /* already gone */ }
        try {
          await this.context?.close?.();
        } catch { /* already gone */ }
        this.browser = null;
        this.context = null;
        this.page = null;
      };
      if (abandoned) {
        // Reap the ORIGINAL in-flight acquisition when it eventually settles
        // — never a second acquire() call, which would spawn a duplicate
        // browser while the stalled one is still pending.
        void inflight.then(reap, reap);
      } else {
        await reap();
      }
      throw e;
    }
    clearTimeout(timer);

    this.attachErrorCapture();
    return this;
  }

  /**
   * Record uncaught exceptions, console.error output, and failed requests so an
   * execution gate can fail a page that loads but throws at runtime (e.g. a
   * temporal-dead-zone ReferenceError that static checks never see). Best-effort:
   * if the underlying page has no event emitter, capture silently degrades.
   */
  /**
   * Chrome's "Failed to load resource: ... 404" console error omits the URL
   * from its text — the URL rides in the message's location. Without it the
   * feedback is unactionable (run V, octopus variant, 2026-07-18: two full
   * attempts lost to an anonymous 404). Appends the location URL when the
   * text doesn't already carry it.
   */
  static formatConsoleError(text: string, url?: string): string {
    if (!url || text.includes(url)) return text;
    return `${text} (resource: ${url})`;
  }

  private attachErrorCapture(): void {
    const page = this.page;
    if (!page || typeof page.on !== 'function') return;
    try {
      // Auto-dismiss modal dialogs. A validation browser has no human to click
      // "OK", and an open alert()/confirm()/prompt() blocks EVERY subsequent
      // command (evaluate, screenshot, goto) — the whole gate wedges. This is a
      // real risk now that the visual gate synthetically fires the page's own
      // click/keydown handlers to drive a game past its start screen: a game
      // that pops a "Ready?" confirm() on start would otherwise hang the run.
      page.on('dialog', (dialog: { dismiss?: () => Promise<unknown> }) => {
        try {
          void dialog.dismiss?.();
        } catch {
          /* best-effort — if dismiss throws, the per-call timeouts still bound us */
        }
      });
      page.on('pageerror', (err: unknown) => {
        const msg = err instanceof Error ? (err.stack ?? err.message) : String(err);
        this.errors.push({ kind: 'pageerror', message: msg });
      });
      page.on('console', (msg: { type?: () => string; text?: () => string; location?: () => { url?: string } }) => {
        try {
          if (typeof msg.type === 'function' && msg.type() === 'error') {
            let loc: string | undefined;
            try {
              loc = typeof msg.location === 'function' ? msg.location()?.url : undefined;
            } catch { loc = undefined; }
            this.errors.push({ kind: 'console', message: WebBrowser.formatConsoleError(msg.text ? msg.text() : '', loc) });
          }
        } catch {
          /* malformed console event — ignore */
        }
      });
      page.on('requestfailed', (req: { url?: () => string; failure?: () => { errorText?: string } | null }) => {
        try {
          const url = typeof req.url === 'function' ? req.url() : '';
          const failure = typeof req.failure === 'function' ? req.failure() : null;
          this.errors.push({ kind: 'requestfailed', message: `${url} ${failure?.errorText ?? ''}`.trim() });
        } catch {
          /* malformed event — ignore */
        }
      });
    } catch {
      /* page emitter unavailable — error capture degrades, gate still runs */
    }
  }

  /** Runtime errors observed since launch (uncaught throws, console.error, failed requests). */
  getErrors(): PageError[] {
    return [...this.errors];
  }

  /** Drop captured errors (e.g. to scope capture to a single interaction). */
  clearErrors(): void {
    this.errors = [];
  }

  private async launchPersistentContext(
    userDataDir: string,
    options: WebBrowserOptions
  ): Promise<unknown> {
    const { launchPersistentContext } = await import('cloakbrowser');
    // cloakbrowser's launchPersistentContext(userDataDir, options) takes options as second param
    return (launchPersistentContext as any)(userDataDir, options);
  }

  async goto(url: string): Promise<string> {
    if (!this.page) throw new Error('Browser not initialized');
    const response = await this.page!['goto'](url);
    if (!response) return '0';
    // CloakBrowser/Playwright: status() is a method, not a property
    const status = typeof response.status === 'function' ? response.status() : response.status;
    return String(status || '0');
  }

  async getContent(): Promise<string> {
    if (!this.page) throw new Error('Browser not initialized');
    return await this.page!['content']();
  }

  async getText(selector: string): Promise<string> {
    if (!this.page) throw new Error('Browser not initialized');
    const element = await this.page!['locator'](selector);
    return await element!['textContent']();
  }

  async screenshot(path: string): Promise<void> {
    if (!this.page) throw new Error('Browser not initialized');
    await this.page!['screenshot']({ path });
  }

  async evaluate<T>(script: string | ((arg: unknown) => unknown)): Promise<T> {
    if (!this.page) throw new Error('Browser not initialized');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const page: any = this.page;
    const func = typeof script === 'string' ? wrapEvaluateScript(script) : script;
    return await page.evaluate(func);
  }

  /**
   * Register a script that runs in every page BEFORE its own scripts — used to
   * instrument the page (e.g. count requestAnimationFrame calls) so the
   * execution gate can tell a live render loop from a frozen one. Must be called
   * before goto. No-op if the underlying engine lacks addInitScript.
   */
  async addInitScript(script: string): Promise<void> {
    if (!this.page) throw new Error('Browser not initialized');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const ctx: any = this.context ?? this.page;
    if (typeof ctx.addInitScript === 'function') {
      await ctx.addInitScript(script);
    }
  }

  async waitForLoadState(
    state: 'load' | 'domcontentloaded' | 'networkidle' = 'load'
  ): Promise<void> {
    if (!this.page) throw new Error('Browser not initialized');
    await this.page!['waitForLoadState'](state);
  }

  async click(selector: string): Promise<void> {
    if (!this.page) throw new Error('Browser not initialized');
    await this.page!['locator'](selector)['click']({ timeout: 10_000 });
  }

  async fill(selector: string, value: string): Promise<void> {
    if (!this.page) throw new Error('Browser not initialized');
    await this.page!['locator'](selector)['fill'](value, { timeout: 10_000 });
  }

  async press(key: string): Promise<void> {
    if (!this.page) throw new Error('Browser not initialized');
    await this.page!['keyboard']['press'](key);
  }

  /**
   * Coordinate-level pointer control. `click(selector)` cannot drive a <canvas>
   * app at all — there is no element to target inside the canvas, and a game's
   * aiming, firing and dragging all live in pointer position. The interaction
   * gate needs to put the pointer at an arbitrary point and hold the button, so
   * these expose the raw mouse rather than the locator API.
   */
  async mouseMove(x: number, y: number): Promise<void> {
    if (!this.page) throw new Error('Browser not initialized');
    await this.page!['mouse']['move'](x, y);
  }

  async mouseDown(): Promise<void> {
    if (!this.page) throw new Error('Browser not initialized');
    await this.page!['mouse']['down']();
  }

  async mouseUp(): Promise<void> {
    if (!this.page) throw new Error('Browser not initialized');
    await this.page!['mouse']['up']();
  }

  /** Click at a point (not a selector) — move, press, release. */
  async mouseClick(x: number, y: number): Promise<void> {
    if (!this.page) throw new Error('Browser not initialized');
    await this.page!['mouse']['click'](x, y);
  }

  /** Viewport size, so probes can express positions relative to the window. */
  async viewportSize(): Promise<{ width: number; height: number }> {
    if (!this.page) throw new Error('Browser not initialized');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const size = (this.page as any).viewportSize?.();
    return size && typeof size.width === 'number' ? size : { width: 1280, height: 720 };
  }

  async isVisible(selector: string): Promise<boolean> {
    if (!this.page) throw new Error('Browser not initialized');
    return await this.page!['locator'](selector)['isVisible']();
  }

  async close(): Promise<void> {
    // Close BOTH handles. The non-persistent launch() path sets `context` AND
    // `browser` (see launch(): it creates the browser, then newContext() off
    // it), so the previous `else if` closed only the context and left the
    // Chromium PROCESS alive. Closing a BrowserContext does not terminate the
    // browser. That is why callers with a correct `finally { close() }` — the
    // execution gate has always had one — still leaked: every gate pass left a
    // live Chromium behind (observed: 89 processes / ~33 GB RSS, and the leaked
    // children held a SIGTERM'd deliver process alive for 2h).
    // Each close is independently guarded so a failure to close the context
    // cannot prevent the process itself from being reaped.
    try {
      if (this.context) await this.context!['close']();
    } catch {
      /* context may already be gone; the process still must be reaped below */
    }
    try {
      if (this.browser) await this.browser!['close']();
    } catch {
      /* already exited */
    }
    this.browser = null;
    this.context = null;
    this.page = null;
  }

  async findElements(selector: string): Promise<PageElement[]> {
    if (!this.page) throw new Error('Browser not initialized');
    const elements = await this.page!['locator'](selector)['all']();
    return (
      elements?.map((el: any) => ({
        textContent: el['textContent'](),
        exists: el['count'](),
      })) || []
    );
  }
}

interface PageElement {
  textContent: Promise<string | null>;
  exists: Promise<number>;
}

export const createWebBrowser = (): WebBrowser => new WebBrowser();
