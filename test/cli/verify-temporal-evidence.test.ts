import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import type { ReferenceVisionPair } from '../../src/delivery/reference-evidence.js';
import type { TierGateResult } from '../../src/quality/tier-gate.js';
import type { SceneCaptureEvidence, VisualGateOptions } from '../../src/delivery/visual-gate.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const state = vi.hoisted(() => ({
  judged: [] as string[][],
  score: 10,
  findings: [] as string[],
  kept: [] as string[],
  captureEvidence: [] as SceneCaptureEvidence[],
  judgedPairs: [] as ReferenceVisionPair[][],
  corroborationPairs: [] as ReferenceVisionPair[][],
  judgedReferences: [] as Array<string[] | undefined>,
  visualOptions: [] as VisualGateOptions[],
  tier: { mode: 'shadow', skipped: 'no derived tiers', reports: [], pass: true } as TierGateResult,
}));
vi.mock('../../src/delivery/verifier-ladder.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/delivery/verifier-ladder.js')>();
  return {
    ...actual,
    detectRungs: () => [],
    runTieredLadder: async () => ({ passed: true, score: 1, results: [], feedback: '' }),
  };
});
vi.mock('../../src/quality/tier-gate.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/quality/tier-gate.js')>();
  return { ...actual, runTierGate: () => state.tier };
});
vi.mock('../../src/delivery/visual-gate.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/delivery/visual-gate.js')>();
  return {
    ...actual,
    discoverEntryPages: () => ['index.html'],
    runVisualGate: async (_dir: string, options: VisualGateOptions) => {
      state.visualOptions.push(options);
      return {
        passed: true, skipped: false, structural: false, feedback: '', screenshotDir: '/tmp',
        pages: [{
          file: 'index.html', loaded: true, hasCanvas: true, distinctColors: 8, dominantRatio: 0.4,
          motionRatio: 0.2, expectsAnimation: true, runtimeErrors: [], failedRequests: [], problems: [],
          screenshots: ['/tmp/scene-menu.png', ...Array.from({ length: 5 }, (_, i) => `/tmp/scene-t${i}.png`)],
          captureEvidence: state.captureEvidence,
        }],
      };
    },
  };
});
vi.mock('../../src/delivery/vision-judge.js', () => ({
  visionJudgeConfigured: () => true,
  autodetectLocalVision: async () => undefined,
  readDesignContext: () => '',
  judgeScreenshots: async (
    shots: string[], _spec: string, _design: string, _fetchImpl: undefined,
    refs: string[] | undefined, pairs: ReferenceVisionPair[] = [],
  ) => {
    state.judged.push(shots);
    state.judgedReferences.push(refs);
    state.judgedPairs.push(pairs);
    return { score: state.score, findings: state.findings };
  },
  corroborateFindings: async (
    findings: string[], _shots: string[], _fetchImpl: undefined,
    pairs: ReferenceVisionPair[] = [],
  ) => {
    state.corroborationPairs.push(pairs);
    return {
      kept: state.kept,
      dropped: findings.filter((finding) => !state.kept.includes(finding)),
    };
  },
  visionSummary: () => '',
}));

import { runVerify, verifyCommand } from '../../src/cli/verify.js';

