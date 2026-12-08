/**
 * Capability-keyed gate tiering (loss 9 remediation, COMPARISON.md option 9:A).
 *
 * The controlled paired runs priced UAP's gate overhead at +25k to +49k tokens
 * per task for 0pp accuracy gain against a harness that already self-verifies.
 * When the underlying harness demonstrably verifies its own work, the costly
 * gate tiers (integration, deploy-dev) should be opt-in rather than ambient.
 *
 * Conservative by construction: "demonstrably" is NOT auto-detected here. An
 * automatic detector that mistakes a weak harness for a strong one is
 * fail-open tiering — exactly the risk the option names. The capability flips
 * to self-verifying ONLY on an explicit operator declaration:
 *   - env UAP_HARNESS_SELF_VERIFIES=1, or
 *   - .uap.json delivery.harnessSelfVerifies: true
 * Anything else — including the key set to false, garbage, or absent — stays
 * `unknown`, and the ladder runs exactly as today.
 *
 * The reduction keeps the `runtime` execution gate: that tier is what proves
 * the artifact actually runs, and a ceiling below it would silently drop the
 * one gate that catches a delivered-but-broken artifact. Only the costly
 * promotion tiers are suppressed.
 */
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import type { GateTier } from './verifier-ladder.js';

export type HarnessCapability = 'self-verifying' | 'unknown';

const COSTLY_TIERS: GateTier[] = ['integration', 'deploy-dev'];

export interface CapabilityTiering {
  capability: HarnessCapability;
  maxTier: GateTier;
  /** Non-null when tiering actually changed the ladder — the recorded fact. */
  discrimination: string | null;
}

function declaredSelfVerifies(root: string, env: NodeJS.ProcessEnv): boolean {
  const envRaw = env.UAP_HARNESS_SELF_VERIFIES;
  if (envRaw !== undefined) return envRaw === '1';
  try {
    const cfgPath = join(root, '.uap.json');
    if (!existsSync(cfgPath)) return false;
    const cfg = JSON.parse(readFileSync(cfgPath, 'utf-8')) as Record<string, unknown>;
    const delivery = cfg['delivery'];
    return (
      typeof delivery === 'object' &&
      delivery !== null &&
      (delivery as Record<string, unknown>)['harnessSelfVerifies'] === true
    );
  } catch {
    return false; // unreadable config is never a capability proof
  }
}

export function resolveHarnessCapability(
  root: string,
  env: NodeJS.ProcessEnv = process.env
): HarnessCapability {
  return declaredSelfVerifies(root, env) ? 'self-verifying' : 'unknown';
}

/**
 * Apply tiering to an AMBIENT maxTier. Explicit operator tier choices
 * (--tiers, --deploy-dev) are already opt-in and pass through untouched.
 */
export function applyCapabilityTiering(
  capability: HarnessCapability,
  maxTier: GateTier,
  explicitTierChoice: boolean
): CapabilityTiering {
  if (explicitTierChoice || capability !== 'self-verifying') {
    return { capability, maxTier, discrimination: null };
  }
  if (!COSTLY_TIERS.includes(maxTier)) {
    return { capability, maxTier, discrimination: null };
  }
  return {
    capability,
    maxTier: 'runtime',
    discrimination:
      'capability-keyed tiering: harness declared self-verifying ' +
      '(delivery.harnessSelfVerifies=true) — costly tiers (integration, deploy-dev) ' +
      'became opt-in for this run; runtime verification still ran',
  };
}
