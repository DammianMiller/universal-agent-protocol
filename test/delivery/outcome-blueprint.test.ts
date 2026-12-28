import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { chunkSpecification, mergeBlueprintChunks } from '../../src/delivery/blueprint-chunks.js';
import {
  buildBlueprintPrompt,
  formatBlueprintContract,
  generateOutcomeBlueprint,
  loadOutcomeBlueprint,
  maybeBlueprintInjection,
  parseOutcomeBlueprint,
  renderBlueprintMarkdown,
  saveOutcomeBlueprint,
  type OutcomeBlueprint,
} from '../../src/delivery/outcome-blueprint.js';
import { defaultPromptBuilder } from '../../src/delivery/convergence-loop.js';
import { resolve as resolveReactor } from '../../src/coordination/reactor.js';
import { resolveAcceptanceSpecAuto } from '../../src/cli/verify.js';

const SAMPLE_BLUEPRINT_JSON = JSON.stringify({
  subsystems: [
    {
      name: 'Parser Engine',
      purpose: 'Parse query DSL into typed AST nodes',
      keyArtifacts: ['src/parser.ts', 'src/ast.ts'],
    },
    {
      name: 'Execution Planner',
      purpose: 'Compile AST into streaming iterator pipeline',
      keyArtifacts: ['src/planner.ts'],
    },
  ],
  fidelityTargets: [
    'Support nested boolean predicates and projection clauses without fallback stubs',
    'Include deterministic benchmark fixtures covering 10k rows',
  ],
  runtimeInvariants: [
    {
      subsystem: 'Parser Engine',
      invariant: 'Malformed inputs return structured syntax errors with line/column numbers',
      howToVerify: 'Run parser test suite on invalid grammar corpus',
    },
    {
      subsystem: 'Execution Planner',
      invariant: 'Planner emits non-empty execution plan nodes for all supported clauses',
      howToVerify: 'Assert compiled pipeline step count > 0 and output matches reference',
    },
  ],
  verificationPerspectives: [
    'Valid complex nested query execution',
    'Invalid syntax error recovery and location accuracy',
    'Empty dataset and boundary cardinality edge cases',
  ],
  antiPatterns: [
    'Hardcoding canned outputs for sample queries',
    'Leaving unimplemented operator branches returning empty arrays',
  ],
});

