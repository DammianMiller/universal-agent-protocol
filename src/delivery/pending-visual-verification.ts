import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { findWebEntry } from './execution-gate.js';
import { loadOutcomeBlueprint } from './outcome-blueprint.js';
import type { PendingVerificationStage } from './pending-intents.js';
import type { SceneContract } from './scene-contract.js';
import { runVisualGate, type VisualGateOptions } from './visual-gate.js';

export interface PendingVisualVerification {
  stage: PendingVerificationStage;
  failures: string[];
}

/** Discover changed or scene-owned entry pages and retain every visual failure. */
export async function verifyPendingVisuals(options: {
  projectRoot: string;
  roots: readonly string[];
  appliedFiles: readonly string[];
  browserFactory?: VisualGateOptions['browserFactory'];
}): Promise<PendingVisualVerification> {
  const { projectRoot, roots, appliedFiles, browserFactory } = options;
  const visualRoots = new Set(roots);
  for (const file of appliedFiles) {
    const abs = resolve(projectRoot, file);
    const rel = relative(projectRoot, abs);
    if (rel === '..' || rel.startsWith('../') || isAbsolute(rel)) continue;
    let ancestor = dirname(abs);
    for (let hops = 0; hops < 64; hops++) {
      // A nested script-only change still belongs to the nearest ancestor
      // blueprint, including one at the mission root.
      if (loadOutcomeBlueprint(ancestor)?.sceneContract) visualRoots.add(ancestor);
      if (ancestor === projectRoot) break;
      const parent = dirname(ancestor);
      if (parent === ancestor) break;
      ancestor = parent;
    }
  }

  const targets = new Map<string, { files: string[]; sceneContract: SceneContract | undefined }>();
  for (const root of visualRoots) {
    const files = new Set<string>();
    for (const file of appliedFiles.filter((candidate) => /.html?$/i.test(candidate))) {
      const rel = relative(root, resolve(projectRoot, file));
      if (rel && !rel.startsWith('..')) files.add(rel);
    }
    const sceneContract = loadOutcomeBlueprint(root)?.sceneContract;
    if (sceneContract) {
      const entry = findWebEntry(root);
      if (entry) files.add(relative(root, join(entry.dir, entry.entry)));
    }
    if (files.size > 0) targets.set(root, { files: [...files], sceneContract });
  }

  const feedback: string[] = [];
  const failures: string[] = [];
  let fileCount = 0;
  let failed = false;
  let skipped = false;
  let unavailable = false;
  for (const [root, target] of targets) {
    const label = relative(projectRoot, root) || '.';
    fileCount += target.files.length;
    try {
      const captures = target.sceneContract?.captures ?? [];
      const latestCaptureAtMs = Math.max(0, ...captures.map((capture) => capture.atMs));
      // Navigation and setup consume part of the page clock before t0. Keep the
      // canonical 30s scene budget ahead of the latest scheduled capture.
      const timeoutMs = captures.length > 0 ? 30_000 + latestCaptureAtMs : 5_000;
      const verdict = await runVisualGate(root, {
        files: target.files,
        samples: 2,
        intervalMs: 1,
        timeoutMs,
        launchTimeoutMs: 1_000,
        browserFactory,
        sceneContract: target.sceneContract,
      });
      const sceneFailed = verdict.pages.some((page) =>
        (page.sceneProbe && !page.sceneProbe.passed) ||
        page.captureEvidence?.some((capture) => capture.error || capture.failedIds.length > 0 || !capture.screenshot));
      const rootFailed = Boolean(verdict.structural || sceneFailed);
      if (rootFailed) {
        failed = true;
        failures.push(`[${label}] ${verdict.feedback}`);
      }
      if (verdict.skipped) skipped = true;
      if (verdict.feedback) feedback.push(`[${label}] ${verdict.feedback}`);
    } catch (error) {
      unavailable = true;
      feedback.push(`[${label}] visual verification inconclusive: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return {
    stage: targets.size === 0
      ? { status: 'not-applicable', feedback: 'no changed HTML or scene contract', files: 0 }
      : {
          status: failed ? 'failed' : unavailable ? 'unavailable' : skipped ? 'skipped' : 'passed',
          feedback: feedback.join('\n').slice(0, 800),
          files: fileCount,
          ...((skipped || unavailable) && !failed ? { skipped: true } : {}),
        },
    failures,
  };
}
