/**
 * A policy's enforcer must be findable however the policy is named.
 *
 * `autoAttachEnforcer` matched the stored policy name against the slug
 * exactly. Policies are stored under their markdown H1, and older catalog
 * entries use a Title Case heading — so `enforcement-self-protect` never
 * matched "Enforcement Self-Protect", no executable_tools row was written, and
 * uap-policy-gate.sh (which finds runnable policies by INNER JOINing policies
 * against executable_tools) could not see the policy at all.
 *
 * The visible symptom was the gate FAILING CLOSED on every edit to the
 * enforcement surface, in every checkout, reporting "self-protect not
 * registered/active". 31 active policies were in that state.
 */
import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { CORE, SCENARIOS } from '../src/config/policy-recommendations.js';
import { policyNameSlug } from '../src/cli/policy.js';

describe('policyNameSlug', () => {
  it('maps a Title Case policy heading onto its slug', () => {
    // The exact case that broke self-protect.
    expect(policyNameSlug('Enforcement Self-Protect')).toBe('enforcement-self-protect');
    expect(policyNameSlug('Worktree Enforcement')).toBe('worktree-enforcement');
    expect(policyNameSlug('Completion Gate')).toBe('completion-gate');
  });

  it('leaves a name that is already a slug unchanged', () => {
    // The policies that DID work all had slug names; they must keep working.
    expect(policyNameSlug('worktree-required')).toBe('worktree-required');
    expect(policyNameSlug('memory-before-plan')).toBe('memory-before-plan');
  });

  it('collapses punctuation and trims the edges', () => {
    expect(policyNameSlug('Policy: Branch Freshness')).toBe('policy-branch-freshness');
    expect(policyNameSlug('  Spaced  Out  ')).toBe('spaced-out');
  });

  it('maps the duplicate spellings of one policy onto the same slug', () => {
    // Both rows exist in the wild, and the gate may pick either — which is why
    // the enforcer is attached to every match, not just the first.
    expect(policyNameSlug('Enforcement Self Protect')).toBe('enforcement-self-protect');
    expect(policyNameSlug('Enforcement Self-Protect')).toBe('enforcement-self-protect');
  });
});

/**
 * terminal-state-poll-guard (2026-12-29): the policy that stops an agent
 * re-polling a terminal CI run was prose in `policies/` for a whole release, and
 * nothing blocked on it — `uap policy list` reads the catalog under
 * `src/policies/schemas/policies/`, and the gate only runs a policy that has an
 * attached enforcer. A rule with no catalog entry and no enforcer is a
 * suggestion. This pins the pair so the guard cannot decay back into a
 * recommendation, and pins the behaviour it exists to prevent.
 */
describe('terminal-state-poll-guard is executable, not advisory', () => {
  const ROOT = process.cwd();
  const schema = join(ROOT, 'src/policies/schemas/policies/terminal-state-poll-guard.md');
  const enforcer = join(ROOT, 'src/policies/enforcers/terminal_state_poll_guard.py');

  it('ships as a catalog schema with an enforcer of the matching slug', () => {
    expect(existsSync(schema), 'no catalog schema — `uap policy install` cannot find it').toBe(true);
    expect(existsSync(enforcer), 'no enforcer — the gate has nothing to run').toBe(true);
    // autoAttachEnforcer maps the slug to underscores; a mismatch silently
    // installs the policy with no executable_tools row (the self-protect bug).
    expect(policyNameSlug('terminal-state-poll-guard')).toBe('terminal-state-poll-guard');
  });

  it('is REQUIRED and hard-blocks rather than warning', () => {
    const md = readFileSync(schema, 'utf8');
    expect(md.split('\n')[0]).toBe('# terminal-state-poll-guard');
    expect(md).toMatch(/\*\*Level\*\*: REQUIRED/);
    expect(md).toMatch(/\*\*Enforcement Stage\*\*: pre-exec/);
    const src = readFileSync(enforcer, 'utf8');
    // emit(False, ...) is the block path; a warning-only guard is the drift.
    expect(src).toMatch(/emit\(\s*\n?\s*False/);
  });

  it('is recommended by default, so a fresh install gets it', () => {
    const slugs = [...CORE, ...SCENARIOS.flatMap((s) => s.extra ?? [])].map((r) => r.slug);
    expect(slugs).toContain('terminal-state-poll-guard');
  });
});

describe('terminal-state-poll-guard enforcer behaviour', () => {
  const ROOT = process.cwd();
  const ENFORCER = join(ROOT, 'src/policies/enforcers/terminal_state_poll_guard.py');

  /** Runs the enforcer with an isolated state dir. exit 0 = allowed, 2 = blocked. */
  function run(stateDir: string, command: string, op = 'Bash'): number {
    const { spawnSync } = require('node:child_process') as typeof import('node:child_process');
    const r = spawnSync(
      'python3',
      [ENFORCER, '--operation', op, '--args', JSON.stringify({ command })],
      { env: { ...process.env, UAP_STATE_DIR: stateDir, UAP_TERMINAL_POLL_OFF: '' }, encoding: 'utf8' }
    );
    return r.status ?? -1;
  }

  it('allows the first three identical status queries and blocks the fourth', () => {
    const dir = mkdtempSync(join(tmpdir(), 'poll-guard-'));
    try {
      const cmd = 'gh run view 52478326751 --json status,conclusion';
      expect(run(dir, cmd)).toBe(0);
      expect(run(dir, cmd)).toBe(0);
      expect(run(dir, cmd)).toBe(0);
      expect(run(dir, cmd), 'the 4th identical poll must block').toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not treat a DIFFERENT query as the same poll', () => {
    const dir = mkdtempSync(join(tmpdir(), 'poll-guard-'));
    try {
      expect(run(dir, 'gh run view 111 --json status')).toBe(0);
      expect(run(dir, 'gh run view 222 --json status')).toBe(0);
      expect(run(dir, 'gh run view 333 --json status')).toBe(0);
      expect(run(dir, 'gh run view 444 --json status')).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('never touches ordinary shell work', () => {
    const dir = mkdtempSync(join(tmpdir(), 'poll-guard-'));
    try {
      // Four identical BUILDS are not a poll. Over-matching here is how a
      // guardrail gets disabled by its own noise.
      for (let i = 0; i < 5; i++) expect(run(dir, 'npm run build')).toBe(0);
      // Quoted prose that merely mentions a status command is not one either.
      for (let i = 0; i < 5; i++) expect(run(dir, 'echo "gh run view 999"')).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('is inert on non-shell operations', () => {
    const dir = mkdtempSync(join(tmpdir(), 'poll-guard-'));
    try {
      for (let i = 0; i < 5; i++) {
        expect(run(dir, 'gh run view 1 --json status', 'Edit')).toBe(0);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('honours the operator override', () => {
    const dir = mkdtempSync(join(tmpdir(), 'poll-guard-'));
    try {
      const cmd = 'systemctl --user is-active uap-anthropic-proxy.service';
      // Budget is 3, so polls 1-3 pass and the 4th blocks; the override then
      // has to clear a call that is already over budget.
      for (let i = 0; i < 3; i++) expect(run(dir, cmd)).toBe(0);
      expect(run(dir, cmd), '4th poll must block before the override is tested').toBe(2);
      const { spawnSync } = require('node:child_process') as typeof import('node:child_process');
      const r = spawnSync(
        'python3',
        [ENFORCER, '--operation', 'Bash', '--args', JSON.stringify({ command: cmd })],
        { env: { ...process.env, UAP_STATE_DIR: dir, UAP_TERMINAL_POLL_OFF: '1' }, encoding: 'utf8' }
      );
      expect(r.status).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
