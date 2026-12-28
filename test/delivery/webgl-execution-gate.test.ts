/**
 * The execution gate must be able to tell a broken shader from a working one.
 *
 * It could not. The browser rung runs on cloakbrowser, and when that fails the
 * gate falls back to the vm-dom harness — stubbed browser globals with no
 * graphics behind them. For a DOM app that is fine. For a WebGL app the stub
 * does not report "I cannot judge this", it reports FAILURE: every shader fails
 * to compile and `getShaderInfoLog()` returns undefined.
 *
 * Measured (octopus_invaders_v4, 2026-08-18): one run logged
 * `Shader compile error: undefined` FIFTY times, byte-identical, because the
 * string came from the page's own handler and the log it printed was empty. The
 * model was told its shaders were broken, handed no diagnostic, and asked to
 * fix them again — 50 times. No loop guard or throughput work can converge that,
 * because the acceptance signal itself is false.
 *
 * playwright-core was already a dependency and its Chromium does real WebGL2
 * with no extra flags (verified: `#version 300 es` compiles, renderer present,
 * EXT_color_buffer_float available). These tests pin the two verdicts that
 * matter: a valid shader must produce NO error, and a broken one must produce
 * the REAL compiler message.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createServer, type Server } from 'http';

import { loadPlaywrightDriver } from '../../src/delivery/playwright-driver.js';
import { runVmDomHarness, runExecutionGate } from '../../src/delivery/execution-gate.js';

/**
 * Test budget for the browser round-trips. 120s covers a dev machine easily
 * (each verdict lands in well under a minute) but not GitHub's 4-core runners
 * under the full 16-worker suite: the master deploy-publish run for v2.19.3
 * failed `does not fail a healthy WebGL page` at the 120s mark, unrelated to
 * the code under test. Keep the dev budget tight; give CI a ceiling the runner
 * can actually honour.
 */
const WEBGL_TEST_TIMEOUT_MS = process.env.CI ? 300_000 : 120_000;

const VALID = '#version 300 es\nin vec2 p; void main(){ gl_Position = vec4(p,0.0,1.0); }';
// Missing the statement terminator — a genuine GLSL syntax error.
const BROKEN = '#version 300 es\nin vec2 p; void main(){ gl_Position = vec4(p,0.0,1.0)  }';

function pageFor(glsl: string): string {
  return `<html><body><canvas id="c"></canvas><script>
const gl = document.getElementById('c').getContext('webgl2');
const s = gl.createShader(gl.VERTEX_SHADER);
gl.shaderSource(s, ${JSON.stringify(glsl)});
gl.compileShader(s);
if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) console.error('Shader compile error:', gl.getShaderInfoLog(s));
</script></body></html>`;
}


/**
 * Whether this machine can run the browser rung at all.
 *
 * The guard here used to be `if (reason.includes('WebGL context')) return`,
 * which reads the GATE'S OWN VERDICT: the vm-dom skip-pass says exactly that,
 * so a gate that stopped judging WebGL pages entirely looked identical to a
 * machine with no browser, and every assertion below became unreachable.
 * Canaried: with the shader check disabled, all 14 tests still passed.
 *
 * playwright-core resolves without browser binaries (CI has the package and not
 * the browser), so the package existing is not the question -- launching is.
 */
/**
 * Whether this machine can JUDGE a WebGL page: a browser that launches AND
 * answers getContext('webgl2') with a context that compiles a shader.
 *
 * Launch alone is not the question. Measured 2026-12-28 on the RTX 5090 host:
 * every Chromium (playwright's build, system Chrome, cloakbrowser) launches
 * fine under CDP yet answers getContext('webgl2') with null — the same
 * binaries get real GL outside CDP (raw --dump-dom) and in headed mode. A
 * launch-only guard let these tests run against a browser that cannot judge
 * anything, and the page's own `gl.createShader` on the null context failed
 * them with a defect no page has. The gate itself declines such a browser
 * (supportsWebGl2 in execution-gate.ts); the guard must ask the same question
 * the gate asks, or the suite fails where the product honestly skips.
 */
