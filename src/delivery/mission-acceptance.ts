/**
 * Mission acceptance gate — the per-turn judge composition extracted from
 * deliver.ts (the spec registry's consumer twin): execution + visual gates in
 * primary mode, spec resolution per root, judge invocation with runtime
 * evidence, and the secondary-mode churn breaker. deliver.ts keeps only the
 * wiring decision (acceptance on? primary or secondary?).
 *
 * Modes:
 * - PRIMARY (no real project gates): the judge IS the convergence target, so
 *   the artifact must actually RUN before completeness is judged — the
 *   execution gate closes the gap where a 1-turn build could be declared
 *   delivered on the judge alone, and the visual gate watches it run (blank
 *   canvas / static rAF scene / runtime errors block acceptance).
 * - SECONDARY (objective gates exist): this gate is reached ONLY on turns
 *   whose objective gates all passed; that fact is handed to the judge as
 *   evidence, and a bounded number of consecutive judge rejections hands the
 *   verdict back to the gates (churn breaker) instead of wedging.
 */

import type { AcceptanceGate, LoopExecutor } from './convergence-loop.js';
import {
  runAcceptanceGate,
  formatAcceptanceReport,
  type AcceptanceResult,
} from './acceptance-judge.js';
import { runExecutionGate } from './execution-gate.js';
import { epicAcceptanceSpec } from './epic-acceptance-view.js';
import { recordLadderRun } from '../quality/tier-ladder.js';
import {
  compareCapability,
  capabilityFeedback,
  capabilityNote,
  readCapabilityBaseline,
  readCapabilityCurrent,
} from './capability-profile.js';
import { runVisualGate, visualRuntimeNote, structuralFeedback, type SceneCaptureEvidence } from './visual-gate.js';
import type { ReferenceVisionPair } from './reference-evidence.js';
import { loadOutcomeBlueprint } from './outcome-blueprint.js';
import { selectTemporalEvidence } from './visual-evidence.js';
import { runInteractionGate } from './interaction-gate.js';
import type { ProbeMode } from './interaction/types.js';
import { resolveFidelity } from './fidelity.js';
import { join } from 'path';
import { buildUserPathsNote } from './user-validation.js';
import { formatTierGateLine, resolveTierGateMode, runTierGate } from '../quality/tier-gate.js';
import {
  appendEvidenceEvent,
  assessDeliveryEvidence,
  resolveEvidenceGate,
} from './delivery-evidence.js';
import type { SpecRegistry } from './spec-registry.js';
import type { RoleExecutor } from './role-router.js';
import {
  createBoundedCriticController,
  maybeRunAdversarialUpgrade,
  runAdversarialCritic,
} from './adversarial-critic.js';

/**
 * Fold a raw judge result into the loop-facing verdict, honoring primary vs
 * secondary mode. PURE — unit-tested in isolation from the model call.
 *
 * - Genuine fully-met verdict → pass.
 * - PRIMARY (acceptance is the sole convergence target): an inconclusive /
 *   no-evidence verdict is NOT "done" — fail so the loop keeps building.
 *   A parse error also omits the score: runAcceptanceGate reports score:1 on
 *   its fail-open paths, which would otherwise saturate the loop's
 *   acceptance-progress (bestAcceptance) and mask real per-criterion gains.
 * - SECONDARY (real objective gates exist): fail OPEN on judge flakiness — a
 *   green objective delivery is never blocked by the judge's nondeterminism.
 */
export function resolveAcceptanceVerdict(
  r: AcceptanceResult,
  acceptancePrimary: boolean
): { passed: boolean; feedback: string; score?: number } {
  if (r.passed && !r.parseError) return { passed: true, score: r.score, feedback: '' };
  const gaps = `ACCEPTANCE GAPS — implement these to complete the spec:\n${formatAcceptanceReport(r)}`;
  if (acceptancePrimary) {
    if (r.parseError) {
      return {
        passed: false,
        feedback: `Acceptance inconclusive (${r.parseError}). Keep implementing the spec — ensure the source files exist and are complete.`,
      };
    }
    return { passed: false, score: r.score, feedback: gaps };
  }
  return { passed: r.passed, score: r.score, feedback: r.passed ? '' : gaps };
}

