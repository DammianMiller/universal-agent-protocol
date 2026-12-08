/**
 * `uap memory recall-health` — the loud-degradation probe (loss 12 remediation,
 * COMPARISON.md option 12:A).
 *
 * The semantic tier can silently fall back to keyword recall; query time
 * labels it but session start does not see it. This subcommand is the
 * machine-consumable surface: banner on stdout, exit 1 when degraded, quiet
 * when healthy — exactly what templates/hooks/session-start.sh consumes.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const probeMock = vi.hoisted(() => vi.fn());
const bannerMock = vi.hoisted(() => vi.fn());
const recordMock = vi.hoisted(() => vi.fn());

vi.mock('../../src/memory/recall-health.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/memory/recall-health.js')>();
  return {
    ...actual,
    probeRecallHealth: probeMock,
    formatRecallBanner: bannerMock,
    recordRecallHealthEvent: recordMock,
  };
});

import { memoryCommand } from '../../src/cli/memory.js';

const HEALTHY = {
  shortTermDb: 'ok' as const,
  shortTermDbPath: '/tmp/short_term.db',
  qdrant: 'ok' as const,
  qdrantEndpoint: 'http://localhost:6333',
  embeddings: 'ok' as const,
  activeEmbeddingProvider: 'llama-cpp',
  degraded: [],
};

const DEGRADED = {
  ...HEALTHY,
  qdrant: 'unreachable' as const,
  embeddings: 'fallback' as const,
  activeEmbeddingProvider: 'tfidf-enhanced',
  degraded: [
    { component: 'qdrant', state: 'unreachable', detail: 'semantic long-term search skipped' },
    { component: 'embeddings', state: 'fallback', detail: "active provider 'tfidf-enhanced'" },
  ],
};

describe('memory recall-health command', () => {
  let proj: string;
  let out: string[];
  let priorExit: NodeJS.Process['exitCode'];

  beforeEach(() => {
    proj = mkdtempSync(join(tmpdir(), 'uap-recall-health-'));
    priorExit = process.exitCode;
    process.exitCode = 0;
    out = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      out.push(args.map(String).join(' '));
    });
    probeMock.mockReset();
    recordMock.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = priorExit;
    rmSync(proj, { recursive: true, force: true });
  });

  it('exits 1 and prints the banner when the semantic tier is degraded', async () => {
    probeMock.mockResolvedValue(DEGRADED);
    bannerMock.mockReturnValue(['⚠ Memory recall is degraded:', '    qdrant: unreachable']);
    await memoryCommand('recall-health', { quiet: true });
    expect(out.some((l) => l.includes('⚠ Memory recall is degraded'))).toBe(true);
    expect(process.exitCode).toBe(1);
    expect(recordMock).toHaveBeenCalledTimes(1);
  });

  it('prints nothing and exits clean when healthy with --quiet', async () => {
    probeMock.mockResolvedValue(HEALTHY);
    await memoryCommand('recall-health', { quiet: true });
    expect(out).toEqual([]);
    expect(process.exitCode).toBe(0);
    expect(recordMock).not.toHaveBeenCalled();
  });

  it('names the healthy state in non-quiet mode', async () => {
    probeMock.mockResolvedValue(HEALTHY);
    await memoryCommand('recall-health', {});
    expect(out.join('\n')).toMatch(/Memory recall healthy/);
    expect(process.exitCode).toBe(0);
  });

  it('the session-start hook consumes the quiet probe for a [RECALL] banner', () => {
    // The template must call the quiet probe (banner-only output, fail-open)
    // so degraded recall is visible in injected context, not just at query time.
    const tpl = readFileSync(
      join(process.cwd(), 'templates', 'hooks', 'session-start.sh'),
      'utf-8'
    );
    expect(tpl).toContain('uap memory recall-health --quiet');
    expect(tpl).toContain('[RECALL]');
    // Fail-open: the probe runs in a subshell that can never abort startup.
    expect(tpl).toMatch(/\|\| true/);
  });

  it('ships the quiet flag end to end (cli.ts wires --quiet into MemoryOptions)', () => {
    const cli = readFileSync(join(process.cwd(), 'src', 'bin', 'cli.ts'), 'utf-8');
    expect(cli).toContain("new Command('recall-health')");
    expect(cli).toContain("'--quiet'");
  });

  it('the template file exists where the hook installer copies it from', () => {
    expect(existsSync(join(process.cwd(), 'templates', 'hooks', 'session-start.sh'))).toBe(true);
  });
});
