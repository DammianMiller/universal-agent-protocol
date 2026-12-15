import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { sceneContractFailure } from '../../src/delivery/execution-gate.js';

/**
 * Per-turn scene-contract probes (sevo-bench 2026-12-15): the execution rung
 * must carry the blueprint's behavioral contract into EVERY turn, not only at
 * DONE time — 11 straight "100% of gates" turns shipped a game whose score
 * never incremented because the per-turn rungs were structure-only.
 */

function writeBlueprint(dir: string, contract: unknown): void {
  mkdirSync(join(dir, '.uap'), { recursive: true });
  // loadOutcomeBlueprint only accepts a blueprint carrying a subsystems array.
  writeFileSync(
    join(dir, '.uap', 'blueprint.json'),
    JSON.stringify({ subsystems: [], sceneContract: contract })
  );
}

/** Fake browser whose evaluate() replays a canned scene report envelope. */
function fakeBrowser(report: unknown, opts?: { throwOnEvaluate?: boolean }) {
  return {
    evaluate: async <T>(script: string): Promise<T> => {
      if (opts?.throwOnEvaluate) throw new Error('driver exploded');
      if (script.includes('window["__sceneReport"]') || script.includes("window['__sceneReport']")) {
        return JSON.stringify({ report }) as unknown as T;
      }
      return 1 as unknown as T; // driver pre-flight and other probes get an answer
    },
  };
}

const CONTRACT = {
  reportGlobal: '__sceneReport',
  views: [],
  assertions: [
    { id: 'a1', path: 'score', operator: 'eq', expected: 0, description: 'score starts at zero' },
    { id: 'a2', path: 'alive', operator: 'eq', expected: true, description: 'game is alive' },
  ],
};

describe('sceneContractFailure (per-turn scene probes in the execution rung)', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'uap-scene-rung-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('fails the rung with the failing assertion paths when the live report violates the contract', async () => {
    writeBlueprint(dir, CONTRACT);
    // score 5 violates a1 (eq 0); alive stays true so exactly ONE assertion fails.
    const result = await sceneContractFailure(fakeBrowser({ score: 5, alive: true }) as never, dir, Date.now());
    expect(result).not.toBeNull();
    expect(result?.passed).toBe(false);
    expect(result?.via).toBe('browser');
    expect(result?.failureReason).toContain('scene contract violated (1 assertion(s))');
    expect(result?.outputTail).toContain('score');
  });

  it('returns null (no opinion) when the live report satisfies the contract', async () => {
    writeBlueprint(dir, CONTRACT);
    const result = await sceneContractFailure(fakeBrowser({ score: 0, alive: true }) as never, dir, Date.now());
    expect(result).toBeNull();
  });

  it('returns null when the project declared no scene contract (fail-open)', async () => {
    mkdirSync(join(dir, '.uap'), { recursive: true });
    writeFileSync(join(dir, '.uap', 'blueprint.json'), JSON.stringify({ subsystems: [] }));
    const result = await sceneContractFailure(fakeBrowser({}) as never, dir, Date.now());
    expect(result).toBeNull();
  });

  it('returns null when there is no blueprint at all (greenfield turn 0)', async () => {
    const result = await sceneContractFailure(fakeBrowser({}) as never, dir, Date.now());
    expect(result).toBeNull();
  });

  it('returns null when the browser cannot evaluate (driver pre-flight keeps the fail-open promise)', async () => {
    writeBlueprint(dir, CONTRACT);
    const result = await sceneContractFailure(
      fakeBrowser(null, { throwOnEvaluate: true }) as never,
      dir,
      Date.now()
    );
    expect(result).toBeNull();
  });

  it('fails the rung when the artifact never exposes the report global (a real contract violation)', async () => {
    writeBlueprint(dir, CONTRACT);
    // Evaluate works (driver healthy) but the report probe comes back with an error.
    const browser = {
      evaluate: async <T,>(script: string): Promise<T> => {
        if (script.includes('window["__sceneReport"]')) {
          return JSON.stringify({ error: 'window.__sceneReport is missing' }) as unknown as T;
        }
        return 1 as unknown as T;
      },
    };
    const result = await sceneContractFailure(browser as never, dir, Date.now());
    expect(result).not.toBeNull();
    expect(result?.passed).toBe(false);
    expect(result?.failureReason).toContain('scene contract violated');
    expect(result?.outputTail).toContain('__sceneReport is missing');
  });
});
