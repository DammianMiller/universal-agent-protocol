import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { resolveAcceptanceSpecAuto } from '../src/cli/verify.js';

/**
 * Spec provenance: the run's ORIGINAL instruction (.uap/mission.md) is the
 * acceptance spec of record. The Phase 0 blueprint is the builder's
 * auto-generated EXPANSION of that instruction — auto-generated quality
 * targets beyond the original spec must not become the DONE gate's judging
 * contract (voxel-pagoda-ds4.1-7, 2026-12-04: a 38-requirement blueprint
 * whose invented "zero external asset requests" targets contradicted the
 * mission's mandated unpkg importmap kept every run NOT VERIFIED).
 */
describe('resolveAcceptanceSpecAuto — mission-first provenance', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'spec-prov-'));
    mkdirSync(join(dir, '.uap'), { recursive: true });
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('judges the ORIGINAL mission, not the auto-generated blueprint, when both exist', () => {
    writeFileSync(join(dir, '.uap', 'mission.md'), 'Build a pagoda diorama with an unpkg importmap.');
    writeFileSync(
      join(dir, '.uap', 'blueprint.md'),
      '# Outcome Blueprint\n\n## Quality Regimes\n- colors12: >= 60 unique colors\n'
    );
    const spec = resolveAcceptanceSpecAuto(dir);
    expect(spec).toContain('pagoda diorama');
    expect(spec).not.toContain('Outcome Blueprint');
    expect(spec).not.toContain('colors12');
  });

  it('falls back to the blueprint when no mission was persisted (older runs)', () => {
    writeFileSync(
      join(dir, '.uap', 'blueprint.md'),
      '# Outcome Blueprint\n\n- legacy blueprint target\n'
    );
    expect(resolveAcceptanceSpecAuto(dir)).toContain('legacy blueprint target');
  });

  it('the mission outranks even explicit acceptance files — it is the run of record', () => {
    writeFileSync(join(dir, '.uap', 'acceptance.md'), 'explicit acceptance criteria');
    writeFileSync(join(dir, '.uap', 'mission.md'), 'the mission');
    expect(resolveAcceptanceSpecAuto(dir)).toContain('the mission');
  });

  it('explicit acceptance files are used when no mission was persisted', () => {
    writeFileSync(join(dir, '.uap', 'acceptance.md'), 'explicit acceptance criteria');
    expect(resolveAcceptanceSpecAuto(dir)).toContain('explicit acceptance criteria');
  });
});
