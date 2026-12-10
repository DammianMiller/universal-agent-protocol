import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { deliverCommand, type DeliverOptions } from '../../src/cli/deliver.js';
import {
  applyPendingIntents, commitPendingIntents, readAppliedIntents, readPendingIntents, readPendingReplayOutcome,
  revertAppliedFiles, type PendingIntent,
} from '../../src/delivery/pending-intents.js';
import type { LadderRunFn } from '../../src/delivery/verifier-ladder.js';
import { runVisualGate, type VisualBrowserDriver } from '../../src/delivery/visual-gate.js';

interface EvidenceOverride {
  raw?: string;
  omit?: boolean;
  passed?: boolean | string;
  exitCode?: number;
  outputTail?: string | null;
  durationMs?: number;
  via?: string;
  failureReason?: string | number;
}

function controlledLadder(overrides = new Map<string, EvidenceOverride>(), seen: string[] = []): LadderRunFn {
  return (rungs, root) => {
    seen.push(root);
    const override = overrides.get(resolve(root));
    const results = rungs.map((rung) => {
      if (rung.id === 'execution') {
        const resultPath = rung.args[rung.args.length - 1];
        if (resultPath && !override?.omit) {
          writeFileSync(resultPath, override?.raw ?? JSON.stringify({
            passed: override?.passed ?? true,
            exitCode: override?.exitCode ?? (override?.passed === false ? 1 : 0),
            failureReason: override?.failureReason,
            outputTail: override?.outputTail === undefined ? '' : override.outputTail,
            durationMs: override?.durationMs ?? 1,
            via: override?.via ?? 'vm-dom',
          }));
        }
      }
      return {
        id: rung.id, name: rung.name, passed: true, skipped: false,
        exitCode: 0, durationMs: 1, outputTail: '',
      };
    });
    return { passed: true, score: 1, results, feedback: '' };
  };
}

function sceneBrowser(): VisualBrowserDriver {
  return {
    launch: async () => undefined,
    goto: async () => '200',
    waitForLoadState: async () => undefined,
    evaluate: async <T>(script: string): Promise<T> => (script.includes('__scene')
      ? JSON.stringify({ report: { scene: { count: 1 } } })
      : JSON.stringify({ canvas: false })) as T,
    screenshot: async (path: string) => writeFileSync(path, 'png'),
    getErrors: () => [],
    close: async () => undefined,
  };
}

function intent(ts: number, file: string, content: string): PendingIntent {
  return { ts, tool: 'Write', file_path: file, edit: { content } };
}

function recordAt(root: string, intents: PendingIntent[]): string {
  mkdirSync(join(root, '.uap'), { recursive: true });
  const raw = intents.map((item) => JSON.stringify(item)).join('\n') + '\n';
  writeFileSync(join(root, '.uap', 'pending-deliver.jsonl'), raw);
  return raw;
}

function fastGate(root: string): void {
  writeFileSync(join(root, '.uap.json'), JSON.stringify({ delivery: { gates: [
    { id: 'fast', cmd: 'node -e "process.exit(0)"', tier: 'fast', required: true },
  ] } }));
}

