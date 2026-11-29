import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

/**
 * Integration tests for scripts/version-bump.sh hardening.
 *
 * Regression background: `npm version` silently no-opped twice this cycle when
 * version:patch ran chained after other npm commands (PRs #1004 and #1005 both
 * needed standalone re-runs), shipping unversioned releases without any error.
 * The script now verifies the bump, retries once, and aborts loudly when the
 * version is unchanged. UAP_VERSION_BUMP_SKIP_CHECKS=1 skips build+test in
 * fixture repos.
 */

const SCRIPT = join(process.cwd(), 'scripts', 'version-bump.sh');

function runIn(dir: string, args: string[], env: NodeJS.ProcessEnv = {}): { status: number; output: string } {
  try {
    const out = execFileSync('bash', [SCRIPT, ...args], {
      cwd: dir,
      env: { ...process.env, ...env },
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 30_000,
    });
    return { status: 0, output: out };
  } catch (err) {
    const e = err as { status?: number; stdout?: string; stderr?: string };
    return { status: e.status ?? 1, output: `${e.stdout ?? ''}${e.stderr ?? ''}` };
  }
}

function initFixtureRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'uap-version-bump-'));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'fixture', version: '1.0.0' }), 'utf-8');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf-8' });
  git('init', '-q');
  git('config', 'user.email', 'fixture@test.local');
  git('config', 'user.name', 'fixture');
  git('add', 'package.json');
  git('commit', '-q', '-m', 'init');
  return dir;
}

describe('version-bump.sh silent-skip guard', () => {
  let dir: string;
  let shimDir: string;

  beforeEach(() => {
    dir = initFixtureRepo();
    // PATH shim lives OUTSIDE the fixture repo so it never dirties the tree.
    shimDir = mkdtempSync(join(tmpdir(), 'uap-npm-shim-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(shimDir, { recursive: true, force: true });
  });

  const readVersion = (): string =>
    (JSON.parse(readFileSync(join(dir, 'package.json'), 'utf-8')) as { version: string }).version;

  it('bumps, commits, and tags when npm version works', { timeout: 30_000 }, () => {
    const res = runIn(dir, ['patch'], { UAP_VERSION_BUMP_SKIP_CHECKS: '1' });
    expect(res.status).toBe(0);
    expect(res.output).toContain('Version bump: 1.0.0 -> 1.0.1');
    expect(readVersion()).toBe('1.0.1');
    const tags = execFileSync('git', ['tag', '--list'], { cwd: dir, encoding: 'utf-8' });
    expect(tags).toContain('v1.0.1');
  });

  it('aborts loudly when npm version silently no-ops (the chained-command hazard)', { timeout: 30_000 }, () => {
    // A fake `npm` that exits 0 without touching package.json — exactly the
    // silent no-op observed in chained runs.
    writeFileSync(join(shimDir, 'npm'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    const res = runIn(dir, ['patch'], {
      UAP_VERSION_BUMP_SKIP_CHECKS: '1',
      PATH: `${shimDir}:${process.env.PATH ?? ''}`,
    });
    expect(res.status).toBe(1);
    expect(res.output).toContain('did not take effect');
    expect(res.output).toContain('still 1.0.0');
    expect(readVersion()).toBe('1.0.0');
  });

  it('still refuses a dirty working tree', { timeout: 30_000 }, () => {
    writeFileSync(join(dir, 'uncommitted.txt'), 'dirty', 'utf-8');
    const res = runIn(dir, ['patch'], { UAP_VERSION_BUMP_SKIP_CHECKS: '1' });
    expect(res.status).toBe(1);
    expect(res.output).toContain('working tree is not clean');
  });
});
