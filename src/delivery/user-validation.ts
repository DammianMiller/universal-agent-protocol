/**
 * user-validation: exercise the delivered artifact through the SAME CLIENT a
 * real user would use, and refuse DELIVERED until the critical paths pass.
 *
 * - browser paths: headless Chromium (cloakbrowser via WebBrowser) — real DOM
 *   interaction with console-error capture. `curl 200` does not count.
 * - http paths:    real HTTP requests against the actually-started server.
 * - cli paths:     the built artifact spawned with real argv.
 *
 * The runner interprets the declarative manifest (user-paths.ts); the model
 * never supplies harness code. Results land in agents/data/validation/latest.json
 * with a sha256 recorded in-process (getTrustedReportHash) so the acceptance
 * judge's runtime note can refuse a report the runner did not itself write —
 * the same anti-fabrication stance as the gate-integrity guard (integrity.ts).
 *
 * Availability follows the deploy-dev precedent: a missing browser marks
 * browser paths skipped (rung non-blocking) rather than failing delivery on an
 * environment gap — but the skip is loud in the report and the judge note.
 */
// SECURITY: every spawn below that runs project/model code must use
// sanitizedEnv() (secret-stripped env) — see ./sanitized-env.js.
import { sanitizedEnv } from './sanitized-env.js';
import { createHash } from 'node:crypto';
import { spawn, spawnSync, execFileSync, type SpawnSyncReturns } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';

import type { GateRung, LadderResult, LadderRunFn, RungResult } from './verifier-ladder.js';
import { findWebEntryDir, startStaticServer } from './execution-gate.js';
import {
  loadUserPaths,
  USER_PATHS_FILE,
  type UserPath,
  type UserPathsManifest,
  type UserPathsServer,
  type UserPathStep,
} from './user-paths.js';
import { assessManifestDepth, shallowDepthNote } from './journey-depth.js';

export const VALIDATION_REPORT_FILE = join('agents', 'data', 'validation', 'latest.json');
export const USER_VALIDATION_RUNG_ID = 'user-validation';

export type UserValidationMode = 'block' | 'advisory' | 'off';

export interface StepResult {
  step: string;
  ok: boolean;
  observed: string;
}

export interface PathResult {
  id: string;
  rule: string;
  client: string;
  status: 'pass' | 'fail' | 'skipped';
  steps: StepResult[];
  screenshots: string[];
}

export interface ValidationReport {
  version: 1;
  startedAt: string;
  finishedAt: string;
  manifestHash: string | null;
  results: PathResult[];
  /** pass = every path passed; fail = ≥1 failed; na = no manifest/no paths. */
  verdict: 'pass' | 'fail' | 'na';
  naReason?: string;
  browserAvailable: boolean;
  /** Source-state stamp at run time (computeTreeStamp) — a report whose stamp
   * no longer matches the tree is STALE: code changed after validation. */
  treeStamp?: string;
}

/* ------------------------------------------------------------------ trust */

let trustedReportHash: string | null = null;

