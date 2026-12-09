import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deliverCommand, type DeliverOptions } from '../../src/cli/deliver.js';
import {
  applyPendingIntents,
  readPendingIntents,
  readPendingReplayOutcome,
  revertAppliedFiles,
  type PendingIntent,
} from '../../src/delivery/pending-intents.js';
import type { ExecutionResult } from '../../src/delivery/execution-gate.js';
import type { VisualBrowserDriver } from '../../src/delivery/visual-gate.js';
import type { LadderRunFn } from '../../src/delivery/verifier-ladder.js';

const unavailableVisualBrowser = (): never => {
  throw new Error('Chromium unavailable in test');
};

function passingLadder(via: ExecutionResult['via'], onRun?: () => void, inconclusive = false): LadderRunFn {
  return (rungs) => {
    onRun?.();
    const results = rungs.map((rung) => {
      if (rung.id === 'execution') {
        const resultPath = rung.args[rung.args.length - 1];
        if (resultPath) {
          writeFileSync(resultPath, JSON.stringify({
            passed: true,
            exitCode: 0,
            failureReason: via === 'none' || inconclusive
              ? 'skipped (execution coverage unavailable)'
              : undefined,
            outputTail: '',
            durationMs: 1,
            via,
          }));
        }
      }
      return {
        id: rung.id,
        name: rung.name,
        passed: true,
        skipped: false,
        exitCode: 0,
        durationMs: 1,
        outputTail: '',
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
    evaluate: async <T>(script: string): Promise<T> => {
      if (script.includes('__view')) return true as T;
      if (script.includes('__scene')) {
        return JSON.stringify({ report: { scene: { count: 1 } } }) as T;
      }
      return JSON.stringify({ canvas: false }) as T;
    },
    screenshot: async (path: string) => writeFileSync(path, 'png'),
    getErrors: () => [],
    close: async () => undefined,
  };
}

describe('transactional pending JavaScript/HTML replay', () => {
  let dir: string;
  let noDetach: string | undefined;

  const record = (intents: PendingIntent[]): void => {
    mkdirSync(join(dir, '.uap'), { recursive: true });
    writeFileSync(join(dir, '.uap', 'pending-deliver.jsonl'), intents.map((item) => JSON.stringify(item)).join('\n') + '\n');
  };
  const writeIntent = (ts: number, file: string, content: string): PendingIntent => ({
    ts,
    tool: 'Write',
    file_path: file,
    edit: { content },
  });
  const run = async (options: Partial<DeliverOptions> = {}): Promise<void> => {
    await deliverCommand('', {
      ...options,
      pending: true,
      projectRoot: dir,
      pendingVisualBrowserFactory: options.pendingVisualBrowserFactory ?? unavailableVisualBrowser,
    });
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'pending-transaction-'));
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

  it('rolls back a broken new import, removes created files, and retains the queue', async () => {
    record([writeIntent(1, 'main.js', "import { value } from './missing.js';\n")]);
    await run();
    expect(process.exitCode).toBe(2);
    expect(existsSync(join(dir, 'main.js'))).toBe(false);
    expect(readPendingIntents(dir)).toHaveLength(1);
    expect(readPendingReplayOutcome(dir)?.verification?.static.status).toBe('failed');
  });

  it('verifies queued importer/exporter files together and rejects a missing named export', async () => {
    record([
      writeIntent(1, 'importer.js', "import { expected } from './exporter.js';\nexport { expected };\n"),
      writeIntent(2, 'exporter.js', 'export const other = 1;\n'),
    ]);
    await run();
    expect(process.exitCode).toBe(2);
    expect(existsSync(join(dir, 'importer.js'))).toBe(false);
    expect(existsSync(join(dir, 'exporter.js'))).toBe(false);
    expect(readPendingIntents(dir)).toHaveLength(2);
    expect(readPendingReplayOutcome(dir)?.verification?.static.feedback).toContain("named 'expected'");
  });

  it('restores exact HTML bytes and removes every queued module after static failure', async () => {
    const original = '<!doctype html>\n<html><body>ORIGINAL\r\nbytes</body></html>\n';
    writeFileSync(join(dir, 'index.html'), original, 'utf-8');
    record([
      writeIntent(1, 'index.html', '<script type="module" src="./main.js"></script>\n'),
      writeIntent(2, 'main.js', "import { missing } from './dep.js';\n"),
      writeIntent(3, 'dep.js', 'export const present = 1;\n'),
    ]);
    await run();
    expect(process.exitCode).toBe(2);
    expect(readFileSync(join(dir, 'index.html'), 'utf-8')).toBe(original);
    expect(existsSync(join(dir, 'main.js'))).toBe(false);
    expect(existsSync(join(dir, 'dep.js'))).toBe(false);
    expect(readPendingIntents(dir)).toHaveLength(3);
  });

  it('captures repeated same-file state once so rollback restores the true original', () => {
    writeFileSync(join(dir, 'same.js'), 'export const value = 0;\n');
    record([
      { ts: 1, tool: 'Edit', file_path: 'same.js', edit: { old_string: 'value = 0', new_string: 'value = 1' } },
      { ts: 2, tool: 'Edit', file_path: 'same.js', edit: { old_string: 'value = 1', new_string: 'value = 2' } },
    ]);
    const result = applyPendingIntents(dir, undefined, { deferConsumption: true });
    expect(result.applied).toHaveLength(2);
    expect(result.revert.modified).toHaveLength(1);
    expect(readFileSync(join(dir, 'same.js'), 'utf-8')).toContain('value = 2');
    revertAppliedFiles(result.revert);
    expect(readFileSync(join(dir, 'same.js'), 'utf-8')).toBe('export const value = 0;\n');
  });

  it('admits a valid existing replacement without override and preserves its original', async () => {
    writeFileSync(join(dir, 'main.js'), 'export const version = 1;\n');
    record([writeIntent(1, 'main.js', 'export const version = 2;\n')]);
    await run();
    expect(process.exitCode).toBe(0);
    expect(readFileSync(join(dir, 'main.js'), 'utf-8')).toContain('version = 2');
    expect(readPendingIntents(dir)).toHaveLength(0);
    const outcome = readPendingReplayOutcome(dir);
    expect(outcome?.verification?.static.status).toBe('passed');
    const preserved = outcome?.originalsPreserved;
    expect(preserved).toBeDefined();
    if (!preserved) throw new Error('originals directory not recorded');
    expect(readFileSync(join(dir, preserved, 'main.js'), 'utf-8')).toBe('export const version = 1;\n');
  });

  it('rolls back a broken existing replacement admitted by fallback coverage', async () => {
    const original = 'export const stable = true;\n';
    writeFileSync(join(dir, 'main.js'), original);
    record([writeIntent(1, 'main.js', "import { absent } from './nowhere.js';\n")]);
    await run();
    expect(process.exitCode).toBe(2);
    expect(readFileSync(join(dir, 'main.js'), 'utf-8')).toBe(original);
    expect(readPendingIntents(dir)).toHaveLength(1);
  });

  it('runs a declared fast gate after static success but never invokes integration', async () => {
    writeFileSync(join(dir, 'fast-check.cjs'), "require('fs').writeFileSync('fast-ran', 'yes')\n");
    writeFileSync(join(dir, 'integration.cjs'), "require('fs').writeFileSync('integration-ran', 'yes')\n");
    writeFileSync(join(dir, '.uap.json'), JSON.stringify({ delivery: { gates: [
      { id: 'explicit-fast', cmd: 'node fast-check.cjs', tier: 'fast', required: true },
      { id: 'explicit-integration', cmd: 'node integration.cjs', tier: 'integration', required: true },
    ] } }));
    record([writeIntent(1, 'main.js', 'export const valid = true;\n')]);
    await run();
    expect(process.exitCode).toBe(0);
    expect(existsSync(join(dir, 'fast-ran'))).toBe(true);
    expect(existsSync(join(dir, 'integration-ran'))).toBe(false);
    expect(readPendingReplayOutcome(dir)?.verification?.fast.status).toBe('passed');
  });

  it('fails and rolls back when the explicit fast gate fails despite static success', async () => {
    writeFileSync(join(dir, 'fast-check.cjs'), "require('fs').writeFileSync('fast-ran', 'yes'); process.exit(1);\n");
    writeFileSync(join(dir, 'integration.cjs'), "require('fs').writeFileSync('integration-ran', 'yes')\n");
    writeFileSync(join(dir, '.uap.json'), JSON.stringify({ delivery: { gates: [
      { id: 'explicit-fast', cmd: 'node fast-check.cjs', tier: 'fast', required: true },
      { id: 'explicit-integration', cmd: 'node integration.cjs', tier: 'integration', required: true },
    ] } }));
    record([writeIntent(1, 'main.js', 'export const valid = true;\n')]);
    await run();
    expect(process.exitCode).toBe(2);
    expect(existsSync(join(dir, 'fast-ran'))).toBe(true);
    expect(existsSync(join(dir, 'integration-ran'))).toBe(false);
    expect(existsSync(join(dir, 'main.js'))).toBe(false);
    expect(readPendingIntents(dir)).toHaveLength(1);
  });

  it('commits a no-package greenfield classic HTML app after real VM-DOM execution', async () => {
    record([
      writeIntent(1, 'index.html', '<!doctype html><html><body><script src="./app.js"></script></body></html>\n'),
      writeIntent(2, 'app.js', "document.body.innerHTML = 'ready';\n"),
    ]);
    await run();
    expect(process.exitCode).toBe(0);
    expect(readPendingIntents(dir)).toHaveLength(0);
    const outcome = readPendingReplayOutcome(dir);
    expect(outcome?.verification?.execution).toMatchObject({ status: 'passed', via: 'vm-dom' });
    expect(outcome?.verification?.visual.status).toBe('skipped');
  });

  it('records via:none and visual skipped as unavailable, never browser success', async () => {
    record([
      writeIntent(1, 'index.html', '<script type="module" src="./main.js"></script>\n'),
      writeIntent(2, 'main.js', 'export const valid = true;\n'),
    ]);
    await run({ pendingLadderRunner: passingLadder('none') });
    expect(process.exitCode).toBe(0);
    const outcome = readPendingReplayOutcome(dir);
    expect(outcome?.verification?.execution).toMatchObject({ status: 'unavailable', via: 'none', skipped: true });
    expect(outcome?.verification?.visual).toMatchObject({ status: 'skipped', skipped: true });
    expect(readPendingIntents(dir)).toHaveLength(0);
  });

  it('does not report a vm-dom skip as executed coverage', async () => {
    record([writeIntent(1, 'index.html', '<!doctype html><html><body>remote module</body></html>\n')]);
    await run({ pendingLadderRunner: passingLadder('vm-dom', undefined, true) });
    expect(process.exitCode).toBe(0);
    expect(readPendingReplayOutcome(dir)?.verification?.execution).toMatchObject({
      status: 'unavailable', via: 'vm-dom', skipped: true,
    });
  });

  it('rolls back a real vm-dom runtime failure with structured evidence', async () => {
    const original = '<!doctype html><html><body>original runtime</body></html>\n';
    writeFileSync(join(dir, 'index.html'), original);
    record([writeIntent(1, 'index.html', '<!doctype html><html><body><script>pendingMissingFunction()</script></body></html>\n')]);
    await run();
    expect(process.exitCode).toBe(2);
    expect(readFileSync(join(dir, 'index.html'), 'utf-8')).toBe(original);
    expect(readPendingIntents(dir)).toHaveLength(1);
    expect(readPendingReplayOutcome(dir)?.verification?.execution).toMatchObject({ status: 'failed', via: 'vm-dom' });
    expect(readPendingReplayOutcome(dir)?.verification?.execution.feedback).toContain('runtime error');
  });

  it('rolls back an observed scene-contract failure after execution passes', async () => {
    mkdirSync(join(dir, '.uap'), { recursive: true });
    writeFileSync(join(dir, '.uap', 'blueprint.json'), JSON.stringify({
      subsystems: [],
      sceneContract: {
        reportGlobal: '__scene',
        views: [],
        assertions: [{ id: 'scene-count', path: 'scene.count', operator: 'eq', expected: 2 }],
      },
    }));
    record([writeIntent(1, 'index.html', '<!doctype html><html><body>scene</body></html>\n')]);
    await run({
      pendingLadderRunner: passingLadder('vm-dom'),
      pendingVisualBrowserFactory: () => sceneBrowser(),
    });
    expect(process.exitCode).toBe(2);
    expect(existsSync(join(dir, 'index.html'))).toBe(false);
    expect(readPendingIntents(dir)).toHaveLength(1);
    expect(readPendingReplayOutcome(dir)?.verification?.visual.status).toBe('failed');
  });

  it('replays and consumes a scene whose required capture is later than five seconds', async () => {
    mkdirSync(join(dir, '.uap'), { recursive: true });
    writeFileSync(join(dir, '.uap', 'blueprint.json'), JSON.stringify({
      subsystems: [],
      sceneContract: {
        reportGlobal: '__scene',
        viewGlobal: '__view',
        views: [{ id: 'overview', description: 'Whole scene' }],
        assertions: [{ id: 'scene-count', path: 'scene.count', operator: 'eq', expected: 1 }],
        captures: [
          { id: 'initial', view: 'overview', atMs: 0 },
          { id: 'late', view: 'overview', atMs: 5_100 },
        ],
      },
    }));
    const screenshots: string[] = [];
    const browser = sceneBrowser();
    const screenshot = browser.screenshot;
    browser.screenshot = async (path: string) => {
      screenshots.push(path);
      await screenshot(path);
    };
    record([writeIntent(1, 'index.html', '<!doctype html><html><body>late capture</body></html>\n')]);

    await run({
      pendingLadderRunner: passingLadder('vm-dom'),
      pendingVisualBrowserFactory: () => browser,
    });

    const outcome = readPendingReplayOutcome(dir);
    expect(outcome?.verification?.visual).toMatchObject({ status: 'passed' });
    expect(process.exitCode).toBe(0);
    expect(readPendingIntents(dir)).toHaveLength(0);
    expect(screenshots.filter((path) => path.includes('-capture-'))).toHaveLength(2);
    expect(readFileSync(join(dir, 'index.html'), 'utf-8')).toContain('late capture');
  }, 20_000);

  it('consumes only the applied snapshot and leaves intents appended during verification queued', async () => {
    const snapshot = writeIntent(1, 'index.html', '<!doctype html><html><body>snapshot</body></html>\n');
    record([snapshot]);
    await run({
      pendingLadderRunner: passingLadder('vm-dom', () => {
        const log = join(dir, '.uap', 'pending-deliver.jsonl');
        writeFileSync(
          log,
          readFileSync(log, 'utf-8') + JSON.stringify(snapshot) + '\n' +
            JSON.stringify(writeIntent(2, 'later.js', 'this is deliberately not replayed\n')) + '\n'
        );
      }),
    });
    expect(process.exitCode).toBe(0);
    const queued = readPendingIntents(dir);
    expect(queued.map((item) => item.file_path)).toEqual(['index.html', 'later.js']);
    expect(existsSync(join(dir, 'later.js'))).toBe(false);
  });
});
