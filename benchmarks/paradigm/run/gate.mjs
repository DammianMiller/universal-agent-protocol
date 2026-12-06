/**
 * Paradigm-bench gate driver — runs the frozen outer manifest against an
 * artifact directory and prints the interaction verdict JSON.
 *
 *   node gate.mjs <artifact-dir> <manifest-path>
 *
 * Runs core + accelerated probes: the brief MANDATES the test hooks the
 * accelerated probes drive, so a missing/broken hook is a brief violation and
 * must fail acceptance, not vanish into a skipped probe.
 *
 * Usage note: point UAP_DIST at a built UAP dist/ (defaults to the sibling
 * repo layout for a worktree checkout).
 */
import { createRequire } from 'node:module';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, '..', '..', '..');
const require = createRequire(import.meta.url);

const [artifactDir, manifestPath] = process.argv.slice(2);
if (!artifactDir || !manifestPath) {
  console.error('usage: node gate.mjs <artifact-dir> <manifest-path>');
  process.exit(2);
}

const { runInteractionGate } = await import(
  'file://' + join(REPO, process.env.UAP_DIST ?? 'dist', 'delivery', 'interaction-gate.js')
);
const { readFileSync, mkdirSync, copyFileSync } = await import('node:fs');

mkdirSync(join(artifactDir, '.uap', 'interaction'), { recursive: true });
copyFileSync(manifestPath, join(artifactDir, '.uap', 'interaction', 'manifest.json'));

const verdict = await runInteractionGate(artifactDir, { modes: ['core', 'accelerated'] });
console.log(JSON.stringify(verdict, null, 2));
