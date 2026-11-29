import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { seedShippedAssets } from '../../src/cli/seed-assets.js';
import { shippedSkillsDir } from '../../src/utils/shipped-assets.js';

/**
 * Live gap measured 2026-11-29: init created .factory/skills EMPTY on every
 * arm, so `uap skill list` printed "No skills found" fleet-wide and the
 * harness skill layer had nothing to activate. seedShippedAssets copies the
 * package's shipped sets (force:false — never overwrites project content).
 */

describe('seedShippedAssets', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'uap-seed-'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('seeds both the pattern library and the skill roster on a bare project', () => {
    const result = seedShippedAssets(root);
    expect(result.patternsSeeded).toBe(true);
    expect(result.skillsSeeded).toBe(true);
    expect(existsSync(join(root, '.factory', 'patterns', 'index.json'))).toBe(true);
    // The source resolves to the patterns DIR itself — a '..'-overrun used to
    // copy the whole .factory tree INTO .factory/patterns (caught by these two).
    expect(existsSync(join(root, '.factory', 'patterns', 'P41_threejs_webgl.md'))).toBe(true);
    expect(existsSync(join(root, '.factory', 'patterns', 'droids'))).toBe(false);
    // The shipped roster is 30+ skills; every one lands as a directory entry.
    const seeded = readdirSync(join(root, '.factory', 'skills'));
    expect(seeded.length).toBeGreaterThan(20);
    expect(existsSync(join(shippedSkillsDir(), 'agent-collaboration-board'))).toBe(true);
  });

  it('never overwrites project-owned content (force:false semantics)', () => {
    const skillsDir = join(root, '.factory', 'skills');
    mkdirSync(join(skillsDir, 'my-own-skill'), { recursive: true });
    writeFileSync(
      join(skillsDir, 'my-own-skill', 'SKILL.md'),
      '# My Own Skill\n\nProject-local. Must survive seeding untouched.\n'
    );
    const patternsDir = join(root, '.factory', 'patterns');
    mkdirSync(patternsDir, { recursive: true });
    writeFileSync(join(patternsDir, 'index.json'), '{"patterns":[],"note":"operator-curated"}');

    const result = seedShippedAssets(root);
    // The pattern index exists (skipped) and the roster has entries (skipped):
    // nothing is seeded, nothing is overwritten.
    expect(result.patternsSeeded).toBe(false);
    expect(result.skillsSeeded).toBe(false);
    // The operator-curated index is untouched.
    expect(readFileSync(join(patternsDir, 'index.json'), 'utf-8')).toContain('operator-curated');
    // The project-owned skill survives.
    expect(existsSync(join(skillsDir, 'my-own-skill', 'SKILL.md'))).toBe(true);
  });
});
