import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import {
  mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const HOOKS = ['session-start.sh', 'post-compact.sh'] as const;
const rootDir = process.cwd();

function checkpoint(sessionId: string, objective: string, updatedAt: string): string {
  return JSON.stringify({
    version: 1, sessionId, objective, requirements: [], verifiedSteps: [],
    pendingJobs: [], pendingIntents: [], nextAction: objective, updatedAt,
  });
}

describe.each(HOOKS)('%s continuity rehydration', (hook) => {
  let base: string;
  let project: string;
  let bin: string;
  let hookPath: string;
  let callLog: string;

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), `uap-${hook}-continuity-`));
    project = join(base, 'project');
    bin = join(base, 'bin');
    callLog = join(base, 'calls.log');
    mkdirSync(project, { recursive: true });
    mkdirSync(bin, { recursive: true });
    hookPath = join(base, hook);
    writeFileSync(hookPath, readFileSync(join(rootDir, 'templates/hooks', hook)), { mode: 0o755 });
  });

  afterEach(() => rmSync(base, { recursive: true, force: true }));

  function installGlobal(status: number): void {
    const output = status === 0 ? 'GLOBAL_CONTINUITY' : 'UNSAFE_GLOBAL_STDOUT';
    writeFileSync(join(bin, 'uap'), `#!/usr/bin/env bash
printf 'global:%s\\n' "$*" >> "$UAP_CALL_LOG"
printf '%s\\n' '${output}'
exit ${status}
`, { mode: 0o755 });
  }

  function installLocal(status: number): void {
    const target = join(project, 'dist/bin/cli.js');
    mkdirSync(dirname(target), { recursive: true });
    const output = status === 0 ? 'LOCAL_CONTINUITY' : 'UNSAFE_LOCAL_STDOUT';
    writeFileSync(target, `import fs from 'node:fs';
fs.appendFileSync(process.env.UAP_CALL_LOG, 'local:' + process.argv.slice(2).join(' ') + '\\n');
console.log('${output}');
process.exit(${status});
`, { mode: 0o755 });
  }

  function run(payload: unknown = {}, extra: Record<string, string> = {}) {
    return spawnSync('bash', [hookPath], {
      input: JSON.stringify(payload), encoding: 'utf8', timeout: 10_000,
      env: {
        ...process.env,
        CLAUDE_PROJECT_DIR: '', CURSOR_PROJECT_DIR: '', FACTORY_PROJECT_DIR: project,
        CLAUDE_SESSION_ID: '', FACTORY_SESSION_ID: '', UAP_SESSION_ID: '', CURSOR_SESSION_ID: '',
        PATH: `${dirname(process.execPath)}:${bin}:/usr/bin:/bin`, UAP_CALL_LOG: callLog,
        ...extra,
      },
    });
  }

  it('uses global stdout only on exit zero', () => {
    installGlobal(0);
    const result = run({ session_id: 'current-session' });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('GLOBAL_CONTINUITY');
    expect(readFileSync(callLog, 'utf8')).toContain('continuity rehydrate --session-id current-session');
  });

  it('falls back to local dist on global failure and discards failed stdout', () => {
    installGlobal(1);
    installLocal(0);
    const result = run({ sessionId: 'current-session' });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('LOCAL_CONTINUITY');
    expect(result.stdout).not.toContain('UNSAFE_GLOBAL_STDOUT');
    const calls = readFileSync(callLog, 'utf8');
    expect(calls).toContain('global:continuity rehydrate --session-id current-session');
    expect(calls).toContain('local:continuity rehydrate --session-id current-session');
  });

  it('emits no failed global or local stdout', () => {
    installGlobal(1);
    installLocal(1);
    const result = run({ sessionID: 'current-session' });
    expect(result.status).toBe(0);
    expect(result.stdout).not.toContain('UNSAFE_GLOBAL_STDOUT');
    expect(result.stdout).not.toContain('UNSAFE_LOCAL_STDOUT');
  });

  it('does no lookup without a current ID', () => {
    installGlobal(0);
    installLocal(0);
    const result = run({});
    expect(result.status).toBe(0);
    expect(() => readFileSync(callLog)).toThrow();
    expect(result.stdout).not.toContain('GLOBAL_CONTINUITY');
    expect(result.stdout).not.toContain('LOCAL_CONTINUITY');
  });

  it('does not support legacy UAP or Cursor session IDs', () => {
    installGlobal(0);
    installLocal(0);
    const result = run({}, { UAP_SESSION_ID: 'legacy-uap', CURSOR_SESSION_ID: 'legacy-cursor' });
    expect(result.status).toBe(0);
    expect(() => readFileSync(callLog)).toThrow();
  });

  it('uses payload, Claude, then Factory session ID precedence', () => {
    installGlobal(0);
    expect(run({ session: { id: 'payload-id' } }, {
      CLAUDE_SESSION_ID: 'claude-id', FACTORY_SESSION_ID: 'factory-id',
    }).status).toBe(0);
    expect(run({}, { CLAUDE_SESSION_ID: 'claude-id', FACTORY_SESSION_ID: 'factory-id' }).status).toBe(0);
    expect(run({}, { FACTORY_SESSION_ID: 'factory-id' }).status).toBe(0);
    const calls = readFileSync(callLog, 'utf8');
    expect(calls.indexOf('payload-id')).toBeLessThan(calls.indexOf('claude-id'));
    expect(calls.indexOf('claude-id')).toBeLessThan(calls.indexOf('factory-id'));
    expect(calls).not.toContain('latest');
  });

  it('rehydrates the requested session when file recency and checkpoint recency disagree', () => {
    installGlobal(1);
    const directory = join(project, '.uap/continuity');
    mkdirSync(directory, { recursive: true });
    const current = join(directory, 'current.json');
    writeFileSync(current, checkpoint('current', 'CURRENT_SESSION_ONLY', '2026-12-01T00:00:00Z'));
    writeFileSync(join(directory, 'zz-newer.json'), checkpoint('zz-newer', 'WRONG_OTHER_SESSION', '2026-12-10T00:00:00Z'));
    utimesSync(current, new Date('2026-12-11T00:00:00Z'), new Date('2026-12-11T00:00:00Z'));
    const target = join(project, 'dist/bin/cli.js');
    mkdirSync(dirname(target), { recursive: true });
    symlinkSync(join(rootDir, 'dist/bin/cli.js'), target);
    const result = run({ session_id: 'current' });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('CURRENT_SESSION_ONLY');
    expect(result.stdout).not.toContain('WRONG_OTHER_SESSION');
    expect(readFileSync(callLog, 'utf8')).toContain('--session-id current');
  });
});

describe('installed continuity hooks', () => {
  it.each(HOOKS)('%s Factory copy is byte-identical to the template', (hook) => {
    expect(readFileSync(join(rootDir, '.factory/hooks', hook), 'utf8'))
      .toBe(readFileSync(join(rootDir, 'templates/hooks', hook), 'utf8'));
  });
});
