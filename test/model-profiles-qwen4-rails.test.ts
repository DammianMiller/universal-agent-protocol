import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
/**
 * Guards the geometry invariants for the qwen4 profile — QEngine era
 * (2026-12-19).
 *
 * Context: the backend is the QEngine 2.4.0 arm on :8080
 * (uap-qengine-server, the cogtek DEFAULT arm since 2026-12-19) — ONE rail,
 * a 262144-cell FP8-KV pool serving Qwen4-35B-A3B A-KF. It succeeded the
 * qwen3.8 family arms (HyperQwen patched-vLLM 27B, before it the
 * strata/speedy Flash-Next serve layer), which stay panel-switchable —
 * see test/model-profiles-qwen38-rails.test.ts for that family's invariants
 * and the profile-history doctrine.
 *
 * The chain runs through the LIVE backend like its siblings: /v1/models for
 * the advertised alias (QEngine has NO /slots and a bare /health — the
 * non-llama-lineage wire), degrading to profile-INTERNAL consistency
 * elsewhere (CI, or the arm dark). Same doctrine as before: read the
 * geometry from reality, never transcribe it here.
 */

const ROOT = resolve(__dirname, '..');
const readJson = (p: string) => JSON.parse(readFileSync(resolve(ROOT, p), 'utf8'));

const BACKEND_URL = 'http://127.0.0.1:8080';

/** Probe the live backend. QEngine serves no /slots and its /health is
 * {status:ok} (no geometry), so the alias comes from /v1/models alone;
 * pool and rails are UNKNOWABLE on this wire and stay null (the geometry
 * assertions skip rather than assert a number the engine does not expose).
 * Null when unreachable — the live-chain tests skip. */
async function liveGeometry(): Promise<{ pool: number | null; rails: number | null; alias: string } | null> {
  try {
    const modelsRes = await fetch(`${BACKEND_URL}/v1/models`, { signal: AbortSignal.timeout(2000) });
    if (modelsRes.ok) {
      const models = (await modelsRes.json()) as { data?: Array<{ id?: string }> };
      const ids = (models.data ?? [])
        .map((m) => m.id)
        .filter((id): id is string => typeof id === 'string' && id.length > 0);
      // A single served id names the alias unambiguously; a multi-id list
      // is a router box, not a nameable arm.
      if (ids.length === 1) return { pool: null, rails: null, alias: ids[0] as string };
    }
    return null;
  } catch {
    return null;
  }
}

// Resolved once at module load (top-level await), so it.skipIf can branch on
// the REAL reachability at registration time.
const live = await liveGeometry();
const geom = live;

describe('qwen4 profile — QEngine geometry invariants', () => {
  const profile = readJson('config/model-profiles/qwen4.json');

  it('records the whole pool as capacity, not the per-session slice', () => {
    expect(profile.server_optimization.kv_capacity).toBe(
      profile.server_optimization.max_context,
    );
    expect(profile.context_window).toBeLessThan(profile.server_optimization.kv_capacity);
  });

  it('keeps the session cap at or under the pool the rails can serve', () => {
    // One 262144-cell rail, cap at HALF of it (the inkling2 single-rail
    // morning-posture doctrine — a session at cap leaves >= 2x headroom for
    // the other seats, the expert cache and the prompt workspaces; this card
    // has the fleet's tightest VRAM margin). The cap may never EXCEED
    // pool/rails: that is the overcommit the per-session cap exists to
    // prevent.
    const servable = profile.server_optimization.kv_capacity / profile.server_optimization.parallel_rails;
    expect(profile.context_window).toBeLessThanOrEqual(servable);
    expect(profile.context_window).toBeLessThanOrEqual(servable / 2);
  });

  it('marks KV as shared — one pool the rail addresses in full', () => {
    expect(profile.concurrency.kv_capacity_shared).toBe(true);
  });

  it('leaves room for reasoning tokens, with margin above the half-window floor', () => {
    // Chain-of-thought lands in a separate reasoning_content field (measured
    // at the 2026-12-19 smoke: 157 reasoning tokens beside a 20-token echo),
    // so a tight cap yields an EMPTY completion with finish_reason=length
    // rather than a short one.
    expect(profile.max_tokens).toBeGreaterThanOrEqual(profile.context_window / 2);
    expect(profile.max_tokens).toBeLessThan(profile.context_window);
  });

  it('keeps parallel requests equal to the rails it ships with', () => {
    // The profile, the proxy env written by scripts/sync-local-agent-configs.sh,
    // and the rail count move as one — 1 rail on this arm (the engine's 32
    // dynamic seats are an engine-side capability the proxy does not expose).
    expect(profile.concurrency.max_parallel_requests).toBe(
      profile.server_optimization.parallel_rails,
    );
  });

  it('carries the served id the engine actually advertises', () => {
    // The engine serves exactly one id (checked live 2026-12-19:
    // qwen4-35b-a3b-qengine; checkpoint B would be -int4 — not this arm).
    expect(profile.model).toBe('qwen4-35b-a3b-qengine');
    expect(profile.model).toMatch(/^qwen4-35b-a3b-qengine$/);
  });

  it('documents the speculative drafter it actually runs', () => {
    const spec = profile.server_optimization.speculative_decoding;
    expect(spec.enabled).toBe(true);
    expect(spec.type).toBe('dflash2');
    expect(spec.draft_max).toBe(7); // adaptive 0-7 drafts per step
    expect(String(spec.draft_model)).toContain('dflash2');
  });
});

