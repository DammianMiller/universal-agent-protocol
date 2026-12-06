/**
 * Web driver — drives a real headless browser with real pointer and key input.
 *
 * Deliberately uses coordinate-level mouse control rather than selector clicks:
 * inside a <canvas> there are no elements to target, so aiming and firing only
 * exist as pointer positions. A gate that can only click selectors cannot play a
 * game, and "cannot play it" is indistinguishable from "it works".
 */

import { join } from 'node:path';
import { startStaticServer, type StaticServerOptions } from '../execution-gate.js';
import { buildWatchdogInitScript, watchdogSampleScript } from './watchdog.js';
import { delay, type InteractionDriver, type ReadResult } from './driver.js';
import type { Step } from './types.js';

/**
 * Hard bound on starting the interaction browser — the same doctrine and the
 * same figure as the visual gate's DEFAULT_LAUNCH_TIMEOUT_MS (visual-gate.ts):
 * starting a browser should take seconds; beyond this it is not coming up,
 * and the gate must fail open to its skipped verdict instead of stalling the
 * whole verify run.
 */
const DEFAULT_LAUNCH_TIMEOUT_MS = 20_000;

/** The subset of WebBrowser the driver needs — keeps tests free of a browser. */
export interface PointerBrowser {
  launch(opts?: Record<string, unknown>): Promise<unknown>;
  goto(url: string): Promise<string>;
  waitForLoadState(state?: 'load' | 'domcontentloaded' | 'networkidle'): Promise<void>;
  addInitScript(script: string): Promise<void>;
  evaluate<T>(script: string): Promise<T>;
  screenshot(path: string): Promise<void>;
  getErrors(): Array<{ kind: string; message: string }>;
  mouseMove(x: number, y: number): Promise<void>;
  mouseDown(): Promise<void>;
  mouseUp(): Promise<void>;
  mouseClick(x: number, y: number): Promise<void>;
  press(key: string): Promise<void>;
  viewportSize(): Promise<{ width: number; height: number }>;
  close(): Promise<void>;
}

export interface WebDriverOptions {
  projectRoot: string;
  /** Entry html path relative to the served root (default index.html). */
  entry?: string;
  /** Directory that becomes the server root (default: the project root). */
  webRoot?: string;
  browserFactory?: () => Promise<PointerBrowser>;
  /**
   * Hard bound on the browser launch in ms (default 20s, matching the visual
   * gate). A launch that exceeds it fails the driver's start with a
   * launch-timeout error, which the gate reports as an infrastructure skip —
   * not an artifact defect.
   */
  launchTimeoutMs?: number;
  serverFactory?: (
    dir: string,
    entry: string,
    opts?: StaticServerOptions
  ) => Promise<{ url: string; close: () => void }>;
  /**
   * The ORIGINAL task specification. When it explicitly mandates a CDN
   * dependency source, the default static server mirrors those pinned URLs
   * (cdn-mirror.ts) so the no-network validation browser can render a
   * spec-compliant artifact.
   */
  specText?: string;
}

async function loadRealBrowser(): Promise<PointerBrowser> {
  const mod = await import('../../browser/web-browser.js');
  return new mod.WebBrowser() as unknown as PointerBrowser;
}

export class WebInteractionDriver implements InteractionDriver {
  private browser: PointerBrowser | null = null;
  private server: { url: string; close: () => void } | null = null;
  private readonly opts: WebDriverOptions;
  /** Last pointer position, so `down`/`up` act where the pointer actually is. */
  private pointer = { x: 0, y: 0 };
  private launched = false;
  /** Per-run instrumentation global — see buildWatchdogInitScript. */
  private readonly watchGlobal = `__uapWatch_${Math.random().toString(36).slice(2, 10)}`;

  constructor(opts: WebDriverOptions) {
    this.opts = opts;
  }

