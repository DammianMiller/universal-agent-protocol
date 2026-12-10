/** Pure, ID-based pairing between scheduled outputs and reference frames. */
import type { SceneCaptureContract } from './scene-contract.js';
import { basename, extname } from 'node:path';
import type { ReferenceFrame } from './reference-media.js';

export interface ReferenceOutputCapture {
  id: string;
  path: string;
  actualAtMs?: number;
}

export interface ReferenceEvidencePair {
  captureId: string;
  view?: string;
  outputAtMs: number;
  outputPath?: string;
  referenceId?: string;
  referenceAtMs?: number;
  referencePath?: string;
  paired: boolean;
}

export interface ReferenceVisionPair {
  captureId: string;
  view?: string;
  outputPath: string;
  outputAtMs: number;
  referenceId: string;
  referencePath: string;
  referenceAtMs?: number;
}

/** Pair only by declared reference/frame IDs; never infer a positional match. */
export function pairReferenceEvidence(
  captures: readonly SceneCaptureContract[],
  frames: readonly ReferenceFrame[],
  outputs: readonly ReferenceOutputCapture[] = [],
): ReferenceEvidencePair[] {
  const framesById = new Map<string, ReferenceFrame>();
  for (const frame of frames) {
    if (!framesById.has(frame.id)) framesById.set(frame.id, frame);
    const stem = basename(frame.path, extname(frame.path));
    if (!framesById.has(stem)) framesById.set(stem, frame);
  }
  const outputsById = new Map(outputs.map((output) => [output.id, output]));
  return captures.map((capture) => {
    const output = outputsById.get(capture.id);
    const reference = capture.reference ? framesById.get(capture.reference) : undefined;
    return {
      captureId: capture.id,
      outputAtMs: output?.actualAtMs ?? capture.atMs,
      ...(capture.view ? { view: capture.view } : {}),
      ...(output ? { outputPath: output.path } : {}),
      ...(capture.reference ? { referenceId: capture.reference } : {}),
      ...(reference ? { referencePath: reference.path } : {}),
      ...(reference?.atMs !== undefined ? { referenceAtMs: reference.atMs } : {}),
      paired: reference !== undefined,
    };
  });
}

/** Select complete output+reference pairs for two-image vision corroboration. */
export function referenceVisionPairs(pairs: readonly ReferenceEvidencePair[]): ReferenceVisionPair[] {
  return pairs.flatMap((pair) => {
    if (!pair.paired || !pair.outputPath || !pair.referencePath || !pair.referenceId) return [];
    return [{
      captureId: pair.captureId,
      outputPath: pair.outputPath,
      outputAtMs: pair.outputAtMs,
      referenceId: pair.referenceId,
      referencePath: pair.referencePath,
      ...(pair.view ? { view: pair.view } : {}),
      ...(pair.referenceAtMs !== undefined ? { referenceAtMs: pair.referenceAtMs } : {}),
    }];
  });
}
