import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

interface InstructionEntry {
  sessionID: string;
  key: string;
  value: string;
}

interface ContinuityPlugin {
  _uapRehydrateContinuity: (sessionID: string, timeoutMs?: number) => Promise<string>;
}

interface CallRecord {
  command: string;
  cwd: string;
  args: string[];
}

const ENV_KEYS = [
  'PATH',
  'UAP_CONTINUITY_CALLS',
  'UAP_GLOBAL_MODE',
  'UAP_LOCAL_MODE',
  'UAP_CONTINUITY_TEXT',
] as const;

describe('opencode continuity rehydration', () => {
  const dirs: string[] = [];
  const originalEnv = new Map<string, string | undefined>();
  for (const key of ENV_KEYS) originalEnv.set(key, process.env[key]);

  afterEach(() => {
    for (const key of ENV_KEYS) {
      const value = originalEnv.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  const generate = async () => {
    const project = mkdtempSync(join(tmpdir(), 'uap-oc-continuity-'));
    dirs.push(project);
    const { hooksCommand } = await import('../src/cli/hooks.js');
    await hooksCommand('install', { projectDir: project, target: 'opencode' });
    return project;
  };

  const installShims = (project: string) => {
    const bin = join(project, '.continuity-test-bin');
    mkdirSync(bin, { recursive: true });
    const calls = join(project, 'continuity-calls.jsonl');
    const nodeScript = (command: string) => `#!${process.execPath}
const { appendFileSync } = require('node:fs');
const args = process.argv.slice(2);
appendFileSync(process.env.UAP_CONTINUITY_CALLS, JSON.stringify({ command: '${command}', cwd: process.cwd(), args }) + '\\n');
if (args[0] === 'loops') process.exit(0);
const mode = process.env.${command === 'global' ? 'UAP_GLOBAL_MODE' : 'UAP_LOCAL_MODE'} || 'success';
if (mode === 'hang') { setInterval(() => {}, 1000); } else {
  if (mode !== 'empty') console.log(process.env.UAP_CONTINUITY_TEXT || ('${command} checkpoint'));
  process.exit(mode === 'success' || mode === 'empty' ? 0 : 1);
}
`;
    writeFileSync(join(bin, 'uap'), nodeScript('global'), { mode: 0o755 });
    writeFileSync(join(bin, 'sqlite3'), nodeScript('sqlite3'), { mode: 0o755 });
    const localCli = join(project, 'dist', 'bin', 'cli.js');
    mkdirSync(join(project, 'dist', 'bin'), { recursive: true });
    writeFileSync(localCli, nodeScript('local'), { mode: 0o755 });
    process.env.PATH = bin;
    process.env.UAP_CONTINUITY_CALLS = calls;
    process.env.UAP_GLOBAL_MODE = 'success';
    process.env.UAP_LOCAL_MODE = 'success';
    process.env.UAP_CONTINUITY_TEXT = 'continuity fixture';
    return { calls, localCli };
  };

  const loadPlugin = async (project: string) => {
    const pluginPath = join(project, '.opencode', 'plugin', 'uap-session-hooks.ts');
    return (await import(pathToFileURL(pluginPath).href)) as ContinuityPlugin & {
      default: { setup: (ctx: never) => Promise<() => void> };
    };
  };

  const readCalls = (path: string): CallRecord[] => existsSync(path)
    ? readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as CallRecord)
    : [];

  it('keeps generated and tracked plugins byte-identical and preserves the SQLite marker', async () => {
    const project = await generate();
    const generated = readFileSync(join(project, '.opencode', 'plugin', 'uap-session-hooks.ts'), 'utf8');
    const tracked = readFileSync(join(process.cwd(), '.opencode', 'plugin', 'uap-session-hooks.ts'), 'utf8');
    expect(tracked).toBe(generated);
    expect(generated).toContain('import { exec, execFile } from "node:child_process"');
    expect(generated).toContain('timeout: timeoutMs');
    expect(generated).toContain('key: "uap-continuity"');
    expect(generated).not.toContain('timeout 10 uap continuity');
    expect(generated).toContain('        await $`sqlite3 ./agents/data/memory/short_term.db "INSERT OR IGNORE INTO memories (timestamp, type, content) VALUES (\'${timestamp}\', \'action\', \'[pre-compact] Context compaction at ${timestamp}\');"`.quiet().nothrow()');
  });

  it('uses global stdout only on exit 0, with the current ID and PLUGIN_ROOT cwd', async () => {
    const project = await generate();
    const { calls, localCli } = installShims(project);
    const plugin = await loadPlugin(project);
    await expect(plugin._uapRehydrateContinuity('  session-A  ')).resolves.toBe('continuity fixture');
    const records = readCalls(calls);
    expect(records).toHaveLength(1);
    expect(records[0]).toEqual({
      command: 'global',
      cwd: project,
      args: ['continuity', 'rehydrate', '--session-id', 'session-A'],
    });
    expect(readCalls(calls).some((call) => call.command === 'local')).toBe(false);
    expect(localCli).toContain(join(project, 'dist', 'bin', 'cli.js'));
  });

  it('falls back to process.execPath and the local CLI after global failure', async () => {
    const project = await generate();
    const { calls } = installShims(project);
    process.env.UAP_GLOBAL_MODE = 'fail';
    process.env.UAP_CONTINUITY_TEXT = 'local checkpoint';
    const plugin = await loadPlugin(project);
    await expect(plugin._uapRehydrateContinuity('session-B')).resolves.toBe('local checkpoint');
    const records = readCalls(calls);
    expect(records.map((call) => call.command)).toEqual(['global', 'local']);
    expect(records[1].args).toEqual(['continuity', 'rehydrate', '--session-id', 'session-B']);
    expect(records[1].cwd).toBe(project);
  });

  it('fails open with no output when both commands fail', async () => {
    const project = await generate();
    const { calls } = installShims(project);
    process.env.UAP_GLOBAL_MODE = 'fail';
    process.env.UAP_LOCAL_MODE = 'fail';
    const plugin = await loadPlugin(project);
    await expect(plugin._uapRehydrateContinuity('session-C')).resolves.toBe('');
    expect(readCalls(calls).map((call) => call.command)).toEqual(['global', 'local']);
  });

  it('does no latest lookup for an empty or whitespace-only ID', async () => {
    const project = await generate();
    const { calls } = installShims(project);
    const plugin = await loadPlugin(project);
    await expect(plugin._uapRehydrateContinuity('  \n ')).resolves.toBe('');
    expect(readCalls(calls)).toEqual([]);
  });

  it('bounds a hanging global command with execFile timeout without GNU timeout', async () => {
    const project = await generate();
    const { calls } = installShims(project);
    process.env.UAP_GLOBAL_MODE = 'hang';
    process.env.UAP_CONTINUITY_TEXT = 'after native timeout';
    const plugin = await loadPlugin(project);
    const started = Date.now();
    await expect(plugin._uapRehydrateContinuity('session-timeout', 75)).resolves.toBe('after native timeout');
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(process.env.PATH).not.toContain('/usr/bin');
    expect(readCalls(calls).map((call) => call.command)).toEqual(['global', 'local']);
  });

  it('injects session.created continuity using the event-subscription ID shape', async () => {
    const project = await generate();
    installShims(project);
    const entries: InstructionEntry[] = [];
    const plugin = await loadPlugin(project);
    const ctx = {
      event: {
        subscribe: async function* () {
          yield { type: 'session.created', data: { sessionID: 'created-session' } };
        },
      },
      session: {
        instructions: { entry: { put: async (entry: InstructionEntry) => { entries.push(entry); } } },
        hook: async () => {},
        prompt: async () => {},
      },
      tool: { hook: async () => {} },
    };
    await plugin.default.setup(ctx as never);
    await vi.waitFor(() => {
      expect(entries.some((entry) => entry.key === 'uap-continuity')).toBe(true);
    });
    expect(entries.find((entry) => entry.key === 'uap-continuity')).toEqual({
      sessionID: 'created-session',
      key: 'uap-continuity',
      value: 'continuity fixture',
    });
  });

  it('injects compaction continuity using the direct ID shape and still runs the marker', async () => {
    const project = await generate();
    const { calls } = installShims(project);
    const entries: InstructionEntry[] = [];
    let compaction: ((event: { sessionID?: string }) => Promise<void>) | undefined;
    const plugin = await loadPlugin(project);
    const ctx = {
      event: { subscribe: async function* () { /* no subscription events */ } },
      session: {
        instructions: { entry: { put: async (entry: InstructionEntry) => { entries.push(entry); } } },
        hook: async (name: string, hook: typeof compaction) => {
          if (name === 'compaction') compaction = hook;
        },
        prompt: async () => {},
      },
      tool: { hook: async () => {} },
    };
    await plugin.default.setup(ctx as never);
    expect(compaction).toBeTypeOf('function');
    await compaction!({ sessionID: 'compaction-session' });
    expect(entries).toContainEqual({
      sessionID: 'compaction-session',
      key: 'uap-continuity',
      value: 'continuity fixture',
    });
    const records = readCalls(calls);
    const sqlite = records.find((call) => call.command === 'sqlite3');
    expect(sqlite?.args.join(' ')).toContain('INSERT OR IGNORE INTO memories');
    expect(sqlite?.args.join(' ')).toContain('[pre-compact] Context compaction at');
    expect(records.find((call) => call.command === 'global')?.args).toEqual([
      'continuity', 'rehydrate', '--session-id', 'compaction-session',
    ]);
  });
});
