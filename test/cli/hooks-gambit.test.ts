/**
 * Gambit hooks target: install writes the Claude-shaped hooks.json gambit
 * expects, the doctor reports the trust gap honestly, and the global scope
 * never leaks into a project install.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, mkdirSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { hooksCommand, auditPlatform, HOOK_CONTRACTS, ALL_TARGETS } from '../../src/cli/hooks.js';

describe('gambit hooks target', () => {
  const dirs: string[] = [];
  const fresh = (prefix = 'uap-gambit-'): string => {
    const d = mkdtempSync(join(tmpdir(), prefix));
    dirs.push(d);
    return d;
  };
  afterEach(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
    dirs.length = 0;
  });

  it('is a listed target with a degradation contract', () => {
    expect(ALL_TARGETS).toContain('gambit');
    expect(HOOK_CONTRACTS.gambit.hardGate).toContain('PreToolUse');
  });

  it('installs the Claude-shaped hook set gambit reads, and audits as wired', async () => {
    const proj = fresh();
    await hooksCommand('install', { target: 'gambit', projectDir: proj });

    const hooksPath = join(proj, '.gambit', 'hooks.json');
    expect(existsSync(hooksPath), 'hooks.json written').toBe(true);
    // gambit requires a top-level "hooks" object of events ("it has no \"hooks\"
    // object" is its own parse error), each event a list of {matcher, hooks:[…]}.
    const cfg = (JSON.parse(readFileSync(hooksPath, 'utf-8')) as { hooks: Record<string, Record<string, unknown>[]> }).hooks;
    // gambit requires: an object of events, each an array of {matcher, hooks:[{type:"command",command}]}
    for (const event of ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PreCompact', 'PostCompact', 'Stop', 'SessionEnd']) {
      const entries = cfg[event];
      expect(Array.isArray(entries), `${event} is a list`).toBe(true);
      for (const entry of entries) {
        expect(typeof entry.matcher, `${event} matcher is text`).toBe('string');
        expect(Array.isArray(entry.hooks), `${event} hooks list`).toBe(true);
        for (const h of entry.hooks as { type: string; command: string }[]) {
          expect(h.type).toBe('command');
          expect(h.command).toContain(join(proj, '.gambit', 'hooks'));
        }
      }
    }
    // gambit's own tool namespace in the matchers, gate wired on edit + bash
    const pre = cfg.PreToolUse.flatMap((e) => (e.hooks as { command: string }[]).map((h) => h.command));
    expect(cfg.PreToolUse.map((e) => e.matcher)).toEqual(
      expect.arrayContaining(['edit|write|patchFile', 'bash', 'spawnAgent|runAgents|activateSkill']),
    );
    expect(pre.some((c) => c.includes('uap-policy-gate.sh'))).toBe(true);
    expect(existsSync(join(proj, '.gambit', 'hooks', 'uap-policy-gate.sh')), 'gate script co-located').toBe(true);

    const row = auditPlatform(proj, 'gambit');
    expect(row.tier).toBe('gateable');
    expect(row.scriptPresent).toBe(true);
    expect(row.wired).toBe(true);
  });

  it('is idempotent: a second install keeps one entry set and preserves user hooks', async () => {
    const proj = fresh();
    await hooksCommand('install', { target: 'gambit', projectDir: proj });
    const hooksPath = join(proj, '.gambit', 'hooks.json');
    const first = readFileSync(hooksPath, 'utf-8');

    await hooksCommand('install', { target: 'gambit', projectDir: proj });
    expect(readFileSync(hooksPath, 'utf-8'), 'byte-stable across installs').toBe(first);

    // A user hook on the same event survives the merge.
    const cfg = JSON.parse(first) as { hooks: Record<string, unknown[]> } & Record<string, unknown>;
    cfg.hooks.SessionStart = [
      ...cfg.hooks.SessionStart,
      { matcher: '', hooks: [{ type: 'command', command: 'echo mine' }] },
    ];
    writeFileSync(hooksPath, JSON.stringify(cfg, null, 2));
    await hooksCommand('install', { target: 'gambit', projectDir: proj });
    const after = JSON.parse(readFileSync(hooksPath, 'utf-8')) as { hooks: { SessionStart: { hooks: { command: string }[] }[] } };
    expect(after.hooks.SessionStart.flatMap((e) => e.hooks.map((h) => h.command))).toContain('echo mine');
  });

  it('reports the trust gap both ways: INERT when untrusted, trusted when listed', async () => {
    const home = fresh('uap-gambit-trust-');
    const proj = fresh('uap-gambit-untrusted-');
    const prev = process.env.GAMBIT_DATA_HOME;
    process.env.GAMBIT_DATA_HOME = home;
    try {
      await hooksCommand('install', { target: 'gambit', projectDir: proj });
      const row = auditPlatform(proj, 'gambit');
      // Install succeeds anywhere, but gambit runs project hooks ONLY in folders
      // it has trusted: the note must say the wiring is INERT rather than claim
      // enforcement the harness will not deliver.
      expect(row.wired).toBe(true);
      expect(row.note).toContain('INERT');

      // Same install, now listed in gambit's trusted folders: the gap closes.
      mkdirSync(home, { recursive: true });
      writeFileSync(join(home, 'trusted-folders.json'), JSON.stringify({ folders: [proj] }));
      expect(auditPlatform(proj, 'gambit').note).toContain('folder trusted');
    } finally {
      if (prev === undefined) delete process.env.GAMBIT_DATA_HOME;
      else process.env.GAMBIT_DATA_HOME = prev;
    }
  });

  it('the global scope writes only under GAMBIT_DATA_HOME', async () => {
    const home = fresh('uap-gambit-home-');
    const proj = fresh('uap-gambit-proj-');
    const prev = process.env.GAMBIT_DATA_HOME;
    process.env.GAMBIT_DATA_HOME = home;
    try {
      await hooksCommand('install', { target: 'gambit', projectDir: proj, global: true });
      expect(existsSync(join(home, 'hooks.json')), 'global hooks.json').toBe(true);
      expect(existsSync(join(home, 'hooks', 'uap-policy-gate.sh')), 'global gate script').toBe(true);
      expect(existsSync(join(proj, '.gambit')), 'project untouched by a global install').toBe(false);
      // Doctor falls back to the global scope when the project has none.
      const row = auditPlatform(proj, 'gambit');
      expect(row.wired).toBe(true);
      expect(row.note).toContain('global install');
    } finally {
      if (prev === undefined) delete process.env.GAMBIT_DATA_HOME;
      else process.env.GAMBIT_DATA_HOME = prev;
    }
  });

  it('ships the five shared capability skills in the repo-shared scope gambit reads', async () => {
    const proj = fresh();
    await hooksCommand('install', { target: 'gambit', projectDir: proj });
    for (const skill of ['uap-memory', 'uap-worktree', 'uap-patterns', 'uap-tasks', 'uap-coordination']) {
      expect(
        existsSync(join(proj, '.agents', 'skills', skill, 'SKILL.md')),
        `${skill} readable by gambit`,
      ).toBe(true);
    }
  });

  it('a fresh folder with no gambit at all audits as not-installed, not broken', async () => {
    const proj = fresh();
    // The audit falls back to the GLOBAL scope, so point that at an empty dir:
    // otherwise this asserts against whatever the developer has in ~/.gambit.
    const prev = process.env.GAMBIT_DATA_HOME;
    process.env.GAMBIT_DATA_HOME = fresh('uap-gambit-empty-home-');
    try {
      const row = auditPlatform(proj, 'gambit');
      expect(row.scriptPresent).toBe(false);
      expect(row.wired).toBe(false);
      expect(row.note).toContain('not installed');
    } finally {
      if (prev === undefined) delete process.env.GAMBIT_DATA_HOME;
      else process.env.GAMBIT_DATA_HOME = prev;
    }
  });

  it('reads an existing broken hooks.json as empty instead of throwing', async () => {
    const proj = fresh();
    mkdirSync(join(proj, '.gambit'), { recursive: true });
    writeFileSync(join(proj, '.gambit', 'hooks.json'), '{ this is not json');
    await hooksCommand('install', { target: 'gambit', projectDir: proj });
    const cfg = JSON.parse(readFileSync(join(proj, '.gambit', 'hooks.json'), 'utf-8')) as { hooks: Record<string, unknown> };
    expect(Array.isArray(cfg.hooks.PreToolUse)).toBe(true);
  });

  it('keeps an operator hook wired on the same event and matcher as ours', async () => {
    const proj = fresh();
    await hooksCommand('install', { target: 'gambit', projectDir: proj });
    const hooksPath = join(proj, '.gambit', 'hooks.json');
    const cfg = JSON.parse(readFileSync(hooksPath, 'utf-8')) as {
      hooks: { PreToolUse: { matcher: string; hooks: { type: string; command: string }[] }[] };
    };
    // The operator adds their own command INTO one of our entries (same matcher).
    cfg.hooks.PreToolUse[0].hooks.push({ type: 'command', command: 'bash /opt/mine/guard.sh' });
    writeFileSync(hooksPath, JSON.stringify(cfg, null, 2) + '\n');

    await hooksCommand('install', { target: 'gambit', projectDir: proj });
    const after = JSON.parse(readFileSync(hooksPath, 'utf-8')) as typeof cfg;
    const cmds = after.hooks.PreToolUse.flatMap((e) => e.hooks.map((h) => h.command));
    expect(cmds).toContain('bash /opt/mine/guard.sh');
    // Our hooks come back in canonical form, each exactly once across the event.
    expect(cmds.filter((c) => c.includes('uap-policy-gate.sh')).length).toBe(3);
    expect(cmds.filter((c) => c.includes('pre-tool-use-edit-write.sh')).length).toBe(1);
  });
});
