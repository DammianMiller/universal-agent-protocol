import { describe, expect, it } from 'vitest';
import { MultiModelSchema } from '../../src/types/config.js';

/**
 * local-auto is the default executor posture (2026-12-28 creativity-uplift
 * operator directive): a fresh install routes execution at the inference
 * backend's auto-resolved arm instead of pinning a legacy preset id. A
 * pinned id 409s the moment that arm is not resident; local-auto resolves
 * to whatever the engine is actually serving.
 */
describe('local-auto install-time defaults', () => {
  it('defaults the multiModel model list to include local-auto', () => {
    const cfg = MultiModelSchema.parse({});
    expect(cfg.models).toContain('local-auto');
  });

  it('defaults executor and fallback roles to local-auto', () => {
    const cfg = MultiModelSchema.parse({ enabled: true, roles: {} });
    expect(cfg.roles?.executor).toBe('local-auto');
    expect(cfg.roles?.fallback).toBe('local-auto');
    // Planner stays the strong remote preset — the asymmetry is deliberate.
    expect(cfg.roles?.planner).toBe('opus-4.6');
  });
});
