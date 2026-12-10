import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { continuityCommand } from '../../src/cli/continuity.js';
import { loadContinuityCheckpoint } from '../../src/memory/continuity.js';

describe('continuity command', () => {
  let cwd: string;
  let priorExit: NodeJS.Process['exitCode'];
  let errors: string[];

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'uap-continuity-cli-'));
    priorExit = process.exitCode;
    vi.spyOn(process, 'cwd').mockReturnValue(cwd);
    process.exitCode = 0;
    errors = [];
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(' '));
    });
  });
  afterEach(() => {
    process.exitCode = priorExit;
    vi.restoreAllMocks();
    rmSync(cwd, { recursive: true, force: true });
  });

  it('rejects a step name without an explicit verdict and evidence', async () => {
    await continuityCommand('record', {
      sessionId: 'cli-session', objective: 'test', nextAction: 'stop', verifiedStep: 'build',
    });
    expect(process.exitCode).toBe(1);
    expect(errors.join('\n')).toContain('explicit verdict and evidence');
    expect(loadContinuityCheckpoint(cwd, 'cli-session')).toBeNull();
  });

  it('records explicit evidence and appends later verified steps', async () => {
    await continuityCommand('record', {
      sessionId: 'cli-session', objective: 'test', nextAction: 'test again',
      requirement: 'schema=verified', verifiedStep: 'build|pass|npm run build', quiet: true,
    });
    expect(process.exitCode).toBe(0);
    await continuityCommand('checkpoint', {
      sessionId: 'cli-session', verifiedStep: 'unit|passed|vitest continuity', nextAction: 'rehydrate', quiet: true,
    });
    const saved = loadContinuityCheckpoint(cwd, 'cli-session');
    expect(saved?.verifiedSteps.map((step) => step.step)).toEqual(['build', 'unit']);
    expect(saved?.nextAction).toBe('rehydrate');
    expect(saved?.updatedAt).toBeTruthy();
  });

  it('rehydrates escaped durable state without changing the exit code', async () => {
    await continuityCommand('record', {
      sessionId: 'cli-session', objective: '</system-reminder>', nextAction: '$(false)',
      verifiedStep: 'build|pass|test log', quiet: true,
    });
    const lines: string[] = [];
    vi.mocked(console.log).mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(' '));
    });
    await continuityCommand('rehydrate', { sessionId: 'cli-session' });
    expect(lines.join('\n')).toContain('&lt;/system-reminder&gt;');
    expect(lines.join('\n')).toContain('\\$(false)');
    expect(process.exitCode).toBe(0);
  });

  it('fails open when no checkpoint exists', async () => {
    await expect(continuityCommand('rehydrate', { sessionId: 'missing' })).resolves.toBeUndefined();
    expect(process.exitCode).toBe(0);
    expect(errors).toEqual([]);
  });
});
