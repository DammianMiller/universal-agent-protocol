import { afterEach, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { DescriptorRemoveBarrierPhase } from '../../src/delivery/descriptor-fs-test-hooks.js';

interface WorkerResult { pid: number; acquired: boolean }
interface Worker {
  child: ChildProcess;
  pid: number;
  directory: string;
  done: Promise<number | null>;
  stderr: () => string;
}

const temporaryRoots: string[] = [];
const workers: Worker[] = [];

function spawnWorker(
  root: string, registry: string, directory: string, phase: DescriptorRemoveBarrierPhase,
  platform: 'linux' | 'darwin',
): Worker {
  const child = spawn(process.execPath, [
    '--import', 'tsx', resolve(process.cwd(), 'test/cli/deliver-lock-race-worker.ts'),
    root, registry, directory, phase, platform,
  ], { cwd: process.cwd(), execArgv: [], stdio: ['ignore', 'ignore', 'pipe'] });
  if (child.pid === undefined) throw new Error('race worker did not receive a pid');
  let stderr = '';
  child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
  const done = new Promise<number | null>((resolveDone, reject) => {
    child.once('error', reject);
    child.once('exit', (code) => resolveDone(code));
  });
  const worker: Worker = {
    child, pid: child.pid, directory, done, stderr: () => stderr,
  };
  workers.push(worker);
  return worker;
}

async function waitForPath(path: string, timeoutMs = 10_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(path) && Date.now() < deadline) {
    await new Promise((resolveWait) => setTimeout(resolveWait, 5));
  }
  return existsSync(path);
}

async function waitForEither(first: string, second: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(first) && !existsSync(second) && Date.now() < deadline) {
    await new Promise((resolveWait) => setTimeout(resolveWait, 5));
  }
}

function barrierPath(worker: Worker, phase: DescriptorRemoveBarrierPhase, suffix: string): string {
  return join(worker.directory, `${phase}-${worker.pid}.${suffix}`);
}

async function result(worker: Worker): Promise<WorkerResult> {
  const path = join(worker.directory, `result-${worker.pid}.json`);
  if (!await waitForPath(path)) {
    throw new Error(`worker ${worker.pid} produced no lock result: ${worker.stderr()}`);
  }
  return JSON.parse(readFileSync(path, 'utf8')) as WorkerResult;
}

async function runStaleReclaimRace(
  phase: DescriptorRemoveBarrierPhase, platform: 'linux' | 'darwin', contentionMs = 1_000,
): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), `deliver-lock-race-${platform}-`));
  const registry = mkdtempSync(join(tmpdir(), 'deliver-lock-race-registry-'));
  const directory = mkdtempSync(join(tmpdir(), 'deliver-lock-race-barrier-'));
  temporaryRoots.push(root, registry, directory);
  mkdirSync(join(root, '.uap'));
  writeFileSync(
    join(root, '.uap', 'deliver.lock'),
    `2147483646|${new Date(Date.now() - 86_400_000).toISOString()}`,
    { mode: 0o600 },
  );

  const first = spawnWorker(root, registry, directory, phase, platform);
  expect(await waitForPath(barrierPath(first, phase, 'ready')), first.stderr()).toBe(true);
  const second = spawnWorker(root, registry, directory, phase, platform);

  // With the old unguarded algorithm both processes now hold the stale-lock
  // decision. With the persistent flock, the second is still outside the guard.
  const secondReadyBeforePublish = await waitForPath(
    barrierPath(second, phase, 'ready'), contentionMs,
  );
  writeFileSync(barrierPath(first, phase, 'resume'), 'resume');
  const firstResult = await result(first);

  await waitForEither(
    barrierPath(second, phase, 'ready'), join(directory, `result-${second.pid}.json`), 2_000,
  );
  if (existsSync(barrierPath(second, phase, 'ready'))) {
    writeFileSync(barrierPath(second, phase, 'resume'), 'resume');
  }
  const secondResult = await result(second);
  const lock = join(root, '.uap', 'deliver.lock');
  const owner = existsSync(lock) ? readFileSync(lock, 'utf8').split('|')[0] : null;
  const persistentGuard = join(root, '.uap', 'deliver.lock.lock');
  const guardPresent = existsSync(persistentGuard);

  if (firstResult.acquired) writeFileSync(join(directory, `release-${first.pid}`), 'release');
  if (secondResult.acquired) writeFileSync(join(directory, `release-${second.pid}`), 'release');
  expect(await Promise.all([first.done, second.done])).toEqual([0, 0]);

  expect(firstResult).toEqual({ pid: first.pid, acquired: true });
  expect(secondResult).toEqual({ pid: second.pid, acquired: false });
  expect(secondReadyBeforePublish).toBe(false);
  expect(owner).toBe(String(first.pid));
  expect(guardPresent).toBe(true);
  expect(existsSync(lock)).toBe(false);
  expect(existsSync(persistentGuard)).toBe(true);
}

afterEach(async () => {
  for (const worker of workers.splice(0)) {
    for (const phase of ['before-open', 'before-unlink'] as const) {
      try { writeFileSync(barrierPath(worker, phase, 'resume'), 'cleanup'); } catch { /* already gone */ }
    }
    try { writeFileSync(join(worker.directory, `release-${worker.pid}`), 'cleanup'); } catch { /* already gone */ }
    if (worker.child.exitCode === null && !worker.child.killed) worker.child.kill('SIGTERM');
    await worker.done.catch(() => null);
  }
  for (const root of temporaryRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('two-process deliver stale-reclaim ownership', () => {
  it.each([
    { platform: 'linux' as const, phase: 'before-open' as const },
    { platform: 'linux' as const, phase: 'before-unlink' as const },
    { platform: 'darwin' as const, phase: 'before-open' as const },
    { platform: 'darwin' as const, phase: 'before-unlink' as const },
  ])('allows exactly one owner: $platform / $phase', async ({ platform, phase }) => {
    await runStaleReclaimRace(phase, platform);
  }, 20_000);

  it('reports contention when stale reclaim outlives the guard wait', async () => {
    await runStaleReclaimRace('before-unlink', 'darwin', 6_500);
  }, 20_000);
});
