import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { generateOutcomeBlueprint } from '../../src/delivery/outcome-blueprint.js';

/**
 * Blueprint generation must never fail SILENTLY (sevo-bench 2026-12-15): a
 * mission whose blueprint generation returned null ran without acceptance
 * anchors — 11 straight "100% of gates" turns on behaviorally broken
 * artifacts, because the fail-soft catch swallowed the failure. The onError
 * observer makes the failure loud without changing the fail-soft contract.
 */

describe('generateOutcomeBlueprint onError reporting', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'uap-bp-fail-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('reports an executor THROW through onError and still returns null (fail-soft preserved)', async () => {
    const errors: unknown[] = [];
    const bp = await generateOutcomeBlueprint({
      instruction: 'Build a real-time dashboard with charts and a live feed',
      projectRoot: dir,
      executor: async () => {
        throw new Error('endpoint unreachable');
      },
      onError: (e) => errors.push(e),
    });
    expect(bp).toBeNull();
    expect(errors).toHaveLength(1);
    expect(String(errors[0])).toContain('endpoint unreachable');
    expect(existsSync(join(dir, '.uap', 'blueprint.json'))).toBe(false);
  });

  it('reports UNPARSABLE executor output through onError', async () => {
    const errors: unknown[] = [];
    const bp = await generateOutcomeBlueprint({
      instruction: 'Build a real-time dashboard with charts and a live feed',
      projectRoot: dir,
      executor: async () => 'I will now build the dashboard. Let me think about the architecture.',
      onError: (e) => errors.push(e),
    });
    expect(bp).toBeNull();
    expect(errors).toHaveLength(1);
    expect(String(errors[0])).toContain('did not parse');
  });

  it('does not fire onError on the success path', async () => {
    const errors: unknown[] = [];
    const valid = JSON.stringify({
      summary: 'A dashboard',
      subsystems: [{ name: 'charts', purpose: 'render metrics', keyArtifacts: ['chart.ts'] }],
      fidelityTargets: [],
      runtimeInvariants: [],
      impliedRequirements: [],
      qualityRegimes: [],
      verificationPerspectives: [],
      antiPatterns: [],
      generatedAt: new Date().toISOString(),
    });
    const bp = await generateOutcomeBlueprint({
      instruction: 'Build a real-time dashboard with charts and a live feed',
      projectRoot: dir,
      executor: async () => valid,
      onError: (e) => errors.push(e),
    });
    expect(bp).not.toBeNull();
    expect(errors).toHaveLength(0);
    expect(existsSync(join(dir, '.uap', 'blueprint.json'))).toBe(true);
  });
});
