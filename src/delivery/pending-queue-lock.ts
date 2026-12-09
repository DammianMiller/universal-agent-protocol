/**
 * Cross-process append/rewrite serialization for pending-deliver JSONL logs.
 * Python autoroute and Node replay share an fcntl lock at <log>.lock. The lock
 * file is never unlinked: waiters must always queue on the same inode.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readSync, writeSync } from 'node:fs';
import { basename, dirname } from 'node:path';

const LOCK_WAIT_MS = 5_000;
const LOCK_RETRY_MS = 5;
const waitArray = new Int32Array(new SharedArrayBuffer(4));

/** The holder reported real flock contention, not a helper/protocol failure. */
export class PendingQueueLockContentionError extends Error {
  constructor(logPath: string) {
    super('timed out waiting for pending queue lock: ' + logPath + '.lock');
    this.name = 'PendingQueueLockContentionError';
  }
}

/** The established holder died or violated its private health channel. */
export class PendingQueueLockHealthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PendingQueueLockHealthError';
  }
}

export interface PendingQueueLockRelease {
  (): void;
  /** Throw if the helper has exited or emitted an invalid health response. */
  assertHealthy(): void;
  /** Test/diagnostic identity; ownership is established only over the private channel. */
  readonly holderPid: number;
}

const PYTHON_LOCK_PROGRAM = String.raw`
import fcntl
import os
import stat
import sys
import time

root, parent_name, lock_name, wait_ms = sys.argv[1:5]
os.set_blocking(3, True)
challenge = b""
while not challenge.endswith(b"\n"):
    if len(challenge) >= 65:
        sys.exit(74)
    chunk = os.read(3, 1)
    if not chunk:
        sys.exit(74)
    challenge += chunk
if len(challenge) != 65:
    sys.exit(74)
challenge = challenge[:-1]
if any(c not in b"0123456789abcdef" for c in challenge):
    sys.exit(74)
directory_flags = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0)
root_fd = os.open(root, directory_flags)
try:
    try:
        os.mkdir(parent_name, mode=0o700, dir_fd=root_fd)
    except FileExistsError:
        pass
    parent_fd = os.open(parent_name, directory_flags, dir_fd=root_fd)
finally:
    os.close(root_fd)
flags = os.O_CREAT | os.O_RDWR | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
fd = os.open(lock_name, flags, 0o600, dir_fd=parent_fd)
if not stat.S_ISREG(os.fstat(fd).st_mode):
    os.close(fd)
    sys.exit(73)
with os.fdopen(fd, "r+") as lock:
    deadline = time.monotonic() + max(0, int(wait_ms)) / 1000
    while True:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            break
        except BlockingIOError:
            if time.monotonic() >= deadline:
                os.write(3, b"busy:" + challenge + b"\n")
                sys.exit(75)
            time.sleep(0.005)
    os.write(3, b"acquired:" + challenge + b"\n")
    while os.read(3, 4096):
        pass
`;

function stopHolder(child: ChildProcess): void {
  if (child.connected) {
    try { child.disconnect(); } catch { /* the kernel channel may already be closed */ }
  }
  try {
    child.kill('SIGTERM');
  } catch {
    // The holder already exited and released its kernel lock.
  }
}

function isEagain(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'EAGAIN';
}

/** Read one complete response; short reads accumulate and EOF is never readiness. */
function readResponse(readFd: number, deadline: number, logPath: string): string {
  let response = '';
  while (Date.now() < deadline) {
    const chunk = Buffer.alloc(16);
    try {
      const count = readSync(readFd, chunk, 0, chunk.length, null);
      if (count === 0) throw new Error('pending queue lock holder exited before readiness: ' + logPath + '.lock');
      response += chunk.subarray(0, count).toString('utf8');
      const newline = response.indexOf('\n');
      if (newline >= 0) {
        if (newline !== response.length - 1) throw new Error('invalid pending queue lock readiness response');
        return response.slice(0, newline);
      }
      if (response.length > 96) throw new Error('invalid pending queue lock readiness response');
    } catch (error) {
      if (!isEagain(error)) throw error;
      Atomics.wait(waitArray, 0, 0, LOCK_RETRY_MS);
    }
  }
  throw new Error('timed out waiting for pending queue lock: ' + logPath + '.lock');
}

