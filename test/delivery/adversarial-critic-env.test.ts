import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  REVIEW_ENVIRONMENT_CLAUSE,
  buildAdversarialCriticPrompt,
  buildPriorPrescriptionsBlock,
  createBoundedCriticController,
  maybeRunAdversarialUpgrade,
  parseAdversarialCritique,
  runAdversarialCritic,
  type AdversarialCritiqueVerdict,
  type PriorCriticPrescription,
  type RoleExecutor,
} from '../../src/delivery/adversarial-critic.js';

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);

const FAILING_VERDICT_RAW = JSON.stringify({
  axes: {
    completeness: 5,
    craftDensity: 5,
    cohesionPolish: 5,
    framingErgonomics: 5,
    runtimeIntegrity: 5,
  },
  tickets: [
    {
      severity: 'major',
      axis: 'craftDensity',
      target: 'scene',
      defect: 'sparse props',
      fix: 'add detail pass',
    },
  ],
  nextFocus: 'Add structural richness pass',
});

describe('adversarial-critic environment realism + anti-reversal ledger', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'uap-adv-critic-env-'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('injects the review-environment realism clause only when rendered evidence is attached', () => {
    const base = {
      spec: 'Build a diorama.',
      hollownessNote: 'hollow scan clean',
      evidence: 'const scene = new THREE.Scene();',
      minScore: 8,
    };
    const withShots = buildAdversarialCriticPrompt({ ...base, hasScreenshots: true });
    const withoutShots = buildAdversarialCriticPrompt({ ...base, hasScreenshots: false });

    expect(withShots).toContain('REVIEW ENVIRONMENT REALISM');
    expect(withShots).toContain('SwiftShader-class CPU WebGL');
    expect(withShots).toContain('counts as a critic defect');
    expect(withoutShots).not.toContain('REVIEW ENVIRONMENT REALISM');
    expect(withoutShots).not.toContain(REVIEW_ENVIRONMENT_CLAUSE);
  });

  it('injects prior prescriptions with the explicit-supersede rule only when priors exist', () => {
    const priors: PriorCriticPrescription[] = [
      {
        tickets: [
          {
            severity: 'major',
            axis: 'framingErgonomics',
            target: 'creatures/dragon',
            defect: 'orbit clips frustum top',
            fix: 'raise orbit into the roof-clear band',
          },
        ],
        nextFocus: 'Restore dragon visibility',
      },
    ];
    const base = {
      spec: 'Build a diorama.',
      hollownessNote: '',
      evidence: 'const scene = new THREE.Scene();',
      hasScreenshots: false,
      minScore: 8,
    };
    const withPriors = buildAdversarialCriticPrompt({ ...base, priorVerdicts: priors });
    const withoutPriors = buildAdversarialCriticPrompt({ ...base });

    expect(withPriors).toContain('PRIOR REVIEW PRESCRIPTIONS (ANTI-REVERSAL LEDGER)');
    expect(withPriors).toContain('raise orbit into the roof-clear band');
    expect(withPriors).toContain('prior nextFocus: Restore dragon visibility');
    expect(withPriors).toContain('EXPLICITLY supersede');
    expect(withPriors).toContain('Silently reversing a prior');
    expect(withoutPriors).not.toContain('ANTI-REVERSAL LEDGER');
  });

  it('runAdversarialCritic threads the environment clause and prior ledger into the executor prompt', async () => {
    const shotPath = join(root, 'shot.png');
    writeFileSync(shotPath, PNG_1X1);
    let capturedPrompt = '';
    const executor: RoleExecutor = async (prompt) => {
      capturedPrompt = prompt;
      return FAILING_VERDICT_RAW;
    };

    const verdict: AdversarialCritiqueVerdict | null = await runAdversarialCritic({
      spec: 'Build a diorama.',
      projectRoot: root,
      executor,
      evidence: 'const scene = new THREE.Scene();',
      screenshotPaths: [shotPath],
      priorVerdicts: [
        {
          tickets: [
            {
              severity: 'major',
              axis: 'craftDensity',
              target: 'scene',
              defect: 'sparse props',
              fix: 'add detail pass',
            },
          ],
          nextFocus: 'Add structural richness pass',
        },
      ],
      minScore: 8,
    });

    expect(verdict).not.toBeNull();
    expect(verdict!.pass).toBe(false);
    expect(capturedPrompt).toContain('REVIEW ENVIRONMENT REALISM');
    expect(capturedPrompt).toContain('PRIOR REVIEW PRESCRIPTIONS (ANTI-REVERSAL LEDGER)');
    expect(capturedPrompt).toContain('add detail pass');
  });

  it('bounded upgrade loop feeds the first pass prescriptions into the second pass (live ledger)', async () => {
    const capturedPriorVerdicts: Array<PriorCriticPrescription[] | undefined> = [];
    const runner = async (opts: {
      priorVerdicts?: PriorCriticPrescription[];
      [k: string]: unknown;
    }) => {
      capturedPriorVerdicts.push(opts.priorVerdicts);
      return parseAdversarialCritique(FAILING_VERDICT_RAW, 8) as AdversarialCritiqueVerdict;
    };
    const executor: RoleExecutor = async () => 'unused';
    const controllers = new Map<string, ReturnType<typeof createBoundedCriticController>>();
    const note = (_line: string) => {};
    const mkInput = () => ({
      verdict: { passed: true, feedback: 'objective gates green', score: 0.95 },
      ladderRed: false,
      root,
      spec: 'Build a diorama.',
      runtimeNote: '',
      visualNote: 'renders captured',
      screenshotPaths: [] as string[],
      executor,
      runner: runner as unknown as typeof runAdversarialCritic,
      maxPasses: 2,
      minScore: 8,
      note,
      controllers,
    });

    const first = await maybeRunAdversarialUpgrade(mkInput());
    expect(first.passed).toBe(false);
    expect(first.feedback).toContain('ADVERSARIAL CRITIC');
    expect(capturedPriorVerdicts[0]).toBeUndefined();

    const second = await maybeRunAdversarialUpgrade(mkInput());
    expect(second.passed).toBe(false);
    expect(capturedPriorVerdicts[1]).toBeDefined();
    expect(capturedPriorVerdicts[1]![0].tickets[0].fix).toBe('add detail pass');
    expect(capturedPriorVerdicts[1]![0].nextFocus).toBe('Add structural richness pass');
  });

  it('buildPriorPrescriptionsBlock renders severity, target, defect, fix, and nextFocus lines', () => {
    const block = buildPriorPrescriptionsBlock([
      {
        tickets: [
          {
            severity: 'blocker',
            axis: 'runtimeIntegrity',
            target: 'src/scene.js',
            defect: 'PAL.water undefined',
            fix: 'define PAL.water',
          },
        ],
        nextFocus: 'Fix the broken lookup',
      },
    ]);
    expect(block).toContain('[BLOCKER/runtimeIntegrity]');
    expect(block).toContain('src/scene.js');
    expect(block).toContain('define PAL.water');
    expect(block).toContain('prior nextFocus: Fix the broken lookup');
  });
});
