/**
 * Web entry resolution — the gate must drive the project's REAL artifact.
 *
 * Observed live on a monorepo (2026-11-29, reconfirmed 2027-01-02): the repo's
 * only depth-1 HTML page was a gitignored UAP scratch dashboard, while the app
 * actually shipped from `apps/web/`. The depth-1 walk picked the scratch page
 * and every stop-gate probe was demanded against it, including requirements
 * that belonged to a different task entirely.
 *
 * Resolution order under test:
 *   1. delivery.webEntry declared in .uap.json  (deterministic, wins)
 *   2. an entry page at the project root
 *   3. a gitignore-aware walk (depth 3, sub-project dirs preferred)
 *   4. the legacy depth-1 walk, gitignored dirs allowed  (never regress to
 *      null where the old code found something: null means "no web artifact",
 *      which makes the gates skip and the run pass with nothing measured)
 */
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { execFileSync } from 'child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { findWebEntry } from '../../src/delivery/execution-gate.js';
import { manifestNeedsRemine } from '../../src/cli/interaction.js';
import { hashSpec } from '../../src/delivery/interaction/manifest.js';

const made: string[] = [];

function sandbox(): string {
  const dir = mkdtempSync(join(tmpdir(), 'uap-webentry-'));
  made.push(dir);
  return dir;
}

function touch(path: string, body = '<!doctype html><title>x</title>'): void {
  mkdirSync(path.replace(/\/[^/]*$/, ''), { recursive: true });
  writeFileSync(path, body);
}

function writeConfig(dir: string, webEntry: string): void {
  writeFileSync(
    join(dir, '.uap.json'),
    JSON.stringify({ version: '1.0.0', project: { name: 'probe' }, delivery: { webEntry } }, null, 2)
  );
}

function gitInit(dir: string): void {
  const run = (args: string[]) =>
    execFileSync('git', ['-C', dir, ...args], { stdio: 'ignore' });
  run(['init', '-b', 'main']);
  run(['config', 'user.email', 'gate@test.local']);
  run(['config', 'user.name', 'gate test']);
}

function gitIgnore(dir: string, pattern: string, trackedSeed = 'README'): void {
  writeFileSync(join(dir, 'README.md'), `${trackedSeed}\n`);
  writeFileSync(join(dir, '.gitignore'), `${pattern}\n`);
  execFileSync('git', ['-C', dir, 'add', '-A'], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'commit', '-m', 'seed'], { stdio: 'ignore' });
}

afterEach(() => {
  while (made.length) {
    const d = made.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

describe('findWebEntry — declared entry wins', () => {
  it('honours delivery.webEntry from .uap.json over a shallower page', () => {
    const dir = sandbox();
    touch(join(dir, 'outputs/uap-dashboard.html'));
    touch(join(dir, 'apps/web/index.html'));
    writeConfig(dir, 'apps/web');
    const found = findWebEntry(dir);
    expect(found?.entry).toBe('index.html');
    expect(found?.dir.endsWith(join('apps', 'web'))).toBe(true);
  });

  it('accepts a declared entry file, not only a directory', () => {
    const dir = sandbox();
    touch(join(dir, 'outputs/uap-dashboard.html'));
    touch(join(dir, 'apps/web/index.html'));
    writeConfig(dir, 'apps/web/index.html');
    expect(findWebEntry(dir)?.entry).toBe('index.html');
  });

  it('ignores a declared path that escapes the project root', () => {
    const dir = sandbox();
    touch(join(dir, 'pkg/index.html'));
    writeConfig(dir, '../../etc');
    const found = findWebEntry(dir);
    expect(found?.dir).not.toContain('..');
    expect(found?.dir.endsWith('pkg')).toBe(true);
  });

  it('falls through when the declared entry does not exist', () => {
    const dir = sandbox();
    touch(join(dir, 'pkg/index.html'));
    writeConfig(dir, 'no-such-app');
    expect(findWebEntry(dir)?.dir.endsWith('pkg')).toBe(true);
  });
});

describe('findWebEntry — gitignored scratch never shadows a tracked app', () => {
  it('reaches apps/web when the only depth-1 page is gitignored', () => {
    const dir = sandbox();
    gitInit(dir);
    // The scratch page must exist BEFORE the seed commit is not the point:
    // it is untracked either way, which is what makes it scratch.
    touch(join(dir, 'outputs/uap-dashboard.html'));
    gitIgnore(dir, 'outputs/');
    touch(join(dir, 'apps/web/index.html'));
    writeFileSync(join(dir, 'apps/web/package.json'), '{"name":"web"}\n');
    const found = findWebEntry(dir);
    expect(found?.dir.endsWith(join('apps', 'web'))).toBe(true);
    expect(found?.entry).toBe('index.html');
  });

  it('prefers a sub-project dir over a sibling page that sorts first', () => {
    const dir = sandbox();
    gitInit(dir);
    gitIgnore(dir, 'node_modules/');
    touch(join(dir, 'apps/marketing/index.html'));
    touch(join(dir, 'apps/web/index.html'));
    writeFileSync(join(dir, 'apps/web/package.json'), '{"name":"web"}\n');
    expect(findWebEntry(dir)?.dir.endsWith(join('apps', 'web'))).toBe(true);
  });
});

describe('findWebEntry — no regressions to null', () => {
  it('still resolves a root entry page', () => {
    const dir = sandbox();
    touch(join(dir, 'index.html'));
    touch(join(dir, 'apps/web/index.html'));
    expect(findWebEntry(dir)).toEqual({ dir, entry: 'index.html' });
  });

  it('still resolves a depth-1 page with no git and no config', () => {
    const dir = sandbox();
    touch(join(dir, 'game/index.html'));
    expect(findWebEntry(dir)?.dir.endsWith('game')).toBe(true);
  });

  it('still resolves a gitignored-only page rather than reporting no artifact', () => {
    // Legacy safety net: returning null here would make detectArtifactType
    // return null, the gates skip, and the run pass with nothing measured.
    const dir = sandbox();
    gitInit(dir);
    gitIgnore(dir, 'outputs/');
    touch(join(dir, 'outputs/draft.html'));
    const found = findWebEntry(dir);
    expect(found?.entry).toBe('draft.html');
    expect(found?.dir.endsWith('outputs')).toBe(true);
  });

  it('returns null when the repo genuinely has no web page', () => {
    const dir = sandbox();
    mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(join(dir, 'package.json'), '{"name":"lib"}\n');
    expect(findWebEntry(dir)).toBeNull();
  });
});

describe('manifestNeedsRemine — entry drift', () => {
  it('asks to re-mine when the manifest entry no longer resolves', () => {
    const dir = sandbox();
    touch(join(dir, 'apps/web/index.html'));
    writeFileSync(join(dir, 'apps/web/package.json'), '{"name":"web"}\n');
    mkdirSync(join(dir, '.uap/interaction'), { recursive: true });
    // Same requirements text, so the spec hash matches: only the stale entry
    // (a page that no longer exists anywhere in the repo) can trigger this.
    const spec = 'R1 the app must load a product list.';
    writeFileSync(
      join(dir, '.uap/interaction/manifest.json'),
      JSON.stringify({
        version: 1,
        kind: 'web',
        entry: 'uap-dashboard.html',
        specHash: hashSpec(spec),
        generatedAt: new Date().toISOString(),
        requirements: [{ id: 'R1', text: 'the app must load a product list.', source: 'requirements' }],
        probes: [],
      })
    );
    expect(manifestNeedsRemine(dir, spec)).toBe(true);
  });
});
