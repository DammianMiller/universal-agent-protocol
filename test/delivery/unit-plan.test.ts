/**
 * Unit plan: the sequence the one-object-at-a-time loop walks, derived from the
 * blueprint's subsystems. The gate that matters is the one that refuses to arm:
 * a unit that cannot be measured must not become a unit at all, or the loop
 * would report progress it cannot show.
 */

import { describe, it, expect } from 'vitest';
import {
  deriveUnitPlan,
  unitContractSection,
  MAX_UNITS,
  MIN_UNITS,
} from '../../src/delivery/unit-plan.js';
import type { OutcomeBlueprint } from '../../src/delivery/outcome-blueprint.js';
import type { SceneAssertionContract, SceneJsonValue } from '../../src/delivery/scene-contract.js';

function assertion(
  id: string,
  over: Partial<SceneAssertionContract> = {}
): SceneAssertionContract {
  return {
    id,
    path: 'objects.count',
    operator: 'gte',
    expected: 1 as SceneJsonValue,
    ...over,
  };
}

function blueprint(
  subsystems: Array<{ name: string; purpose?: string; keyArtifacts?: string[] }>,
  assertions: SceneAssertionContract[] = []
): OutcomeBlueprint {
  return {
    summary: 'a lighthouse scene',
    subsystems: subsystems.map((s) => ({
      name: s.name,
      purpose: s.purpose ?? '',
      keyArtifacts: s.keyArtifacts ?? [],
    })),
    fidelityTargets: [],
    runtimeInvariants: [],
    generatedAt: new Date(0).toISOString(),
    ...(assertions.length > 0
      ? {
          sceneContract: {
            reportGlobal: '__uapSceneReport',
            views: [{ id: 'canonical', description: 'wide shot' }],
            assertions,
          },
        }
      : {}),
  } as unknown as OutcomeBlueprint;
}

