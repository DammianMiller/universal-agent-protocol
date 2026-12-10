import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'fs';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { PendingQueueLockRelease } from '../../src/delivery/pending-queue-lock.js';
import {
  descriptorRemoveFaultActiveForTests, setDescriptorAtomicReplaceBarrierForTests,
  setDescriptorAtomicReplaceFaultForTests, setDescriptorRemoveBarriersForTests,
  setDescriptorRemoveFaultForTests,
} from '../../src/delivery/descriptor-fs-test-hooks.js';
import {
  closeSecureTarget, createSecureTarget, openSecureTarget, writeSecureTarget,
} from '../../src/delivery/descriptor-fs.js';
import {
  applyPendingIntents,
  commitPendingIntents,
  readAppliedIntents,
  readPendingIntents,
  revertAppliedFiles,
} from '../../src/delivery/pending-intents.js';

const control = vi.hoisted(() => ({
  healthCalls: 0,
  releaseCalls: 0,
  killOnHealthCall: 0,
  killOnReleaseCall: 0,
  afterKill: null as (() => void) | null,
  killCurrent: null as (() => void) | null,
  killByRoot: new Map<string, () => void>(),
  acquiredRoots: [] as string[],
}));

// Keep the real IPC/flock protocol, but deterministically kill a holder at a
// real transaction boundary. This is not a synthetic release-error mock.
vi.mock('../../src/delivery/pending-queue-lock.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/delivery/pending-queue-lock.js')>();
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  const killAndWait = (inner: PendingQueueLockRelease): void => {
    process.kill(inner.holderPid, 'SIGKILL');
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline) {
      try { inner.assertHealthy(); } catch (error) {
        if (error instanceof Error && error.message.includes('holder exited')) return;
        throw error;
      }
      Atomics.wait(sleeper, 0, 0, 5);
    }
    throw new Error('queue lock holder did not exit in the integration kill seam');
  };
  return {
    ...actual,
    acquirePendingQueueLock: (logPath: string, waitMs?: number): PendingQueueLockRelease => {
      const inner = actual.acquirePendingQueueLock(logPath, waitMs);
      const root = dirname(dirname(logPath));
      control.acquiredRoots.push(root);
      control.killCurrent = () => killAndWait(inner);
      control.killByRoot.set(root, () => killAndWait(inner));
      const release = ((): void => {
        control.releaseCalls += 1;
        if (control.releaseCalls === control.killOnReleaseCall) {
          killAndWait(inner);
          control.afterKill?.();
        }
        inner();
      }) as PendingQueueLockRelease;
      release.assertHealthy = (): void => {
        control.healthCalls += 1;
        if (control.healthCalls === control.killOnHealthCall) {
          killAndWait(inner);
          control.afterKill?.();
        }
        inner.assertHealthy();
      };
      Object.defineProperty(release, 'holderPid', { value: inner.holderPid, enumerable: true });
      return release;
    },
  };
});

function appendWithFlock(root: string, ts: number): void {
  const program = [
    'import fcntl, os, sys',
    "path = sys.argv[1]",
    "fd = os.open(path + '.lock', os.O_CREAT | os.O_RDWR, 0o600)",
    'fcntl.flock(fd, fcntl.LOCK_EX)',
    "with open(path, 'a') as stream: stream.write(sys.argv[2] + '\\n')",
    'fcntl.flock(fd, fcntl.LOCK_UN)',
  ].join('\n');
  const completed = spawnSync('python3', ['-I', '-c', program,
    join(root, '.uap', 'pending-deliver.jsonl'),
    JSON.stringify({ ts, tool: 'Edit', file_path: 'src/a.ts', edit: { old_string: 'a', new_string: 'b' } }),
  ], { encoding: 'utf8', timeout: 2_000 });
  if (completed.status !== 0) throw new Error(`post-loss appender failed: ${completed.stderr}`);
}

function appendFromInheritedFd(oldFd: number, barrierDir: string, ts = 1000): {
  child: ReturnType<typeof spawn>;
  done: Promise<number | null>;
} {
  const code = String.raw`
    const fs = require('fs');
    const path = require('path');
    const barrier = process.argv[1];
    const ts = Number(process.argv[2]);
    const deadline = Date.now() + 10000;
    let ready = null;
    while (!ready && Date.now() < deadline) {
      ready = fs.readdirSync(barrier).find((name) =>
        name.startsWith('before-unlink-') && name.endsWith('.ready')) || null;
      if (!ready) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    }
    if (!ready) process.exit(2);
    fs.writeSync(3, JSON.stringify({
      ts, tool: 'Edit', file_path: 'src/a.ts', edit: { old_string: 'a', new_string: 'b' },
    }) + '\n');
    fs.writeFileSync(path.join(barrier, ready.replace(/\.ready$/, '.resume')), 'resume');
  `;
  const child = spawn(process.execPath, ['-e', code, barrierDir, String(ts)], {
    execArgv: [],
    stdio: ['ignore', 'ignore', 'inherit', oldFd],
  });
  const done = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  return { child, done };
}

function rawPendingTimestamps(root: string): number[] {
  return readFileSync(join(root, '.uap', 'pending-deliver.jsonl'), 'utf8')
    .split('\n').filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as { ts: number }).map((intent) => intent.ts);
}

