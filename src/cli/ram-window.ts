/**
 * `uap ramwindow` — serialize big-RAM fleet operations against live host memory.
 *
 * Two kernel OOMs on 2026-12-01 (a 131 GB basalt teacher under
 * uap-deepseek41-server.service at 11:56, and user-session kills at 20:54)
 * share one root cause: the resident FN default arm holds ~76 GB RSS while
 * teacher arms need 131–155 GB, and the only serialization was a manual
 * "wait for a RAM window" check. This broker makes that check mandatory,
 * locked, and crash-safe:
 *
 *   claim   — grant a window only when MemAvailable covers need + margin;
 *             optionally park the FN arm (operator-confirmed per event)
 *   release — free the window, restoring any parked posture
 *   status  — lock holder, current headroom, FN posture
 *
 * The claim fails CLOSED: without enough headroom nothing starts, and the
 * exact GB gap is printed instead of a vague refusal.
 */

import chalk from 'chalk';
import { execFileSync } from 'child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'fs';
import { dirname, join } from 'path';
import { hostRssMiB, isUnitActive, unitCgroupPids } from '../placement/probes.js';

/** Default safety margin between a claim's need and MemAvailable. */
export const DEFAULT_MARGIN_GIB = 25;
/** Teacher units with their measured host-RAM requirement (GiB). */
export const TEACHER_UNITS: Record<string, number> = {
  'uap-infernix-27b-server.service': 155,
  'uap-deepseek41-server.service': 135,
};
const FN_UNIT = 'uap-basalt-fn-server.service';
const FN_CONFIG_PATH = join(process.env.HOME ?? '', 'dev/basalt/basalt-fn.json');
const PARALLEL_ENV_PATH = join(process.env.HOME ?? '', '.config/uap/parallel.env');
const FN_PARALLEL_KEY = 'UAP_PARALLEL_BASALT_FN';
const FN_PARK_PARALLEL = '2';
const LOCK_STALE_MS = 6 * 60 * 60 * 1000;

export interface MemInfoKiB {
  availableKiB: number;
  totalKiB: number;
}

/** Parse /proc/meminfo content into the two fields we gate on. Null when unreadable. */
export function parseMeminfoKiB(text: string): MemInfoKiB | null {
  const avail = text.match(/^MemAvailable:\s+(\d+)\s+kB$/m);
  const total = text.match(/^MemTotal:\s+(\d+)\s+kB$/m);
  if (!avail || !total) return null;
  return { availableKiB: Number(avail[1]), totalKiB: Number(total[1]) };
}

export interface ClaimInput {
  availableMiB: number;
  needGiB: number;
  marginGiB: number;
  /** Host RSS the FN arm would give up if parked (0 when it is not running). */
  fnFreeableMiB: number;
  confirmPark: boolean;
  /** True when a park is already active (its freed RAM is already in available). */
  parked: boolean;
}

export type ClaimDecision =
  | { action: 'grant' }
  | { action: 'refuse'; reason: string; gapMiB: number }
  | { action: 'need-confirmation'; reason: string }
  | { action: 'park' };

/** Pure claim arithmetic: grant, refuse with the gap, or demand the operator's park confirmation. */
export function evaluateClaim(input: ClaimInput): ClaimDecision {
  const requiredMiB = (input.needGiB + input.marginGiB) * 1024;
  const withPark = input.parked ? input.availableMiB : input.availableMiB + input.fnFreeableMiB;
  if (input.availableMiB >= requiredMiB) return { action: 'grant' };
  if (input.fnFreeableMiB <= 0 || input.parked) {
    return {
      action: 'refuse',
      reason: `MemAvailable ${mibToGiBStr(input.availableMiB)} < required ${mibToGiBStr(requiredMiB)} (need ${input.needGiB}G + margin ${input.marginGiB}G)`,
      gapMiB: requiredMiB - input.availableMiB,
    };
  }
  if (withPark >= requiredMiB) {
    if (!input.confirmPark) {
      return {
        action: 'need-confirmation',
        reason:
          `short by ${mibToGiBStr(requiredMiB - input.availableMiB)}; parking the FN arm ` +
          `(frees ~${mibToGiBStr(input.fnFreeableMiB)}) would close the gap — re-run with --confirm-fn-park after the operator approves`,
      };
    }
    return { action: 'park' };
  }
  return {
    action: 'refuse',
    reason: `even with the FN arm parked (${mibToGiBStr(withPark)} effective) < required ${mibToGiBStr(requiredMiB)}`,
    gapMiB: requiredMiB - withPark,
  };
}

