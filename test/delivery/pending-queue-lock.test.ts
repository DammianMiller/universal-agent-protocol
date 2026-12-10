import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import {
  appendFileSync, closeSync, constants, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import {
  acquirePendingQueueLock, PendingQueueLockContentionError,
} from '../../src/delivery/pending-queue-lock.js';

function completion(child: ChildProcess): Promise<number | null> {
  return new Promise((resolveCompletion, reject) => {
    child.once('error', reject);
    child.once('exit', (code) => resolveCompletion(code));
  });
}

async function waitForPath(path: string, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(path) && Date.now() < deadline) {
    await new Promise((resolveWait) => setTimeout(resolveWait, 10));
  }
  if (!existsSync(path)) throw new Error(`lock holder did not become ready: ${path}`);
}

describe('cross-runtime pending queue lock', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'pending-queue-lock-'));
    mkdirSync(join(dir, '.uap'), { recursive: true });
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('waits for a pre-held Python flock and leaves a reusable lock inode', async () => {
    const log = join(dir, '.uap', 'pending-deliver.jsonl');
    const lock = log + '.lock';
    const ready = join(dir, 'ready');
    const released = join(dir, 'released');
    const program = [
      'import fcntl, os, sys, time',
      'fd = os.open(sys.argv[1], os.O_CREAT | os.O_RDWR, 0o600)',
      'fcntl.flock(fd, fcntl.LOCK_EX)',
      "open(sys.argv[2], 'w').write('ready')",
      'time.sleep(0.25)',
      'fcntl.flock(fd, fcntl.LOCK_UN)',
      "open(sys.argv[3], 'w').write('released')",
    ].join('\n');
    const holder = spawn('python3', ['-c', program, lock, ready, released], { stdio: 'ignore' });
    const done = completion(holder);
    await waitForPath(ready);
    const release = acquirePendingQueueLock(log, 2_000);
    await waitForPath(released);
    expect(existsSync(released)).toBe(true);
    release();
    expect(statSync(lock).isFile()).toBe(true);
    const second = acquirePendingQueueLock(log, 100);
    second();
    expect(await done).toBe(0);
  });

  it('fails within the short wait, cleans ready files, and acquires after Python releases', async () => {
    const log = join(dir, '.uap', 'pending-deliver.jsonl');
    const lock = log + '.lock';
    const ready = join(dir, 'ready');
    const released = join(dir, 'released');
    const program = [
      'import fcntl, os, sys',
      'fd = os.open(sys.argv[1], os.O_CREAT | os.O_RDWR, 0o600)',
      'fcntl.flock(fd, fcntl.LOCK_EX)',
      "open(sys.argv[2], 'w').write('ready')",
      'sys.stdin.buffer.read(1)',
      'fcntl.flock(fd, fcntl.LOCK_UN)',
      "open(sys.argv[3], 'w').write('released')",
    ].join('\n');
    const holder = spawn('python3', ['-c', program, lock, ready, released], {
      stdio: ['pipe', 'ignore', 'ignore'],
    });
    const done = completion(holder);
    await waitForPath(ready);
    const started = Date.now();
    let contention: Error | null = null;
    try { acquirePendingQueueLock(log, 25); } catch (error) { contention = error as Error; }
    expect(contention).toBeInstanceOf(PendingQueueLockContentionError);
    expect(contention?.message).toContain('timed out waiting for pending queue lock');
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(readdirSync(join(dir, '.uap')).filter((name) => name.includes('.ready-'))).toEqual([]);

    holder.stdin.write('x');
    await waitForPath(released);
    const release = acquirePendingQueueLock(log, 100);
    release();
    expect(readdirSync(join(dir, '.uap')).filter((name) => name.includes('.ready-'))).toEqual([]);
    expect(await done).toBe(0);
  }, 5_000);

  it('uses authenticated IPC readiness and reports only real flock contention', async () => {
    const log = join(dir, '.uap', 'pending-deliver.jsonl');
    const lock = log + '.lock';
    const holderReady = join(dir, 'holder-ready');
    const holderReleased = join(dir, 'holder-released');
    const realPython = spawnSync('python3', ['-c', 'import sys;print(sys.executable)'], {
      encoding: 'utf8',
    }).stdout.trim();
    const holderProgram = [
      'import fcntl, os, sys',
      'fd = os.open(sys.argv[1], os.O_CREAT | os.O_RDWR, 0o600)',
      'fcntl.flock(fd, fcntl.LOCK_EX)',
      "open(sys.argv[2], 'w').write('ready')",
      'sys.stdin.buffer.read(1)',
      'fcntl.flock(fd, fcntl.LOCK_UN)',
      "open(sys.argv[3], 'w').write('released')",
    ].join('\n');
    const holder = spawn(realPython, ['-c', holderProgram, lock, holderReady, holderReleased], {
      stdio: ['pipe', 'ignore', 'ignore'],
    });
    const holderDone = completion(holder);
    await waitForPath(holderReady);

    const wrappers = mkdtempSync(join(dir, 'python-wrapper-'));
    const argsDir = join(dir, 'python-args');
    mkdirSync(argsDir);
    writeFileSync(join(wrappers, 'python3'), [
      '#!/bin/sh',
      `printf '%s\\n' "$@" > "${argsDir}/$$.args"`,
      `exec ${JSON.stringify(realPython)} "$@"`,
      '',
    ].join('\n'), { mode: 0o755 });
    const result = join(dir, 'worker-result');
    const workerProgram = [
      "import { acquirePendingQueueLock, PendingQueueLockContentionError } from './src/delivery/pending-queue-lock.js';",
      "import { writeFileSync } from 'node:fs';",
      'try {',
      '  const release = acquirePendingQueueLock(process.argv[1], 500);',
      '  release();',
      "  writeFileSync(process.argv[2], 'acquired');",
      '} catch (error) {',
      "  writeFileSync(process.argv[2], error instanceof PendingQueueLockContentionError ? 'contention' : 'error:' + String(error));",
      '}',
    ].join('\n');
    const worker = spawn(process.execPath, [
      '--import', 'tsx', '--input-type=module', '--eval', workerProgram, log, result,
    ], {
      cwd: process.cwd(),
      execArgv: [],
      env: {
        ...process.env,
        PATH: wrappers + delimiter + process.env.PATH,
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    const workerDone = completion(worker);
    let workerStderr = '';
    worker.stderr?.on('data', (chunk: Buffer) => { workerStderr += chunk.toString('utf8'); });

    try {
      const lockName = 'pending-deliver.jsonl.lock';
      const marker = `\n${dir}\n.uap\n${lockName}\n`;
      let advertised: string[] | null = null;
      const deadline = Date.now() + 2_000;
      while (!advertised && Date.now() < deadline) {
        for (const name of readdirSync(argsDir)) {
          if (!name.endsWith('.args')) continue;
          const raw = readFileSync(join(argsDir, name), 'utf8');
          const index = raw.lastIndexOf(marker);
          if (index >= 0) advertised = raw.slice(index + marker.length).trim().split('\n');
        }
        if (!advertised) await new Promise((resolveWait) => setTimeout(resolveWait, 10));
      }
      if (!advertised) throw new Error(`lock helper arguments were not captured: ${workerStderr}`);

      expect(advertised).toEqual(['500']);
      await waitForPath(result);
      expect(readFileSync(result, 'utf8')).toBe('contention');
      expect(await workerDone).toBe(0);
      holder.stdin.write('x');
      await waitForPath(holderReleased);
      expect(await holderDone).toBe(0);
    } finally {
      if (worker.exitCode === null && !worker.killed) worker.kill('SIGTERM');
      try { holder.stdin.write('x'); } catch { /* already released */ }
      await Promise.all([workerDone.catch(() => null), holderDone.catch(() => null)]);
    }
  }, 8_000);

  it.skipIf(process.platform !== 'linux')('refuses to reopen the IPC lock channel through proc fd 3 on Linux', async () => {
    const log = join(dir, '.uap', 'pending-deliver.jsonl');
    const lock = log + '.lock';
    const holderReady = join(dir, 'proc-holder-ready');
    const holderReleased = join(dir, 'proc-holder-released');
    const holderProgram = [
      'import fcntl, os, sys',
      'fd = os.open(sys.argv[1], os.O_CREAT | os.O_RDWR, 0o600)',
      'fcntl.flock(fd, fcntl.LOCK_EX)',
      "open(sys.argv[2], 'w').write('ready')",
      'sys.stdin.buffer.read(1)',
      'fcntl.flock(fd, fcntl.LOCK_UN)',
      "open(sys.argv[3], 'w').write('released')",
    ].join('\n');
    const holder = spawn('python3', ['-c', holderProgram, lock, holderReady, holderReleased], {
      stdio: ['pipe', 'ignore', 'ignore'],
    });
    const holderDone = completion(holder);
    await waitForPath(holderReady);

    const result = join(dir, 'proc-worker-result');
    const workerProgram = [
      "import { acquirePendingQueueLock, PendingQueueLockContentionError } from './src/delivery/pending-queue-lock.js';",
      "import { writeFileSync } from 'node:fs';",
      'try {',
      '  const release = acquirePendingQueueLock(process.argv[1], 3000);',
      '  release();',
      "  writeFileSync(process.argv[2], 'acquired');",
      '} catch (error) {',
      "  writeFileSync(process.argv[2], error instanceof PendingQueueLockContentionError ? 'contention' : 'error:' + String(error));",
      '}',
    ].join('\n');
    const worker = spawn(process.execPath, [
      '--import', 'tsx', '--input-type=module', '--eval', workerProgram, log, result,
    ], { cwd: process.cwd(), execArgv: [], stdio: ['ignore', 'ignore', 'pipe'] });
    const workerDone = completion(worker);
    let workerStderr = '';
    worker.stderr?.on('data', (chunk: Buffer) => { workerStderr += chunk.toString('utf8'); });

    try {
      let helperPid: number | null = null;
      const deadline = Date.now() + 2_000;
      while (helperPid === null && Date.now() < deadline) {
        for (const entry of readdirSync('/proc')) {
          if (!/^\d+$/.test(entry)) continue;
          try {
            const stat = readFileSync(join('/proc', entry, 'stat'), 'utf8');
            const command = readFileSync(join('/proc', entry, 'cmdline'));
            const ppid = Number(stat.slice(stat.lastIndexOf(') ') + 2).split(' ')[1]);
            if (ppid === worker.pid && command.includes('python3') && command.includes(dir)) {
              helperPid = Number(entry);
              break;
            }
          } catch { /* process exited during the proc scan */ }
        }
        if (helperPid === null) await new Promise((resolveWait) => setTimeout(resolveWait, 5));
      }
      if (helperPid === null) throw new Error(`lock helper was not found: ${workerStderr}`);

      // A FIFO writer can be reopened through proc, which permitted forged
      // readiness and retained-writer health spoofing. An IPC socket refuses it.
      let procError: NodeJS.ErrnoException | null = null;
      try { appendFileSync(join('/proc', String(helperPid), 'fd', '3'), 'acquired\n'); }
      catch (error) { procError = error as NodeJS.ErrnoException; }
      expect(procError?.code).toBe('ENXIO');
      await waitForPath(result, 5_000);
      expect(readFileSync(result, 'utf8')).toBe('contention');
      expect(await workerDone).toBe(0);
      holder.stdin.write('x');
      await waitForPath(holderReleased);
      expect(await holderDone).toBe(0);
    } finally {
      if (worker.exitCode === null && !worker.killed) worker.kill('SIGTERM');
      try { holder.stdin.write('x'); } catch { /* already released */ }
      await Promise.all([workerDone.catch(() => null), holderDone.catch(() => null)]);
    }
  }, 10_000);
  it('detects post-readiness holder death even if proc cannot supply a retained writer', async () => {
    const log = join(dir, '.uap', 'pending-deliver.jsonl');
    const first = acquirePendingQueueLock(log, 100);
    expect(() => first.assertHealthy()).not.toThrow();
    let retainedWriter: number | null = null;
    let procError: NodeJS.ErrnoException | null = null;
    if (process.platform === 'linux') {
      try {
        retainedWriter = openSync(
          join('/proc', String(first.holderPid), 'fd', '3'), constants.O_WRONLY | constants.O_NONBLOCK,
        );
      } catch (error) {
        procError = error as NodeJS.ErrnoException;
      }
    }

    try {
      process.kill(first.holderPid, 'SIGKILL');
      let loss: Error | null = null;
      const deadline = Date.now() + 2_000;
      while (!loss && Date.now() < deadline) {
        try { first.assertHealthy(); } catch (error) { loss = error as Error; }
        if (!loss) await new Promise((resolveWait) => setTimeout(resolveWait, 5));
      }
      // A reopened FIFO writer prevents EOF here. A socket cannot be reopened,
      // so the killed helper must always produce a visible ownership loss.
      expect(loss?.message).toMatch(/pending queue lock (holder exited|health check failed)/);
      if (process.platform === 'linux') expect(procError?.code).toBe('ENXIO');

      const second = acquirePendingQueueLock(log, 100);
      second();
      expect(() => first()).toThrow(/pending queue lock (holder exited|health check failed)/);
    } finally {
      if (retainedWriter !== null) closeSync(retainedWriter);
      try { first(); } catch { /* ownership loss was already reported */ }
    }
  }, 5_000);
  it('refuses a symlinked .uap directory without creating an outside lock', () => {
    const root = join(dir, 'root');
    const outside = join(dir, 'outside');
    mkdirSync(root);
    mkdirSync(outside);
    symlinkSync(outside, join(root, '.uap'), 'dir');
    expect(() => acquirePendingQueueLock(join(root, '.uap', 'pending-deliver.jsonl'), 25)).toThrow();
    expect(existsSync(join(outside, 'pending-deliver.jsonl.lock'))).toBe(false);
  });

  it('refuses a symlinked lock without changing its outside sentinel', () => {
    const log = join(dir, '.uap', 'pending-deliver.jsonl');
    const outside = join(dir, 'outside-lock');
    writeFileSync(outside, 'sentinel');
    symlinkSync(outside, log + '.lock');
    expect(() => acquirePendingQueueLock(log, 25)).toThrow();
    expect(readFileSync(outside, 'utf-8')).toBe('sentinel');
  });

  it.each(['directory', 'fifo', 'socket'])('refuses a %s lock without blocking', (kind) => {
    const log = join(dir, '.uap', 'pending-deliver.jsonl');
    if (kind === 'directory') mkdirSync(log + '.lock');
    if (kind === 'fifo') expect(spawnSync('mkfifo', [log + '.lock'], { stdio: 'ignore' }).status).toBe(0);
    if (kind === 'socket') {
      const program = 'import socket,sys; s=socket.socket(socket.AF_UNIX); s.bind(sys.argv[1]); s.close()';
      expect(spawnSync('python3', ['-c', program, log + '.lock'], { stdio: 'ignore' }).status).toBe(0);
    }
    expect(() => acquirePendingQueueLock(log, 25)).toThrow();
  });

  it('serializes real Node and Python appenders without lost or torn records', async () => {
    const log = join(dir, '.uap', 'pending-deliver.jsonl');
    const hook = resolve(process.cwd(), 'templates/hooks/deliver_autoroute.py');
    const worker = [
      'import importlib.util, sys',
      "spec = importlib.util.spec_from_file_location('hook', sys.argv[1])",
      'hook = importlib.util.module_from_spec(spec)',
      'spec.loader.exec_module(hook)',
      'from pathlib import Path',
      'root = Path(sys.argv[2])',
      'worker = int(sys.argv[3])',
      'for i in range(20):',
      "    hook._append_pending_intent(root, {'ts': worker * 100 + i, 'tool': 'Write', 'file_path': 'a.js', 'edit': {'content': str(i)}})",
    ].join('\n');
    const workers = [0, 1, 2].map((id) => spawn('python3', ['-c', worker, hook, dir, String(id)], { stdio: 'ignore' }));
    const completions = workers.map(completion);

    for (let i = 0; i < 20; i++) {
      const release = acquirePendingQueueLock(log);
      try {
        appendFileSync(log, JSON.stringify({
          ts: 1_000 + i, tool: 'Write', file_path: 'node.js', edit: { content: String(i) },
        }) + '\n');
      } finally {
        release();
      }
    }
    expect(await Promise.all(completions)).toEqual([0, 0, 0]);

    const records = readFileSync(log, 'utf-8').split('\n').filter(Boolean)
      .map((line) => JSON.parse(line) as { ts: number });
    expect(records).toHaveLength(80);
    const expected = new Set<number>();
    for (const base of [0, 100, 200, 1_000]) {
      for (let i = 0; i < 20; i++) expected.add(base + i);
    }
    expect(new Set(records.map((record) => record.ts))).toEqual(expected);
    expect(statSync(log + '.lock').isFile()).toBe(true);
    const release = acquirePendingQueueLock(log, 100);
    release();
  });
});
