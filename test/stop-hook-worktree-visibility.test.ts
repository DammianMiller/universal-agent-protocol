import { describe, it, expect, afterEach } from 'vitest';
import { execSync } from 'child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';

/**
 * Regression (voxel-pagoda-basalt-inkling-2 arm, 2026-11-29): the Stop hook's
 * verify-target scan only added worktrees with UNCOMMITTED source changes.
 * The moment a client committed its round work, the worktree dropped out of
 * VERIFY_DIRS, the gate graded the bare project root (no entry page there),
 * and `uap verify` fail-closed with "no verifiable gates detected" — blocking
 * the stop with an unfixable verdict and, after 3 blocks, ending the session.
 * Repeated relaunches reproduced the same block → the "stopping repeatedly"
 * loop the operator observed.
 *
 * Fix: worktrees whose HEAD carries commits absent from the main checkout are
 * verify targets too (committed-but-unmerged round work). The npm-shaped
 * completion gates (tests/dist/version-bump) also stop firing on arms with no
 * package.json at the graded root — they are un-actionable there.
 */
describe('stop hook worktree visibility + non-npm gate suppression', () => {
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

  function git(cwd: string, args: string): void {
    execSync(`git -c user.email=t@t -c user.name=t ${args}`, { cwd, stdio: 'pipe' });
  }

  /** Fixture: main repo without package.json + a worktree holding committed html. */
  function fixtureCommittedWorktree(): { main: string; wt: string; stop: string } {
    const main = join(tmpdir(), `uap-wtvis-main-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    dirs.push(main);
    mkdirSync(main, { recursive: true });
    git(main, 'init -q -b main');
    writeFileSync(join(main, 'README.md'), '# fixture\n');
    git(main, 'add README.md');
    git(main, 'commit -qm scaffold');

    const wt = `${main}/.worktrees/001-round`;
    git(main, `worktree add -q -b feature/round "${wt}"`);
    // The round's artifact — committed, worktree status CLEAN. The old scan
    // saw zero uncommitted changes and skipped this worktree entirely.
    writeFileSync(join(wt, 'index.html'), '<html><body>round artifact</body></html>\n');
    git(wt, 'add index.html');
    git(wt, 'commit -qm "chore: UAP scaffold baseline"');

    return { main, wt, stop: '' };
  }

  function runStopHook(projectDir: string): string {
    const stopPath = join(projectDir, '.claude', 'hooks', 'stop.sh');
    expect(existsSync(stopPath)).toBe(true);
    return execSync(`bash "${stopPath}"`, {
      cwd: projectDir,
      env: {
        ...process.env,
        CLAUDE_PROJECT_DIR: projectDir,
        STOP_HOOK_PAYLOAD: JSON.stringify({ stop_hook_active: false }),
        UAP_VERIFY_ON_STOP: '0', // bypass the (expensive) verify run itself
      },
      stdio: 'pipe',
      timeout: 60_000,
    }).toString();
  }

  it('committed unmerged worktree counts as round work (verify targets it, checklist prints)', async () => {
    const { hooksCommand } = await import('../src/cli/hooks.js');
    const { main } = fixtureCommittedWorktree();
    await hooksCommand('install', { projectDir: main, target: 'claude' });

    const out = runStopHook(main);

    // The committed worktree must be recognized as code-changed round work —
    // the checklist only prints when CODE_CHANGED flips true.
    expect(out).toContain('COMPLETION GATE CHECKLIST');
    // Non-npm arm: the npm-shaped warnings must NOT fire…
    expect(out).not.toContain("No dist/ directory");
    expect(out).not.toContain('No version bump');
    expect(out).not.toContain('No test files modified');
    // …and the web-artifact INFO line explains why.
    expect(out).toContain('Web-artifact round');
  });

  it('npm project keeps its test/dist/version-bump gates', async () => {
    const { hooksCommand } = await import('../src/cli/hooks.js');
    const main = join(tmpdir(), `uap-wtvis-npm-${Date.now()}`);
    dirs.push(main);
    mkdirSync(join(main, 'src'), { recursive: true });
    git(main, 'init -q -b main');
    writeFileSync(join(main, 'package.json'), '{\n  "name": "fixture",\n  "version": "1.0.0"\n}\n');
    writeFileSync(join(main, 'src', 'app.ts'), 'export const x = 1;\n');
    git(main, 'add -A');
    git(main, 'commit -qm scaffold');
    // Dirty .ts change → CODE_CHANGED without any worktree involvement.
    writeFileSync(join(main, 'src', 'app.ts'), 'export const x = 2;\n');
    await hooksCommand('install', { projectDir: main, target: 'claude' });

    const out = runStopHook(main);

    expect(out).toContain('COMPLETION GATE CHECKLIST');
    expect(out).toContain('No test files modified');
    expect(out).toContain('No version bump');
  });

  it('installed stop.sh carries the committed-worktree scan block (template parity)', async () => {
    const { hooksCommand } = await import('../src/cli/hooks.js');
    const main = join(tmpdir(), `uap-wtvis-parity-${Date.now()}`);
    dirs.push(main);
    mkdirSync(main, { recursive: true });
    git(main, 'init -q -b main');
    await hooksCommand('install', { projectDir: main, target: 'claude' });

    const stop = execSync(`cat "${join(main, '.claude', 'hooks', 'stop.sh')}"`).toString();
    // The committed-unmerged scan: merge-base ancestry check feeding VERIFY_DIRS.
    expect(stop).toContain('merge-base --is-ancestor');
    expect(stop).toContain('rev-list --count');
    // Non-npm gate suppression is wired in.
    expect(stop).toContain('Web-artifact round');
  });
});