  async start(): Promise<void> {
    const entry = this.opts.entry ?? 'index.html';
    const root = this.opts.webRoot ?? this.opts.projectRoot;
    const startServer = this.opts.serverFactory ?? startStaticServer;
    // A base-URL entry drives the DEPLOYED artifact (e.g. a running plane's
    // console) instead of a static ghost of it. Same-origin /v1 calls then hit
    // the real backend — the only honest way to interaction-verify a
    // full-stack app whose behavior lives behind its API. Same-origin probing
    // is still enforced (sameOrigin resolves against this URL).
    if (/^https?:\/\//i.test(entry)) {
      this.server = { url: entry, close: () => {} };
    } else {
      this.server = await startServer(root, entry, this.opts.specText ? { specText: this.opts.specText } : {});
    }
    this.browser = this.opts.browserFactory
      ? await this.opts.browserFactory()
      : await loadRealBrowser();
    // BOUNDED, same doctrine as the visual gate's launch race (its
    // DEFAULT_LAUNCH_TIMEOUT_MS): a browser that hangs on launch (stalled
    // first-run download, wedged binary) never returns, and an unbounded
    // launch never reaches the fail-open path below — it stalls the whole
    // `uap verify` until the harness kills it. WebBrowser enforces the same
    // bound internally (and reaps a late-arriving browser), so passing the
    // option here makes the rejection carry a clear launch-timeout message
    // and leaves no orphaned Chromium holding the event loop open.
    const launchTimeoutMs = this.opts.launchTimeoutMs ?? DEFAULT_LAUNCH_TIMEOUT_MS;
    try {
      await Promise.race([
        // WebBrowser enforces the same bound internally and reaps a
        // late-arriving browser; the outer race also bounds INJECTED test
        // browsers that ignore the option — same doctrine as the visual
        // gate's launch race (visual-gate.ts, DEFAULT_LAUNCH_TIMEOUT_MS).
        this.browser.launch({ headless: true, launchTimeoutMs }),
        delay(launchTimeoutMs).then(() => {
          throw new Error(`browser launch timed out after ${launchTimeoutMs}ms`);
        }),
      ]);
    } catch (e) {
      // Infrastructure failed before the browser was usable: tear down the
      // static server so a skipped verdict leaves nothing listening.
      try {
        this.server?.close();
      } catch { /* best effort */ }
      this.server = null;
      try {
        await this.browser.close?.();
      } catch { /* never came up */ }
      this.browser = null;
      throw e;
    }
    // MUST precede goto: the watchdog wraps requestAnimationFrame before the
    // page's own scripts capture a reference to it.
    await this.browser.addInitScript(buildWatchdogInitScript(this.watchGlobal));
    // Everything above is INFRASTRUCTURE — if it fails the gate has no opinion
    // about the artifact. Everything below is the ARTIFACT failing to load,
    // which is a real defect and must not be laundered into "no browser
    // available, skipping".
    this.launched = true;
    await this.browser.goto(this.server.url);
    await this.browser.waitForLoadState('load');
    const size = await this.browser.viewportSize();
    this.pointer = { x: Math.round(size.width / 2), y: Math.round(size.height / 2) };
  }

  /**
   * Reload the entry page. Init scripts are registered on the CONTEXT, so the
   * watchdog re-installs automatically on the fresh document.
   */
  async reset(): Promise<void> {
    const b = this.browser;
    if (!b || !this.server) throw new Error('cannot reset: driver not started');
    // Release a button a previous probe left held: Playwright's mouse state is
    // browser-level and survives navigation, so a probe ending on `down`
    // otherwise keeps firing into the next one.
    try {
      await b.mouseUp();
    } catch {
      /* nothing was held */
    }
    await b.goto(this.server.url);
    await b.waitForLoadState('load');
    // Persisted storage survives a reload, so a save-state or "seen the
    // tutorial" flag would carry the previous probe's writes across — exactly
    // the leak the reload is meant to close.
    try {
      await b.evaluate(
        '(function(){try{localStorage.clear();sessionStorage.clear();}catch(e){}return true;})'
      );
    } catch {
      /* storage may be unavailable (file://, blocked) */
    }
    const size = await b.viewportSize();
    const cx = Math.round(size.width / 2);
    const cy = Math.round(size.height / 2);
    this.pointer = { x: cx, y: cy };
    // Move the REAL cursor too — otherwise the driver believes the pointer is
    // centred while it sits wherever the last probe left it, and coordinate-free
    // `down`/`up` fire at the wrong place.
    await b.mouseMove(cx, cy);
  }

  /** True once the browser is up — distinguishes infra failure from load failure. */
  didLaunch(): boolean {
    return this.launched;
  }

  /** A probe may only navigate within the artifact's own served origin. */
  private sameOrigin(url: string): boolean {
    if (!this.server) return false;
    try {
      return new URL(url, this.server.url).origin === new URL(this.server.url).origin;
    } catch {
      return false;
    }
  }

