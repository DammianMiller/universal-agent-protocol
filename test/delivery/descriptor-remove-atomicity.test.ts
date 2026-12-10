import { afterEach, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import {
  existsSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { removeSecureFile } from '../../src/delivery/descriptor-fs.js';
import { setDescriptorFsPlatformForTests } from '../../src/delivery/descriptor-fs-platform.js';
import type { DescriptorRemoveBarrierPhase } from '../../src/delivery/descriptor-fs-test-hooks.js';

type Platform = 'linux' | 'darwin';
type Scenario = 'before-unlink' | 'restore-mismatch' | 'restore-occupied' | 'restore-quarantine-substitution';
interface WorkerResult {
  error: string | null;
  quarantinePath?: string;
  restorationError?: string;
}
interface Worker {
  child: ChildProcess;
  pid: number;
  directory: string;
  done: Promise<number | null>;
  stderr: () => string;
}

const platforms = ['linux', 'darwin'] as const;
const phases = ['before-move', 'before-restore', 'before-unlink'] as const;
const temporaryRoots: string[] = [];
const workers: Worker[] = [];

function relativeParts(rel: string): string[] {
  return rel.split(/[\\/]/);
}

function nativeTarget(root: string, rel: string): string {
  return join(root, ...relativeParts(rel));
}

function nativeParent(root: string, rel: string): string {
  const parts = relativeParts(rel);
  parts.pop();
  return join(root, ...parts);
}

function leafName(rel: string): string {
  const parts = relativeParts(rel);
  const name = parts.pop();
  if (!name) throw new Error(`missing test leaf: ${rel}`);
  return name;
}

async function waitForPath(path: string, timeoutMs = 10_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(path) && Date.now() < deadline) {
    await new Promise((resolveWait) => setTimeout(resolveWait, 5));
  }
  return existsSync(path);
}

function barrierPath(
  worker: Worker, phase: DescriptorRemoveBarrierPhase, suffix: 'ready' | 'resume',
): string {
  return join(worker.directory, `${phase}-${worker.pid}.${suffix}`);
}

function spawnRemoveWorker(
  root: string, rel: string, directory: string, platform: Platform, scenario: Scenario,
): Worker {
  const child = spawn(process.execPath, [
    '--import', 'tsx', resolve(process.cwd(), 'test/delivery/descriptor-remove-worker.ts'),
    root, rel, directory, platform, scenario,
  ], { cwd: process.cwd(), execArgv: [], stdio: ['ignore', 'ignore', 'pipe'] });
  if (child.pid === undefined) throw new Error('remove worker did not receive a pid');
  let stderr = '';
  child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
  const done = new Promise<number | null>((resolveDone, reject) => {
    child.once('error', reject);
    child.once('exit', (code) => resolveDone(code));
  });
  const worker: Worker = { child, pid: child.pid, directory, done, stderr: () => stderr };
  workers.push(worker);
  return worker;
}

function startWorker(platform: Platform, scenario: Scenario, rel = 'target.lock') {
  const root = mkdtempSync(join(tmpdir(), `descriptor-remove-${platform}-`));
  const directory = mkdtempSync(join(tmpdir(), 'descriptor-remove-barrier-'));
  temporaryRoots.push(root, directory);
  const worker = spawnRemoveWorker(root, rel, directory, platform, scenario);
  return { root, directory, rel, target: nativeTarget(root, rel), worker };
}

async function waitReady(worker: Worker, phase: DescriptorRemoveBarrierPhase): Promise<void> {
  expect(await waitForPath(barrierPath(worker, phase, 'ready')), worker.stderr()).toBe(true);
}

function resume(worker: Worker, phase: DescriptorRemoveBarrierPhase): void {
  writeFileSync(barrierPath(worker, phase, 'resume'), 'resume');
}

async function workerResult(worker: Worker): Promise<WorkerResult> {
  const path = join(worker.directory, `result-${worker.pid}.json`);
  expect(await waitForPath(path), worker.stderr()).toBe(true);
  const result = JSON.parse(readFileSync(path, 'utf8')) as WorkerResult;
  expect(await worker.done).toBe(0);
  return result;
}

function substitute(root: string, rel: string, bytes: string): void {
  const temporary = join(nativeParent(root, rel), 'substitute');
  writeFileSync(temporary, bytes, { mode: 0o600 });
  renameSync(temporary, nativeTarget(root, rel));
}

function quarantineEntries(root: string, rel: string): string[] {
  return readdirSync(nativeParent(root, rel))
    .filter((name) => name.startsWith(`.${leafName(rel)}.remove-`)).sort();
}

function onlyQuarantine(root: string, rel: string): string {
  const entries = quarantineEntries(root, rel);
  expect(entries).toHaveLength(1);
  const entry = entries[0];
  if (!entry) throw new Error('quarantine entry missing');
  return join(nativeParent(root, rel), entry);
}

afterEach(async () => {
  setDescriptorFsPlatformForTests(null);
  for (const worker of workers.splice(0)) {
    for (const phase of phases) {
      try { writeFileSync(barrierPath(worker, phase, 'resume'), 'cleanup'); } catch { /* done */ }
    }
    if (worker.child.exitCode === null && !worker.child.killed) worker.child.kill('SIGTERM');
    await worker.done.catch(() => null);
  }
  for (const root of temporaryRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('descriptor removal inode binding', () => {
  it.each(platforms)('preserves a before-unlink substitute on %s', async (platform) => {
    const { root, rel, target, worker } = startWorker(platform, 'before-unlink');
    await waitReady(worker, 'before-unlink');
    substitute(root, rel, 'substituted-bytes');
    resume(worker, 'before-unlink');

    const result = await workerResult(worker);
    const substitutedTargetSurvives = existsSync(target);
    expect({
      error: result.error,
      substitutedTargetSurvives,
      substitutedBytes: substitutedTargetSurvives ? readFileSync(target, 'utf8') : null,
      quarantineEntries: quarantineEntries(root, rel),
    }).toEqual({
      error: null,
      substitutedTargetSurvives: true,
      substitutedBytes: 'substituted-bytes',
      quarantineEntries: [],
    });
  });

  it.each(platforms)('restores a post-move identity mismatch on %s', async (platform) => {
    const { root, rel, target, worker } = startWorker(platform, 'restore-mismatch');
    await waitReady(worker, 'before-move');
    substitute(root, rel, 'mismatched-bytes');
    resume(worker, 'before-move');

    const result = await workerResult(worker);
    expect(result.error).toMatch(/identity changed/);
    expect(readFileSync(target, 'utf8')).toBe('mismatched-bytes');
    expect(quarantineEntries(root, rel)).toEqual([]);
  });

  it.each(platforms)('preserves both targets when restoration is occupied on %s', async (platform) => {
    const { root, rel, target, worker } = startWorker(platform, 'restore-occupied');
    await waitReady(worker, 'before-move');
    substitute(root, rel, 'mismatched-bytes');
    resume(worker, 'before-move');
    await waitReady(worker, 'before-restore');

    expect(existsSync(target)).toBe(false);
    const quarantinePath = onlyQuarantine(root, rel);
    writeFileSync(target, 'newer-bytes', { mode: 0o600, flag: 'wx' });
    resume(worker, 'before-restore');

    const result = await workerResult(worker);
    expect(result.error).toMatch(/identity changed/);
    expect(result.restorationError).toMatch(/EEXIST|already exists|file exists/i);
    expect(result.quarantinePath).toBe(quarantinePath);
    expect(readFileSync(target, 'utf8')).toBe('newer-bytes');
    expect(readFileSync(quarantinePath, 'utf8')).toBe('mismatched-bytes');
  });

  it.each(platforms)('refuses a substituted quarantine during restoration on %s', async (platform) => {
    const { root, rel, target, worker } = startWorker(platform, 'restore-quarantine-substitution');
    await waitReady(worker, 'before-move');
    substitute(root, rel, 'mismatched-bytes');
    resume(worker, 'before-move');
    await waitReady(worker, 'before-restore');

    const quarantinePath = onlyQuarantine(root, rel);
    const recoveryPath = join(nativeParent(root, rel), 'recovery');
    renameSync(quarantinePath, recoveryPath);
    writeFileSync(quarantinePath, 'unvalidated-quarantine-bytes', { mode: 0o600, flag: 'wx' });
    resume(worker, 'before-restore');

    const result = await workerResult(worker);
    const targetCreated = existsSync(target);
    expect({
      error: result.error,
      restorationError: result.restorationError ?? null,
      quarantinePath: result.quarantinePath ?? null,
      targetCreated,
      targetBytes: targetCreated ? readFileSync(target, 'utf8') : null,
      quarantineBytes: existsSync(quarantinePath) ? readFileSync(quarantinePath, 'utf8') : null,
      recoveryBytes: readFileSync(recoveryPath, 'utf8'),
    }).toEqual({
      error: expect.stringMatching(/identity changed/),
      restorationError: expect.stringMatching(/quarantine identity changed/),
      quarantinePath,
      targetCreated: false,
      targetBytes: null,
      quarantineBytes: 'unvalidated-quarantine-bytes',
      recoveryBytes: 'mismatched-bytes',
    });
  });

  it.each(platforms)('reports nested mixed-separator recovery paths on %s', async (platform) => {
    const rel = 'nested\\target.lock';
    const { root, target, worker } = startWorker(platform, 'restore-occupied', rel);
    await waitReady(worker, 'before-move');
    substitute(root, rel, 'mismatched-bytes');
    resume(worker, 'before-move');
    await waitReady(worker, 'before-restore');

    const quarantinePath = onlyQuarantine(root, rel);
    writeFileSync(target, 'newer-bytes', { mode: 0o600, flag: 'wx' });
    resume(worker, 'before-restore');

    const result = await workerResult(worker);
    expect(result.error).toMatch(/identity changed/);
    expect(result.restorationError).toMatch(/EEXIST|already exists|file exists/i);
    expect(result.quarantinePath).toBe(quarantinePath);
    expect(existsSync(quarantinePath)).toBe(true);
    expect(readFileSync(quarantinePath, 'utf8')).toBe('mismatched-bytes');
    const wrongRootPath = join(root, basename(quarantinePath));
    expect(result.quarantinePath).not.toBe(wrongRootPath);
    expect(existsSync(wrongRootPath)).toBe(false);
  });

  it.each(platforms)('keeps missing targets a no-op on %s', (platform) => {
    const root = mkdtempSync(join(tmpdir(), `descriptor-remove-missing-${platform}-`));
    temporaryRoots.push(root);
    setDescriptorFsPlatformForTests(platform);
    expect(() => removeSecureFile(root, 'missing.lock', { dev: 0, ino: 0 })).not.toThrow();
    expect(() => removeSecureFile(root, 'missing/nested.lock')).not.toThrow();
    expect(readdirSync(root)).toEqual([]);
  });
});
