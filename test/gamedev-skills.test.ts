/**
 * Game-dev and design skill catalogue invariants.
 *
 * The routing eval proves ranking; these prove the structural promises the skills make:
 * each slug exists and is routable, carries usage triggers, links its upstream rather than
 * copying it, and the vendored catalogue stays invisible to the skill surfaces.
 */

import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync, readdirSync, statSync } from 'fs';
import { join } from 'path';
import { loadRoutingCorpus } from '../src/evals/routing-corpus.js';

const PROJECT_ROOT = join(__dirname, '..');
const SKILLS_DIR = join(PROJECT_ROOT, '.factory/skills');

const GAMEDEV_SKILLS = [
  'game-director', 'game-design', 'unity-mcp', 'playtest-qa', 'blender-mcp', 'image-to-3d',
  'auto-rigging', 'motion-generation', 'procedural-textures', 'music-generation',
  'retro-sfx', 'voice-overs',
];

const DESIGN_SKILLS = [
  'agent-ui-components', 'ui-critique', 'motion-polish', 'design-direction',
  'landing-pages', 'dashboard-ui',
];

const INTEGRATION_SKILLS = ['printing-press'];

const ALL_NEW = [...GAMEDEV_SKILLS, ...DESIGN_SKILLS, ...INTEGRATION_SKILLS];

function readSkill(slug: string): string {
  return readFileSync(join(SKILLS_DIR, slug, 'SKILL.md'), 'utf-8');
}

function frontmatterOf(content: string): string {
  const match = /^---\n([\s\S]*?)\n---/.exec(content);
  return match ? match[1] : '';
}

describe('game-dev and design skills', () => {
  it.each(ALL_NEW)('%s exists with a SKILL.md', (slug) => {
    expect(existsSync(join(SKILLS_DIR, slug, 'SKILL.md'))).toBe(true);
  });

  it.each(ALL_NEW)('%s is routable: name and description in the corpus', (slug) => {
    const entry = loadRoutingCorpus(PROJECT_ROOT, ['skill']).find((e) => e.id === slug);
    expect(entry, `${slug} missing from routing corpus`).toBeDefined();
    // A body-fallback description would still route, but unstably: it changes whenever
    // the body is edited. New skills must declare their own.
    expect(entry!.hasDescription, `${slug} has no description: frontmatter`).toBe(true);
  });

  it.each(ALL_NEW)('%s declares non-empty usage triggers', (slug) => {
    const fm = frontmatterOf(readSkill(slug));
    expect(fm).toMatch(/^triggers:/m);
    const block = /triggers:\n((?:[ \t]+- .+\n)+)/.exec(fm);
    expect(block, `${slug} triggers block unreadable`).not.toBeNull();
    const items = block![1].split('\n').filter((l) => l.trim().startsWith('-')).map((l) => l.replace(/^\s*-\s*/, '').trim());
    expect(items.length, `${slug} needs at least 5 triggers`).toBeGreaterThanOrEqual(5);
    expect(items.every((t) => t.length > 1), `${slug} has an empty trigger`).toBe(true);
  });

  it.each(ALL_NEW)('%s scopes itself out of at least one adjacent skill', (slug) => {
    // Every description ends with a "Not for ..." clause; that boundary is what keeps
    // the new surface from stealing routes from pre-existing skills.
    const fm = frontmatterOf(readSkill(slug));
    expect(fm).toMatch(/\ndescription: .*(Not for|not for)/);
  });

  it.each(ALL_NEW)('%s links upstream instead of copying it', (slug) => {
    const body = readSkill(slug);
    expect(body, `${slug} links no upstream repo`).toMatch(/https?:\/\/(github\.com|www\.|printingpress|affectui)/);
  });

  it('keeps the Unreal skill on three MCP options including EngineWire', () => {
    const body = readSkill('unreal-engine-developer');
    expect(body).toMatch(/### Option 3:.*EngineWire/);
    expect(body).toMatch(/ChiR24\/Unreal_mcp/);
    expect(body).toMatch(/capability-token/);
    // The two pre-existing options must survive the addition.
    expect(body).toMatch(/### Option 1:/);
    expect(body).toMatch(/### Option 2:/);
  });

  it('ships every new game-dev skill in the packaged files list', () => {
    const pkg = JSON.parse(readFileSync(join(PROJECT_ROOT, 'package.json'), 'utf-8')) as { files: string[] };
    // shippedSkillsDir() resolves packageRoot/.factory/skills; without this the directory
    // is absent from installed packages and `uap init` silently skips the roster.
    expect(pkg.files).toContain('.factory/skills');
  });
});

describe('vendored game-dev catalogue', () => {
  const MIRROR = join(PROJECT_ROOT, 'vendor/gamedev-agent-skills');

  it('carries the full upstream catalogue', () => {
    const found: string[] = [];
    const walk = (dir: string): void => {
      for (const item of readdirSync(dir)) {
        const full = join(dir, item);
        if (statSync(full).isDirectory()) walk(full);
        else if (item === 'SKILL.md') found.push(full);
      }
    };
    walk(join(MIRROR, 'skills'));
    expect(found).toHaveLength(82);
  });

  it('keeps licence and provenance files beside the copy', () => {
    for (const file of ['LICENSE', 'NOTICE', 'SOURCE.json', 'README.md']) {
      expect(existsSync(join(MIRROR, file)), `missing ${file}`).toBe(true);
    }
    const source = JSON.parse(readFileSync(join(MIRROR, 'SOURCE.json'), 'utf-8')) as {
      commit: string; license: string; repository: string; skillCount: number;
    };
    expect(source.license).toBe('Apache-2.0');
    expect(source.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(source.skillCount).toBe(82);
    expect(source.repository).toContain('gamedev-skills/awesome-gamedev-agent-skills');
    // Apache-2.0 requires the NOTICE to travel with the copy.
    expect(readFileSync(join(MIRROR, 'NOTICE'), 'utf-8')).toMatch(/Apache License/);
  });

  it('sits outside the routable skill directory so counters cannot see it', () => {
    // src/state/manifest.ts and src/analyzers/index.ts count ANY top-level entry under
    // .factory/skills; a nested mirror there would inflate reported skill counts by 82.
    expect(MIRROR.startsWith(SKILLS_DIR)).toBe(false);
    const corpus = loadRoutingCorpus(PROJECT_ROOT, ['skill']);
    expect(corpus.some((e) => e.source.includes('vendor'))).toBe(false);
  });

  it('leaves no routable directory without a SKILL.md', () => {
    for (const item of readdirSync(SKILLS_DIR)) {
      const full = join(SKILLS_DIR, item);
      if (!statSync(full).isDirectory()) continue;
      expect(existsSync(join(full, 'SKILL.md')), `${item} has no SKILL.md but counts as a skill`).toBe(true);
    }
  });

  it('stays out of the published package', () => {
    const pkg = JSON.parse(readFileSync(join(PROJECT_ROOT, 'package.json'), 'utf-8')) as { files: string[] };
    expect(pkg.files.some((f) => f.includes('vendor'))).toBe(false);
  });
});
