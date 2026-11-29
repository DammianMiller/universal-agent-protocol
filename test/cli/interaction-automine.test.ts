import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync, mkdirSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { autoMineInteractionManifest } from '../../src/cli/interaction.js';

/**
 * Measured live 2026-11-29 (inkling-2 arm): a client finished a whole round
 * with the interaction gate silently SKIPPED — "no interaction manifest" —
 * and never measured interaction at all, while the SOTA rounds pass 6/6
 * probes. autoMineInteractionManifest is the fail-soft seam verify calls
 * before running the gate: deterministic baseline mining (no model), null
 * when there is nothing to mine from.
 */

describe('autoMineInteractionManifest (verify auto-mine seam)', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'uap-automine-'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const webArtifact = (): void => {
    writeFileSync(join(root, 'index.html'), '<html><body><canvas id="c"></canvas><button id="go"></button></body></html>');
  };

  it('mines a deterministic baseline manifest for a web artifact with requirements', async () => {
    webArtifact();
    mkdirSync(join(root, '.uap'), { recursive: true });
    writeFileSync(
      join(root, '.uap', 'acceptance.md'),
      '# Acceptance\n\n- The scene renders with orbit camera controls\n- The user can zoom with the scroll wheel\n'
    );
    const mined = await autoMineInteractionManifest(root);
    expect(mined).not.toBeNull();
    expect(mined!.probes).toBeGreaterThan(0);
    expect(existsSync(mined!.path)).toBe(true);
    const manifest = JSON.parse(readFileSync(mined!.path, 'utf8')) as { probes: unknown[] };
    expect(Array.isArray(manifest.probes)).toBe(true);
  });

  it('returns null when there are no requirements to mine from', async () => {
    webArtifact();
    expect(await autoMineInteractionManifest(root)).toBeNull();
  });

  it('returns null when there is no web entry', async () => {
    mkdirSync(join(root, '.uap'), { recursive: true });
    writeFileSync(join(root, '.uap', 'acceptance.md'), '# Acceptance\n\n- pure node artifact\n');
    expect(await autoMineInteractionManifest(root)).toBeNull();
  });

  it('the mined manifest is the canonical .uap/interaction/manifest.json', async () => {
    webArtifact();
    mkdirSync(join(root, '.uap'), { recursive: true });
    writeFileSync(join(root, '.uap', 'acceptance.md'), '# Acceptance\n\n- orbit camera controls\n');
    const mined = await autoMineInteractionManifest(root);
    expect(mined?.path).toBe(join(root, '.uap', 'interaction', 'manifest.json'));
  });
});