describe('outcome-blueprint (Option B1)', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'uap-blueprint-'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('parses structured blueprint JSON even when wrapped in reasoning prose', () => {
    const raw = `Let me carefully plan all subsystems first.\n\n${SAMPLE_BLUEPRINT_JSON}\nDone.`;
    const bp = parseOutcomeBlueprint(raw);
    expect(bp).not.toBeNull();
    expect(bp!.subsystems).toHaveLength(2);
    expect(bp!.subsystems[0].name).toBe('Parser Engine');
    expect(bp!.fidelityTargets).toHaveLength(2);
    expect(bp!.runtimeInvariants).toHaveLength(2);
    expect(bp!.verificationPerspectives).toHaveLength(3);
    expect(bp!.antiPatterns).toHaveLength(2);
  });

  it('returns null on unparseable or empty blueprint responses', () => {
    expect(parseOutcomeBlueprint('not json at all')).toBeNull();
    expect(parseOutcomeBlueprint('{"subsystems":[],"fidelityTargets":[]}')).toBeNull();
  });

  it('generates and persists .uap/blueprint.json and .uap/blueprint.md', async () => {
    const bp = await generateOutcomeBlueprint({
      instruction: 'Build a query engine with parser, planner, and CLI runner',
      projectRoot: root,
      executor: async () => SAMPLE_BLUEPRINT_JSON,
    });
    expect(bp).not.toBeNull();
    expect(existsSync(join(root, '.uap', 'blueprint.json'))).toBe(true);
    expect(existsSync(join(root, '.uap', 'blueprint.md'))).toBe(true);

    const loaded = loadOutcomeBlueprint(root);
    expect(loaded?.subsystems).toHaveLength(2);
    const md = readFileSync(join(root, '.uap', 'blueprint.md'), 'utf-8');
    expect(md).toContain('# Outcome Blueprint');
    expect(md).toContain('Parser Engine');
    expect(md).toContain('Runtime Invariants');
  });

  it('hands the synthesizer the final word and strips its resistance trailer (creativity-collider)', async () => {
    const withTrailer =
      SAMPLE_BLUEPRINT_JSON +
      '\n<<<UAP-RESISTANCE>>>\n- REJECTED: the obvious single-pass blueprint — it had no continuity flows.\n<<<END-UAP-RESISTANCE>>>';
    let calls = 0;
    let sawGuard = false;
    const errors: string[] = [];
    const bp = await generateOutcomeBlueprint({
      instruction: 'Build a query engine with parser and planner',
      projectRoot: root,
      executor: async (prompt) => {
        calls++;
        if (prompt.includes('AUTHORITY RULE')) sawGuard = true;
        return calls === 1 ? 'first draft: not blueprint json' : withTrailer;
      },
      onError: (e) => errors.push(String(e)),
    });
    expect(bp).not.toBeNull();
    expect(bp?.subsystems).toHaveLength(2);
    // The synthesizer's prompt carries the site-binding authority guard.
    expect(sawGuard).toBe(true);
    // The synth final parsed — no builder-draft fallback error, and the
    // resistance trailer never reaches the persisted artifact.
    expect(errors.join(' ')).not.toMatch(/did not parse/);
    const md = readFileSync(join(root, '.uap', 'blueprint.md'), 'utf-8');
    expect(md).not.toContain('UAP-RESISTANCE');
    expect(md).toContain('Parser Engine');
  });

  it('falls back to the builder draft when the synthesis fails to parse (fail-soft)', async () => {
    const errors: string[] = [];
    let calls = 0;
    const bp = await generateOutcomeBlueprint({
      instruction: 'Build a query engine with parser and planner',
      projectRoot: root,
      executor: async () => {
        calls++;
        return calls === 1 ? SAMPLE_BLUEPRINT_JSON : 'the synthesizer refused to emit json';
      },
      onError: (e) => errors.push(String(e)),
    });
    expect(bp).not.toBeNull();
    expect(bp?.subsystems).toHaveLength(2);
    expect(errors.join(' ')).toMatch(/using the builder draft/);
  });

  it('keeps the single-pass shape when creativityExchange is false', async () => {
    const instruction = 'Build a query engine with parser and planner';
    const chunkCount = chunkSpecification(instruction).length;
    let calls = 0;
    const bp = await generateOutcomeBlueprint({
      instruction,
      projectRoot: root,
      executor: async () => {
        calls++;
        return SAMPLE_BLUEPRINT_JSON;
      },
      creativityExchange: false,
    });
    expect(bp).not.toBeNull();
    expect(calls).toBe(chunkCount);
  });

  it('honors UAP_CREATIVITY_EXCHANGE=0 for blueprint generation', async () => {
    const prev = process.env.UAP_CREATIVITY_EXCHANGE;
    process.env.UAP_CREATIVITY_EXCHANGE = '0';
    try {
      const instruction = 'Build a query engine with parser and planner';
      const chunkCount = chunkSpecification(instruction).length;
      let calls = 0;
      const bp = await generateOutcomeBlueprint({
        instruction,
        projectRoot: root,
        executor: async () => {
          calls++;
          return SAMPLE_BLUEPRINT_JSON;
        },
      });
      expect(bp).not.toBeNull();
      expect(calls).toBe(chunkCount);
    } finally {
      if (prev === undefined) delete process.env.UAP_CREATIVITY_EXCHANGE;
      else process.env.UAP_CREATIVITY_EXCHANGE = prev;
    }
  });

  it('fails soft (returns null) when the blueprint executor throws', async () => {
    const bp = await generateOutcomeBlueprint({
      instruction: 'Build something',
      projectRoot: root,
      executor: async () => {
        throw new Error('backend unavailable');
      },
    });
    expect(bp).toBeNull();
  });

  it('formats a concise blueprint contract and injects it into ConvergenceLoop prompts', () => {
    const bp = parseOutcomeBlueprint(SAMPLE_BLUEPRINT_JSON) as OutcomeBlueprint;
    const contract = formatBlueprintContract(bp);
    expect(contract).toContain('OUTCOME BLUEPRINT');
    expect(contract).toContain('Parser Engine');
    expect(contract).toContain('Runtime invariants');

    const turn1 = defaultPromptBuilder({
      instruction: 'Build query engine',
      turn: 1,
      blueprintContract: contract,
    });
    expect(turn1).toContain('OUTCOME BLUEPRINT');

    const turn2 = defaultPromptBuilder({
      instruction: 'Build query engine',
      turn: 2,
      feedback: 'test failed',
      blueprintContract: contract,
    });
    expect(turn2).toContain('OUTCOME BLUEPRINT');
  });

  it('maybeBlueprintInjection stays quiet for short/simple prompts and fires for multi-subsystem prompts', () => {
    expect(maybeBlueprintInjection(root, 'fix typo in readme')).toBeNull();

    const complexPrompt =
      'Architect and implement a multi-stage ingestion pipeline with schema validation, streaming deduplication, retry queue, metrics exporter, and CLI inspector.';
    const injected = maybeBlueprintInjection(root, complexPrompt);
    expect(injected).not.toBeNull();
    expect(injected).toContain('Phase 0 Outcome Blueprint');

    // Existing JSON is authoritative even on short prompts; Markdown is legacy fallback.
    const bp = parseOutcomeBlueprint(SAMPLE_BLUEPRINT_JSON) as OutcomeBlueprint;
    saveOutcomeBlueprint(root, bp);
    const fromDisk = maybeBlueprintInjection(root, 'continue');
    expect(fromDisk).toContain('.uap/blueprint.json');
    expect(fromDisk).toContain('Parser Engine');
    rmSync(join(root, '.uap', 'blueprint.json'));
    const fromLegacyMarkdown = maybeBlueprintInjection(root, 'continue');
    expect(fromLegacyMarkdown).toContain('.uap/blueprint.md');
    expect(fromLegacyMarkdown).toContain('Parser Engine');
  });

  it('wires into reactor.resolve with blueprint:phase0 deduplication', () => {
    const bp = parseOutcomeBlueprint(SAMPLE_BLUEPRINT_JSON) as OutcomeBlueprint;
    saveOutcomeBlueprint(root, bp);

    const first = resolveReactor({
      event: 'user-prompt',
      promptText: 'implement the planner subsystem',
      cwd: root,
    });
    expect(first.surfacedKeys).toContain('blueprint:phase0');
    expect(first.inject).toContain('Phase 0 Outcome Blueprint');

    const second = resolveReactor({
      event: 'user-prompt',
      promptText: 'implement the planner subsystem',
      cwd: root,
      surfaced: ['blueprint:phase0'],
    });
    expect(second.surfacedKeys).not.toContain('blueprint:phase0');
  });

  it('resolveAcceptanceSpecAuto discovers .uap/blueprint.md and .uap/blueprint.json', () => {
    const bp = parseOutcomeBlueprint(SAMPLE_BLUEPRINT_JSON) as OutcomeBlueprint;
    mkdirSync(join(root, '.uap'), { recursive: true });
    writeFileSync(join(root, '.uap', 'blueprint.json'), JSON.stringify(bp), 'utf-8');

    const fromJson = resolveAcceptanceSpecAuto(root);
    expect(fromJson).toContain('Parser Engine');
    expect(fromJson).toContain('Runtime Invariants');

    writeFileSync(join(root, '.uap', 'blueprint.md'), renderBlueprintMarkdown(bp), 'utf-8');
    const fromMd = resolveAcceptanceSpecAuto(root);
    expect(fromMd).toContain('# Outcome Blueprint');
  });

  it('generates, parses, persists, and injects an optional non-pagoda scene contract', () => {
    const raw = JSON.stringify({
      ...JSON.parse(SAMPLE_BLUEPRINT_JSON),
      sceneContract: {
        reportGlobal: '__uapSceneReport',
        viewGlobal: '__uapSceneView',
        views: [{ id: 'reef-overview', description: 'All three research domes fit inside the camera frame.' }],
        assertions: [
          { id: 'dome-count', path: 'scene.domes', operator: 'eq', expected: 3, description: 'Three research domes' },
          { id: 'current-animation', path: 'animation.current', operator: 'eq', expected: 'flowing' },
        ],
      },
    });
    const bp = parseOutcomeBlueprint(raw);
    expect(bp?.sceneContract?.assertions[0]?.id).toBe('dome-count');
    expect(buildBlueprintPrompt('Build an underwater research habitat')).toContain('SCENE CONTRACT');
    expect(renderBlueprintMarkdown(bp!)).toContain('## Scene Contract');
    expect(formatBlueprintContract(bp!)).toContain('dome-count');
    saveOutcomeBlueprint(root, bp!);
    expect(loadOutcomeBlueprint(root)?.sceneContract?.views[0]?.id).toBe('reef-overview');
    const prompt = defaultPromptBuilder({ instruction: 'Build the habitat', turn: 1, blueprintContract: formatBlueprintContract(bp!) });
    expect(prompt).toContain('current-animation');
  });

  it('drops malformed persisted scene contracts so consumers retain legacy behavior', () => {
    const bp = parseOutcomeBlueprint(SAMPLE_BLUEPRINT_JSON)!;
    mkdirSync(join(root, '.uap'), { recursive: true });
    writeFileSync(join(root, '.uap', 'blueprint.json'), JSON.stringify({ ...bp, sceneContract: {} }), 'utf-8');
    const loaded = loadOutcomeBlueprint(root);
    expect(loaded?.sceneContract).toBeUndefined();
    expect(loaded?.sceneContract?.views.length ?? 0).toBe(0);
  });

  it('preserves text beyond 6000 characters and requirements across generated chunks', async () => {
    const sentinel = 'SENTINEL-AFTER-6000: preserve the ceremonial roof finial';
    const instruction = `Build an animated pagoda. ${'Detailed requirement with spacing. '.repeat(210)}${sentinel}`;
    expect(instruction.indexOf(sentinel)).toBeGreaterThan(6000);
    const chunks = chunkSpecification(instruction);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.join('')).toBe(instruction);
    expect(chunks.every((chunk) => chunk.length <= 5500)).toBe(true);
    const lastChunk = chunks[chunks.length - 1];
    if (!lastChunk) throw new Error('expected a final specification chunk');
    expect(buildBlueprintPrompt(lastChunk)).toContain(sentinel);

    let call = 0;
    const bp = await generateOutcomeBlueprint({
      instruction,
      projectRoot: root,
      // creativityExchange: false — this test pins the chunk↔call mapping
      // (call N produces chunk N's requirement), not the exchange.
      creativityExchange: false,
      executor: async () => {
      call += 1;
      return JSON.stringify({
        ...JSON.parse(SAMPLE_BLUEPRINT_JSON),
        sceneContract: {
          reportGlobal: '__scene',
          viewGlobal: '__view',
          views: [{ id: 'overview', description: 'Complete pagoda including roof finial' }],
          assertions: [{
            id: `requirement-${call}`,
            path: `scene.requirements[${call - 1}]`,
            operator: 'eq',
            expected: true,
            description: `Requirement from chunk ${call}`,
          }],
        },
      });
      },
    });
    expect(call).toBe(chunks.length);
    if (!bp) throw new Error('expected merged blueprint');
    expect(bp.sceneContract?.assertions.map((assertion) => assertion.id))
      .toEqual(chunks.map((_, index) => `requirement-${index + 1}`));
    expect(renderBlueprintMarkdown(bp)).toContain('Requirement from chunk 2');
  });

  it('round-trips 90 merged assertions, 12 views, and later-chunk singleton metadata', () => {
    const makeChunk = (assertionStart: number, viewStart: number, laterMetadata: boolean): OutcomeBlueprint => {
      const parsed = parseOutcomeBlueprint(JSON.stringify({
        ...JSON.parse(SAMPLE_BLUEPRINT_JSON),
        ...(laterMetadata ? { artDirection: {
          stance: 'restrained-premium',
          principles: ['Use exact geometry and quiet lighting'],
        } } : {}),
        sceneContract: {
          reportGlobal: '__scene',
          ...(laterMetadata ? { viewGlobal: '__view', viewport: { width: 960, height: 960 } } : {}),
          views: Array.from({ length: 6 }, (_, index) => ({
            id: `view-${viewStart + index}`,
            description: `Canonical view ${viewStart + index}`,
          })),
          assertions: Array.from({ length: 45 }, (_, index) => ({
            id: `requirement-${assertionStart + index}`,
            path: `scene.requirements[${assertionStart + index - 1}]`,
            operator: 'eq',
            expected: true,
          })),
          ...(laterMetadata ? { captures: [{ id: 'final', view: 'view-12', atMs: 1200 }] } : {}),
        },
      }));
      if (!parsed) throw new Error('expected scene chunk');
      return parsed;
    };
    const merged = mergeBlueprintChunks([
      makeChunk(1, 1, false),
      makeChunk(46, 7, true),
    ]);
    if (!merged) throw new Error('expected merged scene blueprint');
    expect(merged.artDirection?.stance).toBe('restrained-premium');
    expect(merged.sceneContract?.viewport).toEqual({ width: 960, height: 960 });
    expect(merged.sceneContract?.viewGlobal).toBe('__view');
    expect(merged.sceneContract?.views).toHaveLength(12);
    expect(merged.sceneContract?.assertions).toHaveLength(90);
    expect(merged.sceneContract?.captures?.[0]?.view).toBe('view-12');

    saveOutcomeBlueprint(root, merged);
    const loaded = loadOutcomeBlueprint(root);
    if (!loaded?.sceneContract) throw new Error('persisted scene contract was dropped');
    expect(loaded.artDirection?.stance).toBe('restrained-premium');
    expect(loaded.sceneContract.viewport).toEqual({ width: 960, height: 960 });
    expect(loaded.sceneContract.viewGlobal).toBe('__view');
    expect(loaded.sceneContract.views.map((view) => view.id)).toEqual(
      Array.from({ length: 12 }, (_, index) => `view-${index + 1}`),
    );
    expect(loaded.sceneContract.assertions.map((assertion) => assertion.id)).toEqual(
      Array.from({ length: 90 }, (_, index) => `requirement-${index + 1}`),
    );
    expect(loaded.sceneContract.captures?.[0]).toMatchObject({ id: 'final', view: 'view-12', atMs: 1200 });
  });

  describe('merged scene-wide limits', () => {
    const makeSceneChunk = (
      chunk: number,
      counts: { assertions: number; views: number; captures: number },
    ): string => JSON.stringify({
      ...JSON.parse(SAMPLE_BLUEPRINT_JSON),
      sceneContract: {
        reportGlobal: '__scene',
        views: Array.from({ length: counts.views }, (_, index) => ({
          id: `view-${chunk}-${index}`,
          description: `Canonical view ${chunk}-${index}`,
        })),
        assertions: Array.from({ length: counts.assertions }, (_, index) => ({
          id: `requirement-${chunk}-${index}`,
          path: `scene.requirements[${index}]`,
          operator: 'eq',
          expected: true,
        })),
        ...(counts.captures > 0 ? {
          captures: Array.from({ length: counts.captures }, (_, index) => ({
            id: `capture-${chunk}-${index}`,
            atMs: index,
          })),
        } : {}),
      },
    });

    it('round-trips exactly 4096 assertions, 256 views, and 4096 captures', () => {
      const counts = { assertions: 2048, views: 128, captures: 2048 };
      const first = parseOutcomeBlueprint(makeSceneChunk(1, counts));
      const second = parseOutcomeBlueprint(makeSceneChunk(2, counts));
      if (!first || !second) throw new Error('expected valid boundary chunks');
      const merged = mergeBlueprintChunks([first, second]);
      if (!merged?.sceneContract) throw new Error('expected a merged boundary scene');
      expect(merged.sceneContract.assertions).toHaveLength(4096);
      expect(merged.sceneContract.views).toHaveLength(256);
      expect(merged.sceneContract.captures).toHaveLength(4096);

      saveOutcomeBlueprint(root, merged);
      const loaded = loadOutcomeBlueprint(root);
      expect(loaded?.sceneContract?.assertions).toHaveLength(4096);
      expect(loaded?.sceneContract?.views).toHaveLength(256);
      expect(loaded?.sceneContract?.captures).toHaveLength(4096);
    });

    it.each([
      { dimension: 'assertions', counts: { assertions: 3000, views: 0, captures: 0 } },
      { dimension: 'views', counts: { assertions: 1, views: 200, captures: 0 } },
      { dimension: 'captures', counts: { assertions: 1, views: 0, captures: 3000 } },
    ])('refuses over-budget merged $dimension without replacing existing blueprints', async ({ counts }) => {
      const dir = join(root, '.uap');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'blueprint.json'), 'original-json\n', 'utf-8');
      writeFileSync(join(dir, 'blueprint.md'), 'original-markdown\n', 'utf-8');
      const instruction = `Build a bounded scene. ${'x'.repeat(6000)}`;
      expect(chunkSpecification(instruction)).toHaveLength(2);
      let calls = 0;
      const bp = await generateOutcomeBlueprint({
        instruction,
        projectRoot: root,
        // creativityExchange: false — this test pins the CHUNK/merge contract
        // (one call per chunk, chunk N's output = call N), not the exchange.
        creativityExchange: false,
        executor: async () => {
          calls += 1;
          return makeSceneChunk(calls, counts);
        },
      });

      expect(calls).toBe(2);
      expect(bp).toBeNull();
      expect(readFileSync(join(dir, 'blueprint.json'), 'utf-8')).toBe('original-json\n');
      expect(readFileSync(join(dir, 'blueprint.md'), 'utf-8')).toBe('original-markdown\n');
    });
  });
  it('uses first-declared singleton metadata when later chunks conflict', () => {
    const makeChunk = (width: number, viewGlobal: string, stance: string): OutcomeBlueprint => {
      const parsed = parseOutcomeBlueprint(JSON.stringify({
        ...JSON.parse(SAMPLE_BLUEPRINT_JSON),
        artDirection: { stance, principles: [`Apply ${stance}`] },
        sceneContract: {
          reportGlobal: '__scene', viewGlobal, viewport: { width, height: width },
          views: [], assertions: [{ id: `safe-${width}`, path: 'scene.safe', operator: 'eq', expected: true }],
        },
      }));
      if (!parsed) throw new Error('expected metadata chunk');
      return parsed;
    };
    const merged = mergeBlueprintChunks([
      makeChunk(800, '__firstView', 'first-direction'),
      makeChunk(960, '__secondView', 'second-direction'),
    ]);
    expect(merged?.sceneContract?.viewport).toEqual({ width: 800, height: 800 });
    expect(merged?.sceneContract?.viewGlobal).toBe('__firstView');
    expect(merged?.artDirection?.stance).toBe('first-direction');
  });

  it('gives conflicting assertion IDs deterministic chunk suffixes without dropping either', () => {
    const makeBlueprint = (expected: boolean): OutcomeBlueprint => {
      const parsed = parseOutcomeBlueprint(JSON.stringify({
      ...JSON.parse(SAMPLE_BLUEPRINT_JSON),
      sceneContract: {
        reportGlobal: '__scene',
        viewGlobal: '__view',
        views: [{ id: 'overview', description: 'Whole subject in frame' }],
        assertions: [{ id: 'roof-safe', path: 'scene.roofSafe', operator: 'eq', expected }],
        captures: [{ id: 'hero', atMs: expected ? 0 : 100, reference: 'ref-1' }],
      },
      }));
      if (!parsed) throw new Error('expected parsed chunk blueprint');
      return parsed;
    };
    const merged = mergeBlueprintChunks([makeBlueprint(true), makeBlueprint(false)]);
    expect(merged?.sceneContract?.assertions.map((assertion) => assertion.id))
      .toEqual(['roof-safe', 'roof-safe-chunk-2']);
    expect(merged?.sceneContract?.assertions.map((assertion) => assertion.expected))
      .toEqual([true, false]);
    expect(merged?.sceneContract?.captures?.map((capture) => capture.id))
      .toEqual(['hero', 'hero-chunk-2']);
    expect(merged?.sceneContract?.captures?.map((capture) => capture.atMs))
      .toEqual([0, 100]);
  });

  it('directs new multi-part work to required JSON and safe-framing ledgers', () => {
    const injection = maybeBlueprintInjection(
      root,
      'Architect and implement a multi-stage ingestion pipeline with schema validation, streaming deduplication, retry queue, metrics exporter, and CLI inspector.'
    );
    if (!injection) throw new Error('expected complex prompt injection');
    expect(injection).toContain('REQUIRED save to');
    expect(injection).toContain('.uap/blueprint.json');
    expect(injection).toContain('sceneContract');
    expect(injection).toContain('roof-top-safe');
    expect(injection).toContain('captures');
    expect(injection).not.toContain('if helpful');
  });

  it('keeps legacy blueprints free of a scene-contract requirement', () => {
    const bp = parseOutcomeBlueprint(SAMPLE_BLUEPRINT_JSON)!;
    expect(bp.sceneContract).toBeUndefined();
    expect(formatBlueprintContract(bp)).not.toContain('SCENE CONTRACT');
    expect(renderBlueprintMarkdown(bp)).not.toContain('## Scene Contract');
  });
});