let browserOk: boolean | null = null;
async function haveBrowser(): Promise<boolean> {
  if (browserOk !== null) return browserOk;
  const d = await loadPlaywrightDriver().catch(() => null);
  if (!d) return (browserOk = false);
  try {
    await d.launch({ headless: true });
    const ok = await d.evaluate<boolean>(
      `(() => { try {
        const gl = document.createElement('canvas').getContext('webgl2');
        if (!gl) return false;
        const s = gl.createShader(gl.VERTEX_SHADER);
        gl.shaderSource(s, '#version 300 es\\nvoid main(){ gl_Position = vec4(0.0); }');
        gl.compileShader(s);
        return !!gl.getShaderParameter(s, gl.COMPILE_STATUS);
      } catch { return false; } })()`
    );
    return (browserOk = ok === true);
  } catch {
    return (browserOk = false);
  } finally {
    await d.close().catch(() => undefined);
  }
}

let server: Server | null = null;
afterEach(() => {
  server?.close();
  server = null;
});

async function errorsFor(glsl: string): Promise<string[]> {
  const html = pageFor(glsl);
  server = createServer((_q, r) => {
    r.writeHead(200, { 'Content-Type': 'text/html' });
    r.end(html);
  });
  await new Promise<void>((r) => server!.listen(0, r));
  const port = (server!.address() as { port: number }).port;

  const driver = await loadPlaywrightDriver();
  if (!driver) return ['__NO_DRIVER__'];
  try {
    // playwright-core ships WITHOUT browser binaries, so the package resolving
    // is not evidence that a browser exists — CI has the former and not the
    // latter. A launch failure is exactly the case the gate handles by falling
    // through to the next rung, so it is a skip here, not a failure.
    try {
      await driver.launch({ headless: true });
    } catch {
      return ['__NO_DRIVER__'];
    }
    await driver.goto(`http://127.0.0.1:${port}/`);
    await driver.waitForLoadState('load');
    await new Promise((r) => setTimeout(r, 400));
    return driver.getErrors().map((e) => e.message);
  } finally {
    await driver.close();
  }
}

describe('WebGL2 in the execution gate', () => {
  it('reports NO error for a shader that compiles', async () => {
    if (!(await haveBrowser())) return; // no GL-capable judge here — nothing to assert
    const errs = await errorsFor(VALID);
    if (errs[0] === '__NO_DRIVER__') return; // no chromium here — nothing to assert
    // The whole point: the stub failed this case, which is what made the run
    // unconvergeable. A valid shader must not look broken.
    expect(errs).toEqual([]);
  }, WEBGL_TEST_TIMEOUT_MS);

  it('reports the REAL compiler message for a broken shader', async () => {
    if (!(await haveBrowser())) return; // no GL-capable judge here — nothing to assert
    const errs = await errorsFor(BROKEN);
    if (errs[0] === '__NO_DRIVER__') return;
    expect(errs.length).toBeGreaterThan(0);
    const joined = errs.join(' ');
    expect(joined).toContain('Shader compile error');
    // `undefined` is exactly what the stub produced 50 times, and it is
    // unactionable. The message has to carry the compiler's own diagnostic.
    expect(joined).not.toContain('undefined');
    expect(joined).toMatch(/ERROR:\s*\d+:\d+/);
  }, WEBGL_TEST_TIMEOUT_MS);

  it('degrades to null rather than throwing when playwright is absent', async () => {
    // The gate has a stub rung behind this one; an optional dependency going
    // missing must fall through, not take the gate down.
    const driver = await loadPlaywrightDriver();
    expect(driver === null || typeof driver.launch === 'function').toBe(true);
  });
});

