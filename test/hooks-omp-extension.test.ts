import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ompExtensionSource } from '../src/cli/hooks.js';

describe('omp extension source loader parity', () => {
  // Regression: the generated extension used Bun-only import.meta.dir at module
  // top level. bare pi loads extensions with Node ESM where import.meta.dir is
  // undefined, so join(undefined, ...) threw "The \"path\" argument must be of
  // type string" and pi refused to load the extension entirely. The check runs
  // in a real node process (not an in-band vite-transformed import) because
  // that is exactly the loader class bare pi uses.
  it('generated module evaluates under Node ESM (bare pi loader) and exports a default function', () => {
    const dir = mkdtempSync(join(tmpdir(), 'uap-omp-ext-'));
    const file = join(dir, 'uap.mjs');
    try {
      writeFileSync(file, ompExtensionSource());
      const url = pathToFileURL(file).href;
      execFileSync(
        process.execPath,
        [
          '--input-type=module',
          '--eval',
          `const m = await import(${JSON.stringify(url)});
           if (typeof m.default !== 'function') { console.error('default export is not a function'); process.exit(3); }`,
        ],
        { stdio: 'pipe' },
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('path resolution guards import.meta.dir and falls back to import.meta.url', () => {
    const src = ompExtensionSource();
    expect(src).toContain("typeof import.meta.dir === 'string'");
    expect(src).toContain('import.meta.url');
    // No unguarded Bun-only access may remain at module top level.
    expect(src).not.toMatch(/join\(import\.meta\.dir/);
  });
});