describe('pending queue ownership loss at commit boundaries', () => {
  let dir: string;

  const record = (root: string, value: number): void => {
    mkdirSync(join(root, '.uap'), { recursive: true });
    writeFileSync(join(root, '.uap', 'pending-deliver.jsonl'), JSON.stringify({
      ts: value,
      tool: 'Edit',
      file_path: 'src/a.ts',
      edit: { old_string: 'const x = 1;', new_string: `const x = ${value};` },
    }) + '\n');
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'pending-owner-loss-'));
    mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(join(dir, 'src', 'a.ts'), 'const x = 1;\n');
    control.healthCalls = 0;
    control.releaseCalls = 0;
    control.killOnHealthCall = 0;
    control.killOnReleaseCall = 0;
    control.afterKill = null;
    control.killCurrent = null;
    control.killByRoot.clear();
    control.acquiredRoots = [];
  });

  afterEach(() => {
    setDescriptorAtomicReplaceBarrierForTests(null);
    setDescriptorAtomicReplaceFaultForTests(null);
    setDescriptorRemoveFaultForTests(null);
    setDescriptorRemoveBarriersForTests([]);
    rmSync(dir, { recursive: true, force: true });
  });

  it('restores the queue snapshot when the holder dies after pending replacement', () => {
    record(dir, 42);
    // The archive and pending generation writes each bracket their mutation
    // with health checks. Kill at the final post-pending commit boundary.
    control.killOnHealthCall = 8;
    control.afterKill = () => appendWithFlock(dir, 999);
    expect(() => applyPendingIntents(dir)).toThrow('pending queue lock holder exited');
    expect(rawPendingTimestamps(dir)).toEqual([42, 999]);
    expect(readFileSync(join(dir, '.uap', 'pending-deliver.jsonl'), 'utf8')).toContain('const x = 42;');
    expect(existsSync(join(dir, '.uap', 'pending-deliver.applied.jsonl'))).toBe(false);
  });

  it('preserves an append to the old inode across the pre-rename ownership race', () => {
    record(dir, 42);
    const pendingPath = join(dir, '.uap', 'pending-deliver.jsonl');
    let raced = false;
    let oldFd: number | null = null;
    setDescriptorAtomicReplaceBarrierForTests((phase, rel) => {
      if (raced || rel !== '.uap/pending-deliver.jsonl') return;
      if (phase === 'before-rename') {
        oldFd = fs.openSync(pendingPath, fs.constants.O_WRONLY | fs.constants.O_APPEND);
        control.killCurrent?.();
        return;
      }
      raced = true;
      try {
        if (oldFd === null) throw new Error('old queue descriptor was not opened');
        fs.writeSync(oldFd, JSON.stringify({
          ts: 999, tool: 'Edit', file_path: 'src/a.ts', edit: { old_string: 'a', new_string: 'b' },
        }) + '\n');
      } finally {
        if (oldFd !== null) fs.closeSync(oldFd);
        oldFd = null;
      }
    });

    expect(() => applyPendingIntents(dir)).toThrow('pending queue lock holder exited');
    expect(raced).toBe(true);
    expect(rawPendingTimestamps(dir)).toEqual([42, 999]);
    expect(existsSync(join(dir, '.uap', 'pending-deliver.applied.jsonl'))).toBe(false);
  });

  it('does not overwrite same-inode content substituted after ownership loss', () => {
    record(dir, 42);
    control.killOnHealthCall = 8;
    const archivePath = join(dir, '.uap', 'pending-deliver.applied.jsonl');
    const foreign = JSON.stringify({ ts: 999, tool: 'Edit', file_path: 'foreign.ts' }) + '\n';
    control.afterKill = () => writeFileSync(archivePath, foreign);

    expect(() => applyPendingIntents(dir)).toThrow('applied archive restore failed: content changed after lock ownership loss');
    expect(readFileSync(archivePath, 'utf8')).toBe(foreign);
    expect(readPendingIntents(dir).map((intent) => intent.ts)).toEqual([42]);
  });

  it('does not overwrite an inode substituted after ownership loss', () => {
    record(dir, 42);
    control.killOnHealthCall = 8;
    const pendingPath = join(dir, '.uap', 'pending-deliver.jsonl');
    const substitutePath = join(dir, '.uap', 'pending-deliver.substitute');
    const foreign = JSON.stringify({ ts: 999, tool: 'Edit', file_path: 'foreign.ts' }) + '\n';
    control.afterKill = () => {
      writeFileSync(substitutePath, foreign);
      renameSync(substitutePath, pendingPath);
    };

    expect(() => applyPendingIntents(dir)).toThrow('pending restore failed: identity changed after lock ownership loss');
    expect(readFileSync(pendingPath, 'utf8')).toBe(foreign);
    expect(existsSync(join(dir, '.uap', 'pending-deliver.applied.jsonl'))).toBe(false);
  });

  it('checks every held root before a later root can commit', () => {
    const roots = [join(dir, 'a'), join(dir, 'b')];
    roots.forEach((root, index) => record(root, index + 1));
    const groups = roots.map((logRoot) => ({ logRoot, intents: readPendingIntents(logRoot) }));
    // Root A: two all-root checks plus eight commit checks. Root B's first
    // all-root check is call eleven and must detect A's dead holder before B writes.
    control.killOnHealthCall = 11;

    expect(() => commitPendingIntents(groups)).toThrow('pending queue lock holder exited');
    for (const root of roots) {
      expect(readPendingIntents(root)).toHaveLength(1);
      expect(existsSync(join(root, '.uap', 'pending-deliver.applied.jsonl'))).toBe(false);
    }
  });

  it('restores every root when any multi-root release reports ownership loss', () => {
    const roots = [join(dir, 'a'), join(dir, 'b')];
    roots.forEach((root, index) => record(root, index + 1));
    const groups = roots.map((logRoot) => ({ logRoot, intents: readPendingIntents(logRoot) }));
    control.killOnReleaseCall = 1;
    control.afterKill = () => appendWithFlock(roots[1], 999);

    expect(() => commitPendingIntents(groups)).toThrow('pending queue lock holder exited');
    expect(readPendingIntents(roots[0])).toHaveLength(1);
    expect(rawPendingTimestamps(roots[1])).toEqual([2, 999]);
    for (const root of roots) {
      expect(existsSync(join(root, '.uap', 'pending-deliver.applied.jsonl'))).toBe(false);
    }
  });

  it('cleans every preserved generation after a successful commit', () => {
    record(dir, 42);
    writeFileSync(join(dir, '.uap', 'pending-deliver.applied.jsonl'), '{"archive":"old"}\n');
    commitPendingIntents([{ logRoot: dir, intents: readPendingIntents(dir) }]);

    expect(readPendingIntents(dir)).toEqual([]);
    expect(readAppliedIntents(dir).map((rooted) => rooted.intent.ts)).toEqual([42]);
    expect(readdirSync(join(dir, '.uap')).filter((name) =>
      name.includes('.replaced-') || name.includes('.tmp-'),
    )).toEqual([]);
  });

  it('recovers the actual temp inode when quarantine link and rollback both fail', () => {
    record(dir, 42);
    setDescriptorAtomicReplaceFaultForTests({
      relativePath: '.uap/pending-deliver.jsonl',
      fault: 'quarantine-link-rollback-failure',
    });

    let failure: unknown = null;
    try { applyPendingIntents(dir); } catch (error) { failure = error; }
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain('injected quarantine link failure');
    expect((failure as { restorationError?: string }).restorationError)
      .toContain('injected rollback exchange failure');
    expect((failure as { securePreservedPath?: string }).securePreservedPath)
      .toMatch(/.pending-deliver.jsonl.tmp-/);
    expect(rawPendingTimestamps(dir)).toEqual([42]);
    expect(existsSync(join(dir, '.uap', 'pending-deliver.applied.jsonl'))).toBe(false);
    expect(readdirSync(join(dir, '.uap')).filter((name) =>
      name.includes('.replaced-') || name.includes('.tmp-'),
    )).toEqual([]);
  });

  it('retains the failed snapshot when immediate rollback is interrupted', () => {
    record(dir, 42);
    setDescriptorAtomicReplaceFaultForTests({
      relativePath: '.uap/pending-deliver.jsonl',
      fault: 'quarantine-link-rollback-failure',
    });
    let beforeRename = 0;
    setDescriptorAtomicReplaceBarrierForTests((phase, rel) => {
      if (phase !== 'before-rename' || rel !== '.uap/pending-deliver.jsonl') return;
      beforeRename += 1;
      if (beforeRename === 2) throw new Error('injected immediate rollback interruption');
    });

    let failure: unknown = null;
    try { applyPendingIntents(dir); } catch (error) { failure = error; }
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain('injected quarantine link failure');
    expect((failure as Error).message).toContain('injected immediate rollback interruption');
    expect(beforeRename).toBeGreaterThanOrEqual(3);
    expect(rawPendingTimestamps(dir)).toEqual([42]);
    expect(existsSync(join(dir, '.uap', 'pending-deliver.applied.jsonl'))).toBe(false);
    expect(readdirSync(join(dir, '.uap')).filter((name) =>
      name.includes('.replaced-') || name.includes('.tmp-'),
    )).toEqual([]);
  });

  it('retains a newer writer exchanged aside during rollback', () => {
    record(dir, 42);
    const foreign = JSON.stringify({
      ts: 999, tool: 'Edit', file_path: 'src/a.ts', edit: { old_string: 'a', new_string: 'b' },
    }) + '\n';
    setDescriptorAtomicReplaceFaultForTests({
      relativePath: '.uap/pending-deliver.jsonl',
      fault: 'quarantine-link-rollback-substitution',
      substituteContent: foreign,
    });

    let failure: unknown = null;
    try { applyPendingIntents(dir); } catch (error) { failure = error; }
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain('injected quarantine link failure');
    expect((failure as { restorationError?: string }).restorationError)
      .toContain('newer queue inode retained');
    expect(rawPendingTimestamps(dir)).toEqual([42, 999]);
    expect(existsSync(join(dir, '.uap', 'pending-deliver.applied.jsonl'))).toBe(false);
    expect(readdirSync(join(dir, '.uap')).filter((name) =>
      name.includes('.replaced-') || name.includes('.tmp-'),
    )).toEqual([]);
  });

  it('reinstalls through no-clobber recovery when the rollback target disappears', () => {
    record(dir, 42);
    setDescriptorAtomicReplaceFaultForTests({
      relativePath: '.uap/pending-deliver.jsonl',
      fault: 'quarantine-link-missing-target',
    });

    let failure: unknown = null;
    try { applyPendingIntents(dir); } catch (error) { failure = error; }
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain('injected quarantine link failure');
    expect((failure as { securePreservedPath?: string }).securePreservedPath)
      .toMatch(/.pending-deliver.jsonl.tmp-/);
    expect(rawPendingTimestamps(dir)).toEqual([42]);
    expect(existsSync(join(dir, '.uap', 'pending-deliver.applied.jsonl'))).toBe(false);
    expect(readdirSync(join(dir, '.uap')).filter((name) =>
      name.includes('.replaced-') || name.includes('.tmp-'),
    )).toEqual([]);
  });

  it('retries recovery after its own ownership loss without duplicating suffixes', () => {
    record(dir, 42);
    const pendingPath = join(dir, '.uap', 'pending-deliver.jsonl');
    let replacements = 0;
    let oldFd: number | null = null;
    setDescriptorAtomicReplaceBarrierForTests((phase, rel) => {
      if (rel !== '.uap/pending-deliver.jsonl') return;
      if (phase === 'before-rename' && replacements === 0) {
        oldFd = fs.openSync(pendingPath, fs.constants.O_WRONLY | fs.constants.O_APPEND);
        control.killCurrent?.();
        return;
      }
      if (phase !== 'after-rename') return;
      replacements += 1;
      if (replacements === 1) {
        try {
          if (oldFd === null) throw new Error('old queue descriptor was not opened');
          fs.writeSync(oldFd, JSON.stringify({
            ts: 999, tool: 'Edit', file_path: 'src/a.ts', edit: { old_string: 'a', new_string: 'b' },
          }) + '\n');
        } finally {
          if (oldFd !== null) fs.closeSync(oldFd);
          oldFd = null;
        }
      } else if (replacements === 2) {
        // The first recovery installed original+999. Kill its new guard, then
        // append to that latest inode before reconciliation retries.
        control.killCurrent?.();
        appendWithFlock(dir, 1000);
      }
    });

    expect(() => applyPendingIntents(dir)).toThrow('pending queue lock holder exited');
    expect(replacements).toBeGreaterThanOrEqual(2);
    expect(rawPendingTimestamps(dir)).toEqual([42, 999, 1000]);
    expect(readdirSync(join(dir, '.uap')).filter((name) => name.includes('.replaced-'))).toEqual([]);
  });

  it('resumes partial cleanup when another root loses its recovery guard', () => {
    const roots = [join(dir, 'a'), join(dir, 'b')];
    roots.forEach((root, index) => record(root, index + 1));
    const groups = roots.map((logRoot) => ({ logRoot, intents: readPendingIntents(logRoot) }));
    setDescriptorRemoveFaultForTests({ pathIncludes: '.replaced-', fault: 'unlink-failure', skip: 1 });
    control.killOnReleaseCall = 1;
    let killedRecoveryGuard = false;
    setDescriptorAtomicReplaceBarrierForTests((phase, rel) => {
      if (
        killedRecoveryGuard || phase !== 'before-rename' || rel !== '.uap/pending-deliver.jsonl'
        || descriptorRemoveFaultActiveForTests()
      ) return;
      killedRecoveryGuard = true;
      control.killByRoot.get(roots[1] as string)?.();
    });

    let failure: unknown = null;
    try { commitPendingIntents(groups); } catch (error) { failure = error; }
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain('holder exited');
    expect((failure as Error).message).not.toContain('cleanup failed');
    expect((failure as Error).message).not.toContain('preserved queue identity unavailable');
    expect(killedRecoveryGuard).toBe(true);
    expect(descriptorRemoveFaultActiveForTests()).toBe(false);
    roots.forEach((root, index) => {
      expect(rawPendingTimestamps(root)).toEqual([index + 1]);
      expect(existsSync(join(root, '.uap', 'pending-deliver.applied.jsonl'))).toBe(false);
      expect(readdirSync(join(root, '.uap')).filter((name) =>
        name.includes('.replaced-') || name.includes('.tmp-'),
      )).toEqual([]);
    });
  });

  it('uses no-clobber installation and retains late creation of an absent archive', () => {
    record(dir, 42);
    const archivePath = join(dir, '.uap', 'pending-deliver.applied.jsonl');
    const foreign = JSON.stringify({ ts: 999, tool: 'Edit', file_path: 'foreign.ts' }) + '\n';
    let raced = false;
    let lateIdentity: { dev: number; ino: number } | null = null;
    setDescriptorAtomicReplaceBarrierForTests((phase, rel) => {
      if (raced || phase !== 'before-rename' || rel !== '.uap/pending-deliver.applied.jsonl') return;
      raced = true;
      control.killCurrent?.();
      writeFileSync(archivePath, foreign, { flag: 'wx' });
      const stat = statSync(archivePath);
      lateIdentity = { dev: stat.dev, ino: stat.ino };
    });

    expect(() => applyPendingIntents(dir)).toThrow(/EEXIST|already exists|file exists/i);
    expect(raced).toBe(true);
    expect(readFileSync(archivePath, 'utf8')).toBe(foreign);
    expect(statSync(archivePath)).toMatchObject(lateIdentity as { dev: number; ino: number });
    expect(readPendingIntents(dir).map((intent) => intent.ts)).toEqual([42]);
  });

  it('exchanges back an actual pathname substitute without overwriting it', () => {
    record(dir, 42);
    const pendingPath = join(dir, '.uap', 'pending-deliver.jsonl');
    const foreign = JSON.stringify({ ts: 999, tool: 'Edit', file_path: 'foreign.ts' }) + '\n';
    let substituted = false;
    setDescriptorAtomicReplaceBarrierForTests((phase, rel) => {
      if (substituted || phase !== 'before-rename' || rel !== '.uap/pending-deliver.jsonl') return;
      substituted = true;
      writeFileSync(pendingPath + '.substitute', foreign);
      renameSync(pendingPath + '.substitute', pendingPath);
    });

    expect(() => applyPendingIntents(dir)).toThrow(/identity changed/);
    expect(substituted).toBe(true);
    expect(readFileSync(pendingPath, 'utf8')).toBe(foreign);
    expect(existsSync(join(dir, '.uap', 'pending-deliver.applied.jsonl'))).toBe(false);
    expect(readdirSync(join(dir, '.uap')).filter((name) => name.includes('.tmp-'))).toEqual([]);
  });

  it.each(['missing', 'substituted'] as const)(
    'stops recovery on a %s preserved generation without further writes',
    (scenario) => {
      record(dir, 42);
      const pendingPath = join(dir, '.uap', 'pending-deliver.jsonl');
      const saved = join(dir, '.uap', 'saved-original.jsonl');
      const foreign = JSON.stringify({ ts: 999, tool: 'Edit', file_path: 'foreign.ts' }) + '\n';
      let currentInode = 0;
      let tampered = false;
      setDescriptorAtomicReplaceBarrierForTests((phase, rel) => {
        if (tampered || phase !== 'after-rename' || rel !== '.uap/pending-deliver.jsonl') return;
        tampered = true;
        const quarantine = readdirSync(dirname(pendingPath))
          .filter((name) => name.startsWith('.pending-deliver.jsonl.replaced-'))
          .map((name) => join(dirname(pendingPath), name));
        expect(quarantine).toHaveLength(1);
        renameSync(quarantine[0] as string, saved);
        if (scenario === 'substituted') writeFileSync(quarantine[0] as string, foreign, { flag: 'wx' });
        currentInode = statSync(pendingPath).ino;
        control.killCurrent?.();
      });

      expect(() => applyPendingIntents(dir)).toThrow(/preserved queue identity unavailable/);
      expect(tampered).toBe(true);
      expect(statSync(pendingPath).ino).toBe(currentInode);
      expect(readFileSync(pendingPath, 'utf8')).toBe('');
      expect(JSON.parse(readFileSync(saved, 'utf8').trim()).ts).toBe(42);
      expect(existsSync(join(dir, '.uap', 'pending-deliver.applied.jsonl'))).toBe(false);
      if (scenario === 'substituted') {
        const preserved = readdirSync(dirname(pendingPath))
          .filter((name) => name.startsWith('.pending-deliver.jsonl.replaced-'));
        expect(preserved).toHaveLength(1);
        expect(readFileSync(join(dirname(pendingPath), preserved[0] as string), 'utf8')).toBe(foreign);
      }
    },
  );

  it('continues multi-root recovery after root A substitution and restores root B', () => {
    const roots = [join(dir, 'a'), join(dir, 'b')];
    roots.forEach((root, index) => record(root, index + 1));
    const groups = roots.map((logRoot) => ({ logRoot, intents: readPendingIntents(logRoot) }));
    const foreign = JSON.stringify({ ts: 999, tool: 'Edit', file_path: 'foreign.ts' }) + '\n';
    control.killOnReleaseCall = 1;
    control.afterKill = () => {
      const pending = join(roots[0], '.uap', 'pending-deliver.jsonl');
      writeFileSync(pending + '.substitute', foreign);
      renameSync(pending + '.substitute', pending);
    };

    expect(() => commitPendingIntents(groups)).toThrow(new RegExp(roots[0].replace(/[.*+?^$()|[\]\\]/g, '\\$&')));
    expect(readFileSync(join(roots[0], '.uap', 'pending-deliver.jsonl'), 'utf8')).toBe(foreign);
    expect(readPendingIntents(roots[1]).map((intent) => intent.ts)).toEqual([2]);
    for (const root of roots) {
      expect(existsSync(join(root, '.uap', 'pending-deliver.applied.jsonl'))).toBe(false);
    }
    const evidence = readdirSync(join(roots[0], '.uap'))
      .filter((name) => name.startsWith('.pending-deliver.jsonl.replaced-'));
    expect(evidence).toHaveLength(1);
    expect(JSON.parse(readFileSync(join(roots[0], '.uap', evidence[0] as string), 'utf8').trim()).ts).toBe(1);
  });

  it('reacquires mixed-case roots in deterministic commit order', () => {
    const upper = join(dir, 'A');
    const lower = join(dir, 'a');
    record(upper, 1);
    record(lower, 2);
    const groups = [lower, upper].map((logRoot) => ({ logRoot, intents: readPendingIntents(logRoot) }));

    commitPendingIntents(groups);

    expect(control.acquiredRoots.slice(0, 2)).toEqual([upper, lower]);
    expect(readPendingIntents(upper)).toEqual([]);
    expect(readPendingIntents(lower)).toEqual([]);
  });

  it('reacquires after ownership loss during ordinary multi-root rollback', () => {
    const roots = [join(dir, 'a'), join(dir, 'b')];
    roots.forEach((root, index) => record(root, index + 1));
    const groups = roots.map((logRoot) => ({ logRoot, intents: readPendingIntents(logRoot) }));
    const foreign = JSON.stringify({ ts: 999, tool: 'Edit', file_path: 'foreign.ts' }) + '\n';
    let rootAReplacements = 0;
    let substitutedB = false;
    setDescriptorAtomicReplaceBarrierForTests((phase, rel) => {
      if (rel !== '.uap/pending-deliver.jsonl') return;
      const pendingB = join(roots[1], '.uap', 'pending-deliver.jsonl');
      if (!substitutedB && phase === 'before-rename' && existsSync(pendingB)) {
        // Root A has committed; root B is the next pending replacement.
        if (rootAReplacements === 1) {
          substitutedB = true;
          writeFileSync(pendingB + '.substitute', foreign);
          renameSync(pendingB + '.substitute', pendingB);
          return;
        }
      }
      if (phase === 'after-rename' && rootAReplacements < 2) {
        const currentA = readFileSync(join(roots[0], '.uap', 'pending-deliver.jsonl'), 'utf8');
        if (rootAReplacements === 0 && currentA === '') {
          rootAReplacements = 1;
          return;
        }
        if (rootAReplacements === 1 && currentA.includes('"ts":1')) {
          rootAReplacements = 2;
          control.killByRoot.get(roots[0])?.();
          appendWithFlock(roots[0], 999);
        }
      }
    });

    expect(() => commitPendingIntents(groups)).toThrow(/identity changed/);
    expect(substitutedB).toBe(true);
    expect(rootAReplacements).toBe(2);
    expect(rawPendingTimestamps(roots[0])).toEqual([1, 999]);
    expect(readFileSync(join(roots[1], '.uap', 'pending-deliver.jsonl'), 'utf8')).toBe(foreign);
    for (const root of roots) {
      expect(existsSync(join(root, '.uap', 'pending-deliver.applied.jsonl'))).toBe(false);
    }
  });

  it('keeps a late append after partial cleanup ordered and singular', () => {
    const roots = [join(dir, 'a'), join(dir, 'b')];
    roots.forEach((root, index) => record(root, index + 1));
    const line = (ts: number): string => JSON.stringify({
      ts, tool: 'Edit', file_path: 'foreign.ts', edit: { old_string: 'a', new_string: 'b' },
    }) + '\n';
    writeFileSync(join(roots[0], '.uap', 'pending-deliver.applied.jsonl'), line(77));
    const groups = roots.map((logRoot) => ({ logRoot, intents: readPendingIntents(logRoot) }));
    setDescriptorRemoveFaultForTests({ pathIncludes: '.replaced-', fault: 'unlink-failure', skip: 1 });
    control.killOnReleaseCall = 1;
    let killedRecoveryGuard = false;
    setDescriptorAtomicReplaceBarrierForTests((phase, rel) => {
      if (
        killedRecoveryGuard || phase !== 'before-rename' || rel !== '.uap/pending-deliver.jsonl'
        || descriptorRemoveFaultActiveForTests()
      ) return;
      killedRecoveryGuard = true;
      fs.appendFileSync(join(roots[0], '.uap', 'pending-deliver.applied.jsonl'), line(999));
      control.killByRoot.get(roots[1] as string)?.();
    });

    expect(() => commitPendingIntents(groups)).toThrow('pending queue lock holder exited');
    expect(killedRecoveryGuard).toBe(true);
    const archive = readFileSync(join(roots[0], '.uap', 'pending-deliver.applied.jsonl'), 'utf8')
      .split('\n').filter(Boolean).map((entry) => JSON.parse(entry) as { ts: number }).map((entry) => entry.ts);
    expect(archive).toEqual([77, 999]);
    expect(rawPendingTimestamps(roots[0])).toEqual([1]);
    expect(rawPendingTimestamps(roots[1])).toEqual([2]);
  }, 15_000);

  it.each([
    { mode: 'foreign' as const, later: false },
    { mode: 'complete' as const, later: false },
    { mode: 'foreign' as const, later: true },
    { mode: 'complete' as const, later: true },
  ])('orders $mode displaced content with post-displacement appends=$later', ({ mode, later }) => {
    record(dir, 42);
    const pendingPath = join(dir, '.uap', 'pending-deliver.jsonl');
    const retained = readFileSync(pendingPath, 'utf8');
    const line = (ts: number): string => JSON.stringify({
      ts, tool: 'Edit', file_path: 'src/a.ts', edit: { old_string: 'a', new_string: 'b' },
    }) + '\n';
    const late = line(999);
    const displaced = line(1000);
    setDescriptorAtomicReplaceFaultForTests({
      relativePath: '.uap/pending-deliver.jsonl',
      fault: 'quarantine-link-rollback-substitution',
      substituteContent: mode === 'complete' ? retained + late + displaced : displaced,
    });
    let pendingRenames = 0;
    setDescriptorAtomicReplaceBarrierForTests((phase, rel) => {
      if (phase !== 'before-rename' || rel !== '.uap/pending-deliver.jsonl') return;
      pendingRenames += 1;
      if (pendingRenames === 1) fs.appendFileSync(pendingPath, late);
      if (later && pendingRenames === 2) fs.appendFileSync(pendingPath, line(1001));
    });

    expect(() => applyPendingIntents(dir)).toThrow('injected quarantine link failure');
    expect(pendingRenames).toBeGreaterThanOrEqual(2);
    expect(rawPendingTimestamps(dir)).toEqual(later ? [42, 999, 1000, 1001] : [42, 999, 1000]);
  }, 15_000);

  it('reconciles an old-descriptor append detected during cleanup', async () => {
    record(dir, 42);
    const pendingPath = join(dir, '.uap', 'pending-deliver.jsonl');
    const barrierDir = mkdtempSync(join(tmpdir(), 'pending-cleanup-barrier-'));
    const line = (ts: number): string => JSON.stringify({
      ts, tool: 'Edit', file_path: 'src/a.ts', edit: { old_string: 'a', new_string: 'b' },
    }) + '\n';
    let oldFd: number | null = null;
    let originalQuarantine: string | null = null;
    let replacements = 0;
    let watcher: ReturnType<typeof spawn> | null = null;
    let done: Promise<number | null> | null = null;

    setDescriptorAtomicReplaceBarrierForTests((phase, rel) => {
      if (rel !== '.uap/pending-deliver.jsonl') return;
      if (phase === 'before-rename' && replacements === 0 && oldFd === null) {
        oldFd = fs.openSync(pendingPath, fs.constants.O_WRONLY | fs.constants.O_APPEND);
        return;
      }
      if (phase !== 'after-rename') return;
      replacements += 1;
      if (replacements === 1) {
        originalQuarantine = readdirSync(dirname(pendingPath))
          .find((name) => name.startsWith('.pending-deliver.jsonl.replaced-')) ?? null;
        expect(originalQuarantine).not.toBeNull();
        control.killCurrent?.();
        appendWithFlock(dir, 999);
        return;
      }
      if (replacements === 2) {
        expect(originalQuarantine).not.toBeNull();
        setDescriptorRemoveBarriersForTests([{
          directory: barrierDir,
          relativePath: '.uap/' + String(originalQuarantine),
          phase: 'before-unlink',
        }]);
        if (oldFd === null) throw new Error('old descriptor was not opened');
        const appender = appendFromInheritedFd(oldFd, barrierDir);
        watcher = appender.child;
        done = appender.done;
      }
    });

    try {
      expect(() => applyPendingIntents(dir)).toThrow('pending queue lock holder exited');
      expect(replacements).toBeGreaterThanOrEqual(3);
      expect(done).not.toBeNull();
      expect(await done).toBe(0);
      expect(rawPendingTimestamps(dir)).toEqual([42, 1000, 999]);
      expect(readdirSync(dirname(pendingPath)).filter((name) =>
        name.includes('.replaced-') || name.includes('.tmp-'),
      )).toEqual([]);
    } finally {
      if (oldFd !== null) fs.closeSync(oldFd);
      if (watcher?.exitCode === null) watcher.kill('SIGTERM');
      setDescriptorRemoveBarriersForTests([]);
      rmSync(barrierDir, { recursive: true, force: true });
    }
  }, 15_000);

  it('retains inherited-fd growth instead of hiding a successful-commit cleanup conflict', async () => {
    record(dir, 42);
    const pendingPath = join(dir, '.uap', 'pending-deliver.jsonl');
    const barrierDir = mkdtempSync(join(tmpdir(), 'pending-commit-cleanup-barrier-'));
    let oldFd: number | null = null;
    let originalQuarantine: string | null = null;
    let replacements = 0;
    let watcher: ReturnType<typeof spawn> | null = null;
    let done: Promise<number | null> | null = null;
    setDescriptorAtomicReplaceBarrierForTests((phase, rel) => {
      if (rel !== '.uap/pending-deliver.jsonl') return;
      if (phase === 'before-rename' && replacements === 0 && oldFd === null) {
        oldFd = fs.openSync(pendingPath, fs.constants.O_WRONLY | fs.constants.O_APPEND);
        return;
      }
      if (phase !== 'after-rename') return;
      replacements += 1;
      if (replacements !== 1) return;
      originalQuarantine = readdirSync(dirname(pendingPath))
        .find((name) => name.startsWith('.pending-deliver.jsonl.replaced-')) ?? null;
      expect(originalQuarantine).not.toBeNull();
      setDescriptorRemoveBarriersForTests([{
        directory: barrierDir,
        relativePath: '.uap/' + String(originalQuarantine),
        phase: 'before-unlink',
      }]);
      if (oldFd === null) throw new Error('old descriptor was not opened');
      const appender = appendFromInheritedFd(oldFd, barrierDir);
      watcher = appender.child;
      done = appender.done;
    });

    try {
      expect(() => applyPendingIntents(dir)).toThrow('queue generation changed during cleanup');
      expect(done).not.toBeNull();
      expect(await done).toBe(0);
      expect(rawPendingTimestamps(dir)).toEqual([]);
      expect(readAppliedIntents(dir).map((rooted) => rooted.intent.ts)).toEqual([42]);
      const evidencePath = join(dirname(pendingPath), String(originalQuarantine));
      expect(existsSync(evidencePath)).toBe(true);
      expect(readFileSync(evidencePath, 'utf8').split('\n').filter(Boolean)
        .map((entry) => (JSON.parse(entry) as { ts: number }).ts)).toEqual([42, 1000]);
    } finally {
      if (oldFd !== null) fs.closeSync(oldFd);
      if (watcher?.exitCode === null) watcher.kill('SIGTERM');
      setDescriptorRemoveBarriersForTests([]);
      rmSync(barrierDir, { recursive: true, force: true });
    }
  }, 15_000);

  it('restores every non-deferred root when a later queue loses ownership', () => {
    const main = join(dir, 'main');
    const worktree = join(dir, 'worktree');
    record(main, 1);
    record(worktree, 2);
    mkdirSync(join(worktree, 'src'), { recursive: true });
    writeFileSync(join(worktree, 'src', 'a.ts'), 'const x = 1;\n');
    const mainQueue = join(main, '.uap', 'pending-deliver.jsonl');
    const worktreeQueue = join(worktree, '.uap', 'pending-deliver.jsonl');
    const mainIntent = JSON.parse(readFileSync(mainQueue, 'utf8').trim()) as {
      file_path: string; edit: { old_string: string; new_string: string };
    };
    mainIntent.file_path = join(worktree, 'src', 'a.ts');
    mainIntent.edit = { old_string: 'const x = 1;', new_string: 'const x = 2;' };
    writeFileSync(mainQueue, JSON.stringify(mainIntent) + '\n');
    const worktreeIntent = JSON.parse(readFileSync(worktreeQueue, 'utf8').trim()) as {
      edit: { old_string: string; new_string: string };
    };
    worktreeIntent.edit = { old_string: 'const x = 2;', new_string: 'const x = 3;' };
    writeFileSync(worktreeQueue, JSON.stringify(worktreeIntent) + '\n');
    writeFileSync(join(worktree, '.git'), `gitdir: ${join(main, '.git', 'worktrees', 'worktree')}\n`);

    let pendingReplacements = 0;
    setDescriptorAtomicReplaceBarrierForTests((phase, rel) => {
      if (phase !== 'after-rename' || rel !== '.uap/pending-deliver.jsonl') return;
      pendingReplacements += 1;
      if (pendingReplacements === 2) control.killByRoot.get(worktree)?.();
    });

    let failure: unknown = null;
    try { applyPendingIntents(worktree); } catch (error) { failure = error; }
    expect(pendingReplacements).toBeGreaterThanOrEqual(2);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain('pending queue lock holder exited');
    expect(rawPendingTimestamps(main)).toEqual([1]);
    expect(rawPendingTimestamps(worktree)).toEqual([2]);
    expect(readFileSync(join(worktree, 'src', 'a.ts'), 'utf8')).toBe('const x = 1;\n');
    for (const root of [main, worktree]) {
      expect(existsSync(join(root, '.uap', 'pending-deliver.applied.jsonl'))).toBe(false);
    }
  }, 15_000);

  it('bounds reconciliation under sustained inherited-generation growth', () => {
    record(dir, 42);
    const pendingPath = join(dir, '.uap', 'pending-deliver.jsonl');
    const line = (ts: number): string => JSON.stringify({
      ts, tool: 'Edit', file_path: 'src/a.ts', edit: { old_string: 'a', new_string: 'b' },
    }) + '\n';
    let originalQuarantine: string | null = null;
    let replacements = 0;
    setDescriptorAtomicReplaceBarrierForTests((phase, rel) => {
      if (phase !== 'after-rename' || rel !== '.uap/pending-deliver.jsonl') return;
      replacements += 1;
      if (replacements === 1) {
        originalQuarantine = readdirSync(dirname(pendingPath))
          .find((name) => name.startsWith('.pending-deliver.jsonl.replaced-')) ?? null;
        expect(originalQuarantine).not.toBeNull();
        control.killCurrent?.();
        appendWithFlock(dir, 999);
        return;
      }
      if (!originalQuarantine) throw new Error('original generation was not preserved');
      // Every recovery write is followed by another append to the original
      // inode. Cleanup must eventually fail loud instead of looping forever.
      fs.appendFileSync(join(dirname(pendingPath), String(originalQuarantine)), line(1000 + replacements));
    });

    expect(() => applyPendingIntents(dir)).toThrow('queue reconciliation exceeded 8 passes');
    expect(replacements).toBe(9);
    expect(originalQuarantine).not.toBeNull();
    expect(existsSync(join(dirname(pendingPath), String(originalQuarantine)))).toBe(true);
    expect(readdirSync(dirname(pendingPath)).filter((name) =>
      name.startsWith('.pending-deliver.jsonl.replaced-'),
    )).toHaveLength(9);
    expect(readdirSync(dirname(pendingPath)).filter((name) => name.includes('.tmp-'))).toEqual([]);
  }, 15_000);

  it('preserves a concurrent same-inode edit during rollback', () => {
    mkdirSync(join(dir, 'src'), { recursive: true });
    const target = join(dir, 'src', 'concurrent.ts');
    writeFileSync(target, 'original\n');
    const opened = openSecureTarget(dir, 'src/concurrent.ts');
    if (!opened) throw new Error('target was not opened');
    try {
      writeSecureTarget(opened, 'replayed\n');
      const revert = {
        modified: [{
          abs: target, rel: 'src/concurrent.ts', root: dir,
          bytes: Buffer.from('original\n'), identity: opened.identity,
          producedBytes: Buffer.from('replayed\n'),
        }],
        created: [] as string[],
        createdIdentities: [],
      };
      // A concurrent writer appends to the same inode after replay produced
      // its bytes. Rollback must refuse to overwrite that user edit.
      fs.appendFileSync(target, 'concurrent-user-edit\n');
      const result = revertAppliedFiles(revert);
      expect(result.restored).toBe(0);
      expect(readFileSync(target, 'utf8')).toBe('replayed\nconcurrent-user-edit\n');
    } finally { closeSecureTarget(opened); }
  });

  it('refuses to delete a created file after a concurrent write', () => {
    const rel = 'src/concurrent-created.ts';
    mkdirSync(join(dir, 'src'), { recursive: true });
    const created = createSecureTarget(dir, rel);
    try {
      writeSecureTarget(created, 'replay-created\n');
      const revert = {
        modified: [],
        created: [join(dir, rel)],
        createdIdentities: [{
          abs: join(dir, rel), rel, root: dir, identity: created.identity,
          producedBytes: Buffer.from('replay-created\n'),
        }],
      };
      fs.appendFileSync(join(dir, rel), 'concurrent-user-edit\n');
      const result = revertAppliedFiles(revert);
      expect(result.removed).toBe(0);
      expect(readFileSync(join(dir, rel), 'utf8')).toBe('replay-created\nconcurrent-user-edit\n');
    } finally { closeSecureTarget(created); }
  });

  it.skipIf(process.platform !== 'linux')('refuses a native write after pathname substitution', () => {
    mkdirSync(join(dir, 'src'), { recursive: true });
    const target = join(dir, 'src', 'substituted.ts');
    writeFileSync(target, 'original\n');
    const opened = openSecureTarget(dir, 'src/substituted.ts');
    if (!opened) throw new Error('target was not opened');
    try {
      writeFileSync(join(dir, 'src', 'substituted.ts.next'), 'substitute\n');
      renameSync(join(dir, 'src', 'substituted.ts.next'), target);
      expect(() => writeSecureTarget(opened, 'replayed\n')).toThrow(/substituted during write/);
      expect(readFileSync(target, 'utf8')).toBe('substitute\n');
    } finally { closeSecureTarget(opened); }
  });
});
