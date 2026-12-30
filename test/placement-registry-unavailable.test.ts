/**
 * The mis-rooted-controller incident (2026-12-30): a `uap dashboard serve`
 * launched from a directory without config/model-registry.json served an
 * EMPTY fleet — the loader fail-closed silently (0 models, errors: []) —
 * and every gated id parked as `unknown_model`, sending the operator to
 * chase model ids that were never the problem. These tests pin the three
 * behaviors the fix ships:
 *   1. a missing REPO registry file is LOUD (errors non-empty) even when a
 *      well-formed local overlay exists — the overlay is discarded with it;
 *   2. an unhealthy registry parks as `registry_unavailable` (never
 *      `unknown_model`) and the pending entry carries the path + loader
 *      errors as its detail;
 *   3. a local-only model (basalt-qwen4, the incident's real shape)
 *      survives the repo+local merge and its advertised wire id resolves.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterAll, describe, expect, it } from 'vitest';
import { getPlacementAdmit, resetColdProbeForTests } from '../src/dashboard/placement-routes.js';
import { loadModelRegistry } from '../src/placement/registry.js';
import type { ModelRegistry } from '../src/placement/registry.js';
import { loadLedger, withLedger, type LedgerResident } from '../src/placement/ledger.js';

const LANGLEAK = 'Qwen4-35B-A3B-langleak-fix';

function writeRepo(dir: string, models: ModelRegistry['models']): string {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'model-registry.json');
  writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      devices: { gpu0: { kind: 'gpu', total_mib: 32607, reserved_mib: 512 } },
      models,
    }),
  );
  return file;
}

// The incident's real overlay: basalt-qwen4 exists ONLY in ~/.uap's local
// file (written by the measure pass), advertising the LoRA wire id.
const qwen4Overlay = {
  version: 1,
  models: {
    'basalt-qwen4': {
      display: 'Qwen4-35B-A3B',
      engine: 'basalt',
      endpoint: 'http://127.0.0.1:8080',
      unit: 'uap-basalt-qwen4-server',
      advertises: ['Qwen4-35B-A3B', LANGLEAK],
      configs: {
        nvfp4: {
          engine: 'basalt',
          unit: 'uap-basalt-qwen4-server',
          resident_gpu_mib: 39406,
          host_rss_mib: 28203,
          context_pool_cells: 262144,
          kv_resident_cells: 262144,
          kv_kind: 'int8',
          measured_at: '2026-12-30T05:09:08Z',
          measured_on: 'gpu0',
        },
      },
    },
  },
};

function seedDeviceFacts(ledgerPath: string): void {
  withLedger(ledgerPath, (l) => {
    l.devices = {
      gpu0: { kind: 'gpu', total_mib: 32607, free_mib: 400, reserved_mib: 512, source: 'nvidia-smi' },
      cpu0: { kind: 'cpu', total_mib: 182000, free_mib: 76000, reserved_mib: 8192, source: 'MemAvailable' },
    };
  });
}

describe('placement registry unavailability (mis-rooted dashboard incident)', () => {
  let dir: string;
  const tmp = (): string => {
    dir ??= mkdtempSync(join(tmpdir(), 'placement-reg-unavail-'));
    return dir;
  };
  afterAll(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('a missing repo registry file is LOUD even when a valid local overlay exists', () => {
    const root = tmp();
    const overlayPath = join(root, 'overlay.json');
    writeFileSync(overlayPath, JSON.stringify(qwen4Overlay));
    // The repo file is never written — the mis-rooted shape. The overlay
    // alone must NOT silence it: an empty fleet that claims health is the
    // exact failure that parked every model as unknown_model.
    const result = loadModelRegistry(root, {
      repoPath: join(root, 'config', 'model-registry.json'),
      localPath: overlayPath,
    });
    expect(result.registry.models).toEqual({});
    expect(result.errors.length).toBeGreaterThan(0);
    expect(result.errors.join(' ')).toContain('missing');
    expect(result.errors.join(' ')).toContain('model-registry.json');
  });

  it('an unhealthy registry parks registry_unavailable (never unknown_model) and the pending entry carries the diagnostic', () => {
    resetColdProbeForTests();
    const root = tmp();
    const repoPath = join(root, 'elsewhere', 'config', 'model-registry.json');
    const unhealthy = {
      registry: { version: 1, devices: {}, models: {} } as ModelRegistry,
      repoPath,
      localPath: join(root, 'overlay.json'),
      measuredFrom: new Map<string, 'repo' | 'local'>(),
      errors: [`${repoPath}: missing — no config/model-registry.json declares the fleet shape here`],
    };
    const ledgerPath = join(root, 'placement.json');
    seedDeviceFacts(ledgerPath);
    const answer = getPlacementAdmit(
      root,
      { model_id: LANGLEAK, client: 'byok', session: 's1', cells: 4096 },
      { loaded: unhealthy, ledgerPath },
    );
    expect(answer.decision).toBe('park');
    expect(answer.reason).toBe('registry_unavailable');
    const pending = loadLedger(ledgerPath).pending;
    expect(pending).toHaveLength(1);
    expect(pending[0]!.reason).toBe('registry_unavailable');
    expect(pending[0]!.detail).toContain(repoPath);
    expect(pending[0]!.detail).toContain('missing');
  });

  it('a local-only model survives the merge and its advertised wire id resolves (the incident shape, healthy)', () => {
    const root = tmp();
    const repoPath = writeRepo(join(root, 'config'), {
      'basalt-fn': {
        display: 'Qwen3.8-Flash-Next',
        engine: 'basalt',
        unit: 'uap-basalt-fn-bf16ple-server',
        endpoint: 'http://127.0.0.1:8080',
        advertises: ['qwen3.8-flash-next-bf16-engram-basalt'],
        configs: {
          'bf16-engram-basalt': {
            engine: 'basalt',
            unit: 'uap-basalt-fn-bf16ple-server',
            resident_gpu_mib: 28406,
            host_rss_mib: 60740,
            context_pool_cells: 262144,
            kv_resident_cells: 262144,
            kv_kind: 'int8',
            measured_at: '2026-11-25T04:14:42Z',
            measured_on: 'gpu0',
          },
        },
      },
    });
    const overlayPath = join(root, 'overlay.json');
    writeFileSync(overlayPath, JSON.stringify(qwen4Overlay));
    const result = loadModelRegistry(root, { repoPath, localPath: overlayPath });
    expect(result.errors).toEqual([]);
    const q4 = result.registry.models['basalt-qwen4'];
    expect(q4).toBeDefined();
    expect(q4!.advertises).toContain(LANGLEAK);
    expect(result.measuredFrom.get('basalt-qwen4/nvfp4')).toBe('local');

    // And the merged registry RESOLVES the wire id end-to-end: with the
    // qwen4 arm resident, the LoRA id forwards — never unknown_model.
    resetColdProbeForTests();
    const ledgerPath = join(root, 'placement.json');
    const resident: LedgerResident = {
      model: 'basalt-qwen4',
      config: 'nvfp4',
      device: 'gpu0',
      endpoint: 'http://127.0.0.1:8080',
      unit: 'uap-basalt-qwen4-server',
      state: 'hot',
      holders: [],
      since: new Date().toISOString(),
    };
    seedDeviceFacts(ledgerPath);
    withLedger(ledgerPath, (l) => {
      l.residents.push(resident);
    });
    const answer = getPlacementAdmit(
      root,
      { model_id: LANGLEAK, client: 'byok', session: 's2', cells: 4096 },
      { loaded: result, ledgerPath },
    );
    expect(answer.decision).toBe('forward');
  });
});
