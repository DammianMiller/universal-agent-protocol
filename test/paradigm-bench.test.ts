import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateManifest } from '../src/delivery/interaction/manifest.js';
import type { InteractionManifest } from '../src/delivery/interaction/types.js';
import { aggregate } from '../benchmarks/paradigm/run/collect.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const MANIFEST_PATH = join(HERE, '..', 'benchmarks', 'paradigm', 't4', 'manifest.json');

describe('paradigm-bench frozen outer evaluation', () => {
  it('the frozen T4 manifest is a VALID interaction manifest with full requirement coverage', () => {
    const m = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8')) as InteractionManifest;
    expect(validateManifest(m)).toEqual([]);
  });

  it('every requirement is covered by at least one non-accelerated probe (the answer key omits nothing the brief promises)', () => {
    const m = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8')) as InteractionManifest;
    const covered = new Set(m.probes.flatMap((p) => p.requirementIds));
    const uncovered = m.requirements.filter((r) => !covered.has(r.id));
    expect(uncovered.map((r) => r.id)).toEqual([]);
  });
});

describe('paradigm-bench collector', () => {
  it('aggregates per-arm acceptance, wall time and intent lapses from raw verdicts', () => {
    const report = aggregate([
      { task: 't4', arm: 'uap-agile', run: '1', accepted: true, wallMs: 120_000, failedProbes: [], lapseRequirements: [] },
      { task: 't4', arm: 'uap-agile', run: '2', accepted: true, wallMs: 140_000, failedProbes: [], lapseRequirements: [] },
      { task: 't4', arm: 'raw-opencode', run: '1', accepted: false, wallMs: 90_000, failedProbes: ['P5-score-increments'], lapseRequirements: ['R5'] },
      { task: 't4', arm: 'chatdev', run: '1', accepted: false, blocked: true, wallMs: 30_000 },
    ]);
    const uap = report.arms.find((a) => a.arm === 'uap-agile');
    const raw = report.arms.find((a) => a.arm === 'raw-opencode');
    const chat = report.arms.find((a) => a.arm === 'chatdev');
    expect(uap).toMatchObject({ runs: 2, accepted: 2, acceptanceRate: 1, avgWallMs: 130_000, intentLapses: [] });
    expect(raw).toMatchObject({ runs: 1, accepted: 0, acceptanceRate: 0, intentLapses: ['R5'] });
    // blocked runs do not count against the acceptance rate, but are visible
    expect(chat).toMatchObject({ runs: 1, accepted: 0, blocked: 1, acceptanceRate: null });
  });

  it('normalizes run-arm.sh wallS (seconds) into the wallMs aggregate', () => {
    // run-arm.sh writes meta.json with wallS (bash EPOCHREALTIME seconds; the
    // old wallMs field there actually held seconds — date +%s%3N is not
    // honored on the bench box). The collector is the single place that
    // converts, so a seconds row and a true-ms row must average correctly.
    const report = aggregate([
      { task: 't4', arm: 'uap-agile', run: '1', accepted: true, wallS: 754, failedProbes: [], lapseRequirements: [] },
      { task: 't4', arm: 'uap-agile', run: '2', accepted: true, wallMs: 140_000, failedProbes: [], lapseRequirements: [] },
    ]);
    const uap = report.arms.find((a) => a.arm === 'uap-agile');
    expect(uap).toMatchObject({ runs: 2, accepted: 2, avgWallMs: 447_000 });
  });
});
