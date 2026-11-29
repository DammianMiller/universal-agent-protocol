import { dirname, resolve } from 'path';
import { fileURLToPath } from 'url';

/**
 * Locate this package's own .factory assets (pattern set, skill roster).
 *
 * dist/<dir>/<file>.js sits two levels below the package root; running from a
 * checkout, the same relative walk lands on that checkout's root. Used by the
 * pattern-router fallback and the init seeder so every project — scaffolded
 * before or after asset seeding existed — routes against the shipped set
 * rather than an empty store (measured live 2026-11-29: arms routed ZERO
 * patterns and listed ZERO skills for exactly this reason).
 */
export function packageRoot(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  return resolve(here, '..', '..');
}

export function shippedPatternsIndexPath(): string {
  return resolve(packageRoot(), '.factory', 'patterns', 'index.json');
}

export function shippedSkillsDir(): string {
  return resolve(packageRoot(), '.factory', 'skills');
}
