import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const state = vi.hoisted(() => ({
  judged: [] as string[][],
  score: 10,
  findings: [] as string[],
  kept: [] as string[],
}));
vi.mock('../../src/delivery/verifier-ladder.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/delivery/verifier-ladder.js')>();
  return {
    ...actual,
    detectRungs: () => [],
    runTieredLadder: async () => ({ passed: true, score: 1, results: [], feedback: '' }),
  };
});
vi.mock('../../src/delivery/visual-gate.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/delivery/visual-gate.js')>();
  return {
    ...actual,
    discoverEntryPages: () => ['index.html'],
    runVisualGate: async () => ({
      passed: true, skipped: false, structural: false, feedback: '', screenshotDir: '/tmp',
      pages: [{
        file: 'index.html', loaded: true, hasCanvas: true, distinctColors: 8, dominantRatio: 0.4,
        motionRatio: 0.2, expectsAnimation: true, runtimeErrors: [], failedRequests: [], problems: [],
        screenshots: ['/tmp/scene-menu.png', ...Array.from({ length: 5 }, (_, i) => `/tmp/scene-t${i}.png`)],
      }],
    }),
  };
});
vi.mock('../../src/delivery/vision-judge.js', () => ({
  visionJudgeConfigured: () => true,
  autodetectLocalVision: async () => undefined,
  readDesignContext: () => '',
  judgeScreenshots: async (shots: string[]) => {
    state.judged.push(shots);
    return { score: state.score, findings: state.findings };
  },
  corroborateFindings: async (findings: string[]) => ({
    kept: state.kept,
    dropped: findings.filter((finding) => !state.kept.includes(finding)),
  }),
  visionSummary: () => '',
}));

import { runVerify } from '../../src/cli/verify.js';

describe('verify temporal visual evidence', () => {
  beforeEach(() => {
    state.judged = [];
    state.score = 10;
    state.findings = [];
    state.kept = [];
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

  it('does not block a low score when every finding is discarded', async () => {
    state.score = 2;
    state.findings = ['unsupported still-frame defect'];
    state.kept = [];
    const result = await runVerify({ dir: blockingProject(), visual: true, interaction: false });
    expect(result.passed).toBe(true);
    expect(result.report).toContain('no corroborated finding');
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