export function sha256Text(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** Hash of the report THIS process last wrote via the runner. A report on
 * disk whose hash differs was not produced by the sanctioned runner this run
 * and must not be trusted for the "ALL PASSED" judge note. */
export function getTrustedReportHash(): string | null {
  return trustedReportHash;
}

/** Test seam. */
export function resetTrustedReportHash(): void {
  trustedReportHash = null;
}

/* ------------------------------------------------------- mode resolution */

/**
 * delivery.userValidation resolution — ON BY DEFAULT ('block').
 * Precedence: explicit config value > env downgrade > default.
 * UAP_USER_VALIDATION=0 downgrades block→advisory (never to off): the
 * operator out-of-band switch is the config file, and the env var is on the
 * self-protect blocklist so the model cannot persist it.
 */
export function resolveUserValidationMode(configValue: unknown, env: NodeJS.ProcessEnv = process.env): UserValidationMode {
  const cfg = typeof configValue === 'string' ? configValue.toLowerCase() : configValue;
  let mode: UserValidationMode =
    cfg === 'off' || cfg === false ? 'off'
    : cfg === 'advisory' ? 'advisory'
    : 'block';
  if (mode === 'block' && env.UAP_USER_VALIDATION === '0') mode = 'advisory';
  return mode;
}

/* ------------------------------------------------------------- adapters */

interface BrowserLike {
  goto(url: string): Promise<string>;
  getText(selector: string): Promise<string>;
  screenshot(path: string): Promise<void>;
  getErrors(): { kind: string; message: string }[];
  clearErrors(): void;
  click(selector: string): Promise<void>;
  fill(selector: string, value: string): Promise<void>;
  press(key: string): Promise<void>;
  isVisible(selector: string): Promise<boolean>;
  close(): Promise<void>;
}

async function loadBrowser(): Promise<BrowserLike | null> {
  try {
    const { WebBrowser } = await import('../browser/web-browser.js');
    const b = new WebBrowser();
    await b.launch({ headless: true });
    return b as unknown as BrowserLike;
  } catch {
    return null;
  }
}

function stepLabel(step: UserPathStep): string {
  const [k] = Object.keys(step);
  const v = (step as Record<string, unknown>)[k];
  return `${k}:${typeof v === 'object' ? JSON.stringify(v) : String(v)}`.slice(0, 160);
}

interface RunContext {
  projectRoot: string;
  baseUrl: string | null;
  shotsDir: string;
  timeoutMs: number;
  /**
   * When the static server is rooted at a SUBDIR of the project (the web
   * entry dir), this is that subdir's project-relative path ('space-shooter').
   * Hand-curated manifests written against the old project-root docroot may
   * prefix their gotos with it ('/space-shooter/index.html') — such targets
   * are normalized by stripping the prefix so both conventions resolve.
   */
  webRootPrefix?: string | null;
}

/** Strip a leading web-root prefix from a root-relative journey path. */
function stripWebRootPrefix(p: string, prefix: string | null | undefined): string {
  if (!prefix) return p;
  const clean = p.replace(/^\/+/, '');
  if (clean === prefix) return '/';
  return clean.startsWith(`${prefix}/`) ? `/${clean.slice(prefix.length + 1)}` : p;
}

export async function runBrowserPath(path: UserPath, browser: BrowserLike, ctx: RunContext): Promise<PathResult> {
  const steps: StepResult[] = [];
  const screenshots: string[] = [];
  browser.clearErrors();
  let failed = false;
  // Navigate to the declared `entry` first, so it works as the schema documents
  // ("Browser paths: entry file or route") — a path that only asserts against the
  // page should not have to repeat a `goto`. Without this the browser sat at
  // about:blank and every assertion failed confusingly. Skipped when the first
  // step is already an explicit `goto` (don't double-load), and when no entry is
  // declared (a path that navigates entirely via its own goto steps).
  const firstStepIsGoto = path.steps.length > 0 && path.steps[0].goto !== undefined;
  if (path.entry && ctx.baseUrl && !firstStepIsGoto) {
    const rel = stripWebRootPrefix(path.entry, ctx.webRootPrefix).replace(/^\.?\//, '');
    const target = /^https?:/.test(path.entry) ? path.entry : `${ctx.baseUrl}/${rel}`;
    try {
      const status = await browser.goto(target);
      const ok = status.startsWith('2') || status.startsWith('3');
      steps.push({ step: `goto ${path.entry}`, ok, observed: `HTTP ${status}` });
      failed = !ok;
    } catch (err) {
      steps.push({ step: `goto ${path.entry}`, ok: false, observed: `error: ${(err as Error).message}` });
      failed = true;
    }
  }
  for (const [i, step] of path.steps.entries()) {
    if (failed) break;
    const label = stepLabel(step);
    try {
      if (step.goto !== undefined) {
        const g = /^https?:/.test(step.goto) ? step.goto : stripWebRootPrefix(step.goto, ctx.webRootPrefix);
        const target = /^https?:/.test(g) ? g : `${ctx.baseUrl}${g.startsWith('/') ? '' : '/'}${g}`;
        const status = await browser.goto(target);
        const ok = status.startsWith('2') || status.startsWith('3');
        steps.push({ step: label, ok, observed: `HTTP ${status}` });
        failed = !ok;
      } else if (step.click !== undefined) {
        await browser.click(step.click);
        steps.push({ step: label, ok: true, observed: 'clicked' });
      } else if (step.fill !== undefined) {
        await browser.fill(step.fill.selector, step.fill.value);
        steps.push({ step: label, ok: true, observed: 'filled' });
      } else if (step.press !== undefined) {
        await browser.press(step.press);
        steps.push({ step: label, ok: true, observed: 'pressed' });
      } else if (step.wait_ms !== undefined) {
        await new Promise((r) => setTimeout(r, Math.min(step.wait_ms ?? 0, 15_000)));
        steps.push({ step: label, ok: true, observed: 'waited' });
      } else if (step.expect_visible !== undefined) {
        const vis = await browser.isVisible(step.expect_visible);
        steps.push({ step: label, ok: vis, observed: vis ? 'visible' : 'NOT visible' });
        failed = !vis;
      } else if (step.expect_text !== undefined) {
        const text = await browser.getText(step.expect_text.selector);
        let ok = true;
        if (step.expect_text.contains !== undefined) ok = text.includes(step.expect_text.contains);
        if (ok && step.expect_text.not_empty) ok = text.trim().length > 0;
        steps.push({ step: label, ok, observed: `text="${text.slice(0, 120)}"` });
        failed = !ok;
      } else if (step.expect_no_console_errors !== undefined) {
        // favicon.ico 404s are browser-request noise, not app defects — the
        // exact false-positive UAP's own static server suppresses with a 204.
        const errs = browser
          .getErrors()
          .filter((e) => e.kind === 'pageerror' || e.kind === 'console')
          .filter((e) => !e.message.includes('favicon.ico'));
        const ok = errs.length === 0;
        steps.push({ step: label, ok, observed: ok ? 'no errors' : errs.map((e) => e.message).join(' | ').slice(0, 300) });
        failed = !ok;
      } else {
        steps.push({ step: label, ok: false, observed: `step not valid for browser client` });
        failed = true;
      }
    } catch (e) {
      steps.push({ step: label, ok: false, observed: `error: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300) });
      failed = true;
    }
    // Screenshot after each interaction step (evidence trail), best-effort.
    try {
      const shot = join(ctx.shotsDir, `${path.id}-${i}.png`);
      await browser.screenshot(shot);
      screenshots.push(shot);
    } catch { /* headless screenshot unavailable — evidence degrades */ }
  }
  return { id: path.id, rule: path.rule, client: 'browser', status: failed ? 'fail' : 'pass', steps, screenshots };
}

async function runHttpPath(path: UserPath, ctx: RunContext): Promise<PathResult> {
  const steps: StepResult[] = [];
  let failed = false;
  let lastStatus = 0;
  let lastBody = '';
  for (const step of path.steps) {
    if (failed) break;
    const label = stepLabel(step);
    try {
      if (step.request !== undefined) {
        const url = `${ctx.baseUrl}${step.request.path.startsWith('/') ? '' : '/'}${step.request.path}`;
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), ctx.timeoutMs);
        try {
          const res = await fetch(url, {
            method: step.request.method,
            headers: { ...(step.request.json !== undefined ? { 'content-type': 'application/json' } : {}), ...step.request.headers },
            body: step.request.json !== undefined ? JSON.stringify(step.request.json) : undefined,
            signal: controller.signal,
          });
          lastStatus = res.status;
          lastBody = await res.text();
        } finally {
          clearTimeout(timer);
        }
        steps.push({ step: label, ok: true, observed: `HTTP ${lastStatus} ${lastBody.slice(0, 160)}` });
      } else if (step.expect_status !== undefined) {
        const ok = lastStatus === step.expect_status;
        steps.push({ step: label, ok, observed: `HTTP ${lastStatus}` });
        failed = !ok;
      } else if (step.expect_json_contains !== undefined) {
        let ok = false;
        let observed = lastBody.slice(0, 160);
        try {
          const body = JSON.parse(lastBody);
          ok = jsonContains(body, step.expect_json_contains);
        } catch {
          observed = `non-JSON body: ${observed}`;
        }
        steps.push({ step: label, ok, observed });
        failed = !ok;
      } else if (step.expect_body_matches !== undefined) {
        const ok = new RegExp(step.expect_body_matches).test(lastBody);
        steps.push({ step: label, ok, observed: lastBody.slice(0, 160) });
        failed = !ok;
      } else {
        steps.push({ step: label, ok: false, observed: 'step not valid for http client' });
        failed = true;
      }
    } catch (e) {
      steps.push({ step: label, ok: false, observed: `error: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300) });
      failed = true;
    }
  }
  return { id: path.id, rule: path.rule, client: 'http', status: failed ? 'fail' : 'pass', steps, screenshots: [] };
}

/** Deep subset match: every key/value in `expected` appears in `actual`
 * (arrays: some element matches). */
export function jsonContains(actual: unknown, expected: unknown): boolean {
  if (expected === null || typeof expected !== 'object') return actual === expected;
  if (Array.isArray(expected)) {
    return expected.every((e) => Array.isArray(actual) && actual.some((a) => jsonContains(a, e)));
  }
  if (Array.isArray(actual)) return actual.some((a) => jsonContains(a, expected));
  if (typeof actual !== 'object' || actual === null) return false;
  return Object.entries(expected as Record<string, unknown>).every(([k, v]) =>
    jsonContains((actual as Record<string, unknown>)[k], v)
  );
}

/**
 * Model-authored journeys assume `python`; plenty of minimal boxes ship only
 * `python3`. A verbatim spawn ENOENTs and the journey used to surface an
 * opaque `exit=null` — an unsatisfiable gate the agent could not diagnose.
 * Fall back `python` → `python3` on ENOENT (the journey's intent is "run this
 * Python check"; the alias is an environment detail); any other spawn failure
 * is returned as-is for the caller to report explicitly.
 */
/**
 * Tag a fallback re-spawn so journey evidence shows WHICH interpreter/file
 * actually ran (`via=tsx`, `via=strip-types`, `via=dist:dist/foo.js`), not
 * only the argv the manifest declared. Without it, a fallback that runs a
 * different file than the journey named looks identical in the report.
 */
function tagVia(r: SpawnSyncReturns<string>, tag: string): SpawnSyncReturns<string> {
  return Object.assign(r, { __via: tag }) as SpawnSyncReturns<string> & { __via: string };
}
function spawnJourneyStep(
  argv: string[],
  ctx: RunContext,
  run: { timeoutMs?: number; stdin?: string },
): SpawnSyncReturns<string> {
  // SECURITY: runCliPath's spawnSync must run with the secret-stripped env —
  // env: sanitizedEnv() is applied here so every CLI-path step (project/model
  // code) inherits no host credentials.
  const opts = {
    cwd: ctx.projectRoot,
    env: sanitizedEnv(),
    timeout: Math.min(run.timeoutMs ?? ctx.timeoutMs, 120_000),
    input: run.stdin,
    encoding: 'utf8' as const,
    shell: false as const,
  };
  const [cmd, ...rest] = argv;
  const r = spawnSync(cmd, rest, opts);
  if (r.error && (r.error as NodeJS.ErrnoException).code === 'ENOENT' && cmd === 'python') {
    const alt = spawnSync('python3', rest, opts);
    if (!alt.error) return alt;
  }
  // A .ts/.tsx journey target is a TypeScript source file: Node cannot exec
  // it directly (EACCES — no exec bit, and Node does not parse .ts without a
  // loader). Re-spawn through the project's TypeScript runner when one is
  // available (tsx, ts-node), then Node's type stripping. Last resort: the
  // project's own compiled output (npm run build → dist/) — the source tree
  // mirrors dist/ 1:1, so a journey targeting src/delivery/foo.ts can run
  // dist/delivery/foo.js when the build is current. Without these fallbacks a
  // .ts journey EACCESes on every box — an unsatisfiable gate the agent can
  // only fight (run 20260824T054426's user-path gate burned its turns there).
  // Every re-spawn is tagged (__via) so the step evidence shows WHICH
  // interpreter/file actually ran, not just the argv the manifest declared.
  if (r.error && (r.error as NodeJS.ErrnoException).code === 'EACCES' && /\.(ts|tsx)$/.test(cmd)) {
    for (const runner of ['tsx', 'ts-node']) {
      const alt = spawnSync(runner, [cmd, ...rest], opts);
      if (!alt.error) return tagVia(alt, runner);
    }
    const stripped = spawnSync(process.execPath, ['--experimental-strip-types', cmd, ...rest], opts);
    if (!stripped.error) {
      // On Node < 22.6 the flag itself is rejected ("bad option"): the spawn
      // succeeds but the run is garbage. Fall through to the dist mirror
      // instead of returning a dead end that hides the working fallback.
      if (!/bad option|unknown option/i.test(stripped.stderr ?? '')) return tagVia(stripped, 'strip-types');
    }
    // Resolve against the project root (the manifest's cwd) so absolute,
    // ./-relative and bare src/ spellings all reach the mirror; only spawn a
    // mirror that exists (a stale/missing build reports the original EACCES
    // rather than a confusing Cannot-find-module exit).
    const srcRel = relative(ctx.projectRoot, resolve(ctx.projectRoot, cmd));
    if (srcRel.startsWith('src/')) {
      const distRel = srcRel.replace(/^src\//, 'dist/').replace(/\.tsx?$/, '.js');
      if (existsSync(join(ctx.projectRoot, distRel))) {
        const viaDist = spawnSync(process.execPath, [distRel, ...rest], opts);
        if (!viaDist.error) return tagVia(viaDist, `dist:${distRel}`);
      }
    }
  }
  // A .js/.mjs journey target that is NOT executable (no exec bit) also
  // EACCESes on a direct spawn. Re-spawn through the Node binary — the
  // journey's intent is "run this script", the exec bit is an environment
  // detail (same precedent as the python→python3 fallback above).
  if (r.error && (r.error as NodeJS.ErrnoException).code === 'EACCES' && /\.(js|mjs|cjs)$/.test(cmd)) {
    const alt = spawnSync(process.execPath, [cmd, ...rest], opts);
    if (!alt.error) return alt;
  }
  return r;
}

/**
 * Model-authored cli journeys frequently write the FLAG as argv[0]
 * ("--help"): the author means "run THIS project's CLI with these flags",
 * but a verbatim spawn would exec a file named `--help` — ENOENT, the same
 * unsatisfiable-gate class the python→python3 fallback below already
 * handles. When argv[0] starts with '-' it is a flag, not an interpreter:
 * prepend the project's own CLI (package.json `bin` → dist entry) when that
 * entry exists on disk. An explicit-binary journey is returned untouched.
 * Exported for tests (this bug burned real deliver turns as the `cli-help`
 * user-path gate).
 */
export function injectCliArgv(argv: string[], projectRoot: string): { argv: string[]; injected: boolean } {
  if (argv.length === 0 || !argv[0].startsWith('-')) return { argv, injected: false };
  const cliEntry = distCliEntry(projectRoot);
  if (!cliEntry) return { argv, injected: false };
  return { argv: [process.execPath, cliEntry, ...argv], injected: true };
}

/** package.json `bin` → the project's dist CLI entry, absolute, only when it
 * exists (a missing build must NOT silently turn into a different failure). */
function distCliEntry(projectRoot: string): string | null {
  try {
    const pkg = JSON.parse(readFileSync(join(projectRoot, 'package.json'), 'utf8')) as {
      bin?: string | Record<string, string>;
    };
    const raw = typeof pkg.bin === 'string' ? pkg.bin : Object.values(pkg.bin ?? {}).find((v) => v.endsWith('.js'));
    if (!raw) return null;
    const entry = join(projectRoot, raw);
    return existsSync(entry) ? entry : null;
  } catch {
    return null;
  }
}

function runCliPath(path: UserPath, ctx: RunContext): PathResult {
  const steps: StepResult[] = [];
  let failed = false;
  let lastExit: number | null = null;
  let lastStdout = '';
  let lastStderr = '';
  let lastArgv: string[] = [];
  for (const step of path.steps) {
    if (failed) break;
    const label = stepLabel(step);
    try {
      if (step.run !== undefined) {
        lastArgv = step.run.argv;
        const injected = injectCliArgv(step.run.argv, ctx.projectRoot);
        const r = spawnJourneyStep(injected.argv, ctx, step.run);
        if (r.error) {
          // A spawn failure (ENOENT interpreter, ETIMEDOUT) used to surface
          // as an opaque `exit=null` at the NEXT step — an unsatisfiable gate
          // the agent could not diagnose. Measured on py-parse-duration
          // (2026-09-02): all three manifest journeys FAIL'd for 46 turns /
          // 38 min on a workdir whose hidden verifier passed, because the
          // box has python3 but no `python`. Name the failure at the step
          // where it happened, with the fix.
          steps.push({
            step: label,
            ok: false,
            observed:
              `spawn failed: ${r.error.message} (argv[0]='${injected.argv[0]}'` +
              `${injected.injected ? ` — injected for declared flag-first argv[0]='${step.run.argv[0]}'` : ''} — ` +
              `if ENOENT, that interpreter does not exist on this box; fix the manifest)`.slice(0, 300),
          });
          failed = true;
          break;
        }
        lastExit = r.status;
        lastStdout = r.stdout ?? '';
        lastStderr = r.stderr ?? '';
        const via = (r as SpawnSyncReturns<string> & { __via?: string }).__via;
        steps.push({
          step: label,
          ok: true,
          observed: `exit=${String(lastExit)}${injected.injected ? ' via=cli-inject' : ''}${via ? ` via=${via}` : ''} stdout=${lastStdout.slice(0, 120)}`,
        });
      } else if (step.expect_exit !== undefined) {
        const ok = lastExit === step.expect_exit;
        // pytest exit 5 = "no tests collected". Against a plain-script
        // in-repo gate (the real-gate suites' convention) a
        // `pytest file.py` journey can NEVER pass — say so, so the agent
        // rewrites the manifest to run the file directly instead of
        // fighting collection for dozens of turns.
        const noTestsHint =
          !ok && lastExit === 5 && lastArgv.includes('pytest')
            ? ' (pytest collected no tests — if the target is a plain script, run it directly: ["python3", "file.py"])'
            : '';
        steps.push({ step: label, ok, observed: `exit=${String(lastExit)}${noTestsHint}` });
        failed = !ok;
      } else if (step.expect_stdout_matches !== undefined) {
        // 'm' flag: ^/$ anchor per LINE. CLI stdout virtually always ends in a
        // newline (console.log / print), and in JS /^2$/ does NOT match "2\n" —
        // without the flag every anchored journey pattern false-FAILs against
        // output that visibly matches. Measured live (statlib, 2026-08-13): a
        // functionally perfect delivery burned its turns on five journeys all
        // reporting `expect_stdout_matches:^2$ → 2`.
        const ok = new RegExp(step.expect_stdout_matches, 'm').test(lastStdout);
        steps.push({ step: label, ok, observed: lastStdout.slice(0, 160) });
        failed = !ok;
      } else if (step.expect_stderr_matches !== undefined) {
        const ok = new RegExp(step.expect_stderr_matches, 'm').test(lastStderr);
        steps.push({ step: label, ok, observed: lastStderr.slice(0, 160) });
        failed = !ok;
      } else {
        steps.push({ step: label, ok: false, observed: 'step not valid for cli client' });
        failed = true;
      }
    } catch (e) {
      steps.push({ step: label, ok: false, observed: `error: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300) });
      failed = true;
    }
  }
  return { id: path.id, rule: path.rule, client: 'cli', status: failed ? 'fail' : 'pass', steps, screenshots: [] };
}

/* ------------------------------------------------------ server lifecycle */

interface ManagedServer {
  baseUrl: string;
  close: () => void;
}

async function startManifestServer(srv: UserPathsServer, projectRoot: string): Promise<ManagedServer | null> {
  // Mined manifests routinely put the WHOLE command line in `command`
  // ("python3 -m http.server 3001") — spawning that verbatim ENOENTs on a
  // binary literally named "python3 -m http.server 3001". When no separate
  // args were declared, split on whitespace (manifest authors needing shell
  // quoting can use args[]).
  const declaredArgs = srv.args ?? [];
  const parts = declaredArgs.length === 0 ? srv.command.trim().split(/\s+/) : [srv.command];
  const cmd = parts[0];
  const args = declaredArgs.length === 0 ? parts.slice(1) : declaredArgs;
  const child = spawn(cmd, args, {
    cwd: projectRoot,
    // SECURITY: manifest servers run project/model code — base the env on the
    // secret-stripped sanitizedEnv() (host credentials must not leak to the
    // child); srv.env overrides still apply on top.
    env: { ...sanitizedEnv(), ...srv.env } as NodeJS.ProcessEnv,
    stdio: 'ignore',
    detached: false,
  });
  // A spawn failure (bad binary) fires 'error' asynchronously; without a
  // listener Node treats it as an UNCAUGHT EXCEPTION and kills the whole
  // deliver process (run E, 2026-07-17 — the mission died on epic 1's first
  // gate ladder). Swallow it: exitCode goes non-null and the bring-up loop
  // below returns null, falling back to the built-in static server.
  let spawnFailed = false;
  child.on('error', () => {
    spawnFailed = true;
  });
  const baseUrl = `http://127.0.0.1:${srv.port}`;
  const deadline = Date.now() + (srv.readyTimeoutMs ?? 30_000);
  const readyUrl = `${baseUrl}${srv.readyPath ?? '/'}`;
  while (Date.now() < deadline) {
    if (spawnFailed || child.exitCode !== null) return null; // died during bring-up
    try {
      await fetch(readyUrl, { signal: AbortSignal.timeout(1_000) });
      return { baseUrl, close: () => { try { child.kill(); } catch { /* already gone */ } } };
    } catch {
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  try { child.kill(); } catch { /* already gone */ }
  return null;
}

/* ------------------------------------------------------------ main entry */

export interface RunUserValidationOptions {
  timeoutMs?: number;
  /** Test seam: replace the browser loader. */
  browserLoader?: () => Promise<BrowserLike | null>;
}

/**
 * Local resources referenced by the web root's HTML that do not exist on
 * disk. Run V (octopus variant, 2026-07-18): index.html referenced styles.css
 * and main.js the model never wrote; every journey failed on
 * "Failed to load resource ... 404" WITHOUT the URL, and the executor burned
 * two full attempts re-reading files that were individually fine. This names
 * the missing files deterministically before any browser launches.
 */
export function findMissingHtmlResources(webRoot: string): { html: string; missing: string[] }[] {
  const out: { html: string; missing: string[] }[] = [];
  let entries: string[];
  try {
    entries = readdirSync(webRoot).filter((f) => f.toLowerCase().endsWith('.html')).slice(0, 8);
  } catch {
    return out;
  }
  for (const html of entries) {
    let text: string;
    try {
      text = readFileSync(join(webRoot, html), 'utf8');
    } catch {
      continue;
    }
    const missing = new Set<string>();
    for (const m of text.matchAll(/(?:src|href)\s*=\s*(?:"([^"]+)"|'([^']+)')/gi)) {
      const raw = (m[1] ?? m[2] ?? '').trim();
      if (!raw || /^(?:https?:)?\/\//i.test(raw)) continue;
      if (/^(?:data:|mailto:|javascript:|tel:|#)/i.test(raw)) continue;
      if (raw.includes('{') || raw.includes('$')) continue; // template placeholder
      const clean = raw.split(/[?#]/)[0].replace(/^\.?\//, '');
      if (!clean || clean.endsWith('/')) continue;
      if (!existsSync(join(webRoot, clean))) missing.add(clean);
    }
    if (missing.size > 0) out.push({ html, missing: [...missing].sort() });
  }
  return out;
}

export async function runUserValidation(
  projectRoot: string,
  opts: RunUserValidationOptions = {}
): Promise<ValidationReport> {
  const startedAt = new Date().toISOString();
  const timeoutMs = opts.timeoutMs ?? 20_000;
  const loaded = loadUserPaths(projectRoot);

  const finish = (report: Omit<ValidationReport, 'startedAt' | 'finishedAt' | 'treeStamp'>): ValidationReport => {
    const full: ValidationReport = {
      ...report,
      startedAt,
      finishedAt: new Date().toISOString(),
      treeStamp: computeTreeStamp(projectRoot),
    };
    try {
      const file = join(projectRoot, VALIDATION_REPORT_FILE);
      mkdirSync(join(projectRoot, 'agents', 'data', 'validation'), { recursive: true });
      const text = JSON.stringify(full, null, 2) + '\n';
      writeFileSync(file, text, 'utf8');
      trustedReportHash = sha256Text(text);
    } catch {
      trustedReportHash = null; // report unwritable — note stays untrusted
    }
    return full;
  };

  if (!loaded) {
    return finish({
      version: 1, manifestHash: null, results: [], verdict: 'na',
      naReason: `no ${USER_PATHS_FILE} manifest`, browserAvailable: false,
    });
  }
  if (!loaded.ok || !loaded.manifest) {
    return finish({
      version: 1, manifestHash: null,
      results: [{
        id: 'manifest', rule: 'manifest must be valid', client: 'cli', status: 'fail',
        steps: loaded.errors.map((e) => ({ step: 'validate', ok: false, observed: e })), screenshots: [],
      }],
      verdict: 'fail', browserAvailable: false,
    });
  }

  const manifest: UserPathsManifest = loaded.manifest;
  const manifestHash = sha256Text(JSON.stringify(manifest));
  if (manifest.paths.length === 0) {
    return finish({
      version: 1, manifestHash, results: [], verdict: 'na',
      naReason: 'manifest has no paths', browserAvailable: false,
    });
  }

  const shotsDir = join(projectRoot, 'agents', 'data', 'validation', 'shots');
  mkdirSync(shotsDir, { recursive: true });

  const needsBrowser = manifest.paths.some((p) => p.client === 'browser');
  const needsServer = manifest.paths.some((p) => p.client === 'http') || manifest.server !== undefined;

  let managed: ManagedServer | null = null;
  let staticServer: { url: string; close: () => void } | null = null;
  let webRootPrefix: string | null = null;
  let browser: BrowserLike | null = null;
  const results: PathResult[] = [];

  try {
    if (needsServer && manifest.server) {
      managed = await startManifestServer(manifest.server, projectRoot);
    }
    if (needsBrowser) {
      browser = await (opts.browserLoader ?? loadBrowser)();
      if (!managed && !staticServer) {
        // Serve the directory that actually CONTAINS the web entry (parity with
        // the execution gate): journeys goto "/" — rooting the server at the
        // project root 404s every path when index.html lives in a subdir
        // (space-shooter/index.html; octopus_invaders_v3, 2026-07-16), which
        // makes the final epic's user-path gate structurally unpassable.
        try {
          const webRoot = findWebEntryDir(projectRoot) ?? projectRoot;
          if (webRoot !== projectRoot) {
            webRootPrefix = relative(projectRoot, webRoot).split(sep).join('/');
          }
          staticServer = await startStaticServer(webRoot);
        } catch { staticServer = null; }
      }
    }

    // Deterministic resource-integrity pre-check: a missing script/stylesheet
    // fails journeys with an anonymous 404 — name the files up front so the
    // executor's next turn is a fix, not an investigation.
    if (needsBrowser) {
      try {
        const integrityRoot = findWebEntryDir(projectRoot) ?? projectRoot;
        for (const broken of findMissingHtmlResources(integrityRoot)) {
          results.push({
            id: `resource-integrity-${broken.html}`,
            rule: 'every local script/stylesheet referenced by the HTML must exist on disk',
            client: 'cli',
            status: 'fail',
            steps: [{
              step: `check ${broken.html}`,
              ok: false,
              observed: `MISSING local resources referenced by ${broken.html}: ${broken.missing.join(', ')} — each reference 404s in the browser. Create these files (or fix the references).`,
            }],
            screenshots: [],
          });
        }
      } catch { /* pre-check is best-effort; journeys still run */ }
    }

    for (const path of manifest.paths) {
      if (path.client === 'browser') {
        if (!browser) {
          results.push({
            id: path.id, rule: path.rule, client: 'browser', status: 'skipped',
            steps: [{ step: 'launch-browser', ok: false, observed: 'headless browser unavailable in this environment' }],
            screenshots: [],
          });
          continue;
        }
        // startStaticServer's `url` includes its own entry path (…/index.html),
        // so using it verbatim as the base doubled the path for a `goto`
        // ("…/index.html/rubiks-cube/index.html" → 404). Use the ORIGIN so
        // absolute gotos resolve against the served root (matches visual-gate).
        let base = managed?.baseUrl ?? null;
        if (!base && staticServer?.url) {
          try { base = new URL(staticServer.url).origin; } catch { base = staticServer.url; }
        }
        results.push(await runBrowserPath(path, browser, { projectRoot, baseUrl: base, shotsDir, timeoutMs, webRootPrefix }));
      } else if (path.client === 'http') {
        if (!managed) {
          results.push({
            id: path.id, rule: path.rule, client: 'http', status: 'fail',
            steps: [{ step: 'server', ok: false, observed: manifest.server ? 'server failed to become ready' : `http paths need a "server" entry in ${USER_PATHS_FILE}` }],
            screenshots: [],
          });
          continue;
        }
        results.push(await runHttpPath(path, { projectRoot, baseUrl: managed.baseUrl, shotsDir, timeoutMs }));
      } else {
        results.push(runCliPath(path, { projectRoot, baseUrl: null, shotsDir, timeoutMs }));
      }
    }
  } finally {
    try { await browser?.close(); } catch { /* already closed */ }
    managed?.close();
    staticServer?.close();
  }

  const anyFail = results.some((r) => r.status === 'fail');
  const allSkipped = results.length > 0 && results.every((r) => r.status === 'skipped');
  // In a decomposed epic mission the whole-mission user journeys can only pass
  // once the FINAL epic assembles the app — so an EARLY epic failing them is
  // "not-ready", not a defect. Gating every epic on the finished app makes the
  // first epic (e.g. structure/CSS) unsatisfiable and freezes phaseIndex at 0
  // (octopus_invaders_v3, 2026-07-16). When the epic controller marks a
  // non-final epic (UAP_EPIC_NONFINAL=1), report NA (loud, non-blocking) instead
  // of FAIL so the epic converges on its own scoped gates; the final epic runs
  // the journeys for real.
  const nonFinalEpic = process.env.UAP_EPIC_NONFINAL === '1';
  const verdict = anyFail ? (nonFinalEpic ? 'na' : 'fail') : allSkipped ? 'na' : 'pass';
  return finish({
    version: 1, manifestHash, results,
    verdict,
    naReason: nonFinalEpic && anyFail
      ? 'non-final epic — whole-mission journeys deferred to the final epic (not-ready, not a defect)'
      : allSkipped ? 'all paths skipped (browser unavailable)' : undefined,
    browserAvailable: browser !== null,
  });
}

/* ------------------------------------------------------------- freshness */

const STAMP_SKIP_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', 'out', 'coverage', 'agents', '.uap',
  '.worktrees', 'vendor', 'target', '__pycache__',
]);
const STAMP_SRC_RE = /\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|rb|java|c|cc|cpp|h|hpp|cs|php|html|css|vue|svelte)$/i;

/**
 * Stamp of the current source state. Git-backed when possible (HEAD +
 * porcelain status + diff hashes), so ANY tracked edit changes the stamp;
 * non-git projects fall back to a bounded newest-source-mtime scan.
 */
export function computeTreeStamp(projectRoot: string): string {
  try {
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: projectRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const status = execFileSync('git', ['status', '--porcelain=v1'], { cwd: projectRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 8_000_000 });
    // Exclude UAP's own artifacts (the validation report/screenshots, run
    // state) — writing the report must not invalidate the stamp it carries.
    // Manifest edits are caught separately via the report's manifestHash.
    const relevant = status
      .split('\n')
      .filter((line: string) => {
        const path = line.slice(3);
        return line.trim() !== '' && !path.startsWith('agents/') && !path.startsWith('.uap/');
      })
      .join('\n');
    const diff = execFileSync('git', ['diff', 'HEAD', '--', '.', ':(exclude)agents', ':(exclude).uap'], { cwd: projectRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 32_000_000 });
    return `git:${head}:${sha256Text(relevant + '\u0000' + diff)}`;
  } catch {
    // Non-git fallback: newest source mtime, bounded walk (depth 6).
    let newest = 0;
    const walk = (dir: string, depth: number): void => {
      if (depth > 6) return;
      let entries: string[];
      try { entries = readdirSync(dir); } catch { return; }
      for (const name of entries) {
        if (name.startsWith('.') || STAMP_SKIP_DIRS.has(name)) continue;
        const abs = join(dir, name);
        try {
          const st = statSync(abs);
          if (st.isDirectory()) walk(abs, depth + 1);
          else if (STAMP_SRC_RE.test(name) && st.mtimeMs > newest) newest = st.mtimeMs;
        } catch { /* transient */ }
      }
    };
    walk(projectRoot, 0);
    return `mtime:${Math.floor(newest)}`;
  }
}

export type UserValidationFreshness =
  | { status: 'na'; reason: string }
  | { status: 'missing' }
  | { status: 'stale' }
  | { status: 'fresh-pass'; report: ValidationReport }
  | { status: 'fresh-fail'; report: ValidationReport };

/**
 * Can the session claim "done" on the strength of the existing report?
 * fresh-pass = report matches the CURRENT tree and all paths passed.
 * Anything else means the gate must (re)run before a done-claim stands.
 */
export function checkUserValidationFreshness(projectRoot: string): UserValidationFreshness {
  const manifest = loadUserPaths(projectRoot);
  if (!manifest) return { status: 'na', reason: `no ${USER_PATHS_FILE} manifest` };
  if (manifest.ok && manifest.manifest && manifest.manifest.paths.length === 0) {
    return { status: 'na', reason: 'manifest has no paths' };
  }
  const file = join(projectRoot, VALIDATION_REPORT_FILE);
  if (!existsSync(file)) return { status: 'missing' };
  let report: ValidationReport;
  try {
    report = JSON.parse(readFileSync(file, 'utf8')) as ValidationReport;
  } catch {
    return { status: 'missing' };
  }
  if (!report.treeStamp || report.treeStamp !== computeTreeStamp(projectRoot)) return { status: 'stale' };
  // A changed manifest invalidates the report even when source is untouched —
  // new/edited journeys have not been proven yet.
  const currentManifestHash = manifest.ok && manifest.manifest ? sha256Text(JSON.stringify(manifest.manifest)) : null;
  if (currentManifestHash !== report.manifestHash) return { status: 'stale' };
  if (report.verdict === 'fail') return { status: 'fresh-fail', report };
  return { status: 'fresh-pass', report };
}

/* --------------------------------------------------------- ladder wiring */

/** Synthesize the terminal user-validation rung. `required` mirrors the
 * resolved mode: block ⇒ required, advisory ⇒ optional. */
export function synthesizeUserValidationRung(mode: UserValidationMode): GateRung | null {
  if (mode === 'off') return null;
  return {
    id: USER_VALIDATION_RUNG_ID,
    name: `User-path validation (real client${mode === 'advisory' ? ', advisory' : ''})`,
    command: 'user-validation', // executed in-process by the injected runner
    args: [],
    required: mode === 'block',
    timeoutMs: 300_000,
    tier: 'final',
  };
}

/**
 * LadderRunFn for the 'final' tier: runs the validation in-process (never
 * spawning model-writable code) and maps the report onto rung results.
 * Skipped-not-failed when every path was environment-skipped, mirroring the
 * deploy-dev docker-unavailable behavior.
 */
/** A failed step reached only after the journey performed an interaction. */
function failedAfterInteraction(r: PathResult): boolean {
  const firstFail = r.steps.findIndex((s) => !s.ok);
  if (firstFail < 0) return false;
  return r.steps
    .slice(0, firstFail)
    .some((s) => /\b(clicked|pressed|filled)\b/i.test(s.observed ?? ''));
}

/**
 * Choose the feedback that names the CAUSE, not just the symptom.
 *
 * A weak model acts on what the gate tells it. "expect_visible:#hud → NOT
 * visible" describes the symptom, and the reasonable response to it is to
 * restructure the HUD — which is exactly what happened live (Octopus Invaders,
 * 2026-08-01): a rewrite dropped `window.addEventListener('load', () =>
 * Game.init())`, and across four turns the model rebuilt HUD markup while the
 * real defect was one missing line. The artifact had been fully working two
 * turns earlier.
 *
 * The discriminator is breadth. One broken handler breaks one journey; a
 * missing entry point breaks EVERY journey that depends on an interaction,
 * because none of the handlers were ever attached. So when all of them fail
 * that way — and there is more than one, since a single failure is not evidence
 * of a common cause — say so.
 */
export function selectTransitionHint(failedPaths: readonly PathResult[]): string {
  const notVisibleAfterInteraction = (r: PathResult): boolean =>
    failedAfterInteraction(r) &&
    /not visible/i.test(r.steps.find((s) => !s.ok)?.observed ?? '');

  const interactive = failedPaths.filter(notVisibleAfterInteraction);
  if (interactive.length === 0) return '';

  // Count only browser journeys toward the "everything is dead" claim. A
  // failing cli/http path says nothing about browser bootstrap, and letting one
  // suppress the hint (or, worse, letting a mixed failure set assert that every
  // journey failed "the same way") is how a confident hint becomes a wrong one.
  const browserPaths = failedPaths.filter((r) => r.client === 'browser');
  const allInteractionsDead =
    interactive.length >= 2 && interactive.length === browserPaths.length;

  return allInteractionsDead
    ? '\nHINT: EVERY journey that depends on an interaction failed the same way. That is rarely ' +
        'several broken handlers — it is usually ONE missing entry point, so none of them were ever ' +
        'attached. Check that something actually CALLS your init/start function at top level (e.g. ' +
        "window.addEventListener('load', () => App.init()) or a direct App.init() call). A module that " +
        'only DEFINES an init and never invokes it parses cleanly, logs no errors, and does nothing — ' +
        'so every element those handlers would reveal stays hidden. Verify the entry point BEFORE ' +
        'rewriting the elements themselves.'
    : '\nHINT: an element is expected visible only AFTER a click/keypress but never appeared — the handler ' +
        'for that interaction MUST reveal it (set style.display, toggle a CSS class, or add it to the DOM). Build ' +
        'the state transition; do not just place a hidden element on the page.';
}

export function createUserValidationRunner(runOpts: RunUserValidationOptions = {}): LadderRunFn {
  return async (rungs: GateRung[], projectRoot: string): Promise<LadderResult> => {
    const rung = rungs.find((r) => r.id === USER_VALIDATION_RUNG_ID) ?? rungs[0];
    const started = Date.now();
    const report = await runUserValidation(projectRoot, runOpts);
    const failedPaths = report.results.filter((r) => r.status === 'fail');
    const passed = report.verdict === 'pass' || report.verdict === 'na';
    const skipped = report.verdict === 'na';
    const detail = report.results
      .map((r) => `${r.status.toUpperCase()} ${r.id}: ${r.rule}${r.status === 'fail' ? ` — ${r.steps.find((s) => !s.ok)?.step ?? ''} → ${r.steps.find((s) => !s.ok)?.observed ?? ''}` : ''}`)
      .join('\n');
    // A bare Playwright timeout is not actionable for a small model, so name
    // the likely fix. selectTransitionHint decides WHICH fix to name — the
    // handler, or the entry point that would have attached every handler.
    const transitionHint = selectTransitionHint(failedPaths);
    const result: RungResult = {
      id: rung.id,
      name: rung.name,
      // NA counts as passed (skipped-not-failed, the deploy-dev precedent):
      // a required rung with no applicable paths must not fail the aggregate.
      passed,
      skipped,
      exitCode: passed ? 0 : 1,
      // A failing user path is a REAL gate failure (the artifact is broken for
      // a user), not infra — 'exit' maps it to verify RC 1, the only code the
      // stop hook hard-blocks on.
      ...(passed ? {} : { failureReason: 'exit' as const }),
      durationMs: Date.now() - started,
      outputTail:
        (report.verdict === 'na' ? `NA: ${report.naReason ?? ''}\n` : '') +
        detail +
        (passed
          ? ''
          : `\nThe artifact does not work for a real user on these journeys. Fix the artifact so they pass; the manifest is ${USER_PATHS_FILE}.${transitionHint}`),
    };
    return {
      passed: passed || !rung.required,
      score: passed ? 1 : Math.max(0, 1 - failedPaths.length / Math.max(1, report.results.length)),
      results: [result],
      feedback: passed
        ? ''
        : `User-path validation FAILED — the artifact does not work for a real user:\n${detail}\nFix the artifact so these journeys pass; the manifest is ${USER_PATHS_FILE}.`,
    };
  };
}

/* --------------------------------------------------------- judge support */

export interface UserPathsNote {
  note: string;
  trusted: boolean;
  /**
   * True when a PASSING report rests on shallow journeys only — no journey
   * performs a state-changing interaction with a subsequent assertion
   * (journey-depth.ts; the rubiks-cube-onvukh measured failure). Advisory
   * here; the delivery-evidence gate makes the blocking decision.
   */
  shallow?: boolean;
  /** Structured fields for the delivery-evidence gate (B/D): the report's
   * verdict and the manifest's depth rollup, when both are readable. */
  verdict?: 'pass' | 'fail' | 'na';
  depth?: import('./journey-depth.js').ManifestDepth;
  /** True when the manifest on disk changed after the validated run — the
   * depth rollup was withheld; the remediation is re-running validation. */
  stale?: boolean;
}

/**
 * Build the acceptance-judge runtime note from the on-disk report, refusing
 * to vouch for a report the in-process runner did not write (hash mismatch ⇒
 * fabricated/stale ⇒ say so to the judge instead of staying silent).
 */
export function buildUserPathsNote(projectRoot: string): UserPathsNote | null {
  const file = join(projectRoot, VALIDATION_REPORT_FILE);
  if (!existsSync(file)) return null;
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  const trusted = trustedReportHash !== null && sha256Text(text) === trustedReportHash;
  if (!trusted) {
    return {
      note: 'A user-validation report exists but was NOT produced by the sanctioned runner this run — treat it as unverified.',
      trusted: false,
    };
  }
  try {
    const report = JSON.parse(text) as ValidationReport;
    // Depth is computed from the LIVE manifest, but the report is pinned to
    // the manifest the sanctioned runner RAN (manifestHash). A manifest
    // edited after the run — e.g. never-executed click steps appended to a
    // passing shallow manifest — must not be able to mint a deep-journeys
    // basis for the evidence gate (correctness-review finding 1): on hash
    // mismatch the depth rollup is withheld and the note says the journey
    // evidence is stale.
    const live = loadUserPaths(projectRoot);
    const manifestFresh = Boolean(
      live?.ok &&
        live.manifest &&
        report.manifestHash !== null &&
        sha256Text(JSON.stringify(live.manifest)) === report.manifestHash
    );
    const depth = manifestFresh && live?.manifest ? assessManifestDepth(live.manifest) : undefined;
    const staleManifest = Boolean(live?.ok && live.manifest && !manifestFresh);
    const staleClause = staleManifest
      ? ' The manifest CHANGED since this validation ran — the journey evidence is STALE; rerun user validation before trusting it.'
      : '';
    if (report.verdict === 'pass') {
      const base = `User-path validation ALL PASSED (${report.results.length} real-client journeys) — treat user-facing requirements covered by these paths as objectively verified.${staleClause}`;
      // Journey-depth enforcement (A2): the runner honestly executes whatever
      // the manifest declares, and the manifest is MODEL-AUTHORED — a pass on
      // load-only journeys is not behavioral verification. Read the manifest
      // and say so when nothing deep ran (rubiks-cube-onvukh, 2026-09-24).
      if (depth && depth.total > 0 && depth.deep === 0) {
        return { note: `${base} ${shallowDepthNote(depth)}`, trusted: true, shallow: true, verdict: 'pass', depth };
      }
      return { note: base, trusted: true, verdict: 'pass', ...(depth ? { depth } : {}), ...(staleManifest ? { stale: true } : {}) };
    }
    if (report.verdict === 'fail') {
      const failed = report.results.filter((r) => r.status === 'fail').map((r) => `${r.id} (${r.rule})`).join('; ');
      return { note: `User-path validation FAILED: ${failed} — the artifact does not work for a real user on these journeys.${staleClause}`, trusted: true, verdict: 'fail', ...(depth ? { depth } : {}), ...(staleManifest ? { stale: true } : {}) };
    }
    return { note: `User-path validation: not applicable (${report.naReason ?? 'no user-facing surface'}).`, trusted: true, verdict: 'na', ...(depth ? { depth } : {}) };
  } catch {
    return null;
  }
}
