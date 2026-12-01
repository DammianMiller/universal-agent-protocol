/**
 * `uap ramwindow` broker — pure claim arithmetic, crash-safe state, the
 * advisory lock, and the FN park/restore mechanics (systemctl mocked).
 *
 * Ground truth for the numbers: 2026-12-01's two kernel OOMs — deepseek41's
 * basalt at 131 GB anon-RSS (11:56) and the user-session kills (20:54).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  DEFAULT_MARGIN_GIB,
  TEACHER_UNITS,
  acquireWindowLock,
  evaluateClaim,
  parkFnArm,
  parkFnConfig,
  parkFnParallel,
  parseMeminfoKiB,
  readWindowState,
  releaseWindowLock,
  restoreFnArm,
  restoreFnParallel,
  writeWindowState,
} from '../src/cli/ram-window.js';

vi.mock('child_process', () => ({
  execFileSync: vi.fn(),
}));

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ram-window-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const MEMINFO_SAMPLE = [
  'MemTotal:       190000000 kB',
  'MemFree:         50000000 kB',
  'MemAvailable:   100000000 kB',
  'Buffers:          1000000 kB',
].join('\n');

describe('parseMeminfoKiB', () => {
  it('reads MemAvailable and MemTotal from real /proc/meminfo format', () => {
    const parsed = parseMeminfoKiB(MEMINFO_SAMPLE);
    expect(parsed).toEqual({ availableKiB: 100000000, totalKiB: 190000000 });
  });

  it('returns null when either field is missing', () => {
    expect(parseMeminfoKiB('MemTotal: 1000 kB')).toBeNull();
    expect(parseMeminfoKiB('nothing here')).toBeNull();
  });
});

describe('evaluateClaim', () => {
  it('grants when MemAvailable covers need + margin', () => {
    // 190 GiB available vs 155 need + 25 margin = 180 required.
    expect(
      evaluateClaim({ availableMiB: 190 * 1024, needGiB: 155, marginGiB: 25, fnFreeableMiB: 0, confirmPark: false, parked: false })
    ).toEqual({ action: 'grant' });
  });

  it('refuses with the exact gap when no FN park can help', () => {
    const d = evaluateClaim({ availableMiB: 90 * 1024, needGiB: 155, marginGiB: 25, fnFreeableMiB: 0, confirmPark: false, parked: false });
    expect(d.action).toBe('refuse');
    if (d.action === 'refuse') expect(d.gapMiB).toBe(90 * 1024);
  });

  it('demands operator confirmation when only an FN park closes the gap', () => {
    // 100 + 85 = 185 >= 180 required, but 100 alone is short.
    const d = evaluateClaim({ availableMiB: 100 * 1024, needGiB: 155, marginGiB: 25, fnFreeableMiB: 85 * 1024, confirmPark: false, parked: false });
    expect(d.action).toBe('need-confirmation');
  });

  it('parks only with explicit confirmation', () => {
    const d = evaluateClaim({ availableMiB: 100 * 1024, needGiB: 155, marginGiB: 25, fnFreeableMiB: 85 * 1024, confirmPark: true, parked: false });
    expect(d).toEqual({ action: 'park' });
  });

  it('refuses when even a full FN park leaves the gap', () => {
    const d = evaluateClaim({ availableMiB: 100 * 1024, needGiB: 155, marginGiB: 25, fnFreeableMiB: 70 * 1024, confirmPark: true, parked: false });
    expect(d.action).toBe('refuse');
    if (d.action === 'refuse') expect(d.gapMiB).toBe(10 * 1024);
  });

  it('never double-counts FN RAM while a park is already active', () => {
    const d = evaluateClaim({ availableMiB: 90 * 1024, needGiB: 155, marginGiB: 25, fnFreeableMiB: 76 * 1024, confirmPark: true, parked: true });
    expect(d.action).toBe('refuse');
  });
});

describe('state file', () => {
  it('roundtrips a window state and deletes on null', () => {
    const p = join(dir, 'ram-window-state.json');
    const state = { label: 'infernix-smoke', needGiB: 155, parked: true, claimedAt: '2026-12-01T21:30:00Z', parallelBackup: '6' };
    writeWindowState(p, state);
    expect(readWindowState(p)).toEqual(state);
    writeWindowState(p, null);
    expect(readWindowState(p)).toBeNull();
    expect(existsSync(p)).toBe(false);
  });

  it('treats corrupt JSON and wrong shapes as no state (fail-closed to refusable)', () => {
    const p = join(dir, 'ram-window-state.json');
    writeFileSync(p, '{ not json');
    expect(readWindowState(p)).toBeNull();
    writeFileSync(p, JSON.stringify({ label: 42, parked: 'yes' }));
    expect(readWindowState(p)).toBeNull();
  });
});

describe('advisory lock', () => {
  it('serializes holders and frees on release', () => {
    expect(acquireWindowLock(dir)).toBe(true);
    expect(acquireWindowLock(dir)).toBe(false);
    releaseWindowLock(dir);
    expect(acquireWindowLock(dir)).toBe(true);
  });

  it('steals a stale lock older than 6h (crashed holder)', () => {
    const lock = join(dir, 'ram-window.lock');
    expect(acquireWindowLock(dir)).toBe(true);
    const old = new Date(Date.now() - 7 * 60 * 60 * 1000);
    utimesSync(lock, old, old);
    expect(acquireWindowLock(dir)).toBe(true);
  });

  it('does not steal a fresh lock', () => {
    expect(acquireWindowLock(dir)).toBe(true);
    expect(acquireWindowLock(dir)).toBe(false);
  });
});

describe('FN park mechanics', () => {
  it('parkFnConfig flips resident-experts off and preserves the original in a backup', () => {
    const cfg = join(dir, 'basalt-fn.json');
    writeFileSync(cfg, JSON.stringify({ version: 2, engine: { 'resident-experts': true }, server: { port: 8080 } }));
    expect(parkFnConfig(cfg)).toBe(true);
    const parked = JSON.parse(readFileSync(cfg, 'utf-8')) as { engine: { 'resident-experts': boolean } };
    expect(parked.engine['resident-experts']).toBe(false);
    const backup = JSON.parse(readFileSync(`${cfg}.ram-window-bak`, 'utf-8')) as { engine: { 'resident-experts': boolean } };
    expect(backup.engine['resident-experts']).toBe(true);
  });

  it('parkFnConfig refuses a missing config', () => {
    expect(parkFnConfig(join(dir, 'absent.json'))).toBe(false);
  });

  it('parkFnParallel rewrites the level and returns the previous value', () => {
    const env = join(dir, 'parallel.env');
    writeFileSync(env, '# tuner levels\nUAP_PARALLEL_BASALT_FN=6\nUAP_PARALLEL_BASALT_INKLING2=1\n');
    expect(parkFnParallel(env)).toBe('6');
    const content = readFileSync(env, 'utf-8');
    expect(content).toContain('UAP_PARALLEL_BASALT_FN=2');
    expect(content).toContain('UAP_PARALLEL_BASALT_INKLING2=1');
  });

  it('parkFnParallel reports nothing to restore when the key is absent', () => {
    const env = join(dir, 'parallel.env');
    writeFileSync(env, 'UAP_PARALLEL_OTHER=1\n');
    expect(parkFnParallel(env)).toBeUndefined();
    expect(parkFnParallel(join(dir, 'absent.env'))).toBeUndefined();
  });

  it('restoreFnParallel puts the previous level back', () => {
    const env = join(dir, 'parallel.env');
    writeFileSync(env, 'UAP_PARALLEL_BASALT_FN=6\n');
    parkFnParallel(env);
    restoreFnParallel(env, '6');
    expect(readFileSync(env, 'utf-8')).toContain('UAP_PARALLEL_BASALT_FN=6');
  });

  it('parkFnArm parks posture and restarts the FN unit; restore reverses both', async () => {
    const { execFileSync } = await import('child_process');
    const cfg = join(dir, 'basalt-fn.json');
    writeFileSync(cfg, JSON.stringify({ engine: { 'resident-experts': true } }));
    const env = join(dir, 'parallel.env');
    writeFileSync(env, 'UAP_PARALLEL_BASALT_FN=6\n');

    // isUnitActive gate: the FN unit reports active for this scenario.
    vi.mocked(execFileSync).mockImplementation(((file: string, args: string[]) => {
      if (file === 'systemctl' && args.includes('is-active')) return 'active\n';
      return '';
    }) as never);

    const delta = parkFnArm({ configPath: cfg, parallelEnvPath: env });
    expect(delta.parallelBackup).toBe('6');
    expect((JSON.parse(readFileSync(cfg, 'utf-8')) as { engine: { 'resident-experts': boolean } }).engine['resident-experts']).toBe(false);
    expect(vi.mocked(execFileSync)).toHaveBeenCalledWith('systemctl', ['--user', 'restart', 'uap-basalt-fn-server.service'], { stdio: 'pipe' });

    vi.mocked(execFileSync).mockClear();
    restoreFnArm({ label: 't', needGiB: 155, parked: true, claimedAt: 'now', parallelBackup: '6' }, { configPath: cfg, parallelEnvPath: env });
    expect((JSON.parse(readFileSync(cfg, 'utf-8')) as { engine: { 'resident-experts': boolean } }).engine['resident-experts']).toBe(true);
    expect(existsSync(`${cfg}.ram-window-bak`)).toBe(false);
    expect(readFileSync(env, 'utf-8')).toContain('UAP_PARALLEL_BASALT_FN=6');
    expect(vi.mocked(execFileSync)).toHaveBeenCalledWith('systemctl', ['--user', 'restart', 'uap-basalt-fn-server.service'], { stdio: 'pipe' });
  });

  it('parkFnArm refuses when the FN unit is not the active :8080 arm', async () => {
    const { execFileSync } = await import('child_process');
    // isUnitActive fails CLOSED to false (systemctl missing/inactive).
    vi.mocked(execFileSync).mockImplementation((() => {
      throw new Error('inactive');
    }) as never);
    const cfg = join(dir, 'basalt-fn.json');
    const env = join(dir, 'parallel.env');
    writeFileSync(env, 'UAP_PARALLEL_BASALT_FN=6\n');
    expect(() => parkFnArm({ configPath: cfg, parallelEnvPath: env })).toThrow(/not active/);
    // Nothing was mutated: the config is untouched and the level kept.
    expect(existsSync(cfg)).toBe(false);
    expect(readFileSync(env, 'utf-8')).toContain('UAP_PARALLEL_BASALT_FN=6');
    expect(existsSync(`${cfg}.ram-window-bak`)).toBe(false);
  });
});

describe('registry + defaults', () => {
  it('carries the measured teacher needs and the 25G margin', () => {
    expect(TEACHER_UNITS['uap-infernix-27b-server.service']).toBe(155);
    expect(TEACHER_UNITS['uap-deepseek41-server.service']).toBe(135);
    expect(DEFAULT_MARGIN_GIB).toBe(25);
  });
});
