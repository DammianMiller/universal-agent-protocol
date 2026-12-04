import { describe, it, expect } from 'vitest';
import { buildAdversarialCriticPrompt, runAdversarialCritic } from '../src/delivery/adversarial-critic.js';
import type { OutcomeBlueprint } from '../src/delivery/outcome-blueprint.js';

const SPEC =
  'Build a pagoda diorama using an importmap pinned to unpkg three@0.170.0.';

const blueprint: OutcomeBlueprint = {
  summary: 'voxel pagoda diorama',
  subsystems: [{ name: 'scene', purpose: 'three.js scene', keyArtifacts: ['index.html'] }],
  fidelityTargets: [],
  runtimeInvariants: [
    { subsystem: 'deps', invariant: 'Zero external asset requests are made at runtime', howToVerify: 'network log' },
  ],
  impliedRequirements: [
    { term: 'self-contained', requirement: 'zero external asset requests', howRealized: 'vendoring' },
  ],
  verificationPerspectives: [],
  antiPatterns: [],
  generatedAt: new Date().toISOString(),
};

describe('adversarial critic — spec authority', () => {
  it('the prompt forbids tickets against explicit spec mandates', () => {
    const prompt = buildAdversarialCriticPrompt({
      spec: SPEC,
      blueprint,
      hollownessNote: '',
      evidence: 'index.html: <script type="importmap">',
      hasScreenshots: false,
      minScore: 7,
    });
    expect(prompt).toMatch(/SPEC-AUTHORITY RULE/);
    expect(prompt).toMatch(/EXPLICITLY mandates/);
    expect(prompt).toMatch(/unpkg/);
  });

  it('the critic never sees blueprint entries that contradict the spec\'s CDN mandate', async () => {
    let captured = '';
    const verdict = await runAdversarialCritic({
      spec: SPEC,
      projectRoot: '/nonexistent',
      evidence: 'index.html contents here',
      blueprint,
      executor: async (prompt: string) => {
        captured = prompt;
        return JSON.stringify({
          axes: { completeness: 8, craftDensity: 8, cohesionPolish: 8, framingErgonomics: 8, runtimeIntegrity: 8 },
          tickets: [],
          nextFocus: '',
        });
      },
    });
    expect(verdict.pass).toBe(true);
    // The contradictory entries were dropped BEFORE the prompt was built.
    expect(captured).not.toMatch(/Zero external asset requests/);
    expect(captured).not.toMatch(/zero external asset requests/);
    expect(captured).toMatch(/SPEC-AUTHORITY RULE/);
  });
});