  async runStep(step: Step): Promise<void> {
    const b = this.browser;
    if (!b) throw new Error('web driver not started');
    switch (step.do) {
      case 'goto':
        if (step.url) {
          // SAME-ORIGIN ONLY. The manifest is model-authored, and an unrestricted
          // goto lets it navigate to `file:///…/.uap/proxy.env` or an attacker
          // host — after which every `read` expression executes in THAT origin
          // and its values flow out through the verdict feedback.
          if (!this.sameOrigin(step.url)) {
            throw new Error(
              `probe tried to navigate off-origin (${step.url}); interaction probes may only drive the artifact under test`
            );
          }
          // The manifest can only express PATHS relative to the served
          // artifact (it cannot know the harness's ephemeral port), but the
          // browser's navigate rejects a relative URL outright (CDP:
          // "Cannot navigate to invalid URL"). The driver owns the server
          // origin, so it resolves the join itself — after the same-origin
          // check, which applies the same resolution, so what was checked is
          // exactly what is navigated to.
          if (!this.server) throw new Error('web driver not started');
          await b.goto(new URL(step.url, this.server.url).href);
          await b.waitForLoadState('load');
        }
        return;
      case 'wait':
        await delay(step.ms);
        return;
      case 'move':
        this.pointer = { x: step.x, y: step.y };
        await b.mouseMove(step.x, step.y);
        return;
      case 'down':
        await b.mouseDown();
        return;
      case 'up':
        await b.mouseUp();
        return;
      case 'click':
        if (typeof step.x === 'number' && typeof step.y === 'number') {
          this.pointer = { x: step.x, y: step.y };
          await b.mouseClick(step.x, step.y);
        } else if (step.selector) {
          // Selector clicks stay available for DOM UIs (menus, forms).
          await b.evaluate(
            `(function(){var el=document.querySelector(${JSON.stringify(step.selector)});if(el)el.click();return true;})`
          );
        } else {
          await b.mouseClick(this.pointer.x, this.pointer.y);
        }
        return;
      case 'aimAt': {
        // Read-only: the same evaluation path as any observation, so the
        // mutation guard covers it.
        const at = await this.read(step.expr);
        let x: number | undefined;
        let y: number | undefined;
        if (typeof at === 'number') x = at;
        else if (at && typeof at === 'object') {
          const o = at as { x?: unknown; y?: unknown };
          if (typeof o.x === 'number') x = o.x;
          if (typeof o.y === 'number') y = o.y;
        }
        // An expression that resolves to nothing (no target on screen) leaves
        // the pointer where it is rather than throwing — "nothing to aim at"
        // is a normal moment in play, not a probe failure.
        if (typeof x !== 'number' || !Number.isFinite(x)) return;
        const ty = typeof step.y === 'number' ? step.y : (y ?? this.pointer.y);
        this.pointer = { x, y: ty };
        await b.mouseMove(x, ty);
        return;
      }
      case 'key':
        await b.press(step.key);
        return;
      case 'wheel': {
        // Synthetic WheelEvent at the current pointer position. The browser
        // wrapper exposes no native wheel verb, but DOM wheel listeners
        // (OrbitControls-class) accept untrusted synthetic events, so a
        // page-level dispatch IS a faithful zoom input. Keyboard zoom was
        // measured to produce no view change against wheel-listening controls
        // (2026-11-29, three.js artifact), which is why this verb exists.
        //
        // The wrapper's string contract is "an expression EVALUATING TO a
        // function, which the wrapper then invokes" — so this must be a bare
        // function expression. A self-invoked IIFE made the wrapper call the
        // IIFE's (undefined) return value: the event dispatched, then the
        // wrapper threw `undefined is not a function` and the whole probe
        // failed harness-side (wheel-zoom-clamped, voxel-pagoda, 2026-12-04).
        const dx = Number.isFinite(step.deltaX) ? (step.deltaX as number) : 0;
        const dy = Number.isFinite(step.deltaY) ? step.deltaY : 0;
        await b.evaluate(`(function(){
          var el = document.elementFromPoint(${this.pointer.x}, ${this.pointer.y}) || document.body || document;
          el.dispatchEvent(new WheelEvent('wheel', {
            deltaX: ${dx}, deltaY: ${dy},
            clientX: ${this.pointer.x}, clientY: ${this.pointer.y},
            bubbles: true, cancelable: true
          }));
        })`);
        return;
      }
      case 'eval':
        await this.read(step.expr);
        return;
      case 'inject':
        await this.inject(step.expr);
        return;
      case 'repeat': {
        // The RUNNER expands repeat blocks so every adapter gets them; this is a
        // fallback for callers driving the driver directly (e.g. the operator).
        const times = Math.max(0, Math.min(step.times, 10_000));
        for (let i = 0; i < times; i++) {
          for (const inner of step.steps) await this.runStep(inner);
        }
        return;
      }
      default:
        // Unknown step kinds are ignored rather than thrown: a manifest mined by
        // a newer version must not hard-fail an older gate.
        return;
    }
  }

