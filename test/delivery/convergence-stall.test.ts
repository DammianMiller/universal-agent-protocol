import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { ConvergenceLoop } from '../../src/delivery/convergence-loop.js';
import type { GateRung, LadderResult } from '../../src/delivery/verifier-ladder.js';

/**
 * Convergence-stall breaker (sevo-bench 2026-12-15): r1 burned 15 turns and
 * r2 burned 22 re-deriving the same dead end (~2h each at 20 min/turn) with
 * the failure feedback never changing. Three identical failing turns must
 * stop the loop; changing feedback must never be cut.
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

describe('convergence-stall breaker', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'uap-stall-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('stops after 3 consecutive turns with IDENTICAL failing feedback, not at maxTurns', async () => {
    let executorCalls = 0;
    const loop = new ConvergenceLoop(
      { projectRoot: dir, maxTurns: 10, rungs: stubRungs(), baselineCheck: false },
      async () => {
        executorCalls++;
        return FILE_BLOCK_OUTPUT;
      },
      {
        ladderRunner: () => failingLadder('score never increments: 0 -> 0'),
      }
    );
    const result = await loop.deliver('flappy game');
    expect(executorCalls).toBe(3);
    expect(result.success).toBe(false);
    expect(result.finalFeedback).toContain('Convergence stall');
  });

  it('never cuts a run whose failure is CHANGING (slow-but-real convergence)', async () => {
    let executorCalls = 0;
    let turn = 0;
    const loop = new ConvergenceLoop(
      { projectRoot: dir, maxTurns: 6, rungs: stubRungs(), baselineCheck: false },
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
    const loop = new ConvergenceLoop(
      { projectRoot: dir, maxTurns: 4, rungs: stubRungs(), baselineCheck: false },
      async () => {
        executorCalls++;
        // Distinct file each turn: the touched region moves even though the
        // failure text never does — that is exploration, not a stall (the
        // no-progress breaker's own test pins this stance).
        return `\`\`\`file:src/fix${executorCalls}.ts\nexport const n = ${executorCalls};\n\`\`\``;
      },
      { ladderRunner: () => failingLadder('score never increments: 0 -> 0') }
    );
    const result = await loop.deliver('flappy game');
    expect(executorCalls).toBe(4);
    expect(result.finalFeedback).not.toContain('Convergence stall');
  });

  it('recovers the stall counter after a failure signature CHANGES', async () => {
    let executorCalls = 0;
    let turn = 0;
    const loop = new ConvergenceLoop(
      { projectRoot: dir, maxTurns: 5, rungs: stubRungs(), baselineCheck: false },
      async () => {
        executorCalls++;
        return FILE_BLOCK_OUTPUT;
      },
      {
        ladderRunner: () => {
          turn++;
          // same failure turns 1-2, a DIFFERENT failure on turn 3 (counter resets),
          // then the original failure again for turns 4-5 → only 2 consecutive at maxTurns
          return failingLadder(turn === 3 ? 'a different failure entirely' : 'score never increments: 0 -> 0');
        },
      }
    );
    const result = await loop.deliver('flappy game');
    expect(executorCalls).toBe(5);
    expect(result.success).toBe(false);
    expect(result.finalFeedback).not.toContain('Convergence stall');
  });
});
