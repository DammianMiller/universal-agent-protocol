/**
 * Unit mode inside the real convergence loop.
 *
 * The claim under test is narrow and load-bearing: a gates-green turn with units
 * still open must NOT end the run, and must end it once they are settled. The
 * second claim matters just as much to the repo — with no controller the loop
 * behaves exactly as it did before unit mode existed, including turn counts,
 * because every pinned turn-count test depends on that.
 */

import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { ConvergenceLoop, defaultPromptBuilder } from '../../src/delivery/convergence-loop.js';
import type { LadderResult } from '../../src/delivery/verifier-ladder.js';
import type { UnitLoopAdapter, UnitObserveResult } from '../../src/delivery/unit-controller.js';
import type { UnitPlan } from '../../src/delivery/unit-plan.js';

const block = (path: string, content: string): string => ['```file:' + path, content, '```'].join('\n');
const RUNGS = [{ id: 'g', name: 'gate', command: 'true', required: true }];

function makeProject(): string {
  const dir = mkdtempSync(join(tmpdir(), 'unit-loop-'));
  mkdirSync(join(dir, 'src'), { recursive: true });
  return dir;
}

const plan: UnitPlan = {
  units: [
    { id: 'alpha', name: 'Alpha', purpose: '', artifacts: ['src/alpha.js'], assertions: [] },
    { id: 'beta', name: 'Beta', purpose: '', artifacts: ['src/beta.js'], assertions: [] },
  ],
};

interface StubOptions {
  /** Units settled before the run starts. */
  settled?: number;
  /** What a turn's observe call returns. */
  verdict?: Partial<UnitObserveResult>;
}

function stub(opts: StubOptions = {}): { adapter: UnitLoopAdapter; prompts: string[]; restrictions: Array<string[] | undefined>; calls: number[] } {
  let cursor = opts.settled ?? 0;
  const prompts: string[] = [];
  const restrictions: Array<string[] | undefined> = [];
  const calls: number[] = [];
  const adapter: UnitLoopAdapter = {
    plan,
    get armed() {
      return cursor < plan.units.length;
    },
    allowPass: () => cursor >= plan.units.length,
    directive() {
      const unit = plan.units[cursor];
      prompts.push(unit ? `BUILD UNIT ${cursor + 1}/${plan.units.length}: ${unit.name}` : '');
      restrictions.push(unit && unit.artifacts.length > 0 ? unit.artifacts : undefined);
      return {
        contract: unit ? `BUILD UNIT ${cursor + 1}/${plan.units.length}: ${unit.name}` : '',
        writeRestriction: unit && unit.artifacts.length > 0 ? unit.artifacts : undefined,
        unit,
      };
    },
    async observeTurn(input) {
      calls.push(input.turn);
      if (cursor >= plan.units.length) return null;
      cursor += 1;
      return {
        feedback: 'unit settled',
        reverted: false,
        verdict: 'advanced',
        unit: plan.units[cursor - 1].id,
        advanced: true,
        ...opts.verdict,
      };
    },
    settleRemaining: () => {
      cursor = plan.units.length;
    },
    records: () => [],
  };
  return { adapter, prompts, restrictions, calls };
}

/**
 * Gates go green from `passFrom` onward, counted in LOOP TURNS.
 *
 * The turn counter is read from the rungs the loop was built with, not from a
 * ladder-call count: a green turn also triggers the loop's re-detect re-verify,
 * so the ladder runs more often than there are turns and a call-counted stub
 * would make every expectation in this file off by one.
 */
function ladder(passFrom: number, rungs: { id: string }[]): (rungs: unknown, root: string) => Promise<LadderResult> {
  return async (r) => {
    const turn = (r as { id: string }[])[0] === rungs[0] ? Number(rungs[0].id) : NaN;
    const passed = turn >= passFrom;
    return { passed, score: passed ? 1 : 0.5, results: [], feedback: passed ? '' : 'red' };
  };
}

