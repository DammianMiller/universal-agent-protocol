/**
 * The interaction gate's SKIP policy at the verify seam.
 *
 * A skipped interaction gate used to block at max fidelity UNCONDITIONALLY —
 * `interaction.skipped ? fidelity.max : !interaction.passed` — so any session
 * whose verify sweep crossed a page with no interaction manifest was blocked
 * with "promised behaviour under real input" even when nothing was promised.
 * Measured live 2027-01-01: a GPU-infra session that wrote zero repo files was
 * hard-blocked because the stop hook's worktree sweep graded a stale checkout
 * whose only unmerged change was a docs illustration; the graded tree had no
 * requirements at all (no spec, nothing minable), so the "promise" the gate
 * demanded did not exist.
 *
 * The policy under test:
 *   skip  + no declared requirements → advisory (nothing promised, nothing
 *           unverified); the skip reason is still cited in the report.
 *   skip  + declared requirements    → still fails CLOSED at max fidelity —
 *           the inkling-2 case (declared requirements, interaction never
 *           exercised) that motivated the fail-closed skip.
 *   FAIL  (probes ran, behaviour misbehaved) → blocks regardless of spec:
 *           observed misbehaviour is evidence, a skip is policy.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runVerify } from '../../src/cli/verify.js';
import { runInteractionGate, interactionSummary } from '../../src/delivery/interaction-gate.js';
import type { InteractionVerdict } from '../../src/delivery/interaction/types.js';
import type { ResolvedFidelity } from '../../src/cli/fidelity.js';

// Delegate to the real gate by default so the skip-path tests exercise the
// production manifest-absent path; individual tests override the verdict to
// inject a FAILED run (driving a real browser for that is out of scope here —
// the policy under test lives at this seam, not in the driver).
vi.mock('../../src/delivery/interaction-gate.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/delivery/interaction-gate.js')>();
  return { ...actual, runInteractionGate: vi.fn(actual.runInteractionGate) };
});

const PAGE =
  '<html><body><p id="s">hello</p><script>document.title="ran";</script></body></html>';

const fakeFidelity = (max: boolean): ResolvedFidelity =>
  ({
    mode: max ? 'max' : 'standard',
    max,
    visionMinScore: 7,
    visualBaselines: false,
    visionEndpoint: '',
    visionModel: '',
    source: 'config',
  }) as ResolvedFidelity;

const failedVerdict = (): InteractionVerdict => ({
  passed: false,
  skipped: false,
  results: [],
  coverage: { total: 1, covered: 0, uncovered: [{ id: 'R1', text: 'the thing works' }] },
  feedback: 'interaction gate: 0/1 probe(s) passed · requirements covered 0/1',
});

describe('verify — interaction skip policy', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'uap-interaction-skip-'));
    // An entry page so the interaction gate is in scope, and NOTHING else:
    // no package.json (zero build/test rungs), no requirements file, no
    // manifest — the manifest-less graded tree from the live false positive.
    writeFileSync(join(dir, 'index.html'), PAGE);
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    vi.mocked(runInteractionGate).mockClear();
  });

  it('max fidelity + skip + NO declared requirements → advisory, not a block', async () => {
    const res = await runVerify({ dir, visual: false, fidelity: fakeFidelity(true) });
    // The gate ran and skipped for the documented reason.
    expect(res.interaction?.skipped).toBe(true);
    expect(res.interaction?.skipReason).toMatch(/no interaction manifest/);
    // No promise was declared, so the skip must not block the stop.
    expect(res.passed).toBe(true);
    expect(res.exitCode).toBe(0);
    expect(res.blockedBy ?? []).not.toContain('promised behaviour under real input');
    // Advisory does not mean silent: the reason stays in the report.
    expect(res.report).toMatch(/interaction gate skipped/);
  });

  it('max fidelity + skip + DECLARED requirements → still fails closed (inkling-2)', async () => {
    // The spec makes "promised behaviour" exist. No executor is passed, so the
    // acceptance judge itself stays out of the way; only the skip policy moves.
    const res = await runVerify({
      dir,
      visual: false,
      fidelity: fakeFidelity(true),
      acceptanceSpec: 'Build a thing that works',
    });
    expect(res.interaction?.skipped).toBe(true);
    expect(res.passed).toBe(false);
    expect(res.exitCode).toBe(1);
    expect(res.blockedBy ?? []).toContain('promised behaviour under real input');
  });

  it('standard fidelity + skip + no requirements → advisory (unchanged)', async () => {
    const res = await runVerify({ dir, visual: false, fidelity: fakeFidelity(false) });
    expect(res.interaction?.skipped).toBe(true);
    expect(res.passed).toBe(true);
    expect(res.exitCode).toBe(0);
  });

  it('a FAILED interaction gate blocks even with no declared requirements', async () => {
    // The looseness must not extend to real evidence: probes ran and the
    // behaviour misbehaved — that blocks at any fidelity, spec or no spec.
    vi.mocked(runInteractionGate).mockResolvedValueOnce(failedVerdict());
    const res = await runVerify({ dir, visual: false, fidelity: fakeFidelity(true) });
    expect(res.interaction?.passed).toBe(false);
    expect(res.interaction?.skipped).toBe(false);
    expect(res.passed).toBe(false);
    expect(res.exitCode).toBe(1);
    expect(res.blockedBy ?? []).toContain('promised behaviour under real input');
    // The failed verdict's own feedback reaches the operator, not just a flag.
    expect(res.report).toMatch(/0\/1 probe\(s\) passed/);
  });
});