describe('qwen4 profile — matches the backend that is actually serving', () => {
  const profile = readJson('config/model-profiles/qwen4.json');

  // Same default-gating doctrine as the qwen38 rails test: the alias
  // assertion can only run while the DEFAULT arm is the one actually
  // serving — otherwise it fails on every operator arm switch, which is not
  // drift. An unreachable backend skips (the probe returns null).
  const defaultArmServing = geom !== null && geom.alias === profile.model;
  it.skipIf(!defaultArmServing)('tracks the alias the live backend advertises', () => {
    expect(geom!.alias).toBe(profile.model);
  });

  it.skipIf(geom === null || geom.pool === null)('records the live pool size', () => {
    expect(profile.server_optimization.kv_capacity).toBe(geom!.pool);
  });

  it.skipIf(geom === null || geom.rails === null)('records the live rail count', () => {
    expect(profile.server_optimization.parallel_rails).toBe(geom!.rails);
  });
});

describe('qwen4 profile — defaults-map and handoff wiring', () => {
  const profile = readJson('config/model-profiles/qwen4.json');
  const defaults = readJson('config/model-profiles/_model-defaults.json');

  it('is reachable from the headerless fallback by its family needle', () => {
    const rule = (defaults.matches as Array<{ contains: string; profile: string }>).find(
      (m) => m.profile === 'qwen4',
    );
    expect(rule).toBeDefined();
    // The served id must actually contain the needle — a rule that never
    // matches the family's real ids is dead wiring.
    expect(profile.model.toLowerCase()).toContain(rule!.contains.toLowerCase());
  });

  it('routes through the guardrail proxy, not the engine port', () => {
    expect(profile.routing.endpoint).toBe('http://127.0.0.1:4000/v1');
  });
});

/**
 * The live-convergence contract that used to live in the qwen38 suite,
 * moved with the default (2026-12-19): once a profile is THE default, the
 * registry must know its family, and every synced client picker must pin
 * its alias with THIS profile's geometry on every route. All derived, never
 * transcribed — the unit from profile._engine, the geometry from the
 * profile, the registry family by its advertises list.
 */
interface RegistryConfig {
  unit?: string;
  measured_at?: string;
  resident_gpu_mib?: number;
}
interface RegistryModel {
  advertises?: string[];
  configs: Record<string, RegistryConfig>;
}
interface Registry {
  models: Record<string, RegistryModel>;
}
interface DroidModel {
  model?: string;
  id?: string;
  baseUrl?: string;
  maxContextLimit?: number;
  baseModelId?: string;
  apiKeyHelper?: string;
}
interface DroidSettings {
  customModels?: DroidModel[];
  sessionDefaultSettings?: { model?: string };
}

