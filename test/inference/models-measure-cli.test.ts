/**
 * `uap models measure` (src/cli/models.ts) — the KV-resident resolution at
 * the measurement boundary. Pinned to the live 2026-11-13 incident: the
 * edge0-strata engine template sets no --kv-resident, the backend reports
 * engine.kv_resident 0, and the raw write produced a machine-local registry
 * that failed its own positive-number validation on every later models
 * command. These tests never touch the network, the GPU, or systemd.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { modelsCommand, resolveKvResidentCells } from '../../src/cli/models.js';
import { loadModelRegistry } from '../../src/placement/registry.js';

// System probes are stubbed for the whole file: measure fails closed without
// a resident backend, and the fixtures stand in for one (port listener pid
// 4242 holding 21268 MiB with 44364 MiB host RSS — the real edge0 numbers).
// probeState is mutable so the multi-GPU tests can install per-device shares
// and card stats without a second module-mock layer.
const probeState = vi.hoisted(() => ({
  computeTotal: 21268 as number | null,
  sharesByIndex: new Map<number, number>(),
  statsByIndex: new Map<number, { total_mib?: number; free_mib?: number }>(),
}));
vi.mock('../../src/placement/probes.js', () => ({
  gpuComputeMiB: () => probeState.computeTotal,
  gpuComputeMiBByIndex: () => probeState.sharesByIndex,
  gpuStatsByIndex: () => probeState.statsByIndex,
  hostRssMiB: () => 44364,
  hostTotalMiB: () => null,
  listeningPortPid: () => 4242,
  unitCgroupPids: () => null,
  unitMainPid: () => null,
  isUnitActive: () => false,
}));
const resetProbeState = (): void => {
  probeState.computeTotal = 21268;
  probeState.sharesByIndex = new Map();
  probeState.statsByIndex = new Map();
};

let dir: string;
const realFetch = globalThis.fetch;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'models-measure-cli-'));
});
afterAll(() => {
  globalThis.fetch = realFetch;
  rmSync(dir, { recursive: true, force: true });
});
afterEach(() => {
  globalThis.fetch = realFetch;
  resetProbeState();
  vi.restoreAllMocks();
});

// The live edge0-145B /metrics engine block, verbatim shape: kv_resident 0
// because the template never splits the pool — the whole 131072 stays resident.
const EDGE0_METRICS = {
  engine: {
    model: 'edge0_145b',
    max_context: 131072,
    context: 131072,
    kv: 'int8',
    kv_resident: 0,
    vram_free_mib: 999,
    version: '0.1.44',
  },
  live: { state: 'idle', phase: 'idle', prompt_tokens: 0 },
};

// A split-pool engine for the passthrough cases: 32768 resident of a 131072
// pool — the reading must survive, never be inflated to the full pool.
const SPLIT_METRICS = {
  ...EDGE0_METRICS,
  engine: { ...EDGE0_METRICS.engine, model: 'edge0_145b_split', kv_resident: 32768 },
};

function stubMetrics(doc: unknown): void {
  globalThis.fetch = vi.fn(async () =>
    ({ ok: true, status: 200, json: async () => doc }) as unknown as typeof fetch,
  );
}

/** An unmeasured registry the backend's model id maps to unambiguously.
 * Each call gets its own subdir so real-write tests never leave a local
 * registry behind for a later dry-run assertion to trip over. */
function writeRegistryFixture(name = 'fx'): { repoPath: string; localPath: string } {
  const sub = join(dir, name);
  mkdirSync(sub, { recursive: true });
  const repoPath = join(sub, 'repo.json');
  const localPath = join(sub, 'local.json');
  writeFileSync(repoPath, JSON.stringify({
    version: 1,
    devices: { gpu0: { kind: 'gpu' }, cpu0: { kind: 'cpu' } },
    models: {
      'edge0-145b': {
        display: 'Edge0 145B',
        advertises: ['edge0_145b', 'edge0_145b_split'],
        configs: {
          q3k: {
            status: 'unmeasured',
            files: [{ path: join(dir, 'model.gguf'), repo: 'Edge0-AI/Edge0', bytes: 3 }],
          },
        },
      },
    },
  }));
  return { repoPath, localPath };
}

type LocalDoc = { models: Record<string, { configs: Record<string, Record<string, unknown>> }> };
const readLocal = (p: string): LocalDoc => JSON.parse(readFileSync(p, 'utf-8')) as LocalDoc;