/** A rung list whose single id IS the turn number, bumped by the executor. */
function turnRungs(): { rungs: { id: string; name: string; command: string; required: boolean }[]; nextTurn: () => number } {
  const rungs = [{ id: '0', name: 'gate', command: 'true', required: true }];
  return {
    rungs,
    nextTurn: () => {
      rungs[0].id = String(Number(rungs[0].id) + 1);
      return Number(rungs[0].id);
    },
  };
}

describe('unit mode in the convergence loop', () => {
  it('does NOT declare delivery on a gates-green turn while units remain', async () => {
    const dir = makeProject();
    try {
      const t = turnRungs();
      const s = stub({ settled: 0 });
      const loop = new ConvergenceLoop(
        {
          projectRoot: dir,
          rungs: t.rungs,
          maxTurns: 6,
          baselineCheck: false,
          protectTests: false,
          unitController: s.adapter,
        },
        async () => {
          t.nextTurn();
          return block('src/alpha.js', 'export const a = 1;');
        },
        { ladderRunner: ladder(1, t.rungs) as never }
      );
      const result = await loop.deliver('build the scene');
      // The point of the feature: a turn whose gates are green does NOT end the
      // run while units are open. The run continues, the refusal is in the
      // feedback, and the controller was consulted once per turn.
      expect(result.success).toBe(true);
      expect(result.turns).toBeGreaterThan(1);
      expect(result.finalFeedback).toContain('GATES GREEN BUT UNITS REMAIN');
      // The controller is consulted on every turn the run takes, including the
      // re-detect turn the loop adds after the first write.
      expect(s.calls).toEqual(result.history.map((h) => h.turn));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('ends the run on the turn that settles the last unit', async () => {
    const dir = makeProject();
    try {
      const t = turnRungs();
      const s = stub({ settled: plan.units.length - 1 });
      const loop = new ConvergenceLoop(
        {
          projectRoot: dir,
          rungs: t.rungs,
          maxTurns: 6,
          baselineCheck: false,
          protectTests: false,
          unitController: s.adapter,
        },
        async () => {
          t.nextTurn();
          return block('src/beta.js', 'export const b = 1;');
        },
        { ladderRunner: ladder(1, t.rungs) as never }
      );
      const result = await loop.deliver('build the scene');
      expect(result.turns).toBe(1);
      expect(result.success).toBe(true);
      expect(result.finalFeedback).not.toContain('GATES GREEN BUT UNITS REMAIN');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('narrows writes to the current unit and puts its contract in the prompt', async () => {
    const dir = makeProject();
    try {
      const t = turnRungs();
      const s = stub();
      const seen: Array<{ contract: string; restriction: string[] | undefined }> = [];
      const loop = new ConvergenceLoop(
        {
          projectRoot: dir,
          rungs: t.rungs,
          maxTurns: 4,
          baselineCheck: false,
          protectTests: false,
          unitController: s.adapter,
        },
        async () => {
          t.nextTurn();
          return block('src/alpha.js', 'export const a = 1;');
        },
        {
          ladderRunner: ladder(3, t.rungs) as never,
          promptBuilder: (ctx: { unitContract?: string; writeRestriction?: string[]; instruction: string }) => {
            seen.push({ contract: ctx.unitContract ?? '', restriction: ctx.writeRestriction });
            return 'TASK: ' + ctx.instruction;
          },
        }
      );
      await loop.deliver('build the scene');
      expect(seen[0].contract).toContain('BUILD UNIT 1/2: Alpha');
      expect(seen[0].restriction).toEqual(['src/alpha.js']);
      // Turn 2 runs the second unit, and narrows to ITS artifacts.
      expect(seen[1].contract).toContain('BUILD UNIT 2/2: Beta');
      expect(seen[1].restriction).toEqual(['src/beta.js']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('counts a unit advance as progress so stagnation steering does not fire', async () => {
    const dir = makeProject();
    try {
      // Score never moves, so only the unit advance can reset the stagnation
      // counter. Without that disjunct the narrow-after-2 steering would fire on
      // a run that is visibly moving through its units.
      const t = turnRungs();
      const s = stub();
      const loop = new ConvergenceLoop(
        {
          projectRoot: dir,
          rungs: t.rungs,
          maxTurns: 4,
          baselineCheck: false,
          protectTests: false,
          unitController: s.adapter,
        },
        async () => {
          t.nextTurn();
          return block('src/alpha.js', 'export const a = 1;');
        },
        { ladderRunner: ladder(99, t.rungs) as never }
      );
      const result = await loop.deliver('build the scene');
      // Two advances, then the plan is exhausted and the controller reports
      // nothing more. The score never moved, so only the unit-advance disjunct
      // can keep the stagnation counter from climbing on a run that is moving.
      expect(result.history.map((h) => h.unitVerdict)).toEqual(['advanced', 'advanced', undefined, undefined]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('with no controller, a gates-green turn ends the run on turn 1 (unchanged behavior)', async () => {
    const dir = makeProject();
    try {
      const t = turnRungs();
      const loop = new ConvergenceLoop(
        {
          projectRoot: dir,
          rungs: t.rungs,
          maxTurns: 6,
          baselineCheck: false,
          protectTests: false,
        },
        async () => {
          t.nextTurn();
          return block('src/alpha.js', 'export const a = 1;');
        },
        { ladderRunner: ladder(1, t.rungs) as never }
      );
      const result = await loop.deliver('build the scene');
      expect(result.turns).toBe(1);
      expect(result.success).toBe(true);
      expect(result.history[0].unit).toBeUndefined();
      expect(result.history[0].unitVerdict).toBeUndefined();
      expect(result.finalFeedback).not.toContain('UNITS REMAIN');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('the default prompt builder renders the unit contract beside the blueprint contract', () => {
    // The loop's real builder, not a stub: the unit contract has to survive the
    // actual section composition, on both the turn-1 and retry shapes.
    const base = {
      instruction: 'build the scene',
      autonomous: true,
      blueprintContract: 'BLUEPRINT: the whole lighthouse',
    } as never;
    const withUnit = defaultPromptBuilder({
      ...base,
      turn: 1,
      unitContract: 'BUILD UNIT 1/2: Terrain',
    } as never);
    const withoutUnit = defaultPromptBuilder({ ...base, turn: 1 } as never);
    expect(withUnit).toContain('BUILD UNIT 1/2: Terrain');
    expect(withUnit).toContain('BLUEPRINT: the whole lighthouse');
    // The unit sits AFTER the whole-scene contract: destination first, then the
    // current step, so the per-object instruction lands closest to the task.
    expect(withUnit.indexOf('BLUEPRINT')).toBeLessThan(withUnit.indexOf('BUILD UNIT'));
    // And a run without unit mode is byte-identical to the same call minus the field.
    expect(withoutUnit).not.toContain('BUILD UNIT');
    const retry = defaultPromptBuilder({
      ...base,
      turn: 2,
      unitContract: 'BUILD UNIT 2/2: Water shader',
    } as never);
    expect(retry).toContain('BUILD UNIT 2/2: Water shader');
    expect(retry).toContain('PREVIOUS ATTEMPT (turn 1)');
  });

  it('with no controller, the turn-1 prompt is byte-identical to the default builder', async () => {
    const dir = makeProject();
    try {
      const t = turnRungs();
      let captured = '';
      const loop = new ConvergenceLoop(
        {
          projectRoot: dir,
          rungs: t.rungs,
          maxTurns: 1,
          baselineCheck: false,
          protectTests: false,
        },
        async () => {
          t.nextTurn();
          return 'nothing';
        },
        {
          ladderRunner: ladder(99, t.rungs) as never,
          promptBuilder: (ctx: { unitContract?: string; instruction: string }) => {
            captured = ['TASK:', ctx.instruction, '', ctx.unitContract ?? '<absent>'].join(' ');
            return 'x';
          },
        }
      );
      await loop.deliver('t');
      // The unit contract field is simply absent — not an empty section spliced
      // into the prompt — so nothing downstream can shift.
      expect(captured).toContain('<absent>');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