describe('vm-dom declines to judge a WebGL page', () => {
  // The canvas stub answers EVERY context type with one 2D-shaped Proxy, so
  // `getContext('webgl2')` returns an object whose methods all yield undefined:
  // createShader() undefined, getShaderParameter() falsy ("compile failed"),
  // getShaderInfoLog() undefined. A correct page then logs exactly what was
  // measured 50 times in one run and 20 in another:
  //
  //     Shader compile error: undefined
  //
  // unactionable, and impossible to fix because nothing was broken. The model
  // rewrote working shaders until the wall clock ended the run.
  //
  // vm-dom also runs FIRST and unconditionally for classic-script pages — the
  // browser is layered after it as a liveness probe — so no amount of work on
  // the browser rung could have removed this. A gate that cannot judge
  // something must not report it as failure; ES-module pages already take this
  // exit for the same reason.
  let dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
    dirs = [];
  });

  function project(html: string): string {
    const d = mkdtempSync(join(tmpdir(), 'vmgl-'));
    dirs.push(d);
    writeFileSync(join(d, 'index.html'), html);
    return d;
  }

  const WEBGL_PAGE = `<html><body><canvas id="c"></canvas><script>
const gl = document.getElementById('c').getContext('webgl2');
const s = gl.createShader(gl.VERTEX_SHADER);
gl.shaderSource(s, '#version 300 es\\nvoid main(){ gl_Position = vec4(0.0); }');
gl.compileShader(s);
if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) console.error('Shader compile error:', gl.getShaderInfoLog(s));
</script></body></html>`;

  it('skips a WebGL page instead of failing it', () => {
    const r = runVmDomHarness(project(WEBGL_PAGE));
    expect(r.passed).toBe(true);
    expect(r.failureReason).toMatch(/WebGL/i);
  });

  it('says WHY it skipped, so the verdict is not mistaken for a pass', () => {
    const r = runVmDomHarness(project(WEBGL_PAGE));
    expect(r.outputTail).toMatch(/no WebGL implementation/i);
  });

  it('still judges an ordinary page', () => {
    const r = runVmDomHarness(project('<html><body><script>const a = 1;</script></body></html>'));
    expect(r.passed).toBe(true);
    expect(r.failureReason ?? '').not.toMatch(/WebGL/i);
  });

  it('does not skip a canvas page that never asks for WebGL', () => {
    // 2D canvas is exactly what the stub CAN judge — skipping it would give up
    // real coverage to fix a problem it does not have.
    const r = runVmDomHarness(
      project(`<html><body><canvas id="c"></canvas><script>
const ctx = document.getElementById('c').getContext('2d');
ctx.fillRect(0, 0, 10, 10);
</script></body></html>`)
    );
    expect(r.failureReason ?? '').not.toMatch(/WebGL/i);
  });
});

