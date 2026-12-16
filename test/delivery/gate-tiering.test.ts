/**
 * Loss 9 + loss 10:A remediation tests (COMPARISON.md "Resolving the losses").
 *
 * 9:A — capability-keyed gate tiering: when the operator declares the
 * executing harness self-verifying, the costly tiers (integration,
 * deploy-dev) become opt-in instead of ambient. Detection is deliberately
 * declaration-only: an auto-detector that mistakes a weak harness for a
 * strong one is fail-open tiering.
 *
 * 10:A — adaptive turn budgets: the effort profile's per-tier budget replaces
 * the flat 5-turn default for high/critical tasks. Scale-UP only (the
 * measured failure mode was budgets too small); explicit --max-turns wins.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  resolveHarnessCapability,
  applyCapabilityTiering,
} from '../../src/delivery/harness-capability.js';
import { resolveAdaptiveTurnBudget, resolveTurnBudgetEnv } from '../../src/delivery/adaptive-budget.js';

describe('capability resolution (conservative by construction)', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
    dirs.length = 0;
  });
  const project = (config?: object) => {
    const root = mkdtempSync(join(tmpdir(), 'uap-cap-'));
    dirs.push(root);
    if (config) writeFileSync(join(root, '.uap.json'), JSON.stringify(config));
    return root;
  };

  it('stays unknown with no declaration, a false one, or garbage', () => {
    expect(resolveHarnessCapability(project(), {})).toBe('unknown');
    expect(
      resolveHarnessCapability(project({ delivery: { harnessSelfVerifies: false } }), {})
    ).toBe('unknown');
    const broken = project();
    writeFileSync(join(broken, '.uap.json'), '{not json');
    expect(resolveHarnessCapability(broken, {})).toBe('unknown');
  });

  it('flips only on an explicit operator declaration (env or .uap.json)', () => {
    expect(resolveHarnessCapability(project(), { UAP_HARNESS_SELF_VERIFIES: '1' })).toBe(
      'self-verifying'
    );
    expect(
      resolveHarnessCapability(project({ delivery: { harnessSelfVerifies: true } }), {})
    ).toBe('self-verifying');
  });

  it('an explicit env denial overrides a config declaration (operator wins)', () => {
    const root = project({ delivery: { harnessSelfVerifies: true } });
    expect(resolveHarnessCapability(root, { UAP_HARNESS_SELF_VERIFIES: '0' })).toBe('unknown');
  });
});

describe('capability tiering (the reduced ladder + recorded discrimination)', () => {
  it('caps the costly ambient tiers at runtime and records the discrimination', () => {
    for (const costly of ['integration', 'deploy-dev'] as const) {
      const r = applyCapabilityTiering('self-verifying', costly, false);
      expect(r.maxTier).toBe('runtime');
      expect(r.discrimination).toContain('capability-keyed tiering');
      expect(r.discrimination).toContain('runtime');
    }
  });

  it('never drops the runtime execution gate itself', () => {
    expect(applyCapabilityTiering('self-verifying', 'runtime', false).maxTier).toBe('runtime');
    expect(applyCapabilityTiering('self-verifying', 'fast', false).maxTier).toBe('fast');
  });

  it('unknown capability and explicit tier choices change nothing', () => {
    expect(applyCapabilityTiering('unknown', 'integration', false)).toEqual({
      capability: 'unknown',
      maxTier: 'integration',
      discrimination: null,
    });
    expect(applyCapabilityTiering('self-verifying', 'deploy-dev', true).maxTier).toBe('deploy-dev');
    expect(applyCapabilityTiering('self-verifying', 'deploy-dev', true).discrimination).toBeNull();
  });
});

describe('adaptive turn budgets (scale up, never down)', () => {
  it('high and critical tasks get the effort profile budget', () => {
    expect(resolveAdaptiveTurnBudget({ tier: 'high' })).toEqual({
      maxTurns: 10,
      source: 'complexity-tier',
    });
    expect(resolveAdaptiveTurnBudget({ tier: 'critical' })).toEqual({
      maxTurns: 20,
      source: 'complexity-tier',
    });
  });

  it('low tiers keep the flat default (no implicit tightening)', () => {
    for (const tier of ['trivial', 'low', 'medium'] as const) {
      const r = resolveAdaptiveTurnBudget({ tier });
      expect(r.maxTurns).toBeUndefined();
      expect(r.source).toBe('flat-default');
    }
    expect(resolveAdaptiveTurnBudget({})).toEqual({ maxTurns: undefined, source: 'flat-default' });
  });

  it('an explicit --max-turns is a hard cap that always wins', () => {
    expect(resolveAdaptiveTurnBudget({ explicitMaxTurns: 3, tier: 'critical' })).toEqual({
      maxTurns: 3,
      source: 'explicit',
    });
  });

  describe('resolveTurnBudgetEnv (sevo2 uplift: UAP_DELIVER_MAX_TURNS operator env)', () => {
    const LIMIT = 20;
    it('parses a valid integer into the budget the campaign needs', () => {
      expect(resolveTurnBudgetEnv('8', LIMIT)).toBe(8);
      expect(resolveTurnBudgetEnv('1', LIMIT)).toBe(1);
      expect(resolveTurnBudgetEnv('20', LIMIT)).toBe(20);
    });

    it('rejects invalid, out-of-range, and absent values so the chain falls through', () => {
      expect(resolveTurnBudgetEnv(undefined, LIMIT)).toBeUndefined();
      expect(resolveTurnBudgetEnv('', LIMIT)).toBeUndefined();
      expect(resolveTurnBudgetEnv('abc', LIMIT)).toBeUndefined();
      expect(resolveTurnBudgetEnv('7.5', LIMIT)).toBeUndefined();
      expect(resolveTurnBudgetEnv('0', LIMIT)).toBeUndefined();
      expect(resolveTurnBudgetEnv('21', LIMIT)).toBeUndefined();
      expect(resolveTurnBudgetEnv('-3', LIMIT)).toBeUndefined();
    });
  });
});