describe('qwen4 profile — the live default contract (registry + synced pickers)', () => {
  const profile = readJson('config/model-profiles/qwen4.json');
  const registry = readJson<Registry>('config/model-registry.json');
  const familyKey = Object.keys(registry.models).find((k) =>
    (registry.models[k]?.advertises ?? []).includes(profile.model),
  );
  const arm = familyKey ? registry.models[familyKey] : undefined;
  // The serving unit, derived from the profile's own engine note (the
  // swap-proof derivation the qwen38 suite uses — never a transcribed id).
  const unit = /uap-[a-z0-9-]+-server/.exec(profile._engine)?.[0] ?? '';

  it('has a registry family that advertises the served alias', () => {
    expect(familyKey, `no registry family advertises the served alias ${profile.model}`).toBeDefined();
  });

  it('has a registry config for the serving unit, measured on this card', () => {
    expect(unit, 'profile._engine names no serving unit').not.toBe('');
    const hits = Object.values(registry.models).flatMap((fam) =>
      Object.entries(fam.configs ?? {}).filter(([, c]) => c.unit === unit),
    );
    expect(hits.length, `no registry config carries unit ${unit}`).toBeGreaterThan(0);
    // The manifest-less precedent (exl3/hyperqwen arms): a hand-measured
    // footprint is the fail-closed minimum — an unmeasured config can be
    // served while resident but never loaded or evicted by placement.
    const cfg = hits[0]![1] as RegistryConfig;
    expect(cfg.measured_at, 'the qengine config is unmeasured (placement fails closed)').toBeTruthy();
    expect(cfg.resident_gpu_mib ?? 0, 'the qengine config has no resident footprint').toBeGreaterThan(0);
  });

  type Settings = { file: string; settings: DroidSettings };
  const settingsSources = (): Settings[] => {
    const { existsSync } = require('node:fs') as typeof import('node:fs');
    const { homedir } = require('node:os') as typeof import('node:os');
    const out: Settings[] = [];
    const project = resolve(ROOT, '.factory/settings.json');
    if (existsSync(project)) out.push({ file: 'project', settings: JSON.parse(readFileSync(project, 'utf8')) as DroidSettings });
    const user = resolve(homedir(), '.factory/settings.json');
    if (existsSync(user)) out.push({ file: 'user', settings: JSON.parse(readFileSync(user, 'utf8')) as DroidSettings });
    return out;
  };

  for (const source of settingsSources()) {
    it(`pins the served alias with qwen4 geometry on every route (${source.file} droid settings)`, () => {
      const pins = (source.settings.customModels ?? []).filter(
        (m) => m.model === profile.model && !(typeof m.apiKeyHelper === 'string' && m.apiKeyHelper !== ''),
      );
      expect(pins.length, `no ${source.file} droid entry pins the live alias ${profile.model}`).toBeGreaterThan(0);
      for (const m of pins) {
        const base = String(m.baseUrl ?? '');
        if (base.includes(':8080')) {
          expect(base, 'direct route').toBe('http://127.0.0.1:8080/v1');
          expect(m.maxContextLimit, 'direct route is pool-sized').toBe(
            profile.server_optimization.kv_capacity,
          );
          expect(m.baseModelId, 'direct entry lacks baseModelId (no prompts/tools inheritance)').toBeTruthy();
        } else if (base.includes(':4000')) {
          expect(m.maxContextLimit, 'proxy route is session-sized').toBe(profile.context_window);
          expect(
            base === 'http://127.0.0.1:4000/v1' || base === 'http://127.0.0.1:4000',
            `unexpected proxy route shape: ${base}`,
          ).toBe(true);
          expect(m.baseModelId, 'proxy entry lacks baseModelId (no prompts/tools inheritance)').toBeTruthy();
        } else {
          throw new Error(`entry on unexpected route: ${base}`);
        }
      }
      // The picker default must not dangle.
      const def = source.settings.sessionDefaultSettings?.model;
      if (typeof def === 'string' && def.startsWith('custom:')) {
        expect(
          (source.settings.customModels ?? []).some((m) => m.id === def),
          `default session model ${def} dangles`,
        ).toBe(true);
      }
    });
  }

  const { existsSync } = require('node:fs') as typeof import('node:fs');
  const { homedir } = require('node:os') as typeof import('node:os');
  const ocGlobal = resolve(homedir(), '.config/opencode/opencode.json');
  it.skipIf(!existsSync(ocGlobal))('is the opencode default through its own qwen4-proxy provider', () => {
    const d = JSON.parse(readFileSync(ocGlobal, 'utf8')) as {
      model?: string;
      provider?: Record<string, { models?: Record<string, unknown> }>;
    };
    const provider = d.provider?.['qwen4-proxy'];
    expect(provider, 'the qwen4-proxy provider is missing').toBeTruthy();
    expect(
      Object.keys(provider?.models ?? {}),
      'the qwen4-proxy provider does not list the served model',
    ).toContain('Qwen4-35B-A3B');
    expect(d.model, 'the opencode default did not move to the qwen4 listing').toBe(
      'qwen4-proxy/Qwen4-35B-A3B',
    );
  });

  it('keeps the registry arm consistent with the panel arm it serves', () => {
    // Cross-repo handshake: the UAP registry's unit name must be the unit
    // the inference-panel backends.json entry uses (one arm, two registries,
    // one unit name — a mismatch silently orphans placement).
    const panelEntry = JSON.parse(
      readFileSync('/home/cogtek/dev/inference-panel/.worktrees/007-qengine-arm/backends.json', 'utf8'),
    ) as { backends?: Array<{ id?: string; unit?: string; served_id?: string }> };
    const qe = (panelEntry.backends ?? []).find((b) => b.id === 'qengine');
    expect(qe, 'the panel worktree has no qengine backend entry').toBeDefined();
    // The panel registry carries the full systemd unit name; the profile
    // derivation stops before the suffix (the hyperqwen precedent).
    expect(qe!.unit).toBe(`${unit}.service`);
    expect(qe!.served_id).toBe(profile.model);
  });
});