describe('browser errors reach the verdict', () => {
  // The liveness probe answered one question — is the render loop alive — and
  // discarded everything the browser printed getting there. For a WebGL page
  // that dropped exactly what the model needed:
  //
  //   Shader compile error: ERROR: 0:215: 'gl_FragColor' : undeclared identifier
  //   pageerror: Identifier 'VS_FULL' has already been declared
  //
  // Both one-line fixes, named with line numbers. The model saw none of it: it
  // was handed "33% of gates" for nine consecutive turns and rewrote working
  // code, because a percentage is not a diagnosis.
  let dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
    dirs = [];
  });

  function project(html: string): string {
    const d = mkdtempSync(join(tmpdir(), 'vmerr-'));
    dirs.push(d);
    writeFileSync(join(d, 'index.html'), html);
    return d;
  }

  it('fails a WebGL page whose shaders do not compile, and says why', async () => {
    if (!(await haveBrowser())) return; // no browser on this machine
    // A loop that ticks while drawing nothing passes a liveness probe, which is
    // how a blank page looked healthy.
    const dir = project(`<html><body><canvas id="c"></canvas><script>
const gl = document.getElementById('c').getContext('webgl2');
const s = gl.createShader(gl.VERTEX_SHADER);
gl.shaderSource(s, '#version 300 es\\nvoid main(){ gl_FragColor = vec4(1.0); }');
gl.compileShader(s);
if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) console.error('Shader compile error:', gl.getShaderInfoLog(s));
requestAnimationFrame(function loop(){ requestAnimationFrame(loop); });
</script></body></html>`);

    const r = await runExecutionGate(dir, { entry: 'index.html' });
    expect(r.passed).toBe(false);
    // The compiler's own words, verbatim — a summary would be another percentage.
    expect(`${r.failureReason} ${r.outputTail}`).toMatch(/gl_FragColor|Shader compile error/i);
  }, WEBGL_TEST_TIMEOUT_MS);

  it('does not fail a healthy WebGL page', async () => {
    const dir = project(`<html><body><canvas id="c"></canvas><script>
const gl = document.getElementById('c').getContext('webgl2');
const s = gl.createShader(gl.VERTEX_SHADER);
gl.shaderSource(s, '#version 300 es\\nvoid main(){ gl_Position = vec4(0.0,0.0,0.0,1.0); }');
gl.compileShader(s);
if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) console.error('Shader compile error:', gl.getShaderInfoLog(s));
// Actually PAINTS: a page that only ticks rAF draws nothing, and drawing
// nothing is the failure this file now also covers.
gl.enable(gl.SCISSOR_TEST);
requestAnimationFrame(function loop(){
  gl.scissor(0, 0, 150, 150); gl.clearColor(1, 0, 0, 1); gl.clear(gl.COLOR_BUFFER_BIT);
  gl.scissor(150, 0, 150, 150); gl.clearColor(0, 0, 1, 1); gl.clear(gl.COLOR_BUFFER_BIT);
  requestAnimationFrame(loop);
});
</script></body></html>`);

    const r = await runExecutionGate(dir, { entry: 'index.html' });
    expect(`${r.failureReason ?? ''} ${r.outputTail ?? ''}`).not.toMatch(/Shader compile error/i);
  }, WEBGL_TEST_TIMEOUT_MS);
});

describe('a WebGL page whose shaders do not compile', () => {
  // A WebGL canvas cannot be read with getImageData -- a canvas has exactly ONE
  // context, so getContext('2d') on a webgl2 canvas returns null and the pixel
  // probe reports -1, which means "cannot tell", never "blank". So the existing
  // blank-canvas reading could not fire on a WebGL page at all, and the one
  // class of app that most needed judging was the one class exempt from it.
  //
  // Reading the default framebuffer in-frame was tried and does not work:
  // measured 10 false failures in 12 runs on a page that demonstrably paints
  // (headless Chromium has not necessarily backed the buffer yet). A check that
  // fails working pages 80% of the time is worse than no check.
  //
  // Compile and link status are exact, need no timing, and come with the
  // driver's own text. A page whose shaders do not compile draws nothing BY
  // CONSTRUCTION -- and unlike a pixel count, the verdict names the line.
  let dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
    dirs = [];
  });

  function project(html: string): string {
    const d = mkdtempSync(join(tmpdir(), 'glcompile-'));
    dirs.push(d);
    writeFileSync(join(d, 'index.html'), html);
    return d;
  }

  // WebGL1 syntax inside a `#version 300 es` shader: exactly the defect that
  // held the original run at 33% for nine turns.
  const SILENT_BAD_SHADER = `<html><body><canvas id="c"></canvas><script>
const gl = document.getElementById('c').getContext('webgl2');
const s = gl.createShader(gl.FRAGMENT_SHADER);
gl.shaderSource(s, '#version 300 es\\nprecision highp float;\\nvoid main(){ gl_FragColor = vec4(1.0); }');
gl.compileShader(s);
requestAnimationFrame(function loop(){ requestAnimationFrame(loop); });
</script></body></html>`;

  const PAINTS = `<html><body><canvas id="c"></canvas><script>
const gl = document.getElementById('c').getContext('webgl2');
const s = gl.createShader(gl.FRAGMENT_SHADER);
gl.shaderSource(s, '#version 300 es\\nprecision highp float;\\nout vec4 o;\\nvoid main(){ o = vec4(1.0); }');
gl.compileShader(s);
gl.enable(gl.SCISSOR_TEST);
requestAnimationFrame(function loop(){
  gl.scissor(0, 0, 150, 150); gl.clearColor(1, 0, 0, 1); gl.clear(gl.COLOR_BUFFER_BIT);
  gl.scissor(150, 0, 150, 150); gl.clearColor(0, 0, 1, 1); gl.clear(gl.COLOR_BUFFER_BIT);
  requestAnimationFrame(loop);
});
</script></body></html>`;

  it('fails the page even though it logs nothing at all', async () => {
    if (!(await haveBrowser())) return; // no browser on this machine
    // The page never checks COMPILE_STATUS, so there is no console output to
    // catch -- the previous verdict for this page was a pass.
    const r = await runExecutionGate(project(SILENT_BAD_SHADER), { entry: 'index.html' } as never);
    expect(r.passed).toBe(false);
    expect(r.failureReason).toMatch(/shader|program/i);
  }, WEBGL_TEST_TIMEOUT_MS);

  it("reports the driver's own message, with the line number", async () => {
    if (!(await haveBrowser())) return; // no browser on this machine
    const r = await runExecutionGate(project(SILENT_BAD_SHADER), { entry: 'index.html' } as never);
    expect(r.outputTail).toMatch(/gl_FragColor/);
    expect(r.outputTail).toMatch(/ERROR:\s*\d+:\d+/);
    // `undefined` is what the vm-dom stub produced 50 times, and it is
    // unactionable — the whole reason this rung exists.
    expect(r.outputTail).not.toMatch(/FAILED:\s*undefined/);
  }, WEBGL_TEST_TIMEOUT_MS);

  it('does NOT fail a WebGL page whose shaders compile', async () => {
    // The control that keeps this honest. Measured 12/12 clean before shipping;
    // the pixel-reading version it replaced failed this 10 times in 12.
    const r = await runExecutionGate(project(PAINTS), { entry: 'index.html' } as never);
    expect(`${r.failureReason ?? ''} ${r.outputTail ?? ''}`).not.toMatch(/shader compile FAILED|program link FAILED/);
  }, WEBGL_TEST_TIMEOUT_MS);
});

