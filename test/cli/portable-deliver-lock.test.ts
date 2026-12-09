import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acquireDeliverLock } from '../../src/cli/deliver.js';
import { setDescriptorFsPlatformForTests } from '../../src/delivery/descriptor-fs-platform.js';
import { acquirePendingQueueLock } from '../../src/delivery/pending-queue-lock.js';

describe('macOS deliver lock acquisition', () => {
  let root: string;
  let registry: string;
  let originalPath: string | undefined;
  let originalNoLock: string | undefined;
  let originalActiveRuns: string | undefined;
  let release: (() => void) | null = null;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'portable-deliver-lock-'));
    registry = mkdtempSync(join(tmpdir(), 'portable-deliver-registry-'));
    originalPath = process.env.PATH;
    originalNoLock = process.env.UAP_DELIVER_NO_LOCK;
    originalActiveRuns = process.env.UAP_ACTIVE_RUNS_DIR;
    delete process.env.UAP_DELIVER_NO_LOCK;
    process.env.UAP_ACTIVE_RUNS_DIR = registry;
    setDescriptorFsPlatformForTests('darwin');
  });

  afterEach(() => {
    if (release) release();
    release = null;
    setDescriptorFsPlatformForTests(null);
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    if (originalNoLock === undefined) delete process.env.UAP_DELIVER_NO_LOCK;
    else process.env.UAP_DELIVER_NO_LOCK = originalNoLock;
    if (originalActiveRuns === undefined) delete process.env.UAP_ACTIVE_RUNS_DIR;
    else process.env.UAP_ACTIVE_RUNS_DIR = originalActiveRuns;
    rmSync(root, { recursive: true, force: true });
    rmSync(registry, { recursive: true, force: true });
  });

  it('creates a real private lock and removes only that lock on release', () => {
    release = acquireDeliverLock(root);
    expect(release).not.toBeNull();
    const lock = join(root, '.uap', 'deliver.lock');
    expect(readFileSync(lock, 'utf8').startsWith(`${process.pid}|`)).toBe(true);
    expect(statSync(lock).mode & 0o777).toBe(0o600);
    release();
    release = null;
    expect(existsSync(lock)).toBe(false);
  });

  it('keeps a contended release retryable until cleanup succeeds', () => {
    const active = acquireDeliverLock(root);
    expect(active).not.toBeNull();
    if (!active) throw new Error('deliver lock was not acquired');
    release = active;
    const lock = join(root, '.uap', 'deliver.lock');
    const guard = acquirePendingQueueLock(lock, 100);
    const listenersBefore = process.listenerCount('exit');
    try {
      active();
      expect(existsSync(lock)).toBe(true);
      expect(process.listenerCount('exit')).toBe(listenersBefore);
    } finally {
      guard();
    }

    active();
    release = null;
    expect(existsSync(lock)).toBe(false);
    expect(process.listenerCount('exit')).toBe(listenersBefore - 1);
    active();
  }, 15_000);

  it('fails closed instead of returning a no-op when portable I/O is unavailable', () => {
    process.env.PATH = join(root, 'missing-bin');
    expect(() => acquireDeliverLock(root)).toThrow(/python3 with fcntl support|portable descriptor helper failed/);
    expect(existsSync(join(root, '.uap', 'deliver.lock'))).toBe(false);
  });

  it('also fails closed on Linux instead of using the legacy no-op fallback', () => {
    setDescriptorFsPlatformForTests('linux');
    process.env.PATH = join(root, 'missing-bin');
    expect(() => acquireDeliverLock(root)).toThrow(/python3 with fcntl support|portable descriptor helper failed|timed out waiting for pending queue lock/);
    expect(existsSync(join(root, '.uap', 'deliver.lock'))).toBe(false);
  });
});
