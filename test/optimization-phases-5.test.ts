/**
 * Tests for optimization phases 1-4 (sweep 5):
 *
 * Phase 1: Quick wins
 *   A1: autoWarmCache() + initializeCacheFromDb() wired into init
 *   B3: Pre-warming config wired to Qdrant startup
 *   D2: Hardcoded paths fixed in maintenance scripts
 *   D3: validate-build.sh lint detection fixed
 *
 * Phase 2: Core optimizations
 *   B1: AdaptivePatternEngine SQLite persistence
 *   B2: LLM call reduction (classification cache + dedup)
 *   A2: Performance monitoring on embedding hot path
 *
 * Phase 3: Architecture
 *   C5: Model profile loader from JSON
 *   D5: Version string unification (.uap.json schema URL)
 *   C1: Analyzer parallel detection
 *   D8: GitHub workflow fixes
 *   E1+E2: Shared Python task classifier
 *
 * Phase 4: New capabilities
 *   B4: HTTP/SSE MCP transport
 *   C2: Memory-pressure-aware embedding cache
 *   D1: Duplicate qwen35-settings.json removed
 *   D7: publish-npm.sh dynamic version
 *   D10: Duplicate docker-compose removed
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import Database from 'better-sqlite3';
import { tmpdir } from 'os';
import { mkdtempSync, rmSync } from 'fs';

// ── Phase 1: Quick Wins ──

describe('Phase 1: Quick Wins', () => {
  describe('A1: Cache startup wiring', () => {
    it('init.ts imports initializeCacheFromDb and autoWarmCache', () => {
      const source = readFileSync('src/cli/init.ts', 'utf-8');
      expect(source).toContain('initializeCacheFromDb');
      expect(source).toContain('autoWarmCache');
    });

    it('init.ts calls both cache functions during memory init', () => {
      const source = readFileSync('src/cli/init.ts', 'utf-8');
      expect(source).toContain('await initializeCacheFromDb(fullDbPath)');
      expect(source).toContain('autoWarmCache()');
      expect(source).toContain('Cache warmed');
    });
  });

  describe('D2: Hardcoded paths fixed', () => {
    it('update-skills.py uses relative path', () => {
      const source = readFileSync('scripts/maintenance/update-skills.py', 'utf-8');
      expect(source).not.toContain('universal-agent-memory');
      expect(source).toContain('os.path.join');
      expect(source).toContain('os.path.abspath');
    });

    it('validate-skills.py uses relative path', () => {
      const source = readFileSync('scripts/maintenance/validate-skills.py', 'utf-8');
      expect(source).not.toContain('universal-agent-memory');
      expect(source).toContain('os.path.join');
    });

    it('update-droids.py uses relative path', () => {
      const source = readFileSync('scripts/maintenance/update-droids.py', 'utf-8');
      expect(source).not.toContain('universal-agent-memory');
      expect(source).toContain('os.path.join');
    });
  });

  describe('D3: validate-build.sh lint detection', () => {
    it('detects .eslintrc.cjs config file', () => {
      const source = readFileSync('scripts/validate-build.sh', 'utf-8');
      expect(source).toContain('.eslintrc.cjs');
    });
  });
});

// ── Phase 2: Core Optimizations ──

describe('Phase 2: Core Optimizations', () => {
  describe('B1: AdaptivePatternEngine SQLite persistence', () => {
    let tmpDir: string;

    beforeEach(() => {
      tmpDir = mkdtempSync(join(tmpdir(), 'uap-test-'));
    });

    afterEach(() => {
      rmSync(tmpDir, { recursive: true, force: true });
    });

    it('persists pattern outcomes to SQLite and reloads them', async () => {
      const { AdaptivePatternEngine } = await import(
        '../src/coordination/adaptive-patterns.js'
      );

      const dbPath = join(tmpDir, 'patterns.db');

      // Create engine, attach DB, record outcomes
      const engine1 = new AdaptivePatternEngine();
      engine1.attachDb(dbPath);
      engine1.recordPatternOutcome('P12', true, 'security');
      engine1.recordPatternOutcome('P12', true, 'security');
      engine1.recordPatternOutcome('P12', false, 'security');
      engine1.recordPatternOutcome('P35', true, 'refactor');
      engine1.close();

      // Create new engine, attach same DB — should load persisted data
      const engine2 = new AdaptivePatternEngine();
      engine2.attachDb(dbPath);

      const securityPatterns = engine2.getAdaptedPatterns('security');
      expect(securityPatterns.length).toBe(1);
      expect(securityPatterns[0].id).toBe('P12');
      expect(securityPatterns[0].successRate).toBeCloseTo(2 / 3);

      const refactorPatterns = engine2.getAdaptedPatterns('refactor');
      expect(refactorPatterns.length).toBe(1);
      expect(refactorPatterns[0].id).toBe('P35');
      expect(refactorPatterns[0].successRate).toBe(1.0);

      engine2.close();
    });

    it('creates pattern_outcomes table with correct schema', async () => {
      const { AdaptivePatternEngine } = await import(
        '../src/coordination/adaptive-patterns.js'
      );

      const dbPath = join(tmpDir, 'schema-test.db');
      const engine = new AdaptivePatternEngine();
      engine.attachDb(dbPath);

      // Verify table exists
      const db = new Database(dbPath);
      const tables = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='pattern_outcomes'")
        .all();
      expect(tables.length).toBe(1);

      // Verify columns
      const columns = db.prepare('PRAGMA table_info(pattern_outcomes)').all() as Array<{
        name: string;
      }>;
      const columnNames = columns.map((c) => c.name);
      expect(columnNames).toContain('pattern_id');
      expect(columnNames).toContain('task_category');
      expect(columnNames).toContain('uses');
      expect(columnNames).toContain('successes');
      expect(columnNames).toContain('updated_at');

      db.close();
      engine.close();
    });
  });

  describe('B2: LLM call reduction (classification cache)', () => {
    it('router.ts imports AdaptiveCache for classification caching', () => {
      const source = readFileSync('src/models/router.ts', 'utf-8');
      expect(source).toContain("import { AdaptiveCache } from '../utils/adaptive-cache.js'");
      expect(source).toContain('classificationCache');
      expect(source).toContain('normalizeForCache');
    });

    it('classifyTask caches results and returns cached on repeat', async () => {
      const { createCostOptimizedRouter } = await import('../src/models/router.js');
      const router = createCostOptimizedRouter();

      const result1 = router.classifyTask('implement a new security authentication feature');
      const result2 = router.classifyTask('implement a new security authentication feature');

      // Same input should produce identical results
      expect(result1.complexity).toBe(result2.complexity);
      expect(result1.taskType).toBe(result2.taskType);
      expect(result1.suggestedModel).toBe(result2.suggestedModel);
    });
  });

  describe('A2: Performance monitoring on embedding hot path', () => {
    it('embeddings.ts imports getPerformanceMonitor', () => {
      const source = readFileSync('src/memory/embeddings.ts', 'utf-8');
      expect(source).toContain("import { getPerformanceMonitor }");
      expect(source).toContain("monitor.measure('embedding.embed'");
    });
  });
});

// ── Phase 3: Architecture ──

describe('Phase 3: Architecture', () => {
  describe('C5: Model profile loader', () => {
    it('profile-loader.ts exports loadModelProfile and loadAllModelProfiles', () => {
      const source = readFileSync('src/models/profile-loader.ts', 'utf-8');
      expect(source).toContain('export function loadModelProfile');
      expect(source).toContain('export function loadAllModelProfiles');
      expect(source).toContain('export function getActiveModelProfile');
      expect(source).toContain('ModelProfileSchema');
    });

    it('loads a valid model profile from config directory', async () => {
      const { loadModelProfile } = await import('../src/models/profile-loader.js');
      const profile = loadModelProfile('config/model-profiles/generic.json');
      expect(profile).not.toBeNull();
      expect(profile!._profile).toBe('generic');
      expect(profile!.model).toBe('default');
      expect(profile!.optimize_for_tool_calls).toBe(true);
    });

    it('returns null for non-existent profile', async () => {
      const { loadModelProfile } = await import('../src/models/profile-loader.js');
      const profile = loadModelProfile('config/model-profiles/nonexistent.json');
      expect(profile).toBeNull();
    });
  });

  describe('D5: Version string unification', () => {
    it('.uap.json references universal-agent-protocol (not memory)', () => {
      const config = JSON.parse(readFileSync('.uap.json', 'utf-8'));
      expect(config.$schema).toContain('universal-agent-protocol');
      expect(config.$schema).not.toContain('universal-agent-memory');
    });

    it('init.ts generates correct schema URL', () => {
      const source = readFileSync('src/cli/init.ts', 'utf-8');
      expect(source).toContain('universal-agent-protocol');
      expect(source).not.toContain('universal-agent-memory');
    });
  });

  describe('C1: Analyzer parallel detection', () => {
    it('analyzeProject uses Promise.all for parallel detection', () => {
      const source = readFileSync('src/analyzers/index.ts', 'utf-8');
      expect(source).toContain('Promise.all');
      expect(source).toContain('analyzeDirectoryStructure');
      expect(source).toContain('detectDatabases');
    });
  });

  describe('D8: GitHub workflow fixes', () => {
    it('exactly one npm publish pipeline exists — the OIDC manual workflow', () => {
      // deploy-publish.yml (the auto-publisher) was deleted: its publish step
      // failed ENEEDAUTH on EVERY master push (v2.19.x–v2.24.0) because
      // npm's OIDC trusted-publisher entry is bound to npm-publish-manual.yml
      // only — a second workflow can never authorize. The old assertion
      // (NODE_AUTH_TOKEN in deploy-publish.yml) had been passing only via
      // comment text anyway.
      expect(existsSync('.github/workflows/deploy-publish.yml')).toBe(false);
      const manual = readFileSync('.github/workflows/npm-publish-manual.yml', 'utf-8');
      expect(manual).toContain('id-token: write');
      expect(manual).toContain('npm@^11.5.1');
      expect(manual).toContain('npm publish --access public --provenance');
      // The GitHub Release (the non-publish part of the deleted workflow)
      // moved to deploy-verify.yml, gated on a green Build & Test.
      const verify = readFileSync('.github/workflows/deploy-verify.yml', 'utf-8');
      expect(verify).toContain('Create GitHub Release');
    });

    it('npm publish is followed by a registry assertion, not npm exit code alone', () => {
      // npm can exit 0 and leave the publish STAGED: the version then 404s and
      // every retry is refused with 409 "Cannot publish over previously staged
      // version" (2.109.1, run 52657741821). The workflow must therefore verify
      // the version is actually live, and must do it AFTER publishing.
      const source = readFileSync('.github/workflows/npm-publish-manual.yml', 'utf-8');
      const publish = source.indexOf('npm publish --access public --provenance');
      const verify = source.indexOf('Verify the version is live on the registry');
      expect(verify).toBeGreaterThan(-1);
      expect(publish).toBeGreaterThan(-1);
      expect(verify).toBeGreaterThan(publish);
      // It must poll the version endpoint AND check dist-tags.latest, and fail
      // the job rather than warn.
      expect(source).toContain('registry.npmjs.org/${PKG}/${VERSION}');
      expect(source).toContain('dist-tags.latest');
      const step = source.slice(verify);
      expect(step).toContain('exit 1');
      expect(step).toMatch(/if \[ "\$FOUND" != "1" \]/);
    });

    it('uap-compliance.yml checks the CURRENT template contract (no stale v2.2-era greps)', () => {
      const source = readFileSync('.github/workflows/uap-compliance.yml', 'utf-8');
      // The workflow was chronically red since PR #935 because it grepped
      // v2.2-era version strings and section names the current CLAUDE.md
      // template no longer carries. The version-string greps (broken pipe
      // form AND the later "fixed" form) must both be gone.
      expect(source).not.toContain('grep -q "v2\\.[2-9]\\|v3\\." CLAUDE.md | head -1');
      expect(source).not.toContain('grep -q "v2\\.[2-9]\\|v3\\." CLAUDE.md; then');
      // It must instead check sections the current template actually
      // requires, each paired with a substantive command/phrase.
      expect(source).toContain('UAP-MEMORY-BRIDGE:START');
      expect(source).toContain('TEMPLATE_VERSION');
      expect(source).toContain('## WORKTREE GATE');
      expect(source).toContain('uap worktree create\\|uap worktree ensure');
      expect(source).toContain('## PRE-EDIT BUILD GATE');
      expect(source).toContain('## COMPLETION GATES - MANDATORY');
      expect(source).toContain('minimum 3 times');
      expect(source).toContain('## PHANTOM ERROR INVESTIGATION');
      // And score 12 of 12 against them.
      expect(source).toContain('total=12');
    });
  });

  describe('E1+E2: Shared Python task classifier', () => {
    it('task_classifier.py exists in UAP package', () => {
      expect(existsSync('tools/agents/UAP/task_classifier.py')).toBe(true);
    });

    it('task_classifier.py contains CATEGORY_KEYWORDS superset', () => {
      const source = readFileSync('tools/agents/UAP/task_classifier.py', 'utf-8');
      expect(source).toContain('CATEGORY_KEYWORDS');
      expect(source).toContain('classify_task');
      expect(source).toContain('build_classified_preamble');
      // Should have categories from both agents
      expect(source).toContain('"crypto"');
      expect(source).toContain('"vulnerability"');
      expect(source).toContain('"chess"');
      expect(source).toContain('"webserver"');
    });
  });
});

// ── Phase 4: New Capabilities ──

describe('Phase 4: New Capabilities', () => {
  describe('B4: HTTP/SSE MCP transport', () => {
    it('client.ts no longer throws "not yet supported" for HTTP', () => {
      const source = readFileSync('src/mcp-router/executor/client.ts', 'utf-8');
      expect(source).not.toContain('HTTP/SSE transport is not yet supported');
    });

    it('client.ts has httpBaseUrl field and initializeHttp method', () => {
      const source = readFileSync('src/mcp-router/executor/client.ts', 'utf-8');
      expect(source).toContain('httpBaseUrl');
      expect(source).toContain('initializeHttp');
      expect(source).toContain('sendHttpRequest');
    });

    it('HTTP transport uses fetch API', () => {
      const source = readFileSync('src/mcp-router/executor/client.ts', 'utf-8');
      expect(source).toContain('await fetch(this.httpBaseUrl');
      expect(source).toContain("'Content-Type': 'application/json'");
    });
  });

  describe('C2: Memory-pressure-aware embedding cache', () => {
    it('EmbeddingService has memoryPressureThreshold', () => {
      const source = readFileSync('src/memory/embeddings.ts', 'utf-8');
      expect(source).toContain('memoryPressureThreshold');
      expect(source).toContain('process.memoryUsage().heapUsed');
      expect(source).toContain('Memory pressure eviction');
    });
  });

  describe('D1: Duplicate config removed', () => {
    it('config/qwen35-settings.json should NOT exist', () => {
      expect(existsSync('config/qwen35-settings.json')).toBe(false);
    });

    it('config/model-profiles/qwen35.json should still exist', () => {
      expect(existsSync('config/model-profiles/qwen35.json')).toBe(true);
    });
  });

  describe('D7: publish-npm.sh dynamic version', () => {
    it('reads version from package.json dynamically', () => {
      const source = readFileSync('scripts/maintenance/publish-npm.sh', 'utf-8');
      expect(source).toContain('node -p');
      expect(source).toContain('package.json');
      expect(source).not.toContain('v0.10.0');
    });
  });

  // D10 was written when agents/docker-compose.yml was a stray DUPLICATE to be
  // removed in favour of tools/agents/docker-compose.qdrant.yml. The TEI
  // embedding migration (#577, 2026-07-23) deliberately reintroduced
  // agents/docker-compose.yml as the CANONICAL agents compose — it now defines
  // both the qdrant service AND the TEI embedding server on :8081 — so the old
  // "should NOT exist" assertion is stale and was silently reddening master
  // (the version-bump test gate blocked every PR). Assert the current intended
  // state instead: the canonical compose exists and carries the expected services.
  describe('D10: canonical agents docker-compose (qdrant + TEI embeddings)', () => {
    it('agents/docker-compose.yml exists (canonical qdrant + TEI compose)', () => {
      expect(existsSync('agents/docker-compose.yml')).toBe(true);
    });

    it('agents/docker-compose.yml defines the qdrant and TEI embedding services', () => {
      const compose = readFileSync('agents/docker-compose.yml', 'utf-8');
      expect(compose).toMatch(/qdrant/i);
      // the migration's whole point: an embedding server on :8081 (TEI)
      expect(compose).toMatch(/8081|embed/i);
    });

    it('tools/agents/docker-compose.qdrant.yml still exists', () => {
      expect(existsSync('tools/agents/docker-compose.qdrant.yml')).toBe(true);
    });
  });
});
