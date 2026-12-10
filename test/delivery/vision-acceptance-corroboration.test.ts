import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import type { ReferenceVisionPair } from '../../src/delivery/reference-evidence.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const state = vi.hoisted(() => ({
  kept: [] as string[],
  fail: false,
  corroborationCalls: [] as string[][],
  judgedPairs: [] as ReferenceVisionPair[][],
  corroborationPairs: [] as ReferenceVisionPair[][],
}));
vi.mock('../../src/delivery/vision-judge.js', () => ({
  visionJudgeConfigured: () => true,
  autodetectLocalVision: async () => undefined,
  readDesignContext: () => '',
  judgeScreenshots: async (
    _shots: string[], _spec: string, _design: string, _fetchImpl: undefined,
    _refs: string[] | undefined, pairs: ReferenceVisionPair[] = [],
  ) => {
    state.judgedPairs.push(pairs);
    return { score: 3, findings: ['uncorroborated still-frame claim'] };
  },
  corroborateFindings: async (
    findings: string[], _shots: string[], _fetchImpl: undefined,
    pairs: ReferenceVisionPair[] = [],
  ) => {
    state.corroborationCalls.push(findings);
    state.corroborationPairs.push(pairs);
    if (state.fail) throw new Error('review unavailable');
    return { kept: state.kept, dropped: findings.filter((finding) => !state.kept.includes(finding)) };
  },
}));

import { visionAcceptanceFeedback } from '../../src/delivery/mission-acceptance.js';

function project(): string {
  const root = mkdtempSync(join(tmpdir(), 'uap-deliver-vision-'));
  writeFileSync(join(root, '.uap.json'), JSON.stringify({
    version: '1.0.0',
    project: { name: 'scene-fixture' },
    fidelity: { mode: 'max', visionBlocking: 'block', visionMinScore: 8 },
  }));
  return root;
}

describe('deliver-side vision corroboration', () => {
  beforeEach(() => {
    state.kept = [];
    state.fail = false;
    state.corroborationCalls = [];
    state.judgedPairs = [];
    state.corroborationPairs = [];
    delete process.env.UAP_EPIC_NONFINAL;
  });

  it('does not reject a turn when every still-frame claim is discarded', async () => {
    const result = await visionAcceptanceFeedback(project(), 'A working underwater habitat', ['menu.png', 't0.png', 't3.png']);
    expect(result).toBeNull();
    expect(state.corroborationCalls).toHaveLength(1);
  });

  it('returns only corroborated findings as actionable repair feedback', async () => {
    state.kept = ['confirmed: the third dome is clipped'];
    const result = await visionAcceptanceFeedback(project(), 'A working underwater habitat', ['t0.png', 't3.png']);
    expect(result).toContain('third dome is clipped');
    expect(result).not.toContain('uncorroborated still-frame claim');
    expect(result).toContain('temporal frames');
  });

  it('passes scheduled output and reference pairs to judgment and corroboration', async () => {
    const root = project();
    const reference = join(root, 'reference.png');
    const output = join(root, 'hero.png');
    writeFileSync(reference, 'reference');
    writeFileSync(output, 'output');
    writeFileSync(join(root, '.uap.json'), JSON.stringify({
      version: '1.0.0', project: { name: 'paired-scene' },
      fidelity: { mode: 'max', visionBlocking: 'block', visionMinScore: 8, reference },
    }));
    mkdirSync(join(root, '.uap'), { recursive: true });
    writeFileSync(join(root, '.uap', 'blueprint.json'), JSON.stringify({
      subsystems: [{ name: 'Renderer', purpose: 'Render the pagoda', keyArtifacts: ['index.html'] }],
      fidelityTargets: [], runtimeInvariants: [], verificationPerspectives: [], antiPatterns: [],
      sceneContract: {
        reportGlobal: '__scene',
        views: [{ id: 'overview', description: 'Whole pagoda safely framed' }],
        assertions: [{ id: 'roof-safe', path: 'scene.safe', operator: 'eq', expected: true }],
        captures: [{ id: 'hero', view: 'overview', atMs: 0, reference: 'ref-1' }],
      },
    }));
    state.kept = ['uncorroborated still-frame claim'];
    const result = await visionAcceptanceFeedback(root, 'An animated pagoda', [output], [[{
      id: 'hero', view: 'overview', reference: 'ref-1', requestedAtMs: 0, actualAtMs: 12,
      screenshot: output, score: 1, failedIds: [],
    }]]);
    expect(result).toContain('uncorroborated still-frame claim');
    expect(state.judgedPairs[0]?.[0]).toMatchObject({
      captureId: 'hero', view: 'overview', outputPath: output, outputAtMs: 12,
      referenceId: 'ref-1', referencePath: reference,
    });
    expect(state.corroborationPairs[0]?.[0]).toEqual(state.judgedPairs[0]?.[0]);
  });

  it('fails open rather than blocking on raw findings when corroboration errors', async () => {
    state.fail = true;
    expect(await visionAcceptanceFeedback(project(), 'A working underwater habitat', ['t0.png'])).toBeNull();
  });
});
