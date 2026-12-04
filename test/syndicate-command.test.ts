import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collectArtifacts, readPlaneEnv } from '../src/cli/syndicate.js';

// The syndicate collectors: what `uap syndicate push` gathers from a repo
// must be complete (all five artifact families), stably keyed (idempotent
// plane upserts depend on the key), and NEVER include the policy waivers
// (they are exemption records, not shareable policy).

let repo: string;

beforeAll(() => {
  repo = mkdtempSync(join(tmpdir(), 'uap-syndicate-'));
  // patterns (with an index.json)
  mkdirSync(join(repo, '.factory', 'patterns'), { recursive: true });
  writeFileSync(join(repo, '.factory', 'patterns', 'retry-on-flake.md'), '# Retry on flake\nRetry flaky tests once.');
  writeFileSync(join(repo, '.factory', 'patterns', 'index.json'), '{"patterns":1}');
  // skills (SKILL.md per dir)
  mkdirSync(join(repo, '.factory', 'skills', 'commit-hygiene'), { recursive: true });
  writeFileSync(join(repo, '.factory', 'skills', 'commit-hygiene', 'SKILL.md'), '# Commit hygiene\nWhy over what.');
  mkdirSync(join(repo, '.factory', 'skills', 'empty-skill'), { recursive: true }); // no SKILL.md
  // droids
  mkdirSync(join(repo, '.factory', 'droids'), { recursive: true });
  writeFileSync(join(repo, '.factory', 'droids', 'reviewer.md'), '# Reviewer droid');
  // policies, with a waivers subtree that must be excluded
  mkdirSync(join(repo, 'policies', 'waivers'), { recursive: true });
  writeFileSync(join(repo, 'policies', 'no-force-push.md'), 'Never force push.');
  writeFileSync(join(repo, 'policies', 'waivers', 'schema-diff-waiver.md'), 'Waived for this repo.');
});

afterAll(() => {
  rmSync(repo, { recursive: true, force: true });
});

import { afterAll } from 'vitest';

describe('syndicate collectors', () => {
  it('collects all five artifact families with stable keys', () => {
    const all = collectArtifacts(
      repo,
      new Set(['memory', 'pattern', 'skill', 'droid', 'policy']),
      10,
    );
    const keys = all.map((a) => `${a.type}/${a.key}`);
    expect(keys).toContain('pattern/pattern-retry-on-flake');
    expect(keys).toContain('pattern/pattern-index');
    expect(keys).toContain('skill/skill-commit-hygiene');
    expect(keys).toContain('droid/droid-reviewer');
    expect(keys).toContain('policy_pack/policy-no-force-push');
    // payloads carry the content the plane will judge
    const pattern = all.find((a) => a.key === 'pattern-retry-on-flake')!;
    expect(String(pattern.payload.content)).toContain('Retry flaky tests once.');
    // a second collection is identical — the plane upsert stays idempotent
    const again = collectArtifacts(repo, new Set(['pattern']), 10).map((a) => a.key);
    expect(again).toEqual(['pattern-index', 'pattern-retry-on-flake']);
  });

  it('never collects policy waivers', () => {
    const all = collectArtifacts(repo, new Set(['policy']), 10);
    const waived = all.find((a) => String(a.key).includes('waiver'));
    expect(waived).toBeUndefined();
    expect(all.length).toBe(1);
  });

  it('collects memories from the short-term store, keyed by content hash', async () => {
    // A real sqlite db (better-sqlite3 is a dependency of the CLI memory path)
    const { createRequire } = await import('node:module');
    const requireCjs = createRequire(import.meta.url);
    const mod = requireCjs('better-sqlite3');
    const Database = mod.default ?? mod;
    mkdirSync(join(repo, 'agents', 'data', 'memory'), { recursive: true });
    const db = new Database(join(repo, 'agents', 'data', 'memory', 'short_term.db'));
    db.exec('CREATE TABLE memories (content TEXT, type TEXT, importance INTEGER, created_at TEXT)');
    db.prepare('INSERT INTO memories VALUES (?, ?, ?, ?)').run(
      'Pitfall: the interaction gate forbids off-origin navigation', 'lesson', 7, '2026-12-04T00:00:00Z');
    db.prepare('INSERT INTO memories VALUES (?, ?, ?, ?)').run(
      '[session-end] Agent stopping', 'action', 5, '2026-12-04T00:01:00Z');
    db.close();
    const mems = collectArtifacts(repo, new Set(['memory']), 10);
    expect(mems.length).toBe(1); // the lifecycle log is excluded
    expect(mems[0]!.type).toBe('memory');
    expect(mems[0]!.key).toMatch(/^mem-[0-9a-f]{12}$/);
    expect(String(mems[0]!.payload.content)).toContain('off-origin');
  });

  it('reads credentials from .uap/plane.env', () => {
    mkdirSync(join(repo, '.uap'), { recursive: true });
    writeFileSync(join(repo, '.uap', 'plane.env'), '# comment\nUAP_PLANE_URL=http://127.0.0.1:8082\nUAP_PLANE_USER_KEY=uapuk_abc\n');
    const env = readPlaneEnv(repo);
    expect(env.UAP_PLANE_URL).toBe('http://127.0.0.1:8082');
    expect(env.UAP_PLANE_USER_KEY).toBe('uapuk_abc');
    expect(env['# comment']).toBeUndefined();
  });
});
