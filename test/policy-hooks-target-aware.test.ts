import { describe, it, expect, beforeAll } from 'vitest';
import {
  existsSync,
  readFileSync,
  mkdtempSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join, dirname } from 'path';
import { execSync } from 'child_process';
import { fileURLToPath } from 'url';

/**
 * TARGET-AWARE commit guard (fixed 2026-11-29, client-reported on the
 * voxel-pagoda arm): the bash hook used to judge ONLY the harness payload
 * cwd. Two defects fell out, both covered here:
 *   1. False block: `cd .worktrees/<slug> && git commit` — a legitimate
 *      in-worktree commit was blocked because the harness cwd was the
 *      project root.
 *   2. Silent bypass: `git -C <dir> commit` — the old trigger regex
 *      (`\bgit\s+commit\b`) never matched the -C form, so a direct master
 *      commit slipped through entirely. (Clients noticed the bypass worked
 *      and adopted it as a "workaround".)
 * The guard now derives the git target from the command itself and matches
 * both forms.
 */

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const rootDir = join(__dirname, '..');

const cleanGitEnv = (): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  return env;
};

const setupTempRepo = (): string => {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'uap-wt-hook-test-'));
  const env = cleanGitEnv();
  execSync(`git -C "${tmpRoot}" init -q`, { env });
  execSync(`git -C "${tmpRoot}" config user.email test@test`, { env });
  execSync(`git -C "${tmpRoot}" config user.name test`, { env });
  execSync(`git -C "${tmpRoot}" commit -q --allow-empty -m init`, { env });
  execSync(`git -C "${tmpRoot}" branch -m master`, { env });
  // Mandate worktree enforcement (gitignored at the real main root).
  writeFileSync(
    join(tmpRoot, '.uap.json'),
    JSON.stringify({ worktrees: { enabled: true, enforce: true } }),
  );
  // A linked worktree on a feature branch, where legit commits happen.
  execSync(
    `git -C "${tmpRoot}" worktree add -b feature/wt-hook-probe "${join(tmpRoot, '.worktrees', 'probe-slug')}" -q`,
    { env },
  );
  return tmpRoot;
};

const runHook = (tmpRepo: string, command: string): { status: number; stderr: string } => {
  const hookPath = join(rootDir, '.claude/hooks/pre-tool-use-bash.sh');
  const input = JSON.stringify({
    tool_name: 'Bash',
    cwd: tmpRepo, // harness cwd = project root, the live incident's shape
    tool_input: { command },
  });
  try {
    execSync(`echo '${input}' | bash "${hookPath}"`, {
      encoding: 'utf-8',
      cwd: tmpRepo,
      env: { ...cleanGitEnv(), CLAUDE_PROJECT_DIR: tmpRepo },
    });
    return { status: 0, stderr: '' };
  } catch (err: unknown) {
    const error = err as { status: number; stderr: string };
    return { status: error.status ?? 1, stderr: error.stderr ?? '' };
  }
};

describe('bash hook: target-aware worktree commit guard', () => {
  let tmpRepo = '';

  beforeAll(() => {
    expect(existsSync(join(rootDir, '.claude/hooks/pre-tool-use-bash.sh'))).toBe(true);
    const tpl = readFileSync(join(rootDir, 'templates/hooks/pre-tool-use-bash.sh'), 'utf-8');
    expect(tpl).toContain('TARGET-AWARE'); // the fix must ship in the template
    tmpRepo = setupTempRepo();
  });

  it('allows cd <worktree> && git commit (false-block regression, defect 1)', () => {
    const r = runHook(tmpRepo, `cd "${join(tmpRepo, '.worktrees', 'probe-slug')}" && git commit -q --allow-empty -m wt`);
    expect(r.status).toBe(0);
  });

  it('allows git -C <worktree> commit (defect 2, worktree target)', () => {
    const r = runHook(tmpRepo, `git -C "${join(tmpRepo, '.worktrees', 'probe-slug')}" commit -q --allow-empty -m wt`);
    expect(r.status).toBe(0);
  });

  it('blocks git -C <main-repo> commit on master (silent-bypass closed)', () => {
    const r = runHook(tmpRepo, `git -C "${tmpRepo}" commit -q --allow-empty -m direct`);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('BLOCKED [worktree-enforcement]');
  });

  it('still blocks a bare git commit on master from the harness cwd', () => {
    const r = runHook(tmpRepo, 'git commit -q --allow-empty -m direct');
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('BLOCKED [worktree-enforcement]');
  });

  it('still allows an automated version bump on master', () => {
    const r = runHook(tmpRepo, 'git commit -q --allow-empty -m "chore: bump version to 9.9.9"');
    expect(r.status).toBe(0);
  });
});
