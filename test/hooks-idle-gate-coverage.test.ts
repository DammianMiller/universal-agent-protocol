import { describe, it, expect, afterEach } from 'vitest';
import { existsSync, readFileSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';

/**
 * Regression (2026-11-30, benchmark arms voxel-pagoda-basalt-hy4-1 and
 * -qfn-nvfp4q6k-8): the generated plugin's session.idle runtime gate tested
 * changed files against a ts/js-only extension set, while its own completion
 * and periodic gates already used the full set (html, css, py, go, rs, vue,
 * svelte). A project whose entire deliverable is index.html — every rendered-
 * artifact benchmark arm — therefore got NO end-of-session runtime gate and
 * NO auto-continue: sessions stopped with a broken or never-verified web
 * artifact and the harness failed open. The idle gate must accept the same
 * extension set as the completion gate.
 */
describe('session.idle runtime gate covers rendered-artifact extensions', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs) {
      try {
        rmSync(d, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
    dirs.length = 0;
  });

  /** Pull the idle-gate change regex out of the generated plugin source. */
  function extractIdleChangeRegex(plugin: string): RegExp {
    const m = plugin.match(/if \(!\/\\\.\(([^)]+)\)\$\/m\.test\(changed\)\) return/);
    expect(m, 'idle-gate change regex line not found in generated plugin').toBeTruthy();
    return new RegExp('\\.(' + (m as RegExpMatchArray)[1] + ')$', 'm');
  }

  it('generated plugin idle gate accepts html/css and the completion-gate extension set', async () => {
    const testDir = join(tmpdir(), `uap-idle-gate-html-${Date.now()}`);
    dirs.push(testDir);
    const { hooksCommand } = await import('../src/cli/hooks.js');
    await hooksCommand('install', { projectDir: testDir, target: 'opencode' });

    const pluginPath = join(testDir, '.opencode', 'plugin', 'uap-session-hooks.ts');
    expect(existsSync(pluginPath)).toBe(true);
    const plugin = readFileSync(pluginPath, 'utf-8');

    const idle = extractIdleChangeRegex(plugin);
    // The deliverable that blinded the old gate: a single-file web artifact.
    expect(idle.test('index.html')).toBe(true);
    expect(idle.test('styles.css')).toBe(true);
    // Source-code changes must still gate.
    expect(idle.test('src/scene.ts')).toBe(true);
    expect(idle.test('script.mjs')).toBe(true);
    // Docs-only churn must not wake the gate.
    expect(idle.test('README.md')).toBe(false);
    expect(idle.test('VERIFICATION.md')).toBe(false);

    // Consistency: the idle set must be a superset of the completion gate's
    // set (the completion gate guards the DONE claim; the idle gate runs on
    // every stop, so anything the completion gate treats as gate-relevant
    // must gate at idle too).
    const completion = plugin.match(/if \(\/\\\.\(([^)]+)\)\$\/m\.test\(changed\)\)/);
    expect(completion, 'completion-gate change regex line not found').toBeTruthy();
    const completionExts = new Set((completion as RegExpMatchArray)[1].split('|'));
    const idleExts = new Set(
      (plugin.match(/if \(!\/\\\.\(([^)]+)\)\$\/m\.test\(changed\)\) return/) as RegExpMatchArray)[1].split('|')
    );
    for (const ext of completionExts) {
      expect(idleExts.has(ext), `idle gate missing completion-gate extension: ${ext}`).toBe(true);
    }
  });

  it('generator source has no ts/js-only idle-gate regression anywhere', async () => {
    // Assert on the generator template itself: the narrow change set must not
    // survive anywhere in src/cli/hooks.ts (it previously blinded the idle
    // gate on html-only deliverables). Independent of any install target.
    const src = readFileSync(join(__dirname, '..', 'src', 'cli', 'hooks.ts'), 'utf-8');
    // The exact old narrow form (idle gate context: negated .test on changed).
    // In the generator source the regex lives inside a single-quoted template
    // string, so the backslash is doubled (\\.) in the raw file text.
    expect(src).not.toContain('if (!/\\\\.(ts|tsx|js|jsx|mjs|cjs)$/m.test(changed)) return');
    // The wide form is present with html and css.
    expect(src).toContain('ts|tsx|js|jsx|mjs|cjs|html|css|py|go|rs|vue|svelte');
  });
});