describe('when the browser rung is the only judge', () => {
  // vm-dom returns a skip-PASS for a WebGL page it cannot execute. That pass is
  // not a judgement -- so when the browser rung also declined, a run ended with
  // NO opinion at all, reported as success. Errors that fall outside the
  // conservative hard-error set are then the only thing anyone will ever say
  // about the page. `FBO incomplete: 36054` is GL_FRAMEBUFFER_INCOMPLETE_-
  // ATTACHMENT, matches nothing in that set, and was printed four times per
  // load while the gate said "skipped".
  let dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
    dirs = [];
  });

  function project(html: string): string {
    const d = mkdtempSync(join(tmpdir(), 'glsole-'));
    dirs.push(d);
    writeFileSync(join(d, 'index.html'), html);
    return d;
  }

  it('surfaces a console error the hard-error set does not match', async () => {
    if (!(await haveBrowser())) return; // no browser on this machine
    const dir = project(`<html><body><canvas id="c"></canvas><script>
const gl = document.getElementById('c').getContext('webgl2');
gl.enable(gl.SCISSOR_TEST);
console.error('FBO incomplete: 36054');
requestAnimationFrame(function loop(){
  gl.scissor(0, 0, 150, 150); gl.clearColor(1, 0, 0, 1); gl.clear(gl.COLOR_BUFFER_BIT);
  gl.scissor(150, 0, 150, 150); gl.clearColor(0, 0, 1, 1); gl.clear(gl.COLOR_BUFFER_BIT);
  requestAnimationFrame(loop);
});
</script></body></html>`);
    const r = await runExecutionGate(dir, { entry: 'index.html' });
    expect(r.passed).toBe(false);
    // Verbatim: the number is the whole diagnosis.
    expect(r.outputTail).toContain('FBO incomplete: 36054');
  }, WEBGL_TEST_TIMEOUT_MS);

  it('declines a WebGL page when the browser has no GL backend', async () => {
    // The 2026-12-28 host class: Chromium launches under CDP yet answers
    // getContext('webgl2') with null (NVIDIA 620.x on the RTX 5090 box —
    // playwright's Chromium, system Chrome, and cloakbrowser all null; the
    // same binaries get real GL outside CDP). Before the decline, the page's
    // own `gl.createShader` on the null context was reported as the PAGE's
    // failure — a defect that does not exist. The gate must say "no WebGL
    // implementation here" and pass nothing, exactly like vm-dom declines.
    const dir = project(`<html><body><canvas id="c"></canvas><script>
const gl = document.getElementById('c').getContext('webgl2');
const s = gl.createShader(gl.VERTEX_SHADER);
gl.shaderSource(s, '#version 300 es\\nvoid main(){ gl_Position = vec4(0.0); }');
gl.compileShader(s);
requestAnimationFrame(function loop(){ requestAnimationFrame(loop); });
</script></body></html>`);
    const noGlDriver = () => ({
      async launch() {
        return {};
      },
      async goto() {
        return '200';
      },
      async waitForLoadState() {},
      getErrors() {
        return [];
      },
      // The null-context browser: every evaluate sees no webgl2, and the page
      // would throw on createShader if it were driven.
      async evaluate() {
        return false;
      },
      async close() {},
    });
    const r = await runExecutionGate(dir, { entry: 'index.html', browserFactory: noGlDriver });
    expect(r.passed).toBe(true);
    expect(`${r.failureReason ?? ''} ${r.outputTail ?? ''}`).toMatch(/no WebGL implementation/i);
  }, WEBGL_TEST_TIMEOUT_MS);

  it('still judges a WebGL page when the injected browser HAS GL', async () => {
    // The control: the decline must not swallow pages a GL-capable driver CAN
    // judge. An injected driver that answers the probe with a compiled shader
    // proceeds to the normal verdict path.
    const dir = project(`<html><body><canvas id="c"></canvas><script>
const gl = document.getElementById('c').getContext('webgl2');
const s = gl.createShader(gl.VERTEX_SHADER);
gl.shaderSource(s, '#version 300 es\\nvoid main(){ gl_Position = vec4(0.0); }');
gl.compileShader(s);
requestAnimationFrame(function loop(){ requestAnimationFrame(loop); });
</script></body></html>`);
    const glDriver = () => ({
      async launch() {
        return {};
      },
      async goto() {
        return '200';
      },
      async waitForLoadState() {},
      getErrors() {
        return [];
      },
      async evaluate(script: unknown) {
        const s = String(script);
        // The supportsWebGl2 probe answers true; the liveness probe sees a
        // climbing rAF counter and no canvas problems.
        if (s.includes('COMPILE_STATUS')) return true;
        if (s.includes('nonUniformPixels')) {
          return { hasCanvas: true, nonUniformPixels: -1, glErrors: [], rafLoad0: 0, rafLoad1: 50, rafPostClick0: 50, rafPostClick1: 100 };
        }
        return undefined;
      },
      async close() {},
    });
    const r = await runExecutionGate(dir, { entry: 'index.html', browserFactory: glDriver });
    expect(`${r.failureReason ?? ''} ${r.outputTail ?? ''}`).not.toMatch(/no WebGL implementation/i);
  }, WEBGL_TEST_TIMEOUT_MS);

  it('leaves an ordinary page alone, where vm-dom DID judge it', async () => {
    // Not a WebGL page, so vm-dom judged it and this rung is not the sole
    // judge. Promoting stray console noise to a failure there would fail
    // working apps for logging.
    const dir = project(`<html><body><canvas id="c"></canvas><script>
const ctx = document.getElementById('c').getContext('2d');
console.error('a log line, not a defect');
requestAnimationFrame(function loop(){
  ctx.fillStyle = '#c33'; ctx.fillRect(0, 0, 40, 40);
  requestAnimationFrame(loop);
});
</script></body></html>`);
    const r = await runExecutionGate(dir, { entry: 'index.html' });
    expect(r.passed).toBe(true);
  }, WEBGL_TEST_TIMEOUT_MS);
});
