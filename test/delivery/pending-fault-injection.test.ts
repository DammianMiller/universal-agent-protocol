import fs, {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

describe('pending replay fault injection', () => {
  let dir: string;
  let noDetach: string | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'pending-faults-'));
    noDetach = process.env.UAP_DELIVER_NO_DETACH;
    process.env.UAP_DELIVER_NO_DETACH = '1';
    process.exitCode = 0;
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    syncBuiltinESMExports();
    if (noDetach === undefined) delete process.env.UAP_DELIVER_NO_DETACH;
    else process.env.UAP_DELIVER_NO_DETACH = noDetach;
    process.exitCode = 0;
    rmSync(dir, { recursive: true, force: true });
  });

  it('restores the first file when the second descriptor write throws', async () => {
    const first = join(dir, 'first.js');
    const second = join(dir, 'second.js');
    writeFileSync(first, 'first-original');
    writeFileSync(second, 'second-original');
    mkdirSync(join(dir, '.uap'));
    const intents = [
      { ts: 1, tool: 'Write', file_path: 'first.js', edit: { content: 'first-new' } },
      { ts: 2, tool: 'Write', file_path: 'second.js', edit: { content: 'second-new' } },
    ];
    const pending = Buffer.from(intents.map((item) => JSON.stringify(item)).join('\n') + '\n');
    writeFileSync(join(dir, '.uap', 'pending-deliver.jsonl'), pending);
    const actualWrite = fs.writeSync;
    let thrown = false;
    vi.spyOn(fs, 'writeSync').mockImplementation(((
      fd: number, buffer: ArrayBufferView, offset?: number, length?: number, position?: number | null,
    ) => {
      let path = '';
      try { path = readlinkSync(`/proc/self/fd/${fd}`); } catch { /* unrelated descriptor */ }
      if (path === second && !thrown) {
        thrown = true;
        throw new Error('injected second write failure');
      }
      return Reflect.apply(actualWrite, fs, [fd, buffer, offset, length, position]) as number;
    }) as unknown as typeof fs.writeSync);
    syncBuiltinESMExports();
    vi.resetModules();
    const { applyPendingIntents } = await import('../../src/delivery/pending-intents.js');
    expect(() => applyPendingIntents(dir, undefined, { deferConsumption: true })).toThrow('rolled back 2 modified');
    expect(thrown).toBe(true);
    expect(readFileSync(first, 'utf-8')).toBe('first-original');
    expect(readFileSync(second, 'utf-8')).toBe('second-original');
    expect(readFileSync(join(dir, '.uap', 'pending-deliver.jsonl')).equals(pending)).toBe(true);
  });

  it('rolls back a green replay when preserving the second original fails', async () => {
    const first = join(dir, 'first.js');
    const second = join(dir, 'second.js');
    const firstOriginal = 'export const first = \'original\';\n';
    const secondOriginal = 'export const second = \'original\';\n';
    writeFileSync(first, firstOriginal);
    writeFileSync(second, secondOriginal);
    writeFileSync(join(dir, '.uap.json'), JSON.stringify({ delivery: { gates: [
      { id: 'fast', cmd: 'node -e "process.exit(0)"', tier: 'fast', required: true },
    ] } }));
    mkdirSync(join(dir, '.uap'));
    const intents = [
      { ts: 1, tool: 'Write', file_path: 'first.js', edit: { content: 'export const first = \'new\';\n' } },
      { ts: 2, tool: 'Write', file_path: 'second.js', edit: { content: 'export const second = \'new\';\n' } },
    ];
    const pending = Buffer.from(intents.map((item) => JSON.stringify(item)).join('\n') + '\n');
    const queue = join(dir, '.uap', 'pending-deliver.jsonl');
    writeFileSync(queue, pending);
    const actualWrite = fs.writeSync;
    const originalsRoot = join(dir, '.uap', 'pending-replay-originals');
    let injected = false;
    vi.spyOn(fs, 'writeSync').mockImplementation(((
      fd: number, buffer: ArrayBufferView, offset?: number, length?: number, position?: number | null,
    ) => {
      let path = '';
      try { path = readlinkSync(`/proc/self/fd/${fd}`); } catch { /* unrelated descriptor */ }
      if (path.startsWith(originalsRoot + '/') && path.endsWith('/second.js') && !injected) {
        injected = true;
        throw new Error('injected second original backup write failure');
      }
      return Reflect.apply(actualWrite, fs, [fd, buffer, offset, length, position]) as number;
    }) as unknown as typeof fs.writeSync);
    syncBuiltinESMExports();
    vi.resetModules();
    const { deliverCommand } = await import('../../src/cli/deliver.js');
    const { readPendingReplayOutcome } = await import('../../src/delivery/pending-intents.js');
    const baseline = process.listenerCount('exit');
    await deliverCommand('', {
      pending: true,
      projectRoot: dir,
      pendingLadderRunner: (rungs) => ({
        passed: true,
        score: 1,
        feedback: '',
        results: rungs.map((rung) => {
          if (rung.id === 'execution') {
            const resultPath = rung.args[rung.args.length - 1];
            if (resultPath) writeFileSync(resultPath, JSON.stringify({
              passed: true, exitCode: 0, outputTail: '', durationMs: 1, via: 'vm-dom',
            }));
          }
          return {
            id: rung.id, name: rung.name, passed: true, skipped: false,
            exitCode: 0, durationMs: 1, outputTail: '',
          };
        }),
      }),
      pendingVisualBrowserFactory: () => { throw new Error('Chromium unavailable in test'); },
    });
    expect(injected).toBe(true);
    expect(process.exitCode).toBe(2);
    expect(process.listenerCount('exit')).toBe(baseline);
    expect(readFileSync(first, 'utf-8')).toBe(firstOriginal);
    expect(readFileSync(second, 'utf-8')).toBe(secondOriginal);
    expect(readFileSync(queue).equals(pending)).toBe(true);
    expect(existsSync(join(dir, '.uap', 'pending-deliver.applied.jsonl'))).toBe(false);
    const backupBatches = readdirSync(originalsRoot);
    expect(backupBatches).toHaveLength(1);
    for (const batch of backupBatches) expect(readdirSync(join(originalsRoot, batch))).toEqual([]);
    const outcome = readPendingReplayOutcome(dir);
    expect(outcome?.verification.fast.status).toBe('passed');
    expect(outcome?.gates?.feedback).toContain('original-preservation');
    expect(outcome?.rolledBack).toEqual({ restored: 2, removed: 0 });
  });

  it.each([1, 2])('restores both queue roots after a post-rename failure in phase %s', async (failureAt) => {
    const a = join(dir, 'a');
    const b = join(dir, 'b');
    mkdirSync(join(a, '.uap'), { recursive: true });
    mkdirSync(join(b, '.uap'), { recursive: true });
    const first = { ts: 1, tool: 'Write', file_path: 'a.js', edit: { content: 'a' } };
    const second = { ts: 2, tool: 'Write', file_path: 'b.js', edit: { content: 'b' } };
    const pendingA = Buffer.from(JSON.stringify(first) + '\r\n');
    const pendingB = Buffer.from(JSON.stringify(second) + '\n');
    const archiveA = Buffer.from('{"archive":"A"}');
    const archiveB = Buffer.from('{"archive":"B"}\n');
    writeFileSync(join(a, '.uap', 'pending-deliver.jsonl'), pendingA);
    writeFileSync(join(b, '.uap', 'pending-deliver.jsonl'), pendingB);
    writeFileSync(join(a, '.uap', 'pending-deliver.applied.jsonl'), archiveA);
    writeFileSync(join(b, '.uap', 'pending-deliver.applied.jsonl'), archiveB);
    for (const root of [a, b]) {
      chmodSync(join(root, '.uap', 'pending-deliver.jsonl'), 0o600);
      chmodSync(join(root, '.uap', 'pending-deliver.applied.jsonl'), 0o600);
    }
    const actualFsync = fs.fsyncSync;
    const bUap = join(b, '.uap');
    let parentFsyncs = 0;
    vi.spyOn(fs, 'fsyncSync').mockImplementation((fd: number) => {
      let path = '';
      try { path = readlinkSync(`/proc/self/fd/${fd}`); } catch { /* unrelated descriptor */ }
      if (path === bUap) {
        parentFsyncs += 1;
        if (parentFsyncs === failureAt) throw new Error('injected post-rename fsync failure');
      }
      actualFsync(fd);
    });
    syncBuiltinESMExports();
    vi.resetModules();
    const { commitPendingIntents } = await import('../../src/delivery/pending-intents.js');
    expect(() => commitPendingIntents([
      { logRoot: a, intents: [first] },
      { logRoot: b, intents: [second] },
    ])).toThrow('injected post-rename fsync failure');
    for (const [root, pending, archive] of [[a, pendingA, archiveA], [b, pendingB, archiveB]] as const) {
      expect(readFileSync(join(root, '.uap', 'pending-deliver.jsonl')).equals(pending)).toBe(true);
      expect(readFileSync(join(root, '.uap', 'pending-deliver.applied.jsonl')).equals(archive)).toBe(true);
      expect(statSync(join(root, '.uap', 'pending-deliver.jsonl')).mode & 0o777).toBe(0o600);
      expect(statSync(join(root, '.uap', 'pending-deliver.applied.jsonl')).mode & 0o777).toBe(0o600);
    }
  });
});
