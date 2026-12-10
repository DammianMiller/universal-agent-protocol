import { describe, expect, it } from 'vitest';
import { pairReferenceEvidence, referenceVisionPairs } from '../../src/delivery/reference-evidence.js';
import type { SceneCaptureContract } from '../../src/delivery/scene-contract.js';
import type { ReferenceFrame } from '../../src/delivery/reference-media.js';

const captures: SceneCaptureContract[] = [
  { id: 'hero', view: 'overview', atMs: 0, reference: 'ref-2' },
  { id: 'late', view: 'detail', atMs: 1500, reference: 'ref-1' },
];
const frames: ReferenceFrame[] = [
  { id: 'ref-1', path: '/missing/reference-one.png', atMs: 500 },
  { id: 'ref-2', path: '/missing/reference-two.png', atMs: 2000 },
];

describe('reference evidence pairing', () => {
  it('pairs by declared IDs and preserves requested, actual, and reference times', () => {
    const pairs = pairReferenceEvidence(captures, frames, [
      { id: 'late', path: '/missing/output-late.png', actualAtMs: 1512 },
      { id: 'hero', path: '/missing/output-hero.png', actualAtMs: 7 },
    ]);
    expect(pairs).toEqual([
      {
        captureId: 'hero', view: 'overview', outputAtMs: 7,
        outputPath: '/missing/output-hero.png', referenceId: 'ref-2',
        referencePath: '/missing/reference-two.png', referenceAtMs: 2000, paired: true,
      },
      {
        captureId: 'late', view: 'detail', outputAtMs: 1512,
        outputPath: '/missing/output-late.png', referenceId: 'ref-1',
        referencePath: '/missing/reference-one.png', referenceAtMs: 500, paired: true,
      },
    ]);
    expect(referenceVisionPairs(pairs).map((pair) => pair.captureId)).toEqual(['hero', 'late']);
  });

  it('keeps unmatched captures explicit and never infers a positional pair', () => {
    const declared: SceneCaptureContract[] = [
      { id: 'complete', atMs: 100, reference: 'ref-1' },
      { id: 'missing-reference', atMs: 200, reference: 'ref-does-not-exist' },
      { id: 'missing-output', atMs: 300, reference: 'ref-2' },
      { id: 'no-declaration', atMs: 400 },
    ];
    const pairs = pairReferenceEvidence(declared, frames, [
      { id: 'complete', path: '/missing/complete.png' },
      { id: 'missing-reference', path: '/missing/unmatched.png' },
      { id: 'no-declaration', path: '/missing/undeclared.png' },
    ]);
    expect(pairs.map((pair) => pair.paired)).toEqual([true, false, true, false]);
    expect(pairs[1]).toMatchObject({
      captureId: 'missing-reference', referenceId: 'ref-does-not-exist',
      outputAtMs: 200, paired: false,
    });
    expect(pairs[1]).not.toHaveProperty('referencePath');
    expect(pairs[3]).not.toHaveProperty('referenceId');
    expect(referenceVisionPairs(pairs).map((pair) => pair.captureId)).toEqual(['complete']);
  });

  it('pairs directory filename stems without replacing first-declared IDs', () => {
    const directoryFrames: ReferenceFrame[] = [
      { id: 'ref-1', path: '/refs/t0.png' },
      { id: 't0', path: '/refs/substitute.png' },
    ];
    const pairs = pairReferenceEvidence(
      [{ id: 'start', atMs: 0, reference: 't0' }],
      directoryFrames,
      [{ id: 'start', path: '/output/start.png', actualAtMs: 8 }],
    );
    expect(pairs[0]).toMatchObject({
      paired: true, referenceId: 't0', referencePath: '/refs/t0.png', outputAtMs: 8,
    });
  });

  it('does not decode images or compute pixel and SSIM scores', () => {
    const pairs = pairReferenceEvidence(
      [{ id: 'hero', atMs: 0, reference: 'ref-2' }],
      [{ id: 'ref-2', path: '/definitely/not/a/real/image.png', atMs: 900 }],
      [{ id: 'hero', path: '/also/not/a/real/image.png', actualAtMs: 4 }],
    );
    const vision = referenceVisionPairs(pairs);
    expect(vision).toHaveLength(1);
    expect(vision[0]).not.toHaveProperty('score');
    expect(vision[0]).not.toHaveProperty('ssim');
    expect(vision[0]).toMatchObject({ referenceAtMs: 900, outputAtMs: 4 });
  });
});
