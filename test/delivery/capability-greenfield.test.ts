import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  armGreenfieldCapabilityBaseline,
  readCapabilityBaseline,
  readCapabilityCurrent,
  writeCapabilityCurrent,
  unmeasured,
  fpsOf,
} from '../../src/delivery/capability-profile.js';
import type { CapabilityProfile } from '../../src/delivery/capability-profile.js';

/**
 * Greenfield capability arming (sevo-bench 2026-12-15): in a fresh sandbox
 * there is no app to measure pre-run, so the capability veto sat disarmed all
 * run and a gutted "best" state was adopted. The baseline must pin from the
 * FIRST measured per-turn reading instead.
 */

const MEASURED: CapabilityProfile = {
  measured: true,
  elapsedMs: 2000,
  frames: 117, // 58.5 fps over the 2s window
  drawCalls: 8,
  glDrawCalls: 8,
  ctx2dDrawCalls: 0,
  programsUsed: 2,
  listenerTypes: 3,
  listeners: 5,
  canvas: true,
  driver: 'playwright',
  entry: 'index.html',
} as unknown as CapabilityProfile;

describe('armGreenfieldCapabilityBaseline', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'uap-cap-greenfield-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('pins the baseline from a measured current reading when none exists', () => {
    writeCapabilityCurrent(dir, MEASURED);
    expect(armGreenfieldCapabilityBaseline(dir)).toBe('pinned');
    const baseline = readCapabilityBaseline(dir);
    expect(baseline?.measured).toBe(true);
    expect(fpsOf(baseline!)).toBeCloseTo(58.5);
  });

  it('never overwrites an existing baseline (already-armed)', () => {
    writeCapabilityCurrent(dir, MEASURED);
    expect(armGreenfieldCapabilityBaseline(dir)).toBe('pinned');
    const stale = { ...MEASURED, frames: 7 }; // ~3.6 fps — the gutted signature
    writeCapabilityCurrent(dir, stale);
    expect(armGreenfieldCapabilityBaseline(dir)).toBe('already-armed');
    expect(fpsOf(readCapabilityBaseline(dir)!)).toBeCloseTo(58.5);
  });

  it('stays unarmed while the current reading is unmeasured (no app yet)', () => {
    writeCapabilityCurrent(dir, unmeasured('not-installed', 'playwright'));
    expect(armGreenfieldCapabilityBaseline(dir)).toBe('unmeasured');
    expect(readCapabilityBaseline(dir)).toBeNull();
  });

  it('reports unmeasured when neither file exists', () => {
    expect(armGreenfieldCapabilityBaseline(dir)).toBe('unmeasured');
    expect(readCapabilityBaseline(dir)).toBeNull();
    expect(readCapabilityCurrent(dir)).toBeNull();
  });
});