function mibToGiBStr(miB: number): string {
  return `${(miB / 1024).toFixed(1)}G`;
}

// ---------------------------------------------------------------------------
// State file (crash-safe: atomic write, conservative restore)
// ---------------------------------------------------------------------------

export interface RamWindowState {
  label: string;
  needGiB: number;
  parked: boolean;
  claimedAt: string;
  /** Previous UAP_PARALLEL_BASALT_FN value, present only while parked. */
  parallelBackup?: string;
}

function isRamWindowState(v: unknown): v is RamWindowState {
  if (typeof v !== 'object' || v === null) return false;
  const o = v as Record<string, unknown>;
  return (
    typeof o.label === 'string' &&
    typeof o.needGiB === 'number' &&
    typeof o.parked === 'boolean' &&
    typeof o.claimedAt === 'string' &&
    (o.parallelBackup === undefined || typeof o.parallelBackup === 'string')
  );
}

export function readWindowState(path: string): RamWindowState | null {
  if (!existsSync(path)) return null;
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf-8'));
    return isRamWindowState(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function writeWindowState(path: string, state: RamWindowState | null): void {
  if (state === null) {
    rmSync(path, { force: true });
    return;
  }
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n');
  renameSync(tmp, path);
}

// ---------------------------------------------------------------------------
// Advisory lock (mkdirSync-atomic with stale steal — placement/ledger pattern)
// ---------------------------------------------------------------------------

export function acquireWindowLock(dir: string): boolean {
  const lock = join(dir, 'ram-window.lock');
  mkdirSync(dir, { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      mkdirSync(lock);
      return true;
    } catch {
      const age = Date.now() - statSync(lock).mtimeMs;
      if (attempt === 0 && age > LOCK_STALE_MS) {
        rmSync(lock, { recursive: true, force: true });
        continue;
      }
      return false;
    }
  }
  return false;
}

export function releaseWindowLock(dir: string): void {
  rmSync(join(dir, 'ram-window.lock'), { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
// FN park / restore
// ---------------------------------------------------------------------------

export interface FnParkPaths {
  configPath: string;
  parallelEnvPath: string;
}

function defaultFnParkPaths(): FnParkPaths {
  return { configPath: FN_CONFIG_PATH, parallelEnvPath: PARALLEL_ENV_PATH };
}

/** Flip resident-experts off in the FN engine config, backing up the original once. */
export function parkFnConfig(configPath: string): boolean {
  const backup = `${configPath}.ram-window-bak`;
  if (!existsSync(configPath)) return false;
  if (!existsSync(backup)) writeFileSync(backup, readFileSync(configPath, 'utf-8'));
  const parsed: unknown = JSON.parse(readFileSync(backup, 'utf-8'));
  if (typeof parsed !== 'object' || parsed === null) return false;
  const doc = parsed as Record<string, unknown>;
  const engine =
    typeof doc.engine === 'object' && doc.engine !== null
      ? (doc.engine as Record<string, unknown>)
      : {};
  engine['resident-experts'] = false;
  doc.engine = engine;
  writeFileSync(configPath, JSON.stringify(doc, null, 2) + '\n');
  return true;
}

/** Rewrite the tuner env file's FN level, returning the previous raw value. */
export function parkFnParallel(envPath: string): string | undefined {
  if (!existsSync(envPath)) return undefined;
  const lines = readFileSync(envPath, 'utf-8').split('\n');
  const idx = lines.findIndex((l) => l.startsWith(`${FN_PARALLEL_KEY}=`));
  if (idx === -1) return undefined;
  const previous = lines[idx].slice(FN_PARALLEL_KEY.length + 1);
  lines[idx] = `${FN_PARALLEL_KEY}=${FN_PARK_PARALLEL}`;
  writeFileSync(envPath, lines.join('\n'));
  return previous;
}

export function restoreFnParallel(envPath: string, previous: string | undefined): void {
  if (!existsSync(envPath) || previous === undefined) return;
  const lines = readFileSync(envPath, 'utf-8').split('\n');
  const idx = lines.findIndex((l) => l.startsWith(`${FN_PARALLEL_KEY}=`));
  if (idx === -1) return;
  lines[idx] = `${FN_PARALLEL_KEY}=${previous}`;
  writeFileSync(envPath, lines.join('\n'));
}

function systemctlUser(args: string[]): void {
  execFileSync('systemctl', ['--user', ...args], { stdio: 'pipe' });
}

/** Park the FN arm (low-RAM posture). Returns the state delta to persist.
 * Refuses when the FN unit is not the active arm: the :8080 backends are
 * mutually exclusive, so restarting a non-serving FN unit would STEAL the
 * port from whatever arm the operator currently has live. */
export function parkFnArm(paths: FnParkPaths = defaultFnParkPaths()): { parallelBackup?: string } {
  if (!isUnitActive(FN_UNIT)) {
    throw new Error(`${FN_UNIT} is not active — nothing to park (another arm owns :8080; not stealing it)`);
  }
  const configOk = parkFnConfig(paths.configPath);
  const parallelBackup = parkFnParallel(paths.parallelEnvPath);
  if (!configOk && parallelBackup === undefined) {
    throw new Error(`FN park found nothing to change: ${paths.configPath} missing and no ${FN_PARALLEL_KEY} line`);
  }
  systemctlUser(['restart', FN_UNIT]);
  return { parallelBackup };
}

/** Restore the FN arm to its pre-park posture (hard restart — panel switches no-op on a live engine). */
export function restoreFnArm(state: RamWindowState, paths: FnParkPaths = defaultFnParkPaths()): void {
  const backup = `${paths.configPath}.ram-window-bak`;
  if (existsSync(backup)) {
    writeFileSync(paths.configPath, readFileSync(backup, 'utf-8'));
    rmSync(backup, { force: true });
  }
  restoreFnParallel(paths.parallelEnvPath, state.parallelBackup);
  systemctlUser(['restart', FN_UNIT]);
}

/** Current host RSS of a unit's cgroup, MiB (0 when inactive). Re-uses fleet probes. */
function unitRssMiB(unit: string): number {
  const pids = unitCgroupPids(unit);
  if (!pids || pids.length === 0) return 0;
  return hostRssMiB(pids) ?? 0;
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

export interface RamWindowOptions {
  needGb?: string;
  label?: string;
  marginGb?: string;
  unit?: string;
  confirmFnPark?: boolean;
  json?: boolean;
}

function uapDir(cwd: string): string {
  return join(cwd, '.uap');
}

function resolveNeedGiB(options: RamWindowOptions): number | null {
  if (options.needGb !== undefined) {
    const n = Number(options.needGb);
    return Number.isFinite(n) && n > 0 ? n : null;
  }
  if (options.unit !== undefined) return TEACHER_UNITS[options.unit] ?? null;
  return null;
}

function readConfigOverride(cwd: string): { marginGiB?: number } {
  const cfgPath = join(cwd, '.uap.json');
  if (!existsSync(cfgPath)) return {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(cfgPath, 'utf-8'));
    if (typeof parsed !== 'object' || parsed === null) return {};
    const rw = (parsed as Record<string, unknown>)['ramWindow'];
    if (typeof rw !== 'object' || rw === null) return {};
    const margin = (rw as Record<string, unknown>)['marginGiB'];
    return typeof margin === 'number' && margin >= 0 ? { marginGiB: margin } : {};
  } catch {
    return {};
  }
}

/** Claim a RAM window. Exit codes: 0 granted, 1 refused, 2 needs park confirmation. */
export async function claimCommand(options: RamWindowOptions): Promise<void> {
  const cwd = process.cwd();
  const dir = uapDir(cwd);
  const statePath = join(dir, 'ram-window-state.json');
  const existing = readWindowState(statePath);
  if (existing) {
    console.error(
      chalk.red(`window already held by '${existing.label}' (claimed ${existing.claimedAt}) — release it first`)
    );
    process.exitCode = 1;
    return;
  }
  const needGiB = resolveNeedGiB(options);
  if (needGiB === null) {
    console.error(
      chalk.red('specify --need-gb <GiB> or a registered teacher via --unit (' + Object.keys(TEACHER_UNITS).join(', ') + ')')
    );
    process.exitCode = 1;
    return;
  }
  const marginGiB = options.marginGb !== undefined ? Number(options.marginGb) : readConfigOverride(cwd).marginGiB ?? DEFAULT_MARGIN_GIB;
  const meminfo = parseMeminfoKiB(readFileSync('/proc/meminfo', 'utf-8'));
  if (!meminfo) {
    console.error(chalk.red('cannot read /proc/meminfo — refusing to grant blind'));
    process.exitCode = 1;
    return;
  }
  const decision = evaluateClaim({
    availableMiB: meminfo.availableKiB / 1024,
    needGiB,
    marginGiB,
    fnFreeableMiB: unitRssMiB(FN_UNIT),
    confirmPark: options.confirmFnPark ?? false,
    parked: false,
  });
  if (decision.action === 'refuse') {
    console.error(chalk.red(`REFUSED: ${decision.reason} (gap ${mibToGiBStr(decision.gapMiB)})`));
    process.exitCode = 1;
    return;
  }
  if (decision.action === 'need-confirmation') {
    console.error(chalk.yellow(`NEEDS OPERATOR CONFIRMATION: ${decision.reason}`));
    process.exitCode = 2;
    return;
  }
  if (!acquireWindowLock(dir)) {
    console.error(chalk.red('another process holds the ram-window lock — retry'));
    process.exitCode = 1;
    return;
  }
  let parked = false;
  let parallelBackup: string | undefined;
  try {
    if (decision.action === 'park') {
      const delta = parkFnArm();
      parked = true;
      parallelBackup = delta.parallelBackup;
    }
  } catch (err) {
    releaseWindowLock(dir);
    console.error(chalk.red(`FN park failed, window NOT granted: ${err instanceof Error ? err.message : String(err)}`));
    process.exitCode = 1;
    return;
  }
  writeWindowState(statePath, {
    label: options.label ?? 'unlabeled',
    needGiB,
    parked,
    claimedAt: new Date().toISOString(),
    parallelBackup,
  });
  console.log(
    chalk.green(`RAM window granted for '${options.label ?? 'unlabeled'}'`) +
      chalk.dim(` (need ${needGiB}G + margin ${marginGiB}G, available ${mibToGiBStr(meminfo.availableKiB / 1024)}${parked ? ', FN arm PARKED' : ''})`)
  );
}

/** Release the window, restoring any parked FN posture. */
export async function releaseCommand(): Promise<void> {
  const dir = uapDir(process.cwd());
  const statePath = join(dir, 'ram-window-state.json');
  const state = readWindowState(statePath);
  if (!state) {
    console.log(chalk.dim('no active RAM window'));
    return;
  }
  if (state.parked) {
    try {
      restoreFnArm(state);
      console.log(chalk.green('FN arm restored to its pre-park posture (hard restart)'));
    } catch (err) {
      // Fail loudly but keep the state file: a failed restore must stay visible.
      console.error(chalk.red(`FN restore FAILED (state kept for retry): ${err instanceof Error ? err.message : String(err)}`));
      process.exitCode = 1;
      return;
    }
  }
  writeWindowState(statePath, null);
  releaseWindowLock(dir);
  console.log(chalk.green(`RAM window released ('${state.label}')`));
}

/** Show lock holder, headroom, and FN posture. */
export async function statusCommand(options: { json?: boolean }): Promise<void> {
  const dir = uapDir(process.cwd());
  const state = readWindowState(join(dir, 'ram-window-state.json'));
  const meminfo = parseMeminfoKiB(readFileSync('/proc/meminfo', 'utf-8'));
  const payload = {
    window: state,
    availableMiB: meminfo ? Math.round(meminfo.availableKiB / 1024) : null,
    totalMiB: meminfo ? Math.round(meminfo.totalKiB / 1024) : null,
    fnRssMiB: unitRssMiB(FN_UNIT),
  };
  if (options.json) {
    console.log(JSON.stringify(payload, null, 2));
    return;
  }
  if (state) {
    console.log(chalk.bold(`window: HELD by '${state.label}'`) + chalk.dim(` (need ${state.needGiB}G, claimed ${state.claimedAt}${state.parked ? ', FN PARKED' : ''})`));
  } else {
    console.log('window: free');
  }
  console.log(`host: ${payload.availableMiB !== null ? mibToGiBStr(payload.availableMiB) : '?'} available of ${payload.totalMiB !== null ? mibToGiBStr(payload.totalMiB) : '?'}`);
  console.log(`FN arm RSS: ${payload.fnRssMiB > 0 ? mibToGiBStr(payload.fnRssMiB) : 'not running'}`);
}

/** Entry point from src/bin/cli.ts. */
export async function ramWindowCommand(
  action: 'claim' | 'release' | 'status',
  options: RamWindowOptions = {}
): Promise<void> {
  if (action === 'claim') return claimCommand(options);
  if (action === 'release') return releaseCommand();
  return statusCommand({ json: options.json });
}