  /**
   * Evaluate an observation. Wrapped in a function so `const`/`let` declared at
   * the top level of a classic script — which live in the global LEXICAL scope
   * and are NOT properties of `window` — are still readable. Reading these
   * through `window.X` returns undefined, which silently turns every assertion
   * into "undefined", so the wrapper matters.
   */
  async read(expr: string): Promise<unknown> {
    return (await this.readDetailed(expr)).value;
  }

  /**
   * `ok: false` means the expression THREW or named something undefined — a
   * broken probe, reported as such rather than as a behavioural failure.
   * `undefined` reached by a resolving expression stays `ok: true`.
   */
  async readDetailed(expr: string): Promise<ReadResult> {
    const b = this.browser;
    if (!b) throw new Error('web driver not started');
    const script = `(function(){try{var v=(${expr});return JSON.stringify({ok:true,v:v===undefined?null:v,u:v===undefined});}catch(e){return JSON.stringify({ok:false,e:String(e)});}})`;
    const raw = await b.evaluate<string>(script);
    try {
      const parsed = JSON.parse(typeof raw === 'string' ? raw : JSON.stringify(raw)) as {
        ok: boolean;
        v?: unknown;
        u?: boolean;
        e?: string;
      };
      if (!parsed.ok) return { ok: false, error: parsed.e ?? 'expression threw' };
      // An expression that resolves to `undefined` is almost always a probe
      // naming a member the artifact does not expose (`Particles.particles`
      // against a module that only exports functions), not a real observation.
      if (parsed.u) return { ok: false, error: `${expr} is undefined — the artifact does not expose it` };
      return { ok: true, value: parsed.v };
    } catch {
      return { ok: false, error: 'observation could not be serialised' };
    }
  }

  async inject(expr: string): Promise<void> {
    const b = this.browser;
    if (!b) throw new Error('web driver not started');
    await b.evaluate(`(function(){try{${expr};}catch(e){}return true;})`);
  }

  /**
   * GATING errors only: uncaught page exceptions.
   *
   * `console.error` output and failed sub-resource requests are common in
   * working apps — a missing decorative asset or a handled-and-logged warning
   * would otherwise hard-fail the behavioural gate. Both sibling gates already
   * refuse to gate on them (execution-gate treats them as advisory;
   * visual-gate filters to `pageerror`), and a gate that false-fails working
   * builds gets switched off.
   */
  errors(): string[] {
    try {
      return (this.browser?.getErrors() ?? [])
        .filter((e) => e.kind === 'pageerror')
        .map((e) => `${e.kind}: ${e.message}`);
    } catch {
      return [];
    }
  }

  /** Sample the watchdog under this run's private global name. */
  async watchdogSample(watchExprs: string[]): Promise<unknown> {
    return this.read(`(${watchdogSampleScript(watchExprs, this.watchGlobal)})()`);
  }

  /** Non-gating observations, surfaced in the report as context. */
  advisoryErrors(): string[] {
    try {
      return (this.browser?.getErrors() ?? [])
        .filter((e) => e.kind !== 'pageerror')
        .map((e) => `${e.kind}: ${e.message}`);
    } catch {
      return [];
    }
  }

  async capture(path: string): Promise<void> {
    try {
      await this.browser?.screenshot(path);
    } catch {
      /* evidence capture is best-effort */
    }
  }

  async stop(): Promise<void> {
    // Each teardown independently guarded: a browser left alive leaks a Chromium
    // process per gate pass, which has previously held SIGTERM'd deliver runs
    // open for hours.
    try {
      await this.browser?.close();
    } catch {
      /* ignore */
    }
    try {
      this.server?.close();
    } catch {
      /* ignore */
    }
    this.browser = null;
    this.server = null;
  }
}

/** Where probe evidence (screenshots) is written. */
export function evidenceDir(projectRoot: string): string {
  return join(projectRoot, '.uap', 'interaction', 'evidence');
}