describe('deriveUnitPlan', () => {
  it('returns null for no blueprint and for an empty subsystem list', () => {
    expect(deriveUnitPlan(null)).toBeNull();
    expect(deriveUnitPlan(undefined)).toBeNull();
    expect(deriveUnitPlan(blueprint([]))).toBeNull();
  });

  it('refuses to arm below MIN_UNITS gradeable units', () => {
    expect(MIN_UNITS).toBe(2);
    const one = deriveUnitPlan(blueprint([{ name: 'Water shader', keyArtifacts: ['src/water.js'] }]));
    expect(one).toBeNull();
  });

  it('keeps declaration order — the blueprint already emits dependency order', () => {
    const plan = deriveUnitPlan(
      blueprint([
        { name: 'Terrain', keyArtifacts: ['src/terrain.js'] },
        { name: 'Water shader', keyArtifacts: ['src/water.js'] },
        { name: 'Lighting', keyArtifacts: ['src/light.js'] },
      ])
    );
    expect(plan).not.toBeNull();
    expect(plan!.units.map((u) => u.name)).toEqual(['Terrain', 'Water shader', 'Lighting']);
    expect(plan!.units.map((u) => u.id)).toEqual(['terrain', 'water-shader', 'lighting']);
  });

  it('drops a subsystem with neither artifacts nor assertions', () => {
    const plan = deriveUnitPlan(
      blueprint([
        { name: 'Terrain', keyArtifacts: ['src/terrain.js'] },
        { name: 'Vibes' },
        { name: 'Water shader', keyArtifacts: ['src/water.js'] },
      ])
    );
    expect(plan!.units.map((u) => u.name)).toEqual(['Terrain', 'Water shader']);
  });

  it('drops an artifact-less unit with no assertions naming it', () => {
    // Nothing to point a camera at and nothing to write: a unit like this could
    // only ever report progress it cannot show.
    expect(deriveUnitPlan(blueprint([{ name: 'Terrain' }, { name: 'Water shader' }]))).toBeNull();
  });

  it('keeps an assertion-only unit: assertions alone are measurable', () => {
    const plan = deriveUnitPlan(
      blueprint(
        [
          { name: 'Terrain' },
          { name: 'Water shader' },
        ],
        [
          assertion('terrain-verts', { path: 'terrain.vertexCount' }),
          assertion('water-reflect', { path: 'water.reflectance' }),
        ]
      )
    );
    expect(plan).not.toBeNull();
    expect(plan!.units.find((u) => u.name === 'Terrain')!.assertions.map((a) => a.id)).toEqual(['terrain-verts']);
    expect(plan!.units.find((u) => u.name === 'Water shader')!.assertions.map((a) => a.id)).toEqual(['water-reflect']);
  });

  it('claims an assertion for the FIRST unit that names it', () => {
    const plan = deriveUnitPlan(
      blueprint(
        [
          { name: 'Water shader', keyArtifacts: ['src/water.js'] },
          { name: 'Sky', keyArtifacts: ['src/sky.js'] },
        ],
        [assertion('water-visible', { path: 'water.visible' })]
      )
    );
    expect(plan!.units[0].assertions.map((a) => a.id)).toEqual(['water-visible']);
    expect(plan!.units[1].assertions).toEqual([]);
  });

  it('does not let a short generic word claim every assertion', () => {
    // 'shader' must not be substring-matched into 'flashlight'; whole words only.
    const plan = deriveUnitPlan(
      blueprint(
        [
          { name: 'Flashlight', keyArtifacts: ['src/flash.js'] },
          { name: 'Shader pass', keyArtifacts: ['src/pass.js'] },
        ],
        [assertion('shader-compiles', { path: 'shader.compiled' })]
      )
    );
    expect(plan!.units[0].assertions).toEqual([]);
    expect(plan!.units[1].assertions.map((a) => a.id)).toEqual(['shader-compiles']);
  });

  it('caps the plan at MAX_UNITS', () => {
    const many = Array.from({ length: MAX_UNITS + 5 }, (_, i) => ({
      name: 'Object ' + (i + 1),
      keyArtifacts: ['src/o' + i + '.js'],
    }));
    const plan = deriveUnitPlan(blueprint(many));
    expect(plan!.units.length).toBe(MAX_UNITS);
  });

  it('disambiguates duplicate names so ledger keys stay unique', () => {
    const plan = deriveUnitPlan(
      blueprint([
        { name: 'Rig', keyArtifacts: ['src/a.js'] },
        { name: 'Rig', keyArtifacts: ['src/b.js'] },
      ])
    );
    expect(plan!.units.map((u) => u.id)).toEqual(['rig', 'rig-2']);
  });

  it('carries the scene contract so the probe can read assertions in place', () => {
    const bp = blueprint(
      [
        { name: 'Terrain', keyArtifacts: ['src/terrain.js'] },
        { name: 'Water', keyArtifacts: ['src/water.js'] },
      ],
      [assertion('terrain-verts', { path: 'terrain.vertexCount' })]
    );
    const plan = deriveUnitPlan(bp);
    expect(plan!.sceneContract?.reportGlobal).toBe('__uapSceneReport');
  });
});

describe('unitContractSection', () => {
  const plan = deriveUnitPlan(
    blueprint(
      [
        { name: 'Terrain', purpose: 'the ground the camera reads', keyArtifacts: ['src/terrain.js'] },
        { name: 'Water shader', keyArtifacts: ['src/water.js'] },
      ],
      [assertion('water-visible', { path: 'water.visible', operator: 'eq', expected: true as SceneJsonValue })]
    )
  )!;

  it('names the unit, its position in the sequence, and its artifacts', () => {
    const text = unitContractSection(plan, 0);
    expect(text).toContain('BUILD UNIT 1/2: Terrain');
    expect(text).toContain('the ground the camera reads');
    expect(text).toContain('src/terrain.js');
  });

  it('states the one-object rule as a prohibition', () => {
    expect(unitContractSection(plan, 1)).toContain('this turn builds ONE unit');
  });

  it('lists the unit\'s own runtime checks', () => {
    const text = unitContractSection(plan, 1);
    expect(text).toContain('water.visible');
  });

  it('reports already-built units so the model leaves them alone', () => {
    const text = unitContractSection(plan, 1, new Map([['terrain', 'accepted']]));
    expect(text).toContain('Terrain (accepted)');
    expect(text).toContain('leave them alone');
  });

  it('is empty past the end of the plan', () => {
    expect(unitContractSection(plan, plan.units.length)).toBe('');
    expect(unitContractSection(null, 0)).toBe('');
  });
});
