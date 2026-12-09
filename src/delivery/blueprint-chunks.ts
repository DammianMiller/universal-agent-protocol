/** Deterministic bounded specification extraction and blueprint chunk merging. */
import type { OutcomeBlueprint } from './outcome-blueprint.js';
import {
  parseSceneContract,
  type SceneAssertionContract,
  type SceneCaptureContract,
  type SceneContract,
  type SceneViewContract,
} from './scene-contract.js';

export const BLUEPRINT_SPEC_CHUNK_CHARS = 5500;

/** Split without dropping or reordering a single input character. */
export function chunkSpecification(
  instruction: string,
  maxChars = BLUEPRINT_SPEC_CHUNK_CHARS,
): string[] {
  const size = Math.max(256, Math.floor(maxChars));
  if (instruction.length <= size) return [instruction];
  const chunks: string[] = [];
  let rest = instruction;
  while (rest.length > size) {
    const floor = Math.floor(size * 0.6);
    let cut = rest.lastIndexOf('\n', size);
    if (cut < floor) cut = rest.lastIndexOf(' ', size);
    if (cut < floor) cut = size;
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  chunks.push(rest);
  return chunks;
}

function uniqueJson<T>(items: readonly T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const item of items) {
    const key = JSON.stringify(item);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

function uniqueId(base: string, chunkIndex: number, used: ReadonlySet<string>): string {
  if (!used.has(base)) return base;
  let suffix = `${base}-chunk-${chunkIndex + 1}`;
  let sequence = 2;
  while (used.has(suffix)) {
    suffix = `${base}-chunk-${chunkIndex + 1}-${sequence}`;
    sequence += 1;
  }
  return suffix;
}

function mergeScenes(chunks: readonly OutcomeBlueprint[]): SceneContract | undefined {
  const scenes = chunks.flatMap((chunk) => chunk.sceneContract ? [chunk.sceneContract] : []);
  const first = scenes[0];
  if (!first) return undefined;
  const views: SceneViewContract[] = [];
  const viewIds = new Set<string>();
  for (const scene of scenes) {
    for (const view of scene.views) {
      if (viewIds.has(view.id)) continue;
      viewIds.add(view.id);
      views.push(view);
    }
  }
  const assertions: SceneAssertionContract[] = [];
  const assertionIds = new Set<string>();
  const seenAssertions = new Set<string>();
  scenes.forEach((scene, chunkIndex) => {
    for (const assertion of scene.assertions) {
      const serialized = JSON.stringify(assertion);
      if (seenAssertions.has(serialized)) continue;
      seenAssertions.add(serialized);
      const id = uniqueId(assertion.id, chunkIndex, assertionIds);
      assertionIds.add(id);
      assertions.push({ ...assertion, id });
    }
  });
  const captures: SceneCaptureContract[] = [];
  const captureIds = new Set<string>();
  const seenCaptures = new Set<string>();
  scenes.forEach((scene, chunkIndex) => {
    for (const capture of scene.captures ?? []) {
      const serialized = JSON.stringify(capture);
      if (seenCaptures.has(serialized)) continue;
      seenCaptures.add(serialized);
      const id = uniqueId(capture.id, chunkIndex, captureIds);
      captureIds.add(id);
      captures.push({ ...capture, id });
    }
  });
  // Singleton metadata is first-declared-wins: later chunks can fill an
  // omission, but conflicting values never override the established contract.
  const viewGlobal = scenes.find((scene) => scene.viewGlobal)?.viewGlobal;
  const viewport = scenes.find((scene) => scene.viewport)?.viewport;
  return {
    reportGlobal: first.reportGlobal,
    ...(viewGlobal ? { viewGlobal } : {}),
    views,
    assertions,
    ...(viewport ? { viewport } : {}),
    ...(captures.length > 0 ? { captures } : {}),
  };
}

/** Merge all chunk outputs; conflicting requirement IDs receive stable suffixes. */
export function mergeBlueprintChunks(chunks: readonly OutcomeBlueprint[]): OutcomeBlueprint | null {
  const first = chunks[0];
  if (!first) return null;
  const mergedScene = mergeScenes(chunks);
  // Per-chunk validity does not imply scene-wide limits after merging. Never
  // return a scene that loadOutcomeBlueprint would silently drop on reload.
  const sceneContract = mergedScene
    ? parseSceneContract(JSON.parse(JSON.stringify(mergedScene)))
    : undefined;
  if (mergedScene && !sceneContract) return null;
  const artDirection = chunks.find((chunk) => chunk.artDirection)?.artDirection;
  return {
    summary: first.summary,
    subsystems: uniqueJson(chunks.flatMap((chunk) => chunk.subsystems)),
    fidelityTargets: [...new Set(chunks.flatMap((chunk) => chunk.fidelityTargets))],
    runtimeInvariants: uniqueJson(chunks.flatMap((chunk) => chunk.runtimeInvariants)),
    impliedRequirements: uniqueJson(chunks.flatMap((chunk) => chunk.impliedRequirements ?? [])),
    continuityFlows: uniqueJson(chunks.flatMap((chunk) => chunk.continuityFlows ?? [])),
    qualityRegimes: uniqueJson(chunks.flatMap((chunk) => chunk.qualityRegimes ?? [])),
    ...(artDirection ? { artDirection } : {}),
    ...(sceneContract ? { sceneContract } : {}),
    verificationPerspectives: [...new Set(chunks.flatMap((chunk) => chunk.verificationPerspectives))],
    antiPatterns: [...new Set(chunks.flatMap((chunk) => chunk.antiPatterns))],
    generatedAt: first.generatedAt,
  };
}
