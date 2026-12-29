/**
 * Unit probe — measure ONE unit with the machinery that already exists.
 *
 * The visual gate is the only thing in the repo that can look at a running page,
 * and it already knows how to serve the project, launch the validation browser,
 * take scheduled captures, and score each capture against a scene contract. So
 * the probe does not re-implement any of that: it narrows the contract to the
 * unit's assertions and hands the result to the gate, then reads back the
 * per-capture evidence the gate produced.
 *
 * Two properties matter:
 *
 *  - It NEVER throws and NEVER blocks delivery. A missing browser, a page that
 *    will not load, or a gate error returns null, which the controller records
 *    as "unmeasured" and counts against the unit's budget. A measurement harness
 *    that can take down a run is worse than no measurement.
 *  - It is read-only with respect to the project. It writes only under
 *    `.uap/visual/`, which the gate already owns.
 */
import { runVisualGate, type VisualBrowserDriver } from './visual-gate.js';
import { measureUnitFromCaptures, scopeSceneContract, type UnitMeasurement } from './unit-measure.js';
import type { UnitPlanEntry } from './unit-plan.js';
import type { SceneContract } from './scene-contract.js';

export interface UnitProbeOptions {
  projectRoot: string;
  /** The plan's scene contract: supplies reportGlobal/views the assertions read. */
  sceneContract?: SceneContract;
  /** Original task text, forwarded so the gate's CDN mirror keeps working. */
  specText?: string;
  /** Per-page budget forwarded to the gate. */
  timeoutMs?: number;
  /** Injected browser (tests). */
  browserFactory?: () => VisualBrowserDriver;
  /** Called on the first failure so a wedged probe path is visible once, not per turn. */
  onWarn?: (message: string) => void;
}

/**
 * Build the probe the unit controller calls at each turn boundary.
 *
 * A unit with no scoped assertions cannot be measured by this path — there is
 * nothing to point the camera at — so it returns null and the controller's budget
 * cuts the unit as unmeasured rather than inventing a score.
 */
export function createUnitProbe(
  options: UnitProbeOptions
): (unit: UnitPlanEntry) => Promise<UnitMeasurement | null> {
  let warned = false;
  const warn = (message: string): void => {
    if (warned) return;
    warned = true;
    try {
      options.onWarn?.(message);
    } catch {
      /* diagnostics never break the run */
    }
  };
  return async (unit) => {
    if (unit.assertions.length === 0) {
      warn(`unit ${unit.id}: no scene assertions — cannot be measured`);
      return null;
    }
    // The unit's assertions are evaluated against the SAME report the whole-page
    // gate reads, so narrowing changes what is graded, not where it is read from.
    const scoped = scopeSceneContract(options.sceneContract, unit.assertions);
    if (!scoped) {
      warn(`unit ${unit.id}: its assertions are not in the scene contract — cannot be measured`);
      return null;
    }
    try {
      const verdict = await runVisualGate(options.projectRoot, {
        sceneContract: scoped,
        ...(options.specText ? { specText: options.specText } : {}),
        ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
        ...(options.browserFactory ? { browserFactory: options.browserFactory } : {}),
      });
      if (verdict.skipped) {
        warn(`unit ${unit.id}: visual gate unavailable (${verdict.feedback})`);
        return null;
      }
      const evidence = verdict.pages.flatMap((page) => page.captureEvidence ?? []);
      if (evidence.length === 0) {
        warn(`unit ${unit.id}: the gate produced no scheduled captures for this unit`);
        return null;
      }
      return measureUnitFromCaptures(unit.assertions, evidence);
    } catch (error) {
      warn(`unit ${unit.id}: measurement failed (${error instanceof Error ? error.message : String(error)})`);
      return null;
    }
  };
}
