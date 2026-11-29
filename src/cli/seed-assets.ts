import { cpSync, existsSync, readdirSync } from 'fs';
import { join } from 'path';
import { shippedPatternsIndexPath, shippedSkillsDir } from '../utils/shipped-assets.js';

export interface SeedResult {
  patternsSeeded: boolean;
  skillsSeeded: boolean;
  /** Human-readable notes for the init spinner (why something was skipped). */
  notes: string[];
}

function dirHasEntries(dir: string): boolean {
  try {
    return existsSync(dir) && readdirSync(dir).length > 0;
  } catch {
    return false;
  }
}

/**
 * Seed a project's .factory assets from the package's shipped sets.
 *
 * Patterns: copy when the project has no pattern index (the router also falls
 * back to the shipped set at runtime, but an owned copy is what the operator
 * curates). Skills: copy when the project's .factory/skills is empty or
 * missing — measured live 2026-11-29, arms listed ZERO skills because init
 * created the directory but seeded nothing, so `uap skill list` and the
 * harness skill layer both saw an empty store.
 *
 * Copies are force:false — never overwrites anything the project already has.
 * Fail-soft by contract: the caller wraps this; here we only report.
 */
export function seedShippedAssets(cwd: string): SeedResult {
  const notes: string[] = [];
  let patternsSeeded = false;
  let skillsSeeded = false;

  const projectPatternIndex = join(cwd, '.factory', 'patterns', 'index.json');
  if (!existsSync(projectPatternIndex)) {
    const shippedIndexPath = shippedPatternsIndexPath();
    if (existsSync(shippedIndexPath)) {
      const shippedDir = join(shippedIndexPath, '..'); // .../.factory/patterns
      cpSync(shippedDir, join(cwd, '.factory', 'patterns'), { recursive: true, force: false });
      patternsSeeded = true;
      notes.push('pattern library seeded (.factory/patterns)');
    } else {
      notes.push('shipped pattern set not found — skipped');
    }
  } else {
    notes.push('pattern library already present');
  }

  const projectSkillsDir = join(cwd, '.factory', 'skills');
  if (!dirHasEntries(projectSkillsDir)) {
    const shippedSkills = shippedSkillsDir();
    if (existsSync(shippedSkills)) {
      cpSync(shippedSkills, projectSkillsDir, { recursive: true, force: false });
      skillsSeeded = true;
      notes.push(`skill roster seeded (.factory/skills)`);
    } else {
      notes.push('shipped skill roster not found — skipped');
    }
  } else {
    notes.push('skill roster already present');
  }

  return { patternsSeeded, skillsSeeded, notes };
}
