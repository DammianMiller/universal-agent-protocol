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
