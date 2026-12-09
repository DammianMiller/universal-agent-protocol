import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const state = vi.hoisted(() => ({
  kept: [] as string[],
  fail: false,
  corroborationCalls: [] as string[][],
}));
vi.mock('../../src/delivery/vision-judge.js', () => ({
  visionJudgeConfigured: () => true,
  autodetectLocalVision: async () => undefined,
  readDesignContext: () => '',
  judgeScreenshots: async () => ({ score: 3, findings: ['uncorroborated still-frame claim'] }),
  corroborateFindings: async (findings: string[]) => {
    state.corroborationCalls.push(findings);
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

  it('fails open rather than blocking on raw findings when corroboration errors', async () => {
    state.fail = true;
    expect(await visionAcceptanceFeedback(project(), 'A working underwater habitat', ['t0.png'])).toBeNull();
  });
});
