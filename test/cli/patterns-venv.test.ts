import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensurePythonVenv } from '../../src/cli/patterns.js';

/**
 * The bug this guards against: on a python without ensurepip, `python -m venv`
 * fails partway and used to leave a stub `agents/.venv` behind. That stub then
 * poisons findPython's first candidate on every later call — each one finds a
 * python that exists but cannot import the deps, so pattern RAG stays dead
 * fleet-wide until someone deletes the stub by hand (observed 2026-11-29).
 */

describe('ensurePythonVenv', () => {
  let root: string;
  let binDir: string;
  let prevPath: string | undefined;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'uap-venv-test-'));
    binDir = join(root, 'bin');
    mkdirSync(binDir, { recursive: true });
  });

  afterEach(() => {
    if (prevPath !== undefined) process.env.PATH = prevPath;
    rmSync(root, { recursive: true, force: true });
  });

  /**
   * Fake python3. Handles exactly the three invocations ensurePythonVenv makes:
   * `--version`, `-c "import ensurepip"`, and `-m venv <dir>`.
   */
  function fakePython(opts: { ensurepip: boolean; venvFails: boolean }): void {
    const ensurepipExit = opts.ensurepip ? 0 : 1;
    const venvBody = opts.venvFails
      ? 'mkdir -p "$3/bin" && printf "#!/bin/sh\\nexit 0\\n" > "$3/bin/python" && exit 1'
      : 'mkdir -p "$3/bin" && printf "#!/bin/sh\\nexit 0\\n" > "$3/bin/python" && chmod +x "$3/bin/python" && exit 0';
    const p = join(binDir, 'python3');
    writeFileSync(
      p,
      [
        '#!/bin/sh',
        'if [ "$1" = "--version" ]; then exit 0; fi',
        `if [ "$2" = "import ensurepip" ]; then exit ${ensurepipExit}; fi`,
        `if [ "$1" = "-m" ] && [ "$2" = "venv" ]; then ${venvBody}; fi`,
        'exit 0',
        '',
      ].join('\n')
    );
    chmodSync(p, 0o755);
  }

  it('skips venv creation entirely (no stub) when python lacks ensurepip', () => {
    fakePython({ ensurepip: false, venvFails: true });
    prevPath = process.env.PATH;
    process.env.PATH = `${binDir}:${prevPath}`;
    const proj = join(root, 'proj');
    mkdirSync(proj, { recursive: true });
    const result = ensurePythonVenv(proj);
    expect(result).toBeNull();
    // THE BUG: a half-built agents/.venv must not be left behind to poison
    // findPython's first candidate on every later call.
    expect(existsSync(join(proj, 'agents', '.venv'))).toBe(false);
  });

  it('removes a half-built venv when creation fails after the ensurepip probe', () => {
    fakePython({ ensurepip: true, venvFails: true });
    prevPath = process.env.PATH;
    process.env.PATH = `${binDir}:${prevPath}`;
    const proj = join(root, 'proj2');
    mkdirSync(proj, { recursive: true });
    const result = ensurePythonVenv(proj);
    expect(result).toBeNull();
    expect(existsSync(join(proj, 'agents', '.venv'))).toBe(false);
  });

  it('still bootstraps a venv when python is healthy', () => {
    fakePython({ ensurepip: true, venvFails: false });
    prevPath = process.env.PATH;
    process.env.PATH = `${binDir}:${prevPath}`;
    const proj = join(root, 'proj3');
    mkdirSync(proj, { recursive: true });
    const result = ensurePythonVenv(proj);
    expect(result).toBe(join(proj, 'agents', '.venv', 'bin', 'python'));
    expect(existsSync(result as string)).toBe(true);
  });
});
