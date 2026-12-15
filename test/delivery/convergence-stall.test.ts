import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { ConvergenceLoop } from '../../src/delivery/convergence-loop.js';
import type { GateRung, LadderResult } from '../../src/delivery/verifier-ladder.js';

/**
 * Convergence-stall breaker (sevo-bench 2026-12-15): r1 burned 15 turns and
 * r2 burned 22 re-deriving the same dead end (~2h each at 20 min/turn) with
 * the failure feedback never changing — even AFTER the model escalation
 * fired. The breaker cuts that specific loop: 3 consecutive identical failing
 * turns once a model switch has already happened. Designed mechanics that
 * act WITHOUT a switch (escalation ladders building stagnation, write
 * narrowing, acceptance progress) keep their full runway.
 */

function stubRungs(): GateRung[] {
  return [{ id: 'test', name: 'test', command: 'node', args: ['-e', ''], required: true, timeoutMs: 1000 }];
}

function failingLadder(feedback: string): LadderResult {
  return {
    passed: false,
    score: 0,
    feedback,
    results: [
      {
        id: 'test',
        name: 'test',
        passed: false,
        skipped: false,
        exitCode: 1,
        durationMs: 1,
        outputTail: 'assertion failed',
      },
    ],
  };
}

const FILE_BLOCK_OUTPUT = '```file:src/fix.ts\nexport const fixed = true;\n```';

/** Alt executor that shares the test's call counter (a switch replaces the executor fn). */
const makeAlt = (counter: { n: number }) => async (): Promise<string> => {
  counter.n++;
  return FILE_BLOCK_OUTPUT;
};

describe('convergence-stall breaker (post-switch territory)', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'uap-stall-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('stops after 3 identical failing turns ONCE the executor was switched', async () => {
    let executorCalls = 0;
    const altExecutor = makeAlt({ get n() { return executorCalls; }, set n(v) { executorCalls = v; } });
    const loop = new ConvergenceLoop(
      {
        projectRoot: dir,
        maxTurns: 10,
        rungs: stubRungs(),
        baselineCheck: false,
        onIteration: (rec) => (rec.turn === 1 ? { switchExecutor: altExecutor } : undefined),
      },
      async () => {
        executorCalls++;
        return FILE_BLOCK_OUTPUT;
      },
      {
        ladderRunner: () => failingLadder('score never increments: 0 -> 0'),
      }
    );
    const result = await loop.deliver('flappy game');
    // turn1 fails (switch requested); turns 2-3 fail identically → breaker
    // fires at turn 3 instead of burning the remaining 7.
    expect(executorCalls).toBe(3);
    expect(result.success).toBe(false);
    expect(result.finalFeedback).toContain('Convergence stall');
  });

  it('never fires without an executor switch, even with identical failures', async () => {
    let executorCalls = 0;
    const loop = new ConvergenceLoop(
      { projectRoot: dir, maxTurns: 5, rungs: stubRungs(), baselineCheck: false },
      async () => {
        executorCalls++;
        return FILE_BLOCK_OUTPUT;
      },
      { ladderRunner: () => failingLadder('score never increments: 0 -> 0') }
    );
    const result = await loop.deliver('flappy game');
    expect(executorCalls).toBe(5); // full budget — designed stagnation machinery owns this case
    expect(result.success).toBe(false);
    expect(result.finalFeedback).not.toContain('Convergence stall');
  });

  it('never cuts a run whose failure is CHANGING (slow-but-real convergence)', async () => {
    let executorCalls = 0;
    const altExecutor = makeAlt({ get n() { return executorCalls; }, set n(v) { executorCalls = v; } });
    let turn = 0;
    const loop = new ConvergenceLoop(
      {
        projectRoot: dir,
        maxTurns: 6,
        rungs: stubRungs(),
        baselineCheck: false,
        onIteration: () => ({ switchExecutor: altExecutor }),
      },
      async () => {
        executorCalls++;
        return FILE_BLOCK_OUTPUT;
      },
      {
        ladderRunner: () => {
          turn++;
          return failingLadder(`failure variant ${turn}: ${['score', 'pipes', 'gravity', 'hud', 'input', 'sfx'][turn - 1]}`);
        },
      }
    );
    const result = await loop.deliver('flappy game');
    expect(executorCalls).toBe(6); // ran the full budget — every turn was a NEW failure
    expect(result.success).toBe(false);
    expect(result.finalFeedback).not.toContain('Convergence stall');
  });

  it('does NOT stall when the model touches DIFFERENT files against the same failure (broad iteration is alive)', async () => {
    let executorCalls = 0;
    // BOTH executors write a DISTINCT file each turn: the touched region
    // moves even though the failure text never does — that is exploration,
    // not a stall (the no-progress breaker's own test pins this stance).
    const altExecutor = async (): Promise<string> => {
      executorCalls++;
      return `\`\`\`file:src/alt${executorCalls}.ts\nexport const n = ${executorCalls};\n\`\`\``;
    };
    const loop = new ConvergenceLoop(
      {
        projectRoot: dir,
        maxTurns: 4,
        rungs: stubRungs(),
        baselineCheck: false,
        onIteration: () => ({ switchExecutor: altExecutor }),
      },
      async () => {
        executorCalls++;
        return `\`\`\`file:src/fix${executorCalls}.ts\nexport const n = ${executorCalls};\n\`\`\``;
      },
      { ladderRunner: () => failingLadder('score never increments: 0 -> 0') }
    );
    const result = await loop.deliver('flappy game');
    expect(executorCalls).toBe(4);
    expect(result.finalFeedback).not.toContain('Convergence stall');
  });

  it('re-arms after an intervening DIFFERENT failure, then fires on 3 fresh identical turns', async () => {
    let executorCalls = 0;
    const altExecutor = makeAlt({ get n() { return executorCalls; }, set n(v) { executorCalls = v; } });
    let turn = 0;
    const loop = new ConvergenceLoop(
      {
        projectRoot: dir,
        maxTurns: 10,
        rungs: stubRungs(),
        baselineCheck: false,
        onIteration: (rec) => (rec.turn === 1 ? { switchExecutor: altExecutor } : undefined),
      },
      async () => {
        executorCalls++;
        return FILE_BLOCK_OUTPUT;
      },
      {
        ladderRunner: () => {
          turn++;
          // turns 1-2: original failure; turn 3: different failure (counter
          // resets); turns 4-6: original again → 3 fresh consecutive → fire.
          return failingLadder(turn === 3 ? 'a different failure entirely' : 'score never increments: 0 -> 0');
        },
      }
    );
    const result = await loop.deliver('flappy game');
    expect(executorCalls).toBe(6);
    expect(result.success).toBe(false);
    expect(result.finalFeedback).toContain('Convergence stall');
  });
});