/**
 * Acquire the queue lock, waiting briefly for an active append/rewrite.
 * Abandoned owners need no stale deletion: process death closes the holder's
 * channel and releases the kernel lock without a competing-reclaimer race.
 * Readiness and health use an inherited IPC socket pair with a random
 * challenge. Unlike a FIFO, another process cannot reopen that socket through
 * /proc/<pid>/fd and forge readiness or retain a writer to fake health.
 *
 * @param logPath Absolute pending-deliver JSONL path.
 * @param waitMs Maximum lock contention wait in milliseconds.
 * @returns Idempotent release callback with synchronous ownership-health checks.
 */
export function acquirePendingQueueLock(logPath: string, waitMs = LOCK_WAIT_MS): PendingQueueLockRelease {
  const parentName = basename(dirname(logPath));
  const root = dirname(dirname(logPath));
  const lockName = basename(logPath) + '.lock';
  const challenge = randomBytes(32).toString('hex');
  const child = spawn(
    'python3',
    ['-I', '-c', PYTHON_LOCK_PROGRAM, root, parentName, lockName, String(Math.max(0, Math.floor(waitMs)))],
    { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] },
  );
  child.on('error', () => undefined);
  if (child.pid === undefined) {
    stopHolder(child);
    throw new Error('python3 with fcntl support is required for pending queue locking');
  }
  const holderPid = child.pid;
  const channel = child.channel;
  const channelFd = channel ? Reflect.get(channel, 'fd') as number | undefined : undefined;
  if (!channel || typeof channelFd !== 'number') {
    stopHolder(child);
    throw new Error('pending queue lock holder did not expose an IPC channel');
  }
  let disconnected = false;
  child.once('disconnect', () => { disconnected = true; });
  channel.on('error', () => { disconnected = true; });
  channel.unref();
  child.unref();

  try {
    writeSync(channelFd, challenge + '\n');
    const response = readResponse(channelFd, Date.now() + Math.max(0, waitMs) + 1_000, logPath);
    if (response === `busy:${challenge}`) throw new PendingQueueLockContentionError(logPath);
    if (response !== `acquired:${challenge}`) throw new Error('invalid pending queue lock readiness response');
  } catch (error) {
    stopHolder(child);
    throw error;
  }

  let released = false;
  const healthByte = Buffer.alloc(1);
  const assertHealthy = (): void => {
    if (released) return;
    if (disconnected) throw new PendingQueueLockHealthError('pending queue lock holder exited: ' + logPath + '.lock');
    let count: number;
    try {
      count = readSync(channelFd, healthByte, 0, 1, null);
    } catch (error) {
      if (isEagain(error)) return;
      disconnected = true;
      throw new PendingQueueLockHealthError('pending queue lock health check failed: ' + logPath + '.lock');
    }
    if (count === 0) {
      disconnected = true;
      throw new PendingQueueLockHealthError('pending queue lock holder exited: ' + logPath + '.lock');
    }
    disconnected = true;
    throw new PendingQueueLockHealthError('unexpected pending queue lock holder health response');
  };
  const release = ((): void => {
    if (released) return;
    let failure: Error | null = null;
    try { assertHealthy(); } catch (error) {
      failure = error instanceof Error ? error : new Error(String(error));
    }
    released = true;
    stopHolder(child);
    if (failure) throw failure;
  }) as PendingQueueLockRelease;
  release.assertHealthy = assertHealthy;
  Object.defineProperty(release, 'holderPid', { value: holderPid, enumerable: true });
  return release;
}