export interface MissionAcceptanceDeps {
  /** Primary mode: the judge is the convergence target (no real gates). */
  primary: boolean;
  /** Spec + evidence + churn-breaker owner (see spec-registry.ts). */
  specs: SpecRegistry;
  /** The judge model call (JSON-verdict executor). */
  judgeExecutor: LoopExecutor;
  /** Breaker-override warning line — the one operator signal that the judge
   * was overruled. Defaults to console.log; callers decorate with chalk. */
  note?: (line: string) => void;
  /** Test seams — default to the real gates. */
  executionGate?: typeof runExecutionGate;
  /** Test seams for the capability baseline/current readings (disk-backed). */
  capabilityBaseline?: typeof readCapabilityBaseline;
  capabilityCurrent?: typeof readCapabilityCurrent;
  visualGate?: typeof runVisualGate;
  interactionGate?: typeof runInteractionGate;
  visionReview?: typeof visionAcceptanceFeedback;
  judge?: typeof runAcceptanceGate;
  userPathsNote?: typeof buildUserPathsNote;
  /** Ask the judge for the P39 fixed-form critic report (deliver sets this when the judge is distinct). */
  criticForm?: boolean;
  /** Quality-tier gate (0.5): measure the visual gate's captures against derived tiers. */
  tierGate?: typeof runTierGate;
  /** Option C1: clean-context thinking-ON adversarial critic executor (post-green polish). */
  adversarialCriticExecutor?: RoleExecutor;
  /** Option C1 test seam for runAdversarialCritic. */
  adversarialCritic?: typeof runAdversarialCritic;
  /** Option C1 override for max bounded upgrade passes (default 2 / config). */
  criticMaxPasses?: number;
  /** Option C1 override for minimum passing axis score (default 8 / config). */
  criticMinScore?: number;
}

/**
 * Fidelity-max aesthetic convergence. Run Y (octopus variant, 2026-07-19)
 * reached STATUS delivered while `uap verify` rejected the artifact at
 * vision 2/10 — an empty bordered canvas. Deliver ran the deterministic
 * visual floors but never the vision review that fidelity-max verify blocks
 * on, so the loop converged against a lower bar than the release gate
 * (Generator≠Evaluator). Mirrors verify's wiring: env-bridge the configured
 * endpoint, autodetect a local vision model, judge the visual gate's
 * screenshots, and return actionable feedback when the score is below the
 * threshold. Fail-open on any error and when no vision model exists (same
 * as verify); deferred on non-final epics (their UI is not assembled yet).
 */
