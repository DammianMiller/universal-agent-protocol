import { describe, expect, it } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  formatPendingStatus,
  readPendingReplayOutcome,
  writePendingReplayOutcome,
  type PendingReplayOutcome,
} from '../../src/delivery/pending-intents.js';
import { join as joinPath } from 'node:path';

const outcome: PendingReplayOutcome = {
  at: '2026-11-22T00:14:31.000Z',
  root: '/project',
  applied: [
    { file: 'src/world/island.ts', kind: 'write', ts: 1795306234 },
    { file: 'scripts/patch3.py', kind: 'write', ts: 1795306471 },
  ],
  skipped: [{ file: 'src/protected.ts', reason: 'protected path — gate config' }],
  gates: { passed: false, rungs: 3, feedback: 'Type-check (tsc --noEmit): FAIL\nsrc/world/world.ts(242,25): error TS2339' },
};

describe('pending replay outcome state (U-E)', () => {
  it('round-trips the last replay outcome through the state file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'uap-pend-'));
    try {
      expect(readPendingReplayOutcome(dir)).toBeNull();
      writePendingReplayOutcome(dir, outcome);
      const back = readPendingReplayOutcome(dir);
      expect(back).not.toBeNull();
      expect(back!.applied).toHaveLength(2);
      expect(back!.applied[0].file).toBe('src/world/island.ts');
      expect(back!.gates?.passed).toBe(false);
      expect(back!.gates?.feedback).toContain('TS2339');
      // Overwrite semantics: the LAST replay wins.
      writePendingReplayOutcome(dir, { ...outcome, gates: { passed: true, rungs: 3, feedback: '' } });
      expect(readPendingReplayOutcome(dir)?.gates?.passed).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('survives an unwritable state file (observability must never fail a replay)', () => {
    // Pseudo-fs root (ENOENT class). This case also guards the node
    // recursive-mkdir spin: `mkdirSync(dir, { recursive: true })` never
    // returns on /proc roots (99% CPU forever, node 24.19.0 / kernel 7.3.0),
    // so the guarded non-recursive call must throw in microseconds — the
    // 15s vitest timeout is the tripwire if that ever regresses.
    writePendingReplayOutcome('/proc/definitely-not-writable', outcome);
    expect(readPendingReplayOutcome('/proc/definitely-not-writable')).toBeNull();
    // Real-fs unwritable root (EACCES class).
    const ro = mkdtempSync(join(tmpdir(), 'uap-pend-ro-'));
    try {
      chmodSync(ro, 0o500);
      writePendingReplayOutcome(ro, outcome);
      expect(readPendingReplayOutcome(ro)).toBeNull();
    } finally {
      chmodSync(ro, 0o700);
      rmSync(ro, { recursive: true, force: true });
    }
  });
});

describe('pending status report (U-E)', () => {
  it('reports empty state honestly when nothing has been recorded', () => {
    const dir = mkdtempSync(join(tmpdir(), 'uap-pend-empty-'));
    try {
      const s = formatPendingStatus(dir);
      expect(s).toContain('queue: empty');
      expect(s).toContain('none recorded yet');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('distinguishes static, fast, execution, and skipped visual coverage', () => {
    const dir = mkdtempSync(join(tmpdir(), 'uap-pend-coverage-'));
    try {
      writePendingReplayOutcome(dir, {
        ...outcome,
        gates: null,
        verification: {
          static: { status: 'passed', feedback: '', files: 3 },
          fast: { status: 'not-applicable', feedback: 'no required fast gates', rungs: 0 },
          execution: { status: 'unavailable', feedback: 'browser unavailable', via: 'none', skipped: true, rungs: 1 },
          visual: { status: 'skipped', feedback: 'browser unavailable', skipped: true, files: 1 },
        },
      });
      const report = formatPendingStatus(dir);
      expect(report).toContain('static: PASSED (3 file(s))');
      expect(report).toContain('fast: NOT-APPLICABLE (0 rung(s))');
      expect(report).toContain('execution: UNAVAILABLE (1 rung(s), via:none, skipped:true)');
      expect(report).toContain('visual: SKIPPED (1 file(s), skipped:true)');
      expect(report).not.toContain('new-file intents committed without verification');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports queue depth, the last replay outcome, and gate verdict', () => {
    const dir = mkdtempSync(join(tmpdir(), 'uap-pend-full-'));
    try {
      writePendingReplayOutcome(dir, outcome);
      mkdirSync(joinPath(dir, '.uap'), { recursive: true });
      writeFileSync(
        join(dir, '.uap', 'pending-deliver.jsonl'),
        JSON.stringify({ ts: 1, tool: 'Edit', file_path: 'src/world/surround.ts', edit: { content: 'x' } }) + '\n' +
          JSON.stringify({ ts: 2, tool: 'Edit', file_path: 'src/world/props.ts', edit: { content: 'y' } }) + '\n',
        'utf-8'
      );
      const s = formatPendingStatus(dir);
      expect(s).toContain('queue: 2 intent(s)');
      expect(s).toContain('last replay: 2026-11-22T00:14:31.000Z');
      expect(s).toContain('applied 2, skipped 1');
      expect(s).toContain('✓ applied write: src/world/island.ts');
      expect(s).toContain('⚠ skipped src/protected.ts: protected path');
      expect(s).toContain('gates: FAIL (3 required fast gate(s))');
      expect(s).toContain('TS2339');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('autoroute annotation (U-E)', () => {
  it('points the model at the one-command outcome check', () => {
    // The annotation is the model's only in-context signal after a blocked
    // write; it must name the verification command (run 4 burned turns
    // verifying "did it land?" by hand).
    const hook = readFileSync(join(process.cwd(), 'templates/hooks/deliver_autoroute.py'), 'utf-8');
    expect(hook).toContain('uap deliver --pending-status');
    // Every INSTALLED copy must stay byte-identical to the canonical template.
    // Some harness directories (.codex, .cursor, .forge, .opencode) are
    // generated at install time and gitignored, so a fresh checkout only has
    // the tracked copies; assert byte-identity wherever a copy exists, and
    // require the tracked ones unconditionally.
    const trackedHarnesses = ['.factory', '.claude'];
    for (const harness of ['.factory', '.claude', '.codex', '.cursor', '.forge', '.opencode']) {
      const installedPath = join(process.cwd(), harness, 'hooks/deliver_autoroute.py');
      if (!existsSync(installedPath)) {
        expect(trackedHarnesses, `${harness} is generated at install time; tracked copies must always exist`).not.toContain(harness);
        continue;
      }
      const installed = readFileSync(installedPath, 'utf-8');
      expect(installed, harness).toBe(hook);
    }
  });
});

describe('CLI entry (U-E, v2.71.1 regression)', () => {
  it('answers --pending-status BEFORE the detach decision — no child, no deliver-logs', async () => {
    // Observed live on 2.71.0: a piped `uap deliver --pending-status` spawned
    // a detached child (mission-detach banner) and streamed three lines of
    // status to a deliver-log file instead of to the caller. A read-only
    // status must answer in-process, exactly like --await-run.
    const dir = mkdtempSync(join(tmpdir(), 'uap-pend-cli-'));
    const { deliverCommand } = await import('../../src/cli/deliver.js');
    const logs: string[] = [];
    const origLog = console.log;
    const logSpy = (...args: unknown[]) => {
      logs.push(args.map(String).join(' '));
      origLog(...(args as []));
    };
    console.log = logSpy as typeof console.log;
    try {
      await deliverCommand('', { pendingStatus: true, projectRoot: dir } as Parameters<typeof deliverCommand>[1]);
    } finally {
      console.log = origLog;
    }
    const out = logs.join('\n');
    expect(out).toContain('Write-path status (pending deliver intents):');
    expect(out).toContain('queue: empty');
    // No detach happened: the mirror machinery creates .uap/deliver-logs
    // under the invocation root the moment it detaches.
    expect(existsSync(join(dir, '.uap', 'deliver-logs'))).toBe(false);
    rmSync(dir, { recursive: true, force: true });
  });
});