describe('pending replay security and transaction hardening', () => {
  let dir: string;
  let noDetach: string | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'pending-hardening-'));
    noDetach = process.env.UAP_DELIVER_NO_DETACH;
    process.env.UAP_DELIVER_NO_DETACH = '1';
    process.exitCode = 0;
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (noDetach === undefined) delete process.env.UAP_DELIVER_NO_DETACH;
    else process.env.UAP_DELIVER_NO_DETACH = noDetach;
    process.exitCode = 0;
    rmSync(dir, { recursive: true, force: true });
  });

  const run = async (options: Partial<DeliverOptions> = {}): Promise<void> => {
    await deliverCommand('', {
      ...options,
      pending: true,
      projectRoot: dir,
      pendingVisualBrowserFactory: options.pendingVisualBrowserFactory ?? ((): never => {
        throw new Error('Chromium unavailable in test');
      }),
    });
  };

  it('rejects a dangling final-component symlink without creating its outside target', () => {
    const outside = join(tmpdir(), basename(dir) + '-outside.js');
    rmSync(outside, { force: true });
    try {
      symlinkSync(outside, join(dir, 'link.js'));
      recordAt(dir, [intent(1, 'link.js', 'export const escaped = true;\n')]);
      const result = applyPendingIntents(dir, undefined, { deferConsumption: true });
      expect(result.applied).toHaveLength(0);
      expect(result.skipped[0]?.reason).toContain('target is a symlink');
      expect(existsSync(outside)).toBe(false);
      expect(readPendingIntents(dir)).toHaveLength(1);
    } finally {
      rmSync(outside, { force: true });
    }
  });

  it('refuses existing and missing writes through a symlinked-directory alias', () => {
    mkdirSync(join(dir, 'real'));
    writeFileSync(join(dir, 'real', 'existing.js'), 'export const value = 0;\n');
    symlinkSync('real', join(dir, 'alias'), 'dir');
    recordAt(dir, [
      intent(1, 'alias/existing.js', 'export const value = 1;\n'),
      intent(2, 'alias/missing.js', 'export const fresh = true;\n'),
    ]);
    const result = applyPendingIntents(dir, undefined, { deferConsumption: true });
    expect(result.applied).toHaveLength(0);
    expect(result.skipped).toHaveLength(2);
    expect(result.skipped.every((entry) => entry.reason.includes('outside project root'))).toBe(true);
    expect(readFileSync(join(dir, 'real', 'existing.js'), 'utf-8')).toBe('export const value = 0;\n');
    expect(existsSync(join(dir, 'real', 'missing.js'))).toBe(false);
    expect(readPendingIntents(dir)).toHaveLength(2);
  });

  it('restores every queue root when a later archive cannot be consumed', () => {
    const a = join(dir, 'a');
    const b = join(dir, 'b');
    const first = intent(1, 'a.js', 'export const a = true;\n');
    const second = intent(2, 'b.js', 'export const b = true;\n');
    const rawA = recordAt(a, [first]);
    const rawB = recordAt(b, [second]);
    mkdirSync(join(b, '.uap', 'pending-deliver.applied.jsonl'));
    expect(() => commitPendingIntents([
      { logRoot: a, intents: [first] },
      { logRoot: b, intents: [second] },
    ])).toThrow();
    expect(readFileSync(join(a, '.uap', 'pending-deliver.jsonl'), 'utf-8')).toBe(rawA);
    expect(readFileSync(join(b, '.uap', 'pending-deliver.jsonl'), 'utf-8')).toBe(rawB);
    expect(existsSync(join(a, '.uap', 'pending-deliver.applied.jsonl'))).toBe(false);
  });

  it('rolls back applied files and records queue-consumption failure after green gates', async () => {
    writeFileSync(join(dir, 'index.html'), '<!doctype html><html><body>original</body></html>\n');
    fastGate(dir);
    recordAt(dir, [intent(1, 'index.html', '<!doctype html><html><body>replacement</body></html>\n')]);
    mkdirSync(join(dir, '.uap', 'pending-deliver.applied.jsonl'));
    await run({ pendingLadderRunner: controlledLadder() });
    expect(process.exitCode).toBe(2);
    expect(readFileSync(join(dir, 'index.html'), 'utf-8')).toContain('original');
    expect(readPendingIntents(dir)).toHaveLength(1);
    const outcome = readPendingReplayOutcome(dir);
    expect(outcome?.rolledBack?.restored).toBe(1);
    expect(outcome?.gates?.feedback).toContain('queue-consumption');
  });

  it('admits a gated existing replacement and preserves verified queue consumption', async () => {
    writeFileSync(join(dir, 'index.html'), '<!doctype html><html><body>original</body></html>\n');
    fastGate(dir);
    recordAt(dir, [intent(1, 'index.html', '<!doctype html><html><body>verified</body></html>\n')]);
    const baseline = process.listenerCount('exit');
    await run({ pendingLadderRunner: controlledLadder() });
    expect(process.exitCode).toBe(0);
    expect(process.listenerCount('exit')).toBe(baseline);
    expect(readFileSync(join(dir, 'index.html'), 'utf-8')).toContain('verified');
    expect(readPendingIntents(dir)).toHaveLength(0);
    expect(readPendingReplayOutcome(dir)?.verification?.fast.status).toBe('passed');
  });

  it('preserves substituted modified and created inodes during full gate rollback', async () => {
    writeFileSync(join(dir, 'modified.js'), 'export const original = true;\n');
    fastGate(dir);
    recordAt(dir, [
      intent(1, 'modified.js', 'export const replacement = true;\n'),
      intent(2, 'created.js', 'export const created = true;\n'),
    ]);
    const ladder = controlledLadder();
    await run({ pendingLadderRunner: (rungs, root) => {
      writeFileSync(join(dir, 'modified.substitute'), 'user modified inode\n');
      renameSync(join(dir, 'modified.substitute'), join(dir, 'modified.js'));
      writeFileSync(join(dir, 'created.substitute'), 'user created inode\n');
      renameSync(join(dir, 'created.substitute'), join(dir, 'created.js'));
      const outcome = ladder(rungs, root);
      return {
        ...outcome,
        passed: false,
        feedback: 'force rollback after inode substitution',
        results: outcome.results.map((result, index) => index === 0 ? { ...result, passed: false } : result),
      };
    } });
    expect(process.exitCode).toBe(2);
    expect(readFileSync(join(dir, 'modified.js'), 'utf8')).toBe('user modified inode\n');
    expect(readFileSync(join(dir, 'created.js'), 'utf8')).toBe('user created inode\n');
    expect(readPendingIntents(dir)).toHaveLength(2);
    expect(readPendingReplayOutcome(dir)?.rolledBack).toEqual({ restored: 0, removed: 0 });
  });

  it.each([
    { name: 'missing', override: { omit: true } },
    { name: 'malformed', override: { raw: '{' } },
    { name: 'non-string failureReason', override: { failureReason: 7 } },
    { name: 'string passed', override: { passed: 'true' } },
    { name: 'fractional exitCode', override: { exitCode: 0.5 } },
    { name: 'null outputTail', override: { outputTail: null } },
    { name: 'negative durationMs', override: { durationMs: -1 } },
    { name: 'unsupported via', override: { via: 'shell' } },
  ])('rolls back $name execution evidence even when its rung is green', async ({ override }) => {
    recordAt(dir, [intent(1, 'index.html', '<!doctype html><html><body>evidence</body></html>\n')]);
    await run({ pendingLadderRunner: controlledLadder(new Map([[resolve(dir), override]])) });
    expect(process.exitCode).toBe(2);
    expect(existsSync(join(dir, 'index.html'))).toBe(false);
    expect(readPendingIntents(dir)).toHaveLength(1);
    expect(readPendingReplayOutcome(dir)?.verification?.execution.status).toBe('failed');
  });

  it('lets failed second-root evidence dominate green rungs and rolls back both roots', async () => {
    const a = join(dir, 'a');
    const b = join(dir, 'b');
    mkdirSync(a, { recursive: true });
    mkdirSync(b, { recursive: true });
    fastGate(a);
    fastGate(b);
    recordAt(dir, [
      intent(1, 'a/index.html', '<!doctype html><html><body>A</body></html>\n'),
      intent(2, 'b/index.html', '<!doctype html><html><body>B</body></html>\n'),
    ]);
    const seen: string[] = [];
    await run({ pendingLadderRunner: controlledLadder(new Map([
      [resolve(b), { passed: false, failureReason: 'second root runtime failure' }],
    ]), seen) });
    expect(process.exitCode).toBe(2);
    expect(seen.map((root) => resolve(root))).toEqual([resolve(a), resolve(b)]);
    expect(existsSync(join(a, 'index.html'))).toBe(false);
    expect(existsSync(join(b, 'index.html'))).toBe(false);
    expect(readPendingIntents(dir)).toHaveLength(2);
    expect(readPendingReplayOutcome(dir)?.verification?.execution.feedback).toContain('second root runtime failure');
  });

  it('enforces an ancestor scene contract for a nested script-only change', async () => {
    writeFileSync(join(dir, 'index.html'), '<!doctype html><html><body>scene</body></html>\n');
    mkdirSync(join(dir, '.uap'), { recursive: true });
    writeFileSync(join(dir, '.uap', 'blueprint.json'), JSON.stringify({
      subsystems: [],
      sceneContract: {
        reportGlobal: '__scene', views: [],
        assertions: [{ id: 'scene-count', path: 'scene.count', operator: 'eq', expected: 2 }],
      },
    }));
    mkdirSync(join(dir, 'nested'));
    fastGate(join(dir, 'nested'));
    recordAt(dir, [intent(1, 'nested/app.js', 'export const valid = true;\n')]);
    await run({
      pendingLadderRunner: controlledLadder(),
      pendingVisualBrowserFactory: () => sceneBrowser(),
    });
    expect(process.exitCode).toBe(2);
    expect(existsSync(join(dir, 'nested', 'app.js'))).toBe(false);
    expect(readPendingIntents(dir)).toHaveLength(1);
    expect(readPendingReplayOutcome(dir)?.verification?.visual.status).toBe('failed');
  });

  it('preserves an earlier structural failure when a later browser launch skips', async () => {
    writeFileSync(join(dir, 'index.html'), '<!doctype html><html><body>index</body></html>\n');
    writeFileSync(join(dir, 'a.html'), '<!doctype html><html><body>A</body></html>\n');
    writeFileSync(join(dir, 'b.html'), '<!doctype html><html><body>B</body></html>\n');
    let launches = 0;
    const verdict = await runVisualGate(dir, {
      files: ['a.html', 'b.html'],
      samples: 2,
      intervalMs: 1,
      browserFactory: () => {
        launches += 1;
        return {
          launch: async () => {
            if (launches === 2) throw new Error('second browser unavailable');
          },
          goto: async () => '200',
          waitForLoadState: async () => undefined,
          evaluate: async <T>() => JSON.stringify({ canvas: false }) as T,
          screenshot: async (path: string) => writeFileSync(path, 'png'),
          getErrors: () => [{ kind: 'pageerror', message: 'first page exploded' }],
          close: async () => undefined,
        };
      },
    });
    expect(verdict.skipped).toBe(true);
    expect(verdict.structural).toBe(true);
    expect(verdict.passed).toBe(false);
    expect(verdict.pages).toHaveLength(1);
    expect(verdict.pages[0]?.runtimeErrors).toContain('first page exploded');
  });
  it('preserves outside state and restores the working file when original preservation is unsafe', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'pending-originals-outside-'));
    try {
      writeFileSync(join(dir, 'main.js'), 'export const value = 0;\n');
      fastGate(dir);
      const pending = recordAt(dir, [intent(1, 'main.js', 'export const value = 1;\n')]);
      symlinkSync(outside, join(dir, '.uap', 'pending-replay-originals'), 'dir');
      const baseline = process.listenerCount('exit');
      await run({ pendingLadderRunner: controlledLadder() });
      expect(process.exitCode).toBe(2);
      expect(process.listenerCount('exit')).toBe(baseline);
      expect(readFileSync(join(dir, 'main.js'), 'utf-8')).toBe('export const value = 0;\n');
      expect(readFileSync(join(dir, '.uap', 'pending-deliver.jsonl'), 'utf-8')).toBe(pending);
      expect(readdirSync(outside)).toEqual([]);
      expect(readPendingReplayOutcome(dir)?.gates?.feedback).toContain('original-preservation');
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('leaves target, queue, outcome, and a fresh foreign deliver lock unchanged', async () => {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => undefined, 1000)'], { execArgv: [], stdio: 'ignore' });
    try {
      writeFileSync(join(dir, 'main.js'), 'original\n');
      const pending = recordAt(dir, [intent(1, 'main.js', 'replacement\n')]);
      const lock = join(dir, '.uap', 'deliver.lock');
      const outcome = join(dir, '.uap', 'pending-deliver.last.json');
      writeFileSync(lock, `${child.pid}|${new Date().toISOString()}`);
      writeFileSync(join(dir, '.uap', 'deliver.heartbeat'), String(Math.floor(Date.now() / 1000)));
      writeFileSync(outcome, '{"sentinel":"keep"}\n');
      const lockBytes = readFileSync(lock);
      const baseline = process.listenerCount('exit');
      await run();
      expect(process.exitCode).toBe(2);
      expect(process.listenerCount('exit')).toBe(baseline);
      expect(readFileSync(join(dir, 'main.js'), 'utf-8')).toBe('original\n');
      expect(readFileSync(join(dir, '.uap', 'pending-deliver.jsonl'), 'utf-8')).toBe(pending);
      expect(readFileSync(outcome, 'utf-8')).toBe('{"sentinel":"keep"}\n');
      expect(readFileSync(lock).equals(lockBytes)).toBe(true);
      expect(existsSync(join(dir, '.uap', 'pending-deliver.applied.jsonl'))).toBe(false);
    } finally {
      child.kill('SIGTERM');
    }
  });

  it('applies a cross-root duplicate once and consumes one record per root', () => {
    mkdirSync(join(dir, '.git'));
    const nested = join(dir, 'nested');
    mkdirSync(nested);
    const duplicate = intent(1, join(nested, 'duplicate.js'), 'export const duplicate = true;\n');
    recordAt(dir, [duplicate]);
    recordAt(nested, [duplicate]);
    const result = applyPendingIntents(nested, undefined, { deferConsumption: true });
    expect(result.applied).toHaveLength(1);
    expect(result.deferredCommit).toHaveLength(2);
    commitPendingIntents(result.deferredCommit ?? []);
    expect(readFileSync(join(nested, 'duplicate.js'), 'utf-8')).toBe('export const duplicate = true;\n');
    expect(readFileSync(join(dir, '.uap', 'pending-deliver.jsonl'), 'utf-8')).toBe('');
    expect(readFileSync(join(nested, '.uap', 'pending-deliver.jsonl'), 'utf-8')).toBe('');
    expect(readFileSync(join(dir, '.uap', 'pending-deliver.applied.jsonl'), 'utf-8').trim().split('\n')).toHaveLength(1);
    expect(readFileSync(join(nested, '.uap', 'pending-deliver.applied.jsonl'), 'utf-8').trim().split('\n')).toHaveLength(1);
  });

  it('releases an earlier root lock when later-root lock acquisition fails', () => {
    const a = join(dir, 'a');
    const b = join(dir, 'b');
    const first = intent(1, 'a.js', 'a\n');
    const second = intent(2, 'b.js', 'b\n');
    const rawA = recordAt(a, [first]);
    const rawB = recordAt(b, [second]);
    mkdirSync(join(b, '.uap', 'pending-deliver.jsonl.lock'));
    expect(() => commitPendingIntents([
      { logRoot: a, intents: [first] },
      { logRoot: b, intents: [second] },
    ])).toThrow();
    expect(readFileSync(join(a, '.uap', 'pending-deliver.jsonl'), 'utf-8')).toBe(rawA);
    expect(readFileSync(join(b, '.uap', 'pending-deliver.jsonl'), 'utf-8')).toBe(rawB);
    expect(existsSync(join(a, '.uap', 'pending-deliver.applied.jsonl'))).toBe(false);
    commitPendingIntents([{ logRoot: a, intents: [first] }]);
    expect(readFileSync(join(a, '.uap', 'pending-deliver.jsonl'), 'utf-8')).toBe('');
  });

  it('retains an unterminated non-UTF-8 duplicate while consuming its valid twin', () => {
    const validIntent = intent(1, 'valid.js', 'export const valid = true;\n');
    const valid = Buffer.from(JSON.stringify(validIntent) + '\n');
    const invalid = Buffer.from(JSON.stringify({ ...validIntent, hint: 'X' }));
    invalid[invalid.indexOf(Buffer.from('"X"')) + 1] = 0xff;
    mkdirSync(join(dir, '.uap'), { recursive: true });
    writeFileSync(join(dir, '.uap', 'pending-deliver.jsonl'), Buffer.concat([valid, invalid]));
    const result = applyPendingIntents(dir, undefined, { deferConsumption: true });
    expect(result.applied).toHaveLength(1);
    commitPendingIntents(result.deferredCommit ?? []);
    expect(readFileSync(join(dir, '.uap', 'pending-deliver.jsonl')).equals(invalid)).toBe(true);
    expect(readFileSync(join(dir, '.uap', 'pending-deliver.applied.jsonl'), 'utf-8').trim().split('\n')).toHaveLength(1);
  });

  it('does not apply or consume a non-UTF-8 edit record', () => {
    const value = intent(1, 'invalid.js', 'X');
    const raw = Buffer.from(JSON.stringify(value) + '\n');
    raw[raw.indexOf(Buffer.from('"X"')) + 1] = 0xff;
    mkdirSync(join(dir, '.uap'), { recursive: true });
    const pending = join(dir, '.uap', 'pending-deliver.jsonl');
    writeFileSync(pending, raw);
    const result = applyPendingIntents(dir, undefined, { deferConsumption: true });
    expect(result.applied).toHaveLength(0);
    expect(result.deferredCommit).toEqual([]);
    commitPendingIntents(result.deferredCommit ?? []);
    expect(readFileSync(pending).equals(raw)).toBe(true);
    expect(existsSync(join(dir, 'invalid.js'))).toBe(false);
    expect(existsSync(join(dir, '.uap', 'pending-deliver.applied.jsonl'))).toBe(false);
  });

  it('separates a new archive record from an unterminated existing record', () => {
    const previous = intent(99, 'old.js', 'old\n');
    const next = intent(1, 'new.js', 'new\n');
    recordAt(dir, [next]);
    const archive = join(dir, '.uap', 'pending-deliver.applied.jsonl');
    const before = Buffer.from(JSON.stringify(previous));
    writeFileSync(archive, before);
    commitPendingIntents([{ logRoot: dir, intents: [next] }]);
    const raw = readFileSync(archive);
    expect(raw.subarray(0, before.length).equals(before)).toBe(true);
    expect(raw[before.length]).toBe(0x0a);
    expect(readAppliedIntents(dir)).toHaveLength(2);
    expect(readPendingIntents(dir)).toHaveLength(0);
  });
});