export async function visionAcceptanceFeedback(
  root: string,
  spec: string,
  screenshots: string[],
  captureEvidenceByPage: readonly (readonly SceneCaptureEvidence[])[] = []
): Promise<string | null> {
  try {
    if (process.env.UAP_EPIC_NONFINAL === '1') return null;
    if (screenshots.length === 0) return null;
    const fidelity = resolveFidelity(root);
    if (!fidelity.max) return null;
    // Mirrors verify: the aesthetic judge only fails a turn when a project has
    // opted back into blocking. Otherwise the loop would keep rejecting a
    // working build over findings that are false against the frame graded —
    // and the generator would burn turns "fixing" correct rendering code.
    if (fidelity.visionBlocking !== 'block') return null;
    if (fidelity.visionEndpoint && !process.env.UAP_VISION_ENDPOINT) process.env.UAP_VISION_ENDPOINT = fidelity.visionEndpoint;
    if (fidelity.visionModel && !process.env.UAP_VISION_MODEL) process.env.UAP_VISION_MODEL = fidelity.visionModel;
    const vj = await import('./vision-judge.js');
    if (!vj.visionJudgeConfigured()) await vj.autodetectLocalVision();
    if (!vj.visionJudgeConfigured()) return null;
    // U-B: when a reference target is configured, extract its frames and grade
    // the screenshots AGAINST that bar (fail-soft: no reference → vacuum mode).
    let referencePaths: string[] | undefined;
    const referencePairs: ReferenceVisionPair[] = [];
    if (fidelity.referencePath) {
      const rm = await import('./reference-media.js');
      const ref = await rm.extractReferenceImages(
        fidelity.referencePath,
        join(root, '.uap', 'reference-frames')
      );
      const { pairReferenceEvidence, referenceVisionPairs } = await import('./reference-evidence.js');
      const captures = loadOutcomeBlueprint(root)?.sceneContract?.captures ?? [];
      for (const page of captureEvidenceByPage) {
        const outputs = page.flatMap((capture) => capture.screenshot
          ? [{ id: capture.id, path: capture.screenshot, actualAtMs: capture.actualAtMs }]
          : []);
        referencePairs.push(...referenceVisionPairs(pairReferenceEvidence(captures, ref.frames, outputs)));
      }
      referencePaths = captures.length === 0 && ref.images.length > 0 ? ref.images : undefined;
    }
    const verdict = await vj.judgeScreenshots(
      screenshots,
      spec,
      vj.readDesignContext(root),
      undefined,
      referencePaths,
      referencePairs
    );
    if (!verdict || verdict.score >= fidelity.visionMinScore || verdict.findings.length === 0) return null;
    const { kept } = await vj.corroborateFindings(
      verdict.findings,
      screenshots,
      undefined,
      referencePairs
    );
    if (kept.length === 0) return null;
    return (
      `VISION REVIEW FAILED — the rendered UI scores ${verdict.score}/10 (max-fidelity threshold ${fidelity.visionMinScore}). ` +
      'These findings were independently corroborated against the temporal frames:\n' +
      kept.map((f) => `- ${f}`).join('\n') +
      "\nFix the RENDERED OUTPUT (draw the mission's visible content: title, menu, sprites, HUD) — not just the code paths."
    );
  } catch {
    return null;
  }
}