describe('verify temporal visual evidence', () => {
  beforeEach(() => {
    state.judged = [];
    state.score = 10;
    state.findings = [];
    state.kept = [];
    state.captureEvidence = [];
    state.judgedPairs = [];
    state.corroborationPairs = [];
    state.judgedReferences = [];
    state.visualOptions = [];
    state.tier = { mode: 'shadow', skipped: 'no derived tiers', reports: [], pass: true };
  });

  function blockingProject(): string {
    const dir = mkdtempSync(join(tmpdir(), 'uap-verify-corroboration-'));
    writeFileSync(join(dir, 'index.html'), '<canvas></canvas>');
    writeFileSync(join(dir, '.uap.json'), JSON.stringify({
      version: '1.0.0', project: { name: 'fixture' },
      fidelity: { mode: 'max', visionBlocking: 'block', visionMinScore: 8 },
    }));
    return dir;
  }

  it('passes menu, intermediate, and final frames to the vision judge', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'uap-verify-temporal-'));
    writeFileSync(join(dir, 'index.html'), '<canvas></canvas>');
    await runVerify({ dir, visual: true, interaction: false });
    expect(state.judged).toEqual([[
      '/tmp/scene-menu.png', '/tmp/scene-t0.png', '/tmp/scene-t2.png', '/tmp/scene-t4.png',
    ]]);
  });

  it('forwards the operator timeout to scheduled visual captures', async () => {
    const dir = blockingProject();
    await runVerify({ dir, visual: true, interaction: false, timeoutMs: 90_000 });
    expect(state.visualOptions).toHaveLength(1);
    expect(state.visualOptions[0]).toMatchObject({ timeoutMs: 90_000 });
  });

  it('does not block a low score when every finding is discarded', async () => {
    state.score = 2;
    state.findings = ['unsupported still-frame defect'];
    state.kept = [];
    const result = await runVerify({ dir: blockingProject(), visual: true, interaction: false });
    expect(result.passed).toBe(true);
    expect(result.report).toContain('no corroborated finding');
  });

  it('fails closed when the quality tier blocks despite otherwise green gates', async () => {
    state.tier = { mode: 'block', reports: [], pass: false, feedback: 'below pinned tier' };
    const result = await runVerify({ dir: blockingProject(), visual: true, interaction: false });
    expect(result.passed).toBe(false);
    expect(result.exitCode).toBe(1);
    expect(result.blockedBy).toEqual(['below quality tier']);
  });

  it('passes ID-paired captures to judging and corroboration without positional references', async () => {
    const dir = blockingProject();
    const reference = join(dir, 'reference.png');
    writeFileSync(reference, 'reference');
    writeFileSync(join(dir, '.uap.json'), JSON.stringify({
      version: '1.0.0', project: { name: 'paired-fixture' },
      fidelity: { mode: 'max', visionBlocking: 'block', visionMinScore: 8, reference },
    }));
    mkdirSync(join(dir, '.uap'), { recursive: true });
    writeFileSync(join(dir, '.uap', 'blueprint.json'), JSON.stringify({
      subsystems: [{ name: 'Renderer', purpose: 'Render the pagoda', keyArtifacts: ['index.html'] }],
      fidelityTargets: [], runtimeInvariants: [], verificationPerspectives: [], antiPatterns: [],
      sceneContract: {
        reportGlobal: '__scene',
        views: [{ id: 'overview', description: 'Whole pagoda safely framed' }],
        assertions: [{ id: 'roof-safe', path: 'scene.safe', operator: 'eq', expected: true }],
        captures: [{ id: 'hero', view: 'overview', atMs: 0, reference: 'ref-1' }],
      },
    }));
    state.captureEvidence = [{
      id: 'hero', view: 'overview', reference: 'ref-1', requestedAtMs: 0, actualAtMs: 12,
      screenshot: '/tmp/scene-t0.png', score: 1, failedIds: [],
    }];
    state.findings = ['paired difference'];
    state.kept = ['paired difference'];
    const result = await runVerify({ dir, visual: true, interaction: false });
    expect(result.passed).toBe(true);
    expect(state.judgedReferences).toEqual([undefined]);
    expect(state.judgedPairs[0]?.[0]).toMatchObject({
      captureId: 'hero', view: 'overview', outputPath: '/tmp/scene-t0.png', outputAtMs: 12,
      referenceId: 'ref-1', referencePath: reference,
    });
    expect(state.corroborationPairs[0]?.[0]).toEqual(state.judgedPairs[0]?.[0]);
    expect(result.vision).toMatchObject({
      available: true, score: 10, findings: ['paired difference'], corroborated: true, blocked: false,
    });
    expect(result.vision?.referencePairs[0]).toMatchObject({ captureId: 'hero', referenceId: 'ref-1' });

    vi.stubEnv('UAP_VERIFY_CRITIC', '0');
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    try {
      await verifyCommand({ dir, visual: true, interaction: false, json: true });
      const payload = JSON.parse(String(stdout.mock.calls[0]?.[0])) as {
        passed: boolean; report: string; vision: { available: boolean; score: number; findings: string[];
          corroborated: boolean; blocked: boolean; referencePairs: Array<{ captureId: string; referenceId: string }> };
      };
      expect(payload.passed).toBe(true);
      expect(payload.report).toContain('VERIFIED');
      expect(payload.vision).toMatchObject({
        available: true, score: 10, findings: ['paired difference'], corroborated: true, blocked: false,
      });
      expect(payload.vision.referencePairs[0]).toMatchObject({ captureId: 'hero', referenceId: 'ref-1' });
      expect(exit).toHaveBeenCalledWith(0);
    } finally {
      stdout.mockRestore();
      exit.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it('blocks a low score only when a finding survives corroboration', async () => {
    state.score = 2;
    state.findings = ['confirmed clipped dome'];
    state.kept = ['confirmed clipped dome'];
    const result = await runVerify({ dir: blockingProject(), visual: true, interaction: false });
    expect(result.passed).toBe(false);
    expect(result.report).toContain('aesthetic score 2/10');
  });
});
