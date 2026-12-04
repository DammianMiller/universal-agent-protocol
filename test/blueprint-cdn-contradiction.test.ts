import { describe, it, expect } from 'vitest';
import {
  buildBlueprintPrompt,
  dropSpecContradictions,
  type OutcomeBlueprint,
} from '../src/delivery/outcome-blueprint.js';

const MANDATE =
  'REBUILD index.html as a single self-contained HTML file using an importmap pinned to unpkg three@0.170.0 — NO external script src tags.';

function blueprintWith(overrides: Partial<OutcomeBlueprint> = {}): OutcomeBlueprint {
  return {
    summary: 'voxel pagoda diorama',
    subsystems: [{ name: 'terrain', purpose: 'voxel island', keyArtifacts: ['index.html'] }],
    fidelityTargets: ['island diameter ~54 voxels', 'zero external asset requests'],
    runtimeInvariants: [
      { subsystem: 'deps', invariant: 'Zero external asset requests are made at runtime', howToVerify: 'network log' },
      { subsystem: 'render', invariant: 'the render loop stays alive', howToVerify: 'watchdog' },
    ],
    impliedRequirements: [
      { term: 'self-contained', requirement: 'zero external asset requests; fully offline', howRealized: 'local vendoring' },
      { term: 'dense', requirement: 'high-density instanced voxels', howRealized: 'InstancedMesh' },
    ],
    continuityFlows: [],
    verificationPerspectives: [
      'self-containment gate: assert zero external asset requests',
      'orbit the camera and sample animation states',
    ],
    antiPatterns: ['loading dependencies from a CDN instead of vendoring', 'unseeded Math.random'],
    generatedAt: new Date().toISOString(),
  };
}

describe('dropSpecContradictions — the spec\'s explicit choices beat derived entries', () => {
  it('drops zero-external-request entries when the spec mandates a CDN importmap', () => {
    const bp = blueprintWith();
    const { blueprint: out, dropped } = dropSpecContradictions(bp, MANDATE);
    const sections = dropped.map((d) => d.section);
    expect(sections).toContain('runtimeInvariants');
    expect(sections).toContain('impliedRequirements');
    expect(sections).toContain('antiPatterns');
    expect(sections).toContain('fidelityTargets');
    expect(sections).toContain('verificationPerspectives');
    // Non-contradicting entries survive.
    expect(out.runtimeInvariants.some((i) => i.invariant.includes('render loop'))).toBe(true);
    expect(out.impliedRequirements?.some((r) => r.term === 'dense')).toBe(true);
    expect(out.antiPatterns).toContain('unseeded Math.random');
    expect(out.fidelityTargets).toContain('island diameter ~54 voxels');
  });

  it('keeps every entry when the spec does NOT mandate an external dependency', () => {
    const bp = blueprintWith();
    const { blueprint: out, dropped } = dropSpecContradictions(bp, 'Build a fully offline diorama.');
    expect(dropped).toHaveLength(0);
    expect(out.runtimeInvariants).toHaveLength(2);
    expect(out.antiPatterns.some((a) => a.includes('CDN'))).toBe(true);
  });

  it('leaves the blueprint untouched when nothing contradicts an external mandate', () => {
    const bp = blueprintWith();
    const clean: OutcomeBlueprint = {
      ...bp,
      runtimeInvariants: bp.runtimeInvariants.filter((i) => !/external/i.test(i.invariant)),
      impliedRequirements: (bp.impliedRequirements ?? []).filter((r) => r.term !== 'self-contained'),
      antiPatterns: ['unseeded Math.random'],
      fidelityTargets: ['island diameter ~54 voxels'],
      verificationPerspectives: ['orbit the camera and sample animation states'],
    };
    const { dropped } = dropSpecContradictions(clean, MANDATE);
    expect(dropped).toHaveLength(0);
  });
});

describe('blueprint prompt — authority rule', () => {
  it('instructs the planner that explicit spec choices are binding', () => {
    const prompt = buildBlueprintPrompt(MANDATE);
    expect(prompt).toMatch(/AUTHORITY RULE/);
    expect(prompt).toMatch(/never countermand/);
    expect(prompt).toMatch(/unpkg/);
  });
});