/** Build the per-turn acceptance gate the convergence loop calls with a root. */
export function buildMissionAcceptanceGate(deps: MissionAcceptanceDeps): AcceptanceGate {
  const executionGate = deps.executionGate ?? runExecutionGate;
  const visualGate = deps.visualGate ?? runVisualGate;
  const interactionGate = deps.interactionGate ?? runInteractionGate;
  const judge = deps.judge ?? runAcceptanceGate;
  const capBaseline = deps.capabilityBaseline ?? readCapabilityBaseline;
  const capCurrent = deps.capabilityCurrent ?? readCapabilityCurrent;
  const userPathsNote = deps.userPathsNote ?? buildUserPathsNote;
  const tierGateRunner = deps.tierGate ?? runTierGate;
  // eslint-disable-next-line no-console
  const note = deps.note ?? ((line: string): void => console.log(line));
  const criticControllers = new Map<string, ReturnType<typeof createBoundedCriticController>>();
  return async (root, gateCtx) => {
    // Explicit `=== false` — an undefined ctx means the caller did not tell us,
    // which must not be read as "the ladder was green".
    const ladderRed = gateCtx?.ladderPassed === false;
    // Primary mode: the only objective rung is the trivial bootstrap, and the
    // real execution gate joins via redetect only on the NEXT turn (one-turn
    // lag). So gate the artifact's runtime HERE too — idempotent with the
    // redetected execution rung on later turns.
    //
    // SECONDARY mode (objective gates exist) under MAX FIDELITY also runs the
    // vision review here. It used to run only in primary mode, so a run whose
    // only red rung was a synthetic anti-vacuous self-gate never reached vision:
    // the ladder stayed red, the aesthetic review was skipped, and the model
    // stalled with no visual feedback while fidelity-max verify still BLOCKED
    // delivery on that same vision score (Generator≠Evaluator). Ordering is
    // preserved: the review runs only once the deliverable is OPERATIONAL
    // (execution passes) and BEHAVING as specified (user paths not failing) —
    // never grade pixels of an app that does not run or misbehaves.
    const fidelity = resolveFidelity(root);
    let visualNote = '';
    let capabilityAdvisory = '';
    // Quality-tier gate (0.5) input: the captures observed THIS turn (the
    // visual gate's temporal captures per page), collected wherever the visual
    // gate ran so the tier gate can measure in every mode.
    let tierCaptures: string[] = [];
    // Evidence-gate (B/D) inputs: the interaction/visual outcomes observed on
    // THIS turn, hoisted so the judge-pass audit at the end can see what
    // actually ran regardless of which branch ran it.
    let interactionOutcome: { skipped: boolean; passed: boolean } | null = null;
    let visualOutcome: { skipped: boolean; passed: boolean } | null = null;
    if (deps.primary || fidelity.max) {
      const exec = await executionGate(root);
      if (!exec.passed) {
        // Operational gate: a build that does not run cannot be accepted, in
        // either mode. (In secondary mode this gate only runs on a red ladder
        // under runAcceptanceDespiteLadder; returning here avoids judging /
        // grading a broken build.)
        return {
          passed: false,
          feedback: `EXECUTION FAILED — the code must run before it can be accepted:\n${exec.outputTail}`,
        };
      } else {
        // Behavioral gate: do not grade how it LOOKS while user paths FAIL —
        // fix the broken UX first (the required ordering).
        const uv = userPathsNote(root);
        const behavioralFailing = Boolean(uv?.trusted && /User-path validation FAILED/.test(uv.note));
        // Interaction gate: the loop must converge against the SAME behavioural
        // bar `uap verify` enforces. Running it only on the verify side would
        // recreate the Generator≠Evaluator divergence this file already records
        // (run Y): the loop converges happily, then the release gate rejects the
        // result with feedback the loop never saw and cannot act on.
        if (!behavioralFailing) {
          const interaction = await interactionGate(root, {
            ...(fidelity.max
              ? { modes: ['core', 'accelerated', 'soak'] as ProbeMode[], strictCoverage: true }
              : {}),
          });
          // Record for the finalizePass evidence audit below — every gate
          // invocation site MUST record its outcome or the audit degrades to
          // null (fail-safe: vacuous ⇒ refusal, never acceptance).
          interactionOutcome = { skipped: interaction.skipped, passed: interaction.passed };
          if (!interaction.skipped && !interaction.passed && (deps.primary || fidelity.max)) {
            return { passed: false, feedback: interaction.feedback };
          }
        }
        if (!behavioralFailing) {
        // Capability regression: it runs, and it BEHAVES — but does it still
        // DO as much?
        //
        // Placed after the interaction gate on purpose. Both verdicts can fire
        // on the same turn, and the interaction gate's is strictly more useful:
        // it names WHICH promised behaviour broke, while this one names a
        // magnitude. Reporting the magnitude first sends the next turn after a
        // number instead of a defect — the misdirected-feedback failure this
        // subsystem exists to prevent. Same reason the visual/vision gates sit
        // behind it.
        //
        // Both readings come off disk, written by the execution gate above as a
        // byproduct of the browser session it already opened — so this costs no
        // extra launch, and a profile cannot exist for a build that did not run.
        // That makes the "never grade the capability of something that does not
        // run" rule structural rather than a matter of call ordering.
        //
        // This is the gap every other rung leaves open: a build can BUY a clean
        // verdict by doing less. Measured on octopus_invaders_v4 (2026-08-19): a
        // run took the gate score 0% -> 100% while draw calls went 12 -> 3,
        // listeners 8 -> 3 and frames-per-7s 419 -> 25. The acceptance judge
        // scored that 8/9, and --keep-best could not help because it rolls back
        // on the gate SCORE, which had gone UP.
        const cmp = compareCapability(capBaseline(root), capCurrent(root));
        if (cmp.regressed) {
          return { passed: false, feedback: capabilityFeedback(cmp) };
        }
        capabilityAdvisory = capabilityNote(cmp);
        }
        if (!behavioralFailing) {
          // Visual gate: watch the artifact RUN — the observation summary becomes
          // judge evidence (a code-evidence judge cannot see a never-started
          // animation; this can).
          // The resolved spec (the run's original instruction) flows through so
          // a spec-mandated CDN dependency is mirrored by the gate's static
          // server (cdn-mirror.ts) instead of blank-failing a compliant build.
          const rootSpec = deps.specs.resolve(root);
          const sceneContract = loadOutcomeBlueprint(root)?.sceneContract;
          const visual = await visualGate(root, {
            ...(rootSpec ? { specText: rootSpec } : {}),
            ...(sceneContract ? { sceneContract } : {}),
          });
          // STRUCTURAL findings block in EVERY mode. Previously a visual failure
          // was blocking only in primary mode, so in secondary mode a page that
          // threw or painted nothing was demoted to a note for the text judge —
          // "the code loads and the suite is green" was then sufficient to be
          // accepted. That is the exact gap the stub-write class exploits: a
          // skeleton loads cleanly. Graded richness floors stay mode-dependent
          // (a scaffold epic may legitimately render sparsely); binary facts
          // about the page do not.
          // `!passed` is required alongside `structural`: it is what makes the
          // non-final-epic allowance apply here too (a compliant SCAFFOLD epic's
          // throw-TODO bodies are uncaught errors, and downgrading to passed is
          // how that stays satisfiable), and it keeps a "renders clean" verdict
          // from ever being returned as a blocking failure.
          visualOutcome = { skipped: visual.skipped, passed: visual.passed }; // evidence audit input — do not skip recording
          const sceneContractFailed = visual.pages.some((page) => page.sceneProbe && !page.sceneProbe.passed);
          if (!visual.skipped && !visual.passed && (deps.primary || visual.structural || sceneContractFailed)) {
            return { passed: false, feedback: structuralFeedback(visual) };
          }
          visualNote = visualRuntimeNote(visual);
          tierCaptures = selectTemporalEvidence(visual.pages.map((pg) => pg.screenshots));
          // Fidelity-max: the loop must converge against the SAME aesthetic bar
          // verify enforces, or "delivered" and "verified" diverge (run Y).
          // Runs in primary mode (always, as before) and in secondary mode under
          // max fidelity (the new path that breaks the self-gate catch-22).
          if (!visual.skipped && (deps.primary || fidelity.max)) {
            const visionReview = deps.visionReview ?? visionAcceptanceFeedback;
            const shots = selectTemporalEvidence(visual.pages.map((pg) => pg.screenshots), 4, 4);
            const visionFail = await visionReview(
              root,
              deps.specs.resolve(root),
              shots,
              visual.pages.map((page) => page.captureEvidence ?? [])
            );
            if (visionFail) {
              return { passed: false, feedback: visionFail };
            }
          }
        }
      }
    } else {
      // SECONDARY mode, ordinary fidelity: none of the observation gates above
      // ran at all, so acceptance rested on the objective gates plus a
      // code-reading judge. "It builds, the suite is green, the page loads" was
      // therefore sufficient — and that is exactly what a skeleton satisfies: a
      // stub compiles, imports, and loads without complaint.
      //
      // Observe the running artifact here too, and block on STRUCTURAL findings
      // only (see structuralProblems): a page that threw, never loaded, lost a
      // dependency, or demands a canvas that does not exist. The graded richness
      // floors stay advisory in this mode — a sparse canvas has legitimate
      // explanations mid-build and hard-failing it re-creates the
      // unsatisfiable-gate class the epic controller already solved for.
      //
      // The observation also becomes judge evidence, which the note further down
      // has always claimed to do in BOTH modes ("discarding it in secondary mode
      // meant paying for a headless browser pass and then throwing the result
      // away") but could not, because visualNote was only ever assigned inside
      // the branch above. It costs one browser pass per acceptance turn, and
      // self-skips on projects with no entry pages.
      //
      // The interaction gate is deliberately NOT promoted here: its verdicts have
      // a live history of false positives, and adding a second browser pass to
      // every turn is not worth importing that risk. It stays primary/max-gated.
      const secondarySpec = deps.specs.resolve(root);
      const sceneContract = loadOutcomeBlueprint(root)?.sceneContract;
      const visual = await visualGate(root, {
        ...(secondarySpec ? { specText: secondarySpec } : {}),
        ...(sceneContract ? { sceneContract } : {}),
      });
      visualOutcome = { skipped: visual.skipped, passed: visual.passed }; // evidence audit input — do not skip recording
      if (!visual.skipped) {
        const sceneContractFailed = visual.pages.some((page) => page.sceneProbe && !page.sceneProbe.passed);
        if (!visual.passed && (visual.structural || sceneContractFailed)) {
          return { passed: false, feedback: structuralFeedback(visual) };
        }
        visualNote = visualRuntimeNote(visual);
        tierCaptures = selectTemporalEvidence(visual.pages.map((pg) => pg.screenshots));
      }
    }
    // Quality-tier gate (0.5, shadow-first): measure the observed captures
    // against the project's derived tiers. Deterministic — it runs BEFORE the
    // judge call, so a below-tier artifact in block mode is refused DONE
    // without spending the judge turn, and its gap report feeds the loop with
    // the same worst-first directives `uap quality gap` prints. Shadow mode
    // (the default) assesses and notes; only UAP_TIER_GATE=block refuses.
    const tierGateResult = tierGateRunner({
      projectRoot: root,
      captures: tierCaptures,
      // Scope: the tier gate assesses visual/creative artifacts only; a code or
      // documentation mission must not gate on visual PNG tiers.
      artifactKind: loadOutcomeBlueprint(root)?.sceneContract ? 'visual' : 'unknown',
      mode: resolveTierGateMode(process.env),
      maxFidelity: resolveFidelity(root).max,
    });
    // Wave 4 G / wave 5 K — the convergence budget + the shadow-agreement
    // join. A real deliver acceptance check that exercised a tier is a real
    // measured event on a real artifact by a real model, and it is exactly
    // the evidence the tier gate's shadow→block promotion decision is
    // starved of ("ladder-only runs are not yet observed" — the gate's own
    // promotion note; the convergence log held 0 runs because only the
    // harvested `uap quality ladder` CLI ever wrote it). One 1-round,
    // 1-candidate run per (tier, capture) report — BOTH outcomes: the
    // below-tier cuts are the budget's other half.
    //
    // K defers the write to VERDICT time so each record also carries
    // judgePassed — the dual-arm join the promotion readout names as its
    // missing half ("this budget plus the gate-shadow false-positive
    // count"): a below-tier shadow flag on a turn the judge passed is
    // exactly the false positive that promoting to block mode would start
    // refusing. When the judge is never consulted (the block-mode refusal
    // below), the records still land with judgePassed ABSENT — an honest
    // null, never a zero that would read as agreement. Best effort by
    // design: a read-only project root must not fail the delivery.
    const pendingTierRuns = tierGateResult.reports.map((report) => ({
      tier: report.tier,
      outcome: (report.pass ? 'tier-reached' : 'cut-exhausted') as Parameters<typeof recordLadderRun>[1]['outcome'],
      rounds: 1,
      candidatesMeasured: 1,
      winnerPassed: report.pass,
      escalationFired: tierGateResult.escalated === true,
      model: null, // the acceptance path does not know the executor id
    }));
    const flushTierRuns = (judgePassed?: boolean): void => {
      if (tierGateResult.skipped) return;
      for (const record of pendingTierRuns) {
        try {
          recordLadderRun(root, {
            ...record,
            ...(judgePassed !== undefined ? { judgePassed } : {}),
          });
        } catch {
          /* best-effort — the budget must never break the delivery */
        }
      }
    };
    if (!tierGateResult.pass) {
      flushTierRuns(); // judge never consulted — honest null, not a zero
      return { passed: false, feedback: tierGateResult.feedback ?? `TIER GATE — below tier (see ${formatTierGateLine(tierGateResult)})` };
    }
    // Silence the non-events: an operator who turned the gate off, and
    // tier-less projects, must not see a line on every acceptance turn.
    const tierGateSilent =
      tierGateResult.skipped === 'gate off (UAP_TIER_GATE=off)' || tierGateResult.skipped === 'no derived tiers';
    if (!tierGateSilent) note(formatTierGateLine(tierGateResult));
    const resolvedSpec = deps.specs.resolve(root);
    const uvNote = userPathsNote(root);
    // Delivery-evidence gate (B) + over-claim metric (D): a judge (or churn
    // breaker) PASS is not deliverable on its own — audit the EXECUTABLE
    // evidence this turn actually produced (delivery-evidence.ts). A refused
    // pass returns passed:false, so the convergence loop takes another turn
    // while budget remains; every audited pass is appended to
    // .uap/delivery-evidence.jsonl for the delivered ∧ ¬verify cross-join.
    const evidenceGateOn = resolveEvidenceGate(undefined, process.env, root);
    const finalizePass = (v: {
      passed: boolean;
      feedback: string;
      score?: number;
    }): { passed: boolean; feedback: string; score?: number } => {
      // The metric records even with enforcement OFF — a disabled gate is
      // exactly where caught over-claims are most informative (security
      // review); only the refusal is gated by the knob.
      if (!v.passed) return v;
      const assessment = assessDeliveryEvidence({
        primary: deps.primary,
        ladderGreen: gateCtx?.ladderPassed === true,
        interaction: interactionOutcome,
        visual: visualOutcome,
        userPaths:
          uvNote?.trusted && uvNote.verdict
            ? {
                verdict: uvNote.verdict,
                trusted: uvNote.trusted,
                ...(uvNote.depth ? { depth: uvNote.depth } : {}),
                ...(uvNote.stale ? { stale: true } : {}),
              }
            : null,
      });
      appendEvidenceEvent(root, {
        ts: new Date().toISOString(),
        judgePassed: true,
        sufficient: assessment.sufficient,
        basis: assessment.basis,
        primary: deps.primary,
        ...(uvNote?.depth ? { journeys: { total: uvNote.depth.total, deep: uvNote.depth.deep } } : {}),
      });
      if (!evidenceGateOn || assessment.sufficient) return v;
      note(
        `⚖ acceptance: judge passed on ${assessment.basis} evidence — delivery refused, requiring executable behavioral proof (UAP_DELIVER_EVIDENCE_GATE=0 disables)`
      );
      return { passed: false, feedback: assessment.feedback };
    };
    // The secondary-mode note asserts the objective gates passed. That was safe
    // while acceptance only ever ran on a green ladder; under
    // runAcceptanceDespiteLadder it would instruct the judge to treat FAILING
    // build/test requirements as objectively verified — a direct route to
    // accepting criteria the gates are actively rejecting.
    const baseNote = deps.primary
      ? visualNote
      : ladderRed
        ? 'Objective project gates are currently FAILING on this turn — do NOT treat build/test-related requirements as verified. Judge only what the evidence supports.'
        : 'Objective project gates (build/test suite) ALL PASSED on this turn — treat test/build-related requirements as objectively verified.';
    // The visual observation is real evidence in BOTH modes; discarding it in
    // secondary mode meant paying for a headless browser pass and then throwing
    // the result away.
    const runtimeNote = [baseNote, deps.primary ? '' : visualNote, uvNote?.note, capabilityAdvisory]
      .filter(Boolean)
      .join(' ');
    let r: AcceptanceResult;
    try {
      r = await judge({
        // Judge view, not the builder's spec (epic-acceptance-view): the
        // shared spec carries build-time scope steering ("Do not add X yet" —
        // graded against a tree where later epics legitimately added X) and
        // mission-level evidence-artifact clauses the judge's source-code
        // evidence walk can never see. Both rejected every turn of every
        // green run until the wall died (sevo2/sevo3 measured). The
        // executable verification still happens via the journey rung here.
        spec: epicAcceptanceSpec(resolvedSpec),
        projectRoot: root,
        executor: deps.judgeExecutor,
        // Single-file deliverables (the bench's index.html runs 2-4k lines)
        // were truncated to a 20k-char head by the evidence defaults, so the
        // judge MISSed behaviors the frozen probes PASSED on the same tree —
        // measured live on a 7/7 tree (sevo3-r1). The 200k budget fits the
        // 131k-token model context beside the prompt. Paired with the
        // promoted-file cap scale in gatherEvidence.
        maxChars: 200_000,
        ...(deps.criticForm ? { criticForm: true } : {}),
        ...(runtimeNote ? { runtimeNote } : {}),
      });
    } catch (error) {
      // The tier measurement still counts when the judge dies mid-turn —
      // flush with the judge arm honestly ABSENT (no judgePassed key, not a
      // false that would read as disagreement), then propagate the crash.
      flushTierRuns();
      throw error;
    }
    const verdict = resolveAcceptanceVerdict(r, deps.primary);
    // Wave 5 K — the judge WAS consulted: every pending tier record now
    // carries its verdict. The JUDGE's call, not finalVerdict — the agreement
    // signal is tier-vs-judge, so a churn-breaker override (gates accepting
    // over the judge's rejection) must not masquerade as judge agreement.
    flushTierRuns(verdict.passed);
    // Secondary mode only: bounded consecutive judge rejections of
    // objectively-green turns hand the verdict back to the gates.
    //
    // `ladderRed` is load-bearing. The breaker's contract is "the gates say yes,
    // the judge keeps saying no — trust the gates", and it only resets its counter
    // on a PASSING verdict. Feed it red turns (as runAcceptanceDespiteLadder now
    // can) and the count climbs on turns where the gates are saying no too; once
    // it trips it never resets, so every later turn is force-accepted — including
    // the turn the ladder finally goes green, delivering with the judge still
    // holding that the spec is unmet. Red turns are simply not its business.
    let finalVerdict: { passed: boolean; feedback: string; score?: number };
    if (!deps.primary && !ladderRed) {
      const checked = deps.specs.breaker(resolvedSpec, root).check(resolvedSpec, verdict);
      if (checked.overridden) {
        note(
          '⚖ acceptance: judge rejected consecutive objectively-green turns — accepting on gates (raise UAP_DELIVER_ACCEPTANCE_FLIP_LIMIT to let the judge argue longer)'
        );
      }
      finalVerdict = finalizePass(checked);
    } else {
      finalVerdict = finalizePass(verdict);
    }
    return maybeRunAdversarialUpgrade({
      verdict: finalVerdict,
      ladderRed,
      root,
      spec: resolvedSpec,
      runtimeNote,
      visualNote,
      screenshotPaths: tierCaptures,
      executor: deps.adversarialCriticExecutor,
      runner: deps.adversarialCritic,
      maxPasses: deps.criticMaxPasses,
      minScore: deps.criticMinScore,
      note,
      controllers: criticControllers,
    });
  };
}
