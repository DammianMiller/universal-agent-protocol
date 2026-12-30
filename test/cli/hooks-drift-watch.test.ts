/**
 * Harness-drift watcher (losses 6+8 remediation, COMPARISON.md option 6+8:A).
 *
 * The 2026 market moves fast and UAP's harness integrations can lag it. This
 * suite exercises the hook fixtures for EVERY supported target in one pass —
 * install, wire-check, and a live session-start execution — so an upstream
 * harness change surfaces here (and in the CI job that runs this file) instead
 * of inside a broken user install.
 *
 * CI: .github/workflows/hooks-drift-watch.yml runs this on a schedule and on
 * any PR touching templates/hooks or src/cli/hooks.ts.
 */
import { describe, it, expect, afterEach, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { spawnSync } from 'child_process';
import { hooksCommand, auditPlatform, ALL_TARGETS } from '../../src/cli/hooks.js';

describe('harness-drift watcher — every supported target installs and stays wired', () => {
  const dirs: string[] = [];
  const hermesHome = mkdtempSync(join(tmpdir(), 'uap-drift-hermes-'));
  const prevHermesHome = process.env.HERMES_HOME;
  process.env.HERMES_HOME = hermesHome;

  afterEach(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
    dirs.length = 0;
  });

  afterAll(() => {
    rmSync(hermesHome, { recursive: true, force: true });
    if (prevHermesHome === undefined) delete process.env.HERMES_HOME;
    else process.env.HERMES_HOME = prevHermesHome;
  });

  const freshProject = () => {
    const dir = mkdtempSync(join(tmpdir(), 'uap-drift-'));
    dirs.push(dir);
    return dir;
  };

  it('installs and audits every target in ALL_TARGETS without drift', async () => {
    expect(ALL_TARGETS).toHaveLength(10);
    const proj = freshProject();
    for (const target of ALL_TARGETS) {
      // Each target must still install cleanly against the current template
      // set — an upstream harness config-format change breaks HERE first.
      await hooksCommand('install', { target, projectDir: proj });
    }
    for (const target of ALL_TARGETS) {
      const row = auditPlatform(proj, target);
      if (row.tier === 'advisory') {
        // forgecode is advisory by design: context only, no wiring to check;
        // hermes reads the same way when it is unconfigured on the machine.
        expect(['forgecode', 'hermes'], target).toContain(target);
        continue;
      }
      expect(row.scriptPresent, `${target} script`).toBe(true);
      expect(row.wired, `${target} wiring`).toBe(true);
    }
  });

  it('the installed session-start hook still executes cleanly for a hook-wired target', async () => {
    const proj = freshProject();
    await hooksCommand('install', { target: 'factory', projectDir: proj });
    const r = spawnSync('bash', [join(proj, '.factory', 'hooks', 'session-start.sh')], {
      cwd: proj,
      env: { ...process.env, FACTORY_PROJECT_DIR: proj },
      encoding: 'utf-8',
      timeout: 60_000,
    });
    // The never-block contract: even with drift in some other block, the hook
    // itself must exit 0.
    expect(r.status, r.stderr).toBe(0);
  });

  it('the degradation contract stays aligned with the target list', async () => {
    // A target added to ALL_TARGETS without a HOOK_CONTRACTS entry would
    // silently print `undefined` in hooks doctor.
    const { HOOK_CONTRACTS } = await import('../../src/cli/hooks.js');
    for (const target of ALL_TARGETS) {
      expect(HOOK_CONTRACTS[target], `${target} contract`).toBeDefined();
    }
  });
});
