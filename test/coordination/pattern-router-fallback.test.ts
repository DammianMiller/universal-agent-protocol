import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PatternRouter, shippedPatternsIndexPath } from '../../src/coordination/pattern-router.js';
import { resolve } from '../../src/coordination/reactor.js';

/**
 * Live gap measured 2026-11-29: every benchmark arm scaffolded without
 * .factory/patterns, so PatternRouter loaded nothing and the reactor injected
 * experts/deliver guidance but NEVER a pattern — even for a textbook
 * "build a three.js scene" prompt, while the shipped set contains P41
 * (Three.js / WebGL Production). The fallback routes against the shipped set
 * when the project has no index of its own.
 */

describe('PatternRouter shipped-index fallback', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'uap-patrouter-'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('falls back to the shipped set when the project has no .factory/patterns', () => {
    const router = new PatternRouter();
    expect(router.loadPatterns(root)).toBe(true);
    expect(router.getPatterns().length).toBeGreaterThan(10);
    expect(router.getLoadedPath()).toBe(shippedPatternsIndexPath());
    const matches = router.matchPatterns('build an animated three.js voxel pagoda scene');
    expect(matches.some((p) => p.abbreviation === 'Threejs-WebGL')).toBe(true);
  });

  it('a project index wins — the shipped set does not mix in', () => {
    const dir = join(root, '.factory', 'patterns');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'index.json'),
      JSON.stringify({
        patterns: [
          {
            id: 'X1',
            file: 'X1_custom.md',
            title: 'Zebra Workflow',
            abbreviation: 'Zebra',
            category: 'Test',
            keywords: ['zebra'],
          },
        ],
      })
    );
    const router = new PatternRouter();
    expect(router.loadPatterns(root)).toBe(true);
    expect(router.getLoadedPath()).toBe(join(root, '.factory', 'patterns', 'index.json'));
    expect(router.getPatterns()).toHaveLength(1);
    expect(router.matchPatterns('zebra crossing').some((p) => p.abbreviation === 'Zebra')).toBe(
      true
    );
    // The shipped Three.js pattern must NOT appear through a project-owned index.
    expect(
      router.matchPatterns('three.js scene').some((p) => p.abbreviation === 'Threejs-WebGL')
    ).toBe(false);
  });

  it('reactor surfaces a matched pattern for a bare project (end to end)', () => {
    const bare = mkdtempSync(join(tmpdir(), 'uap-reactor-bare-'));
    try {
      const patternRouter = new PatternRouter();
      expect(patternRouter.loadPatterns(bare)).toBe(true);
      const result = resolve(
        {
          event: 'user-prompt',
          promptText: 'render an animated three.js / webgl island scene with clouds and trees',
          changedFiles: [],
          cwd: bare,
          surfaced: [],
        },
        undefined,
        { patternRouter }
      );
      expect(result.surfacedKeys).toContain('pattern:Threejs-WebGL');
      expect(result.inject).toContain('Threejs-WebGL');
    } finally {
      rmSync(bare, { recursive: true, force: true });
    }
  });
});
