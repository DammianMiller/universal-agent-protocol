import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deliverCommand, type DeliverOptions } from '../../src/cli/deliver.js';
import {
  applyPendingIntents, readPendingIntents, readPendingReplayOutcome, revertAppliedFiles,
  type PendingIntent,
} from '../../src/delivery/pending-intents.js';
import type { LadderRunFn } from '../../src/delivery/verifier-ladder.js';

function intent(ts: number, filePath: string, content: string): PendingIntent {
  return { ts, tool: 'Write', file_path: filePath, edit: { content } };
}

function recordAt(root: string, intents: PendingIntent[]): string {
  mkdirSync(join(root, '.uap'), { recursive: true });
  const raw = intents.map((item) => JSON.stringify(item)).join('\n') + '\n';
  writeFileSync(join(root, '.uap', 'pending-deliver.jsonl'), raw, { mode: 0o600 });
  chmodSync(join(root, '.uap', 'pending-deliver.jsonl'), 0o600);
  return raw;
}

function fastGate(root: string): void {
  writeFileSync(join(root, '.uap.json'), JSON.stringify({ delivery: { gates: [
    { id: 'fast', cmd: 'node -e "process.exit(0)"', tier: 'fast', required: true },
  ] } }));
}

function ladder(passed: boolean): LadderRunFn {
  return (rungs) => ({
    passed,
    score: passed ? 1 : 0,
    feedback: passed ? '' : 'forced gate failure',
    results: rungs.map((rung) => ({
      id: rung.id, name: rung.name, passed, skipped: false,
      exitCode: passed ? 0 : 1, durationMs: 1, outputTail: '',
    })),
  });
}

describe('pending replay path aliases and private queue modes', () => {
  let dir: string;
  let noDetach: string | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'pending-path-aliases-'));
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

  const run = async (passed: boolean): Promise<void> => {
    const options: Partial<DeliverOptions> = {
      pendingLadderRunner: ladder(passed),
      pendingVisualBrowserFactory: () => { throw new Error('unexpected browser launch'); },
    };
    await deliverCommand('', { ...options, pending: true, projectRoot: dir });
  };

  const mixedSeparatorIntents = (): PendingIntent[] => [
    intent(1, 'dir/file.js', 'export const stage = "intermediate";\n'),
    intent(2, 'dir\\file.js', 'export const stage = "final";\n'),
  ];

  it.each(['dir/file.txt', 'dir\\file.txt'])('refuses an ungated existing replacement through %s', async (path) => {
    mkdirSync(join(dir, 'dir'));
    const target = join(dir, 'dir', 'file.txt');
    writeFileSync(target, 'ORIGINAL\n');
    const pending = recordAt(dir, [intent(1, path, 'UNVERIFIED-REPLACEMENT\n')]);
    await run(true);
    expect(process.exitCode).toBe(2);
    expect(readFileSync(target, 'utf8')).toBe('ORIGINAL\n');
    expect(readFileSync(join(dir, '.uap', 'pending-deliver.jsonl'), 'utf8')).toBe(pending);
    expect(readPendingReplayOutcome(dir)?.refusedUnverified).toHaveLength(1);
    expect(readPendingReplayOutcome(dir)?.applied).toHaveLength(0);
    expect(existsSync(join(dir, '.uap', 'pending-deliver.applied.jsonl'))).toBe(false);
  });

  it('rolls mixed-separator aliases back to one original after a full gate failure', async () => {
    mkdirSync(join(dir, 'dir'));
    writeFileSync(join(dir, 'dir', 'file.js'), 'export const stage = "original";\n');
    fastGate(dir);
    const pending = recordAt(dir, mixedSeparatorIntents());
    const baseline = process.listenerCount('exit');
    await run(false);
    expect(process.exitCode).toBe(2);
    expect(process.listenerCount('exit')).toBe(baseline);
    expect(readFileSync(join(dir, 'dir', 'file.js'), 'utf8')).toBe('export const stage = "original";\n');
    expect(readFileSync(join(dir, '.uap', 'pending-deliver.jsonl'), 'utf8')).toBe(pending);
    expect(readPendingIntents(dir)).toHaveLength(2);
    expect(readPendingReplayOutcome(dir)?.rolledBack).toEqual({ restored: 1, removed: 0 });
    expect(existsSync(join(dir, '.uap', 'pending-deliver.applied.jsonl'))).toBe(false);
  });

  it('preserves one original backup and private modes after mixed-separator success', async () => {
    mkdirSync(join(dir, 'dir'));
    writeFileSync(join(dir, 'dir', 'file.js'), 'export const stage = "original";\n');
    fastGate(dir);
    recordAt(dir, mixedSeparatorIntents());
    await run(true);
    expect(process.exitCode).toBe(0);
    expect(readFileSync(join(dir, 'dir', 'file.js'), 'utf8')).toBe('export const stage = "final";\n');
    expect(readPendingIntents(dir)).toHaveLength(0);
    const outcome = readPendingReplayOutcome(dir);
    expect(outcome?.originalsPreserved).toBeTruthy();
    expect(readFileSync(join(dir, outcome?.originalsPreserved ?? '', 'dir', 'file.js'), 'utf8'))
      .toBe('export const stage = "original";\n');
    for (const rel of [
      '.uap/pending-deliver.jsonl', '.uap/pending-deliver.applied.jsonl', '.uap/pending-deliver.last.json',
    ]) {
      expect(statSync(join(dir, rel)).mode & 0o777).toBe(0o600);
    }
  });

  it('captures a hardlinked inode once and restores both aliases on rollback', () => {
    mkdirSync(join(dir, 'dir'));
    const file = join(dir, 'dir', 'file.js');
    const alias = join(dir, 'dir', 'alias.js');
    writeFileSync(file, 'export const stage = "original";\n');
    linkSync(file, alias);
    recordAt(dir, [
      intent(1, 'dir/file.js', 'export const stage = "intermediate";\n'),
      intent(2, 'dir/alias.js', 'export const stage = "final";\n'),
    ]);
    const result = applyPendingIntents(dir, undefined, { deferConsumption: true });
    expect(result.applied).toHaveLength(2);
    expect(result.revert.modified).toHaveLength(1);
    expect(readFileSync(file, 'utf8')).toBe('export const stage = "final";\n');
    expect(revertAppliedFiles(result.revert)).toEqual({ restored: 1, removed: 0 });
    expect(readFileSync(file, 'utf8')).toBe('export const stage = "original";\n');
    expect(readFileSync(alias, 'utf8')).toBe('export const stage = "original";\n');
  });
});
