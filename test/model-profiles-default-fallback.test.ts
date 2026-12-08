import { describe, expect, it } from 'vitest';
import { readFileSync, existsSync } from 'fs';
import { join } from 'path';

const proxyPath = join(
  process.cwd(),
  'tools',
  'agents',
  'scripts',
  'anthropic_proxy.py'
);
const profilesDir = join(process.cwd(), 'config', 'model-profiles');

/**
 * Guards the default-model-profile fallback (2026-12-01).
 *
 * Context: Factory/Droid custom models cannot send x-uap-model-profile
 * (the qwen38 doctrine), so their requests reached the local arms with RAW
 * client sampling. Factory's default temperature 1.0 looped the new gemma4
 * arm on long agentic outputs and the harness's own loop detector stopped
 * the sessions ("The model repeatedly generated the same output", operator
 * report 2026-12-01). The fix: a data-driven default profile per model
 * (_model-defaults.json -> profile name, first contains-match on the
 * lowercased requested model id) applied when NO explicit profile arrives.
 * An explicit client profile always wins; PROXY_MODEL_DEFAULT_PROFILE=off
 * disables the fallback.
 */

describe('default-model-profile fallback (proxy wiring)', () => {
  const contents = readFileSync(proxyPath, 'utf-8');

  it('resolves a default profile for un-headered requests and applies it through the existing profile path', () => {
    expect(contents).toContain('PROXY_MODEL_DEFAULT_PROFILE');
    expect(contents).toContain('MODEL_DEFAULTS_PATH');
    expect(contents).toContain('_default_profile_for_model');
    // the messages() handler wires the fallback BEFORE the explicit-profile
    // load, so the existing load/generic-fallback/override machinery runs
    expect(contents).toContain('PROFILE: default-for-model');
  });

  it('fail-open semantics: explicit profiles win, kill switch exists', () => {
    // explicit profile resolution happens first; the fallback only fills a
    // None (the wiring order IS the precedence guarantee)
    const wiring = contents.slice(contents.indexOf('requested_profile = _resolve_profile_name'));
    expect(wiring.indexOf('requested_profile = _resolve_profile_name')).toBeGreaterThanOrEqual(0);
    expect(wiring.indexOf('if not requested_profile:')).toBeGreaterThan(-1);
    expect(wiring.indexOf('if requested_profile:')).toBeGreaterThan(
      wiring.indexOf('if not requested_profile:')
    );
    // env kill switch, same shape as the other proxy toggles
    expect(contents).toMatch(/PROXY_MODEL_DEFAULT_PROFILE.*\{.*"off"/s);
  });

  it('count_tokens scaling uses the same fallback so clients are not told a window the pruner caps', () => {
    // the second _resolve_profile_name call site (count_tokens) must fall
    // back too, or it reports the raw pool while the pruner caps at the
    // profile window — the drift the scaling endpoint exists to prevent
    const countSite = contents.slice(contents.indexOf('_profile_window = 0'));
    expect(countSite.slice(0, 800)).toContain('_default_profile_for_model');
  });
});

describe('gemma4 default profile', () => {
  it('exists with loop-damping sampling inside gemma official bands', () => {
    const profile = JSON.parse(
      readFileSync(join(profilesDir, 'gemma4.json'), 'utf-8')
    );
    expect(profile.model).toBe('Gemma 4 26B A4B NVFP4');
    // the loop fix: below Factory's default 1.0, inside gemma's top_p 0.95 band
    expect(profile.temperature).toBe(0.7);
    expect(profile.top_p).toBe(0.95);
    // session cap below the arm's 262144 pool (qwen38 cap-below-pool doctrine)
    expect(profile.context_window).toBeLessThanOrEqual(262144);
    expect(profile.context_window).toBeGreaterThan(131072);
    // no max_tokens override: the client owns its completion budget
    expect(profile).not.toHaveProperty('max_tokens');
    // the Script-heredoc guardrail (2026-12-01 live ERROR-LOOP: the model
    // repeated an unterminated @input heredoc 5+ times) rides the same
    // system_prompt_suffix vehicle the claude profiles use for batching
    expect(profile.tool_call_batching?.enabled).toBe(true);
    expect(profile.tool_call_batching?.system_prompt_suffix).toContain('column 0');
  });

  it('is reachable from the model-defaults map and every mapped profile exists', () => {
    const map = JSON.parse(
      readFileSync(join(profilesDir, '_model-defaults.json'), 'utf-8')
    );
    expect(Array.isArray(map.matches)).toBe(true);
    expect(map.matches.length).toBeGreaterThan(0);
    for (const entry of map.matches) {
      expect(entry.contains.length).toBeGreaterThan(0);
      expect(
        existsSync(join(profilesDir, `${entry.profile}.json`))
      ).toBe(true);
    }
    const gemmaEntries = map.matches.filter((m: { contains: string }) =>
      m.contains.includes('gemma')
    );
    expect(gemmaEntries.length).toBeGreaterThan(0);
  });
});

describe('qwen38-nvfp4 default profile (5090 NVFP4 arms, 2026-12-08)', () => {
  const profile = JSON.parse(
    readFileSync(join(profilesDir, 'qwen38-nvfp4.json'), 'utf-8')
  );
  const map = JSON.parse(
    readFileSync(join(profilesDir, '_model-defaults.json'), 'utf-8')
  );

  /**
   * The compaction-loop fix: the qwen38 profile's per-session cap (114688) was
   * calibrated for the cogtek 3090 / HyperQwen-131072-pool era, but every
   * Qwen3.8 NVFP4 arm (basalt-fn/-q4xl/-dq8, infernix pair, 27B QUASAR) serves
   * a 262144-cell pool on the 5090. Droid sessions — which cannot send the
   * profile header, so they take the DEFAULT profile — were capped at ~90k
   * real tokens and re-compacted every few minutes (live 2026-12-08
   * 21:46/21:52/21:54; the post-compaction baseline alone ate 43% of the cap).
   */

  it('caps sessions at the registry figure, under the 262144 pool', () => {
    // the same number the panel's client_caps advertise for these arms:
    // pool (262144) minus the registry's 16384 client margin
    expect(profile.context_window).toBe(245760);
    expect(profile.context_window).toBeLessThan(262144);
    // and the compaction invariant holds: the client's compact point
    // (92.5% of its 200k assumed window at scale 1) sits below the pruner
    const compactAt = 200000 * 0.925;
    const pruneAt = profile.context_window * 0.85;
    expect(compactAt).toBeLessThan(pruneAt);
  });

  it('carries the Flash-Next output budget and tool-calling posture', () => {
    // the qwen35/qwen36 Flash-Next pairing
    expect(profile.max_tokens).toBe(81920);
    expect(profile.optimize_for_tool_calls).toBe(true);
    expect(profile.enable_thinking).toBe(true);
    expect(profile.tool_call_batching?.enabled).toBe(true);
    expect(profile.stop_sequences).toContain('<|im_end|>');
  });

  it('rewrites no model id: one profile spans several NVFP4 arms', () => {
    // a single rewrite would lie about the arms it does not name; the proxy
    // maps requested ids onto the live arm anyway
    expect(profile).not.toHaveProperty('model');
  });

  it('is matched for the NVFP4 arm ids BEFORE the broad qwen3.8 catch', () => {
    const rules = map.matches.map((m: { contains: string; profile: string }) => m);
    const resolve = (id: string): string | undefined => {
      const lowered = id.toLowerCase();
      for (const r of rules) if (lowered.includes(r.contains.toLowerCase())) return r.profile;
      return undefined;
    };
    // every Droid UAP-local NVFP4 spelling lands on the new profile
    expect(resolve('qwen3.8-flash-next-nvfp4-dq8')).toBe('qwen38-nvfp4');
    expect(resolve('Qwen3.8-Flash-Next NVIDIA-NVFP4')).toBe('qwen38-nvfp4');
    expect(resolve('Qwen3.8-Flash-Next-NVIDIA-NVFP4-QAD-Dense8-Infernix')).toBe('qwen38-nvfp4');
    expect(resolve('Qwen3.8-27B QUASAR NVFP4')).toBe('qwen38-nvfp4');
    // the broad-qwen3.8 catch still resolves NON-nvfp4 qwen3.8 ids to qwen38
    expect(resolve('qwen3.8-flash-next-gsq-rco-iq3_s')).toBe('qwen38');
    expect(resolve('qwen3.8-flash-next-unsloth-ud-q4_k_xl')).toBe('qwen38');
    // ids without a qwen3.8 substring never matched the broad rule either —
    // unchanged generic fallback
    expect(resolve('abliterated-iq2_xs')).toBeUndefined();
  });

  it('never captures non-Qwen3.8 NVFP4 arms or cogtek GGUF aliases', () => {
    const rules = map.matches
      .filter((m: { profile: string }) => m.profile === 'qwen38-nvfp4')
      .map((m: { contains: string }) => m.contains.toLowerCase());
    const mustNotMatch = [
      'Gemma 4 26B A4B NVFP4', // gemma4 profile owns this
      'Gemma 4 31B A4B NVFP4',
      'Hy4-flash NVFP4',
      'Qwen4-35B-A3B',
      'qwen4-35b-a3b-qwen4-opt',
      'Inkling 2 Mini',
      // cogtek 3090 fleet: GGUF/GSQ aliases, no NVFP4 packs exist there
      'qwen3.8-flash-next-gsq-rco-iq3_s',
      'qwen3.8-flash-next-unsloth-ud-q4_k_xl',
      'abliterated-iq3_s',
    ];
    for (const id of mustNotMatch) {
      const lowered = id.toLowerCase();
      for (const needle of rules) {
        expect(lowered.includes(needle)).toBe(false);
      }
    }
  });
});