describe('resolveKvResidentCells — the zero-kv fallback', () => {
  it('resolves a present-but-zero kv_resident to the full pool (engine accounts no resident subset)', () => {
    // The live edge0 case: writing the raw 0 produced
    // "kv_resident_cells: Number must be greater than 0" on every later
    // models command. The pool size is the truthful reading.
    expect(resolveKvResidentCells(0, 131072)).toBe(131072);
  });

  it('passes a positive resident subset through unchanged — never inflates it to the pool', () => {
    expect(resolveKvResidentCells(32768, 131072)).toBe(32768);
    expect(resolveKvResidentCells(1, 4096)).toBe(1);
  });
});

describe('models measure (CLI) — kv_resident 0 from a live backend', () => {
  it('records the pool as the resident KV and writes a registry that reloads clean', async () => {
    const { repoPath, localPath } = writeRegistryFixture('pool');
    stubMetrics(EDGE0_METRICS);
    const code = await modelsCommand('measure', { repoPath, localPath, endpoint: 'http://127.0.0.1:8080' });
    expect(code).toBe(0);

    const local = readLocal(localPath);
    const cfg = local.models['edge0-145b'].configs['q3k'];
    expect(cfg.kv_resident_cells).toBe(131072);
    expect(cfg.context_pool_cells).toBe(131072);
    expect(cfg.resident_gpu_mib).toBe(21268);
    expect(cfg.host_rss_mib).toBe(44364);
    // The regression this file pins: the machine-local registry must load
    // with ZERO errors — the old raw write poisoned every later command.
    const reloaded = loadModelRegistry(dir, { repoPath, localPath });
    expect(reloaded.errors).toEqual([]);
  });

  it('keeps a split-pool engine\'s real subset instead of the pool fallback', async () => {
    const { repoPath, localPath } = writeRegistryFixture('split');
    stubMetrics(SPLIT_METRICS);
    const code = await modelsCommand('measure', { repoPath, localPath, endpoint: 'http://127.0.0.1:8080' });
    expect(code).toBe(0);
    const q3k = readLocal(localPath).models['edge0-145b'].configs['q3k'];
    expect(q3k.kv_resident_cells).toBe(32768);
    expect(loadModelRegistry(dir, { repoPath, localPath }).errors).toEqual([]);
  });

  it('dry-run resolves and prints the fallback without writing anything', async () => {
    const { repoPath, localPath } = writeRegistryFixture('dryrun');
    stubMetrics(EDGE0_METRICS);
    const code = await modelsCommand('measure', { repoPath, localPath, dryRun: true });
    expect(code).toBe(0);
    expect(existsSync(localPath)).toBe(false);
  });

  it('keeps a config-level vision pin through the measured write (text-only arm of a vision family)', async () => {
    // The 035 regression: the measured write REPLACES the local overlay
    // entry wholesale (local wins the merge), so an identity allowlist
    // that omitted `vision` would drop a config-level "none" and let the
    // family's declaration win — image requests would forward into the
    // text-only arm's silent drop. The measured entry must carry the
    // capability the config declared, exactly like unit/files/note.
    const { repoPath, localPath } = writeRegistryFixture('vision-pin');
    writeFileSync(repoPath, JSON.stringify({
      version: 1,
      devices: { gpu0: { kind: 'gpu' }, cpu0: { kind: 'cpu' } },
      models: {
        'inkling2': {
          display: 'Inkling 2 Mini',
          advertises: ['Inkling 2 Mini'],
          vision: 'dynamic',
          configs: {
            'squid-fp8': {
              status: 'unmeasured',
              vision: 'none',
              files: [{ path: join(dir, 'model.safetensors'), repo: 'thinkingmachines/Inkling-2-Mini', bytes: 3 }],
            },
          },
        },
      },
    }));
    stubMetrics({
      engine: {
        model: 'Inkling 2 Mini',
        max_context: 524288,
        context: 524288,
        kv: 'q4',
        kv_resident: 524288,
        vram_free_mib: 999,
        version: 'squid5090',
      },
    });
    const code = await modelsCommand('measure', { repoPath, localPath, endpoint: 'http://127.0.0.1:8080' });
    expect(code).toBe(0);
    const cfg = readLocal(localPath).models['inkling2'].configs['squid-fp8'];
    expect(cfg.vision).toBe('none');
    expect(cfg.kv_resident_cells).toBe(524288);
    expect(loadModelRegistry(dir, { repoPath, localPath }).errors).toEqual([]);
  });

  it('a zero kv_resident_cells in the local registry is what breaks loading — the reason the fallback exists', () => {
    const { repoPath, localPath } = writeRegistryFixture('zero');
    // The OLD behavior's write: the raw engine reading, zero and all.
    writeFileSync(localPath, JSON.stringify({
      version: 1,
      models: {
        'edge0-145b': {
          display: 'Edge0 145B',
          configs: {
            q3k: {
              engine: 'edge0-strata',
              resident_gpu_mib: 21268,
              host_rss_mib: 44364,
              context_pool_cells: 131072,
              kv_resident_cells: 0,
              kv_kind: 'int8',
              measured_at: '2026-11-13T00:00:00.000Z',
              measured_on: 'gpu0',
            },
          },
        },
      },
    }));
    const reloaded = loadModelRegistry(dir, { repoPath, localPath });
    expect(reloaded.errors.some((e) => e.includes('kv_resident_cells'))).toBe(true);
  });

  it('splits a cross-GPU residency per device — reserve math per card, never the whole sum on one', async () => {
    // The live qwen4 shape (2026-12-30): CUDA_VISIBLE_DEVICES=0,1, 12750 MiB
    // on gpu0 and 26656 on gpu1. Before the split, the whole 39406 was
    // attributed to the measured_on device, whose reserve then clamped to 0
    // and whose free space read as phantom — the ledger invited a second
    // residency onto a card that had none.
    const { repoPath, localPath } = writeRegistryFixture('multigpu');
    writeFileSync(repoPath, JSON.stringify({
      version: 1,
      devices: { gpu0: { kind: 'gpu' }, gpu1: { kind: 'gpu' }, cpu0: { kind: 'cpu' } },
      models: {
        'edge0-145b': {
          display: 'Edge0 145B',
          advertises: ['edge0_145b'],
          configs: {
            q3k: {
              status: 'unmeasured',
              files: [{ path: join(dir, 'model.gguf'), repo: 'Edge0-AI/Edge0', bytes: 3 }],
            },
          },
        },
      },
    }));
    probeState.computeTotal = 39406;
    probeState.sharesByIndex = new Map([[0, 12750], [1, 26656]]);
    probeState.statsByIndex = new Map([
      [0, { total_mib: 32607, free_mib: 19357 }],
      [1, { total_mib: 32607, free_mib: 5951 }],
    ]);
    stubMetrics(EDGE0_METRICS);
    const code = await modelsCommand('measure', { repoPath, localPath, endpoint: 'http://127.0.0.1:8080' });
    expect(code).toBe(0);

    const local = readLocal(localPath) as unknown as LocalDoc & {
      devices: Record<string, { total_mib: number; reserved_mib: number }>;
    };
    const cfg = local.models['edge0-145b'].configs['q3k'];
    expect(cfg.resident_gpu_mib).toBe(39406);
    expect(cfg.resident_by_device).toEqual({ gpu0: 12750, gpu1: 26656 });
    // gpu0: 32607 − 19357 free − 12750 share = 500 desktop MiB reserved.
    expect(local.devices.gpu0.total_mib).toBe(32607);
    expect(local.devices.gpu0.reserved_mib).toBe(500);
    // gpu1: 32607 − 5951 − 26656 clamps at zero — the card is exactly full,
    // and that truth must reach the ledger instead of a phantom free value.
    expect(local.devices.gpu1.reserved_mib).toBe(0);
    const reloaded = loadModelRegistry(dir, { repoPath, localPath });
    expect(reloaded.errors).toEqual([]);
  });

  it('writes facts for every touched card even when measured_on names another', async () => {
    // A backend can hold memory only on a card the --device flag does not
    // name (or the registry's first-gpu default misses). Facts follow the
    // residency, and a card without probe stats is skipped — never guessed.
    const { repoPath, localPath } = writeRegistryFixture('touched');
    writeFileSync(repoPath, JSON.stringify({
      version: 1,
      devices: { gpu0: { kind: 'gpu' }, gpu1: { kind: 'gpu' }, cpu0: { kind: 'cpu' } },
      models: {
        'edge0-145b': {
          display: 'Edge0 145B',
          advertises: ['edge0_145b'],
          configs: {
            q3k: {
              status: 'unmeasured',
              files: [{ path: join(dir, 'model.gguf'), repo: 'Edge0-AI/Edge0', bytes: 3 }],
            },
          },
        },
      },
    }));
    probeState.computeTotal = 21268;
    probeState.sharesByIndex = new Map([[1, 21268]]);
    probeState.statsByIndex = new Map([[1, { total_mib: 32607, free_mib: 11339 }]]);
    stubMetrics(EDGE0_METRICS);
    const code = await modelsCommand('measure', { repoPath, localPath, endpoint: 'http://127.0.0.1:8080' });
    expect(code).toBe(0);

    const local = readLocal(localPath) as unknown as LocalDoc & {
      devices: Record<string, { reserved_mib: number }>;
    };
    // 32607 − 11339 − 21268 = 0: the residency is the card's whole story.
    expect(local.devices.gpu1.reserved_mib).toBe(0);
    expect(local.devices.gpu0).toBeUndefined();
    expect(loadModelRegistry(dir, { repoPath, localPath }).errors).toEqual([]);
  });
});
