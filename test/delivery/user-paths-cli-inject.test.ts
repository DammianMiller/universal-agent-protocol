import { describe, expect, it } from 'vitest';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { injectCliArgv } from '../../src/delivery/user-validation.js';

/** Fixture project: package.json bin object + the dist entry the executor
 * would resolve. Mirrors this repo's own shape (bin.uap → dist/bin/cli.js). */
function fixtureProject(withDist: boolean): string {
  const root = join(tmpdir(), `uap-cli-inject-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(root, { recursive: true });
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({ name: 'fixture', bin: { uap: 'dist/bin/cli.js' } }),
  );
  if (withDist) {
    mkdirSync(join(root, 'dist', 'bin'), { recursive: true });
    writeFileSync(join(root, 'dist', 'bin', 'cli.js'), '// stub\n');
  }
  return root;
}

describe('injectCliArgv (cli user-path journeys with flag-first argv)', () => {
  it('prepends the project CLI when argv[0] is a flag and the dist entry exists', () => {
    const root = fixtureProject(true);
    try {
      const out = injectCliArgv(['--help'], root);
      expect(out.injected).toBe(true);
      expect(out.argv.length).toBe(3);
      expect(out.argv[0]).toBe(process.execPath);
      expect(out.argv[1]).toBe(join(root, 'dist', 'bin', 'cli.js'));
      expect(out.argv[2]).toBe('--help');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('leaves an explicit-binary journey untouched (no double injection)', () => {
    const root = fixtureProject(true);
    try {
      const out = injectCliArgv(['python3', '-c', 'print(1)'], root);
      expect(out).toEqual({ argv: ['python3', '-c', 'print(1)'], injected: false });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('leaves the flag-first argv untouched when the dist entry is missing (a missing build must not silently reroute)', () => {
    const root = fixtureProject(false);
    try {
      const out = injectCliArgv(['--version'], root);
      expect(out).toEqual({ argv: ['--version'], injected: false });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
