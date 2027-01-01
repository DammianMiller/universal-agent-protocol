/**
 * `uap verify` — run the project's completion gates against whatever is on disk
 * and report pass/fail, independent of `uap deliver`.
 *
 * Why this exists: deliver's convergence loop verifies what IT produced, but an
 * agentic/opencode/Claude session that edits files directly never goes through
 * that loop — so a crash-class bug (the octopus TDZ) ships unverified. `uap
 * verify` closes that hole: it can be run manually, in CI, or from the Stop hook
 * (--strict, --runtime-only) to block a session from finishing on broken code.
 */

import { detectRungs, runTieredLadder, tierOf, type GateRung, type GateTier, type LadderResult } from '../delivery/verifier-ladder.js';
import { formatTierGateLine, resolveTierGateMode, runTierGate } from '../quality/tier-gate.js';
import { runAcceptanceGate, formatAcceptanceReport, type AcceptanceResult } from '../delivery/acceptance-judge.js';
import { runVisualGate, discoverEntryPages, type VisualVerdict } from '../delivery/visual-gate.js';
import { runInteractionGate, interactionSummary } from '../delivery/interaction-gate.js';
import type { InteractionVerdict, ProbeMode } from '../delivery/interaction/types.js';
import { resolveFidelity, type ResolvedFidelity } from '../delivery/fidelity.js';
import {
  checkUserValidationFreshness,
  createUserValidationRunner,
  resolveUserValidationMode,
  synthesizeUserValidationRung,
} from '../delivery/user-validation.js';
import { loadUapConfigRaw } from '../utils/config-loader.js';
import { compareVisualBaseline, driftSummary, approveVisualBaseline } from '../delivery/visual-baseline.js';
import {
  compareCapability,
  capabilityFeedback,
  readCapabilityBaseline,
  readCapabilityCurrent,
  writeCapabilityBaseline,
} from '../delivery/capability-profile.js';
import type { LoopExecutor } from '../delivery/convergence-loop.js';
import { loadOutcomeBlueprint, renderBlueprintMarkdown } from '../delivery/outcome-blueprint.js';
import { selectTemporalEvidence } from '../delivery/visual-evidence.js';
import type { ReferenceVisionPair } from '../delivery/reference-evidence.js';
import { scanStaticHollowness, type StaticHollownessFinding } from '../delivery/runtime-invariants.js';
import {
  formatAdversarialReport,
  resolveCriticBudget,
  runAdversarialCritic,
  type AdversarialCritiqueVerdict,
} from '../delivery/adversarial-critic.js';
import { createRoleExecutor, loadRoleRouting, type RoleExecutor } from '../delivery/role-router.js';
import type { ModelCompleteOptions } from '../models/executor.js';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join as joinPath } from 'node:path';

/**
 * Does the project render via <canvas>? Used to append canvas-specific aesthetic
 * guidance when the vision gate fails. Bounded shallow scan of .html/.js source
 * for `<canvas` or a 2D/WebGL context grab. Fail-soft: any error → false.
 */
export function projectUsesCanvas(dir: string): boolean {
  const SKIP = new Set(['node_modules', '.git', '.uap', 'dist', 'build', '.worktrees']);
  let filesRead = 0;
  const scan = (d: string, depth: number): boolean => {
    if (depth > 3 || filesRead > 80) return false;
    let entries: string[];
    try {
      entries = readdirSync(d);
    } catch {
      return false;
    }
    for (const e of entries) {
      if (SKIP.has(e)) continue;
      const p = joinPath(d, e);
      let st;
      try {
        st = statSync(p);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        if (scan(p, depth + 1)) return true;
      } else if (/\.(html?|js|mjs|cjs|jsx|ts|tsx)$/.test(e) && st.size < 512_000) {
        filesRead++;
        try {
          const txt = readFileSync(p, 'utf-8');
          if (/<canvas\b/i.test(txt) || /\.getContext\s*\(\s*['"](2d|webgl2?)['"]/i.test(txt)) return true;
        } catch {
          /* unreadable — skip */
        }
      }
    }
    return false;
  };
  return scan(dir, 0);
}

export interface VerifyOptions {
  /** Project directory to verify (default: cwd). */
  dir?: string;
  /** Treat "no verifiable gates" as a failure (fail-closed). */
  strict?: boolean;
  /** Run ONLY the runtime execution gate — cheap, for the Stop hook. */
  runtimeOnly?: boolean;
  /** Include the expensive integration / deploy-dev tiers (default: stop at runtime). */
  full?: boolean;
  /** Comma-separated rung-id subset filter. */
  gates?: string;
  /** Emit JSON instead of a text report. */
  json?: boolean;
  /** Per-rung timeout override (ms). */
  timeoutMs?: number;
  /** Spec text to judge behavioral completeness against (the acceptance gate). */
  acceptanceSpec?: string;
  /** Model executor for the acceptance gate (injected; verifyCommand builds it). */
  acceptanceExecutor?: LoopExecutor;
  /** Visual gate: render entry pages, check blank/static/errors, save
   * screenshots (default ON for web artifacts; false disables; fail-open
   * without a browser). */
  visual?: boolean;
  /** Override the resolved fidelity mode (default: resolveFidelity(dir)). Test seam. */
  fidelity?: ResolvedFidelity;
  /** Approve the current run's screenshots as the regression baseline (no gating). */
  approveVisual?: boolean;
  /** Pin the CURRENT capability reading as the new baseline. The escape hatch for
   *  an intentional simplification — without it the only way past a capability
   *  block is to re-inflate numbers, which is the behaviour this gate exists to
   *  discourage. Mirrors --approve-visual. */
  approveCapability?: boolean;
  /** Run the user-path validation gate (.uap/user-paths.json journeys through
   * the real client). Standalone flag; deliver wires it as the terminal rung. */
  userPaths?: boolean;
  /** Stop-hook mode: run the user-path gate ONLY when the done-claim is not
   * already covered — i.e. delivery.userValidation is on, a manifest exists,
   * and the last report is missing/stale/failed for the CURRENT tree. A
   * fresh-pass report (code unchanged since validation) skips the cost. */
  userPathsAuto?: boolean;
  /** Run the interaction gate (default: on when a manifest exists). */
  interaction?: boolean;
  /** Option C1: run clean-context thinking-ON adversarial critic (5-axis rubric). */
  critic?: boolean;
  /** Injected thinking-ON critic executor (test seam; verifyCommand builds it). */
  criticExecutor?: RoleExecutor;
  /** Override minimum passing axis score for the adversarial critic (default 8). */
  criticMinScore?: number;
}

export interface VerifyVisionEvidence {
  available: boolean;
  score: number | null;
  /** Findings that remained after corroboration. */
  findings: string[];
  corroborated: boolean;
  blocked: boolean;
  referencePairs: ReferenceVisionPair[];
}

export interface VerifyResult {
  passed: boolean;
  exitCode: number;
  /** True when there were no gates to run at all. */
  empty: boolean;
  report: string;
  ladder?: LadderResult;
  rungs: GateRung[];
  acceptance?: AcceptanceResult;
  visual?: VisualVerdict;
  vision?: VerifyVisionEvidence;
  interaction?: InteractionVerdict;
  /** Option C1 adversarial critique verdict (when --critic or max fidelity runs it). */
  critic?: AdversarialCritiqueVerdict;
  /** Option B3 deterministic static hollowness findings (when detected). */
  hollownessFindings?: StaticHollownessFinding[];
  /** Which gates blocked, for machine consumers of the JSON output. */
  blockedBy?: string[];
}

/** Core verify logic — pure-ish (no process.exit), so it is unit-testable. */
export async function runVerify(opts: VerifyOptions = {}): Promise<VerifyResult> {
  const dir = opts.dir ?? process.cwd();
  const fidelity = opts.fidelity ?? resolveFidelity(dir);
  let rungs = detectRungs(dir);

  if (opts.gates) {
    const want = new Set(opts.gates.split(',').map((s) => s.trim()).filter(Boolean));
    rungs = rungs.filter((r) => want.has(r.id));
  }
  if (opts.runtimeOnly) {
    rungs = rungs.filter((r) => tierOf(r) === 'runtime');
  }

  let uvMode: 'block' | 'advisory' | null = opts.userPaths ? 'block' : null;
  if (!uvMode && opts.userPathsAuto) {
    const raw = (() => { try { return loadUapConfigRaw(dir) ?? {}; } catch { return {}; } })();
    const mode = resolveUserValidationMode(
      ((raw as Record<string, unknown>).delivery as Record<string, unknown> | undefined)?.userValidation
    );
    if (mode !== 'off') {
      const fresh = checkUserValidationFreshness(dir);
      // fresh-pass: the CURRENT tree already validated green — no cost, no rung.
      // na: no manifest/paths — nothing to run.
      if (fresh.status !== 'fresh-pass' && fresh.status !== 'na') uvMode = mode;
    }
  }
  if (uvMode) {
    const uvRung = synthesizeUserValidationRung(uvMode);
    if (uvRung && !rungs.some((r) => r.id === uvRung.id)) rungs = [...rungs, uvRung];
  }

  // A RENDERABLE deliverable is verifiable even with zero build/test rungs. This
  // early-return used to fire on `rungs.length === 0` alone, skipping the visual,
  // vision and behavioral gates outright and exiting 0 — so a static page with no
  // package.json (the common single-file web app) sailed through the DONE gate
  // having been validated by nothing at all, even at fidelity:max. Bail out only
  // when there is genuinely nothing to look at AND nothing to run.
  const entryPages = discoverEntryPages(dir);
  const hasEntryPages = entryPages.length > 0;
  if (rungs.length === 0 && !hasEntryPages) {
    const emptyAcceptance =
      opts.acceptanceSpec && opts.acceptanceExecutor
        ? await runAcceptanceGate({ spec: opts.acceptanceSpec, projectRoot: dir, executor: opts.acceptanceExecutor })
        : undefined;
    const emptyAcceptanceBlocks = Boolean(
      emptyAcceptance && !emptyAcceptance.passed && (opts.strict || fidelity.max)
    );
    const emptyAcceptanceReport = emptyAcceptance ? `\n${formatAcceptanceReport(emptyAcceptance)}` : '';
    // Fail-closed under --strict or max fidelity: "we could not check anything"
    // must never be reported as "verified". Otherwise it's an honest no-op.
    const gatePassed = !(opts.strict || fidelity.max);
    const passed = gatePassed && !emptyAcceptanceBlocks;
    const msg = opts.runtimeOnly
      ? 'no runnable artifact detected — nothing to execute'
      : 'no verifiable gates detected (no build/test/runnable artifact, no entry page)';
    return {
      passed,
      exitCode: passed ? 0 : 1,
      empty: true,
      report: `${!gatePassed ? 'UNVERIFIED' : 'SKIP'}: ${msg}${emptyAcceptanceReport}`,
      rungs,
      acceptance: emptyAcceptance,
    };
  }

  // Cheap-first floor: execute the deterministic ladder BEFORE spending LLM
  // acceptance time so --runtime-only (Stop-hook fast path) fails fast when
  // the runtime execution gate is already red. Max fidelity promotes past
  // `runtime` into `integration` so integration-tier gates run before "done".
  const maxTier: GateTier = opts.full ? 'deploy-dev' : fidelity.max ? 'integration' : 'runtime';
  const ladder = await runTieredLadder(rungs, dir, {
    maxTier,
    // At max fidelity, a test rung that ran ZERO tests is not a pass: "there
    // were no tests" must never be reported as "the tests passed".
    requireTestsRan: fidelity.max,
    ...(uvMode ? { userValidationRunner: createUserValidationRunner() } : {}),
    ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
  });

  // The acceptance gate (behavioral completeness) runs after the deterministic
  // ladder. Under --runtime-only (Stop-hook path), skip the LLM acceptance call
  // fail-fast whenever the deterministic runtime gate already failed.
  const acceptanceWanted = Boolean(opts.acceptanceSpec && opts.acceptanceExecutor);
  const acceptanceSkippedForRuntime = Boolean(acceptanceWanted && opts.runtimeOnly && !ladder.passed);
  const acceptance =
    acceptanceWanted && !acceptanceSkippedForRuntime && opts.acceptanceSpec && opts.acceptanceExecutor
      ? await runAcceptanceGate({ spec: opts.acceptanceSpec, projectRoot: dir, executor: opts.acceptanceExecutor })
      : undefined;
  // Acceptance is a JUDGMENT: by default it only affects the exit code under
  // --strict, so its nondeterminism never hard-blocks a session. Under max
  // fidelity the acceptance judge is REQUIRED — a failing verdict blocks.
  const acceptanceBlocks = Boolean(acceptance && !acceptance.passed && (opts.strict || fidelity.max));
  const acceptanceReport = acceptance
    ? `\n${formatAcceptanceReport(acceptance)}`
    : acceptanceSkippedForRuntime
      ? '\nacceptance review SKIPPED — runtime execution gate failed; fix the runtime error first.'
      : '';

  // Even below max fidelity, say so plainly rather than let a green tick imply
  // the code was tested when nothing ran.
  const untested = ladder.results.filter((r) => r.zeroTests).map((r) => r.name);
  const untestedReport =
    untested.length > 0
      ? `\n⚠ ${untested.join(', ')} ran ZERO tests — passing because there is nothing to run is not evidence the code works.${fidelity.max ? ' (max fidelity: this BLOCKS)' : ' Write tests.'}`
      : '';

  // Visual gate: the rendered truth. Runs by default whenever the project has
  // entry pages (opts.visual === false disables); fail-open without a browser.
  // --runtime-only (the Stop hook's cheap path) skips it unless explicitly
  // forced with visual: true — sampling frames in a real browser is not cheap,
  // and minimal fixtures legitimately render near-blank.
  let visual: VisualVerdict | undefined;
  // Under max fidelity the visual gate runs even on the runtime-only (Stop-hook)
  // path — a UI that renders wrong is a real failure regardless of how cheap the
  // caller wanted to be.
  const visualWanted = opts.visual === true || (opts.visual !== false && (!opts.runtimeOnly || fidelity.max));
  // ORDER MATTERS: build/run/test FIRST, rendered truth only after they pass.
  // Pixels of an artifact that does not compile or does not run are not evidence
  // of anything, and grading them is actively HARMFUL: the vision reviewer
  // returns confident, specific aesthetic complaints (palette, typography,
  // spacing) about a screen that only exists because the app is broken, and the
  // fix loop then chases those instead of the real defect. Observed live
  // (octopus_invaders_v3, 2026-07-22): several iterations spent on palette
  // notes for a game that had NO render loop at all. It also wastes a headless
  // browser pass plus a vision-model call on every failing turn.
  const ladderGreen = ladder.passed;

  // ── Capability regression ─────────────────────────────────────────────────
  // "Does it still do as much?" — the one question no other rung here asks, and
  // the one a build can answer YES to by doing LESS. Reads the profile the
  // ladder's own execution rung just wrote, so it costs no browser pass.
  //
  // Reachable from verify, not only from deliver, on purpose. A deliver-only bar
  // re-creates the Generator!=Evaluator divergence this codebase records: the
  // agentic/direct-edit sessions that never enter the convergence loop are
  // exactly the ones that produced the recorded regression, and `uap verify`
  // from the Stop hook is the only thing standing behind them.
  //
  // Blocks under --strict or max fidelity, advisory otherwise: it is a young
  // check with a real false-positive surface, and a wrong block wedges a run.
  let capabilityReportPrefix = '';
  // Refused mid-run. The executor has run_bash, so without this it can promote
  // its own gutted reading to the baseline and launder the regression
  // permanently — the same shape as the self-authored `verify.sh -> exit 0`
  // this codebase already had to close once. Approving a simplification is an
  // OPERATOR decision, taken between runs.
  const approvingInsideARun = Boolean(opts.approveCapability && process.env.UAP_DELIVER_ACTIVE === '1');
  if (approvingInsideARun) {
    capabilityReportPrefix =
      '\n⚠ --approve-capability REFUSED: a delivery run is in progress. Re-pin the baseline outside the run.';
  } else if (opts.approveCapability) {
    const cur = readCapabilityCurrent(dir);
    if (cur?.measured && writeCapabilityBaseline(dir, cur)) {
      capabilityReportPrefix = '\n✓ capability baseline approved → .uap/capability/baseline.json';
    } else {
      capabilityReportPrefix = `\n⚠ capability baseline NOT approved — nothing measurable to pin (${cur?.reason ?? 'no reading'})`;
    }
  }
  const capability =
    ladderGreen && (!opts.approveCapability || approvingInsideARun)
      ? compareCapability(readCapabilityBaseline(dir), readCapabilityCurrent(dir))
      : null;
  const capabilityBlocks = Boolean(capability?.regressed && (opts.strict || fidelity.max));
  const capabilityReport =
    capabilityReportPrefix +
    (capability?.regressed
      ? `\n${capabilityFeedback(capability)}${capabilityBlocks ? '' : '\n(advisory — pass --strict or raise fidelity to make this block)'}`
      : '');

  // ── Interaction gate ──────────────────────────────────────────────────────
  // Between "it runs" and "it looks right": does it DO what it promised, under
  // real input? Runs only once the ladder is green (driving a build that does
  // not compile proves nothing) and BEFORE the visual/vision pass, because a
  // vision judge grades a frame and a frozen frame is indistinguishable from a
  // working one — a broken build can collect a passing aesthetic score, and the
  // fix loop then chases palette notes instead of the defect. Observed live
  // (octopus_invaders_v3, 2026-07-25): visual gate `passed: true` on a build
  // whose render loop died three seconds in.
  let interaction: InteractionVerdict | undefined;
  // The ORIGINAL spec text (the persisted .uap/mission.md ranks first in
  // resolveAcceptanceSpecAuto). Flows to the gates' static servers: when the
  // spec explicitly mandates a CDN dependency, the server mirrors those pinned
  // URLs so the no-network validation browser can verify a compliant artifact
  // instead of failing it as a blank canvas (cdn-mirror.ts).
  const verifySpec = opts.acceptanceSpec ?? resolveAcceptanceSpecAuto(dir) ?? undefined;
  // Excluded from --runtime-only for the same reason as the visual gate: that is
  // the Stop hook's CHEAP path, run under a 120s kill, and driving a real
  // browser through a probe suite is not cheap. Without this exclusion, merely
  // having a manifest turns every session-end check into a browser run that the
  // outer timeout kills mid-probe — skipping the teardown that reaps Chromium.
  const interactionWanted =
    opts.interaction !== false && (!opts.runtimeOnly || fidelity.max);
  if (ladderGreen && interactionWanted && hasEntryPages) {
    // Auto-mine the manifest when none exists (deterministic baseline, no
    // model): a missing manifest used to silently skip the whole interaction
    // gate — measured live 2026-11-29 (inkling-2 arm), a client finished a
    // round with interaction UNMEASURED while the SOTA rounds pass 6/6
    // probes. Fail-soft: when mining returns null (no requirements, no web
    // entry, mining failure) the gate keeps its historical advisory skip.
    try {
      const { manifestNeedsRemine } = await import('./interaction.js');
      if (manifestNeedsRemine(dir, verifySpec)) {
        const { autoMineInteractionManifest } = await import('./interaction.js');
        const mined = await autoMineInteractionManifest(dir);
        if (mined) {
          console.log(
            `  · interaction manifest (re-)mined from the current requirements (${mined.probes} baseline probe(s)) → ${mined.path}`
          );
        }
      }
    } catch {
      /* fail-soft: the gate below reports the skip as before */
    }
    // Max fidelity runs every mode — including the soak probes that prove the
    // artifact survives sustained use, which is where "playable for many levels"
    // is actually decided.
    interaction = await runInteractionGate(dir, {
      ...(verifySpec ? { specText: verifySpec } : {}),
      ...(fidelity.max
        ? { modes: ['core', 'accelerated', 'soak'] as ProbeMode[], strictCoverage: true }
        : {}),
      // Keep the whole gate inside the Stop hook's budget when max fidelity
      // forces it onto the runtime-only path.
      ...(opts.runtimeOnly ? { budgetMs: 60_000, probeTimeoutMs: 20_000 } : {}),
    });
  }
  // Standard: a missing manifest / unavailable driver fails OPEN (advisory).
  // Max: a skip fails CLOSED — but only where behaviour was actually DECLARED.
  // "Promised behaviour under real input" needs a promise: with no requirements
  // anywhere in the graded tree (no spec, nothing to mine) the skip is a
  // vacuum, not a defect. Measured 2027-01-01: a session that wrote zero repo
  // files was hard-blocked at its stop because the worktree sweep graded a
  // stale, manifest-less checkout whose only unmerged change was a docs
  // illustration — the skip blocked over promises that did not exist. A spec
  // plus a missing manifest still fails closed: that is the inkling-2 case
  // this gate exists for (declared requirements, interaction never exercised).
  //
  // Tested on `skipped` DIRECTLY rather than on `!passed`: skipped verdicts
  // carry passed:true, so the obvious `!passed && (max || !skipped)` spelling
  // makes the max-fidelity clause unreachable and the gate silently fails open
  // at exactly the fidelity where it is meant to be strictest. A FAILED
  // verdict (probes ran, behaviour misbehaved) blocks regardless of spec:
  // observed misbehaviour is evidence, a skip is policy.
  const interactionBlocks = Boolean(
    interaction &&
      (interaction.skipped ? fidelity.max && Boolean(verifySpec) : !interaction.passed)
  );
  const interactionReport = interaction
    ? `\n${interaction.passed && !interaction.skipped ? interactionSummary(interaction) : interaction.feedback}`
    : '';

  // A build that does not behave gets no aesthetic review: grading the pixels of
  // a game that cannot be played sends the next turn after the wrong defect.
  const interactionGreen = !interaction || interaction.passed || interaction.skipped;
  const visualSkippedForLadder = visualWanted && hasEntryPages && (!ladderGreen || !interactionGreen);
  if (visualWanted && hasEntryPages && ladderGreen && interactionGreen) {
    const sceneContract = loadOutcomeBlueprint(dir)?.sceneContract;
    visual = await runVisualGate(dir, {
      ...(verifySpec ? { specText: verifySpec } : {}),
      ...(sceneContract ? { sceneContract } : {}),
      ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
    });
  }
  // Standard: a no-browser SKIP fails open. Max: fail CLOSED — a project with
  // entry pages that could not be visually observed is NOT verified.
  const visualBlocks = Boolean(visual && !visual.passed && (fidelity.max || !visual.skipped));
  let visualReport = visual ? `\n${visual.feedback}` : '';
  // Say plainly that rendering was NOT checked — silence here would read as
  // "the visuals are fine" on exactly the runs where nothing was observed.
  if (visualSkippedForLadder) {
    // Name the ACTUAL cause. Telling an agent "the build/run gates must pass
    // first" when the build compiled and ran fine, and it was the BEHAVIOUR that
    // failed, points it at the wrong gate — the misdirected-feedback failure
    // this whole subsystem exists to prevent.
    visualReport += ladderGreen
      ? '\nvisual + aesthetic review SKIPPED — the artifact does not yet behave as promised. ' +
        'Fix the interaction failures above; how it looks is only judged once it works.'
      : '\nvisual + aesthetic review SKIPPED — the build/run gates must pass first. ' +
        'Fix the failing gate above; rendering is only judged once the artifact compiles and runs.';
  }

  // Visual regression baselines. --approve-visual pins the current look; otherwise
  // (when baselines are enabled and the gate actually rendered) compare against the
  // approved baseline and, under max fidelity, block on drift beyond threshold.
  let baselineBlocks = false;
  if (visual && !visual.skipped) {
    if (opts.approveVisual) {
      const approved = approveVisualBaseline(dir);
      visualReport += `\n✓ visual baseline approved (${approved.length} page(s)) → .uap/visual/baseline/`;
    } else if (fidelity.visualBaselines) {
      const drifts = compareVisualBaseline(dir);
      const summary = driftSummary(drifts);
      if (summary) visualReport += `\n${summary}`;
      if (fidelity.max && drifts.some((d) => d.drifted)) baselineBlocks = true;
    }
  }
  if (fidelity.max && visual?.skipped) {
    visualReport += '\n⚠ max fidelity: entry pages exist but no headless browser was available — visual verification could not run (fail-closed).';
  }
  // Quality-tier gate (quality-tier uplift 0.5, wired into the verify/stop-gate
  // path): measure the visual gate's captures against every tier the project
  // resolves (project store over the fleet-global store — a published global
  // tier reaches projects that never derived one). Shadow-first: the default
  // assesses and reports; UAP_TIER_GATE=block refuses below tier (exit 1 with
  // the worst-first directives), UAP_TIER_GATE=off silences. This closes the
  // second seam of the wave: the gate rode only the mission-acceptance turn,
  // so agent-driven delivers judged by THIS path were never measured against
  // the digitized bar (live case: the voxel-pagoda run, 5/7 axes below the
  // fable-high tier with no tier line in its verdict).
  let tierBlocks = false;
  if (visual && !visual.skipped) {
    try {
      const tierGate = runTierGate({
        projectRoot: dir,
        captures: selectTemporalEvidence(visual.pages.map((pg) => pg.screenshots)),
        mode: resolveTierGateMode(process.env),
        maxFidelity: fidelity.max,
        // Scope: the tier gate grades visual/creative outputs only. The
        // outcome blueprint's scene contract declares the task visual;
        // without one the artifact is code or documentation and the gate
        // stands down instead of grading a doc page against scene axes.
        artifactKind: loadOutcomeBlueprint(dir)?.sceneContract ? 'visual' : 'unknown',
      });
      // Silence the non-events (same doctrine as mission-acceptance): an
      // operator who turned the gate off, and tier-less projects, must not see
      // a line on every verify.
      const tierGateSilent =
        tierGate.skipped === 'gate off (UAP_TIER_GATE=off)' || tierGate.skipped === 'no derived tiers';
      if (!tierGateSilent) visualReport += `\n${formatTierGateLine(tierGate)}`;
      if ((tierGate.mode === 'block' || tierGate.escalated) && !tierGate.pass) {
        tierBlocks = true;
        if (tierGate.feedback) visualReport += `\n${tierGate.feedback}`;
      }
    } catch {
      /* tier measurement is fail-open in verify: a broken extractor must not fail a run */
    }
  }
  // Vision aesthetic review. Standard: advisory (adds context to the report).
  // Max: BLOCKING — a rendered UI that scores below fidelity.visionMinScore is a
  // real failure. Bridges the resolved vision endpoint/model into the env the
  // vision judge reads, so `fidelity.visionEndpoint` config works without export.
  let visionBlocks = false;
  let visionAvailable = false;
  let visionEvidence: VerifyVisionEvidence | undefined;
  if (visual && !visual.skipped) {
    visionEvidence = {
      available: false,
      score: null,
      findings: [],
      corroborated: false,
      blocked: false,
      referencePairs: [],
    };
    if (fidelity.visionEndpoint && !process.env.UAP_VISION_ENDPOINT) process.env.UAP_VISION_ENDPOINT = fidelity.visionEndpoint;
    if (fidelity.visionModel && !process.env.UAP_VISION_MODEL) process.env.UAP_VISION_MODEL = fidelity.visionModel;
    try {
      const { judgeScreenshots, visionSummary, visionJudgeConfigured, autodetectLocalVision, readDesignContext } = await import('../delivery/vision-judge.js');
      // Default the judge to the ACTIVE local model when it isn't explicitly
      // configured — a local vision-capable model (Qwen3.6 + mmproj) should be
      // used rather than reporting "no vision model".
      if (!visionJudgeConfigured()) await autodetectLocalVision();
      if (visionJudgeConfigured()) {
        visionAvailable = true;
        const shots = selectTemporalEvidence(visual.pages.map((pg) => pg.screenshots), 4, 4);
        // U-B: extract the configured reference target (if any) so the judge
        // grades against the reference bar instead of in a vacuum. Fail-soft:
        // no reference configured → unchanged behavior.
        let referencePaths: string[] | undefined;
        const referencePairs: ReferenceVisionPair[] = [];
        if (fidelity.referencePath) {
          const { extractReferenceImages } = await import('../delivery/reference-media.js');
          const ref = await extractReferenceImages(
            fidelity.referencePath,
            joinPath(dir, '.uap', 'reference-frames')
          );
          const { pairReferenceEvidence, referenceVisionPairs } = await import('../delivery/reference-evidence.js');
          const captures = loadOutcomeBlueprint(dir)?.sceneContract?.captures ?? [];
          for (const page of visual.pages) {
            const outputs = (page.captureEvidence ?? []).flatMap((capture) => capture.screenshot
              ? [{ id: capture.id, path: capture.screenshot, actualAtMs: capture.actualAtMs }]
              : []);
            const pairs = referenceVisionPairs(pairReferenceEvidence(captures, ref.frames, outputs));
            referencePairs.push(...pairs.slice(0, Math.max(0, 4 - referencePairs.length)));
          }
          // Declared captures pair by ID only; never infer positional matches.
          referencePaths = captures.length === 0 && ref.images.length > 0 ? ref.images : undefined;
          if (ref.images.length === 0) {
            visualReport += `\n(reference target configured but no frames extracted: ${ref.note})`;
          }
        }
        const verdict = await judgeScreenshots(
          shots,
          opts.acceptanceSpec ?? 'A polished, working application UI.',
          readDesignContext(dir),
          undefined,
          referencePaths,
          referencePairs
        );
        // Corroborate before reporting: asked for a `findings` list the judge
        // fills it whether or not defects exist, and a single still frame
        // invites claims about animation and hit-feedback it cannot show. Each
        // finding goes back with the image and is dropped unless the model can
        // point to what shows it.
        let visionCorroborated = false;
        if (verdict && verdict.findings.length > 0) {
          try {
            const { corroborateFindings } = await import('../delivery/vision-judge.js');
            const { kept, dropped } = await corroborateFindings(
              verdict.findings,
              shots,
              undefined,
              referencePairs
            );
            verdict.findings = kept;
            visionCorroborated = true;
            if (dropped.length > 0) {
              visualReport += `\n(${dropped.length} vision finding(s) discarded — the model could not point to anything in the temporal frames that shows them.)`;
            }
          } catch {
            visualReport += '\n(vision corroboration unavailable; findings remain advisory and cannot block.)';
          }
        }
        visionEvidence = {
          available: true,
          score: verdict?.score ?? null,
          findings: verdict?.findings ?? [],
          corroborated: visionCorroborated,
          blocked: false,
          referencePairs,
        };
        const summary = visionSummary(verdict);
        if (summary) visualReport += `\n${summary}`;
        // A low score that did NOT block must say so — silence here reads as
        // "the look was approved" on exactly the runs where it was not.
        if (
          fidelity.max &&
          fidelity.visionBlocking !== 'block' &&
          verdict &&
          verdict.score < fidelity.visionMinScore
        ) {
          visualReport +=
            `\n⚠ aesthetic score ${verdict.score}/10 is below the ${fidelity.visionMinScore} threshold, ` +
            `reported but NOT blocking (fidelity.visionBlocking = advisory). This judge has been measured ` +
            `producing confident findings that are false against the frame it graded, so it reviews rather ` +
            `than gates. Set fidelity.visionBlocking = "block" to make it gate again.`;
        }
        if (
          fidelity.max && fidelity.visionBlocking === 'block' && verdict &&
          verdict.score < fidelity.visionMinScore && (!visionCorroborated || verdict.findings.length === 0)
        ) {
          visualReport += '\n⚠ aesthetic score is below threshold but has no corroborated finding; reported, not blocking.';
        }
        if (
          fidelity.max &&
          fidelity.visionBlocking === 'block' &&
          visionCorroborated &&
          verdict &&
          verdict.findings.length > 0 &&
          verdict.score < fidelity.visionMinScore
        ) {
          visionBlocks = true;
          visualReport += `\n✗ max fidelity: aesthetic score ${verdict.score}/10 is below the ${fidelity.visionMinScore} threshold.`;
          // Canvas apps score low most often because the render loop is gated on an
          // active/'playing' state, so the FIRST screen the judge grades (menu/attract)
          // shows a blank <canvas>. Append the concrete, general fix so a weak model
          // gets an action, not just a score. (Board finding: draw the scene in every
          // state; keep any full-screen overlay transparent so it does not dim the canvas.)
          if (projectUsesCanvas(dir)) {
            visualReport +=
              '\nThe judge grades the FIRST screen a user sees. For a <canvas> app, run the render loop ' +
              'from load and DRAW THE SCENE (background, key sprites/preview) in EVERY state — including the ' +
              'menu/start/attract state — not only during active play; a blank canvas on the first screen is ' +
              'the most common cause of a low score. Keep any full-screen DOM overlay background transparent ' +
              'so the canvas shows through and is not dimmed, and use the vibrant on-theme palette.';
          }
        }
      } else if (fidelity.max) {
        visualReport += '\n⚠ max fidelity: no vision model available — aesthetic review skipped. No local vision-capable model was detected (/props, /health, /v1/models) and UAP_VISION_ENDPOINT/MODEL is unset. Launch a vision-capable backend or set UAP_VISION_ENDPOINT/MODEL (uap setup).';
      }
    } catch {
      // vision review is best-effort; never let it throw out of verify
    }
  }

  if (visionEvidence) visionEvidence.blocked = visionBlocks;

  // Record a visual-verification marker so the commit-time enforcer can tell
  // whether the UI on disk has been visually observed since it last changed.
  // Written whenever the gate actually rendered (not on a no-browser skip).
  if (visual && !visual.skipped) {
    try {
      const { writeFileSync, mkdirSync } = await import('fs');
      const { join } = await import('path');
      const visualPassed = visual.passed && !visionBlocks && !baselineBlocks;
      const markerDir = join(dir, '.uap', 'visual');
      mkdirSync(markerDir, { recursive: true });
      writeFileSync(
        join(markerDir, 'last-verdict.json'),
        JSON.stringify(
          { passed: visualPassed, mode: fidelity.mode, at: Math.floor(Date.now() / 1000), pages: visual.pages.map((p) => p.file) },
          null,
          2
        )
      );
    } catch {
      // marker is best-effort; a missing marker just makes the enforcer block (fail-closed)
    }
  }

  // Option B3: fast static hollowness scan (undefined constant-table lookups,
  // stubbed exports). Surfaced in the report and fed into adversarial critique.
  let hollownessFindings: StaticHollownessFinding[] = [];
  let hollownessReport = '';
  try {
    hollownessFindings = scanStaticHollowness(dir);
    if (hollownessFindings.length > 0) {
      hollownessReport =
        '\n⚠ STATIC HOLLOWNESS / RUNTIME INVARIANT FINDINGS:\n' +
        hollownessFindings
          .map((f) => `  - [${f.kind}] ${f.file}:${f.line} (${f.symbol}): ${f.detail}`)
          .join('\n');
    }
  } catch {
    /* static hollowness scan is fail-open */
  }

  // Option C1: clean-context thinking-ON adversarial critic (--critic or max fidelity).
  let critic: AdversarialCritiqueVerdict | undefined;
  let criticBlocks = false;
  let criticReport = '';
  const criticWanted =
    Boolean(opts.critic) ||
    (fidelity.max && process.env.UAP_VERIFY_CRITIC !== '0' && !opts.runtimeOnly);
  if (criticWanted && opts.criticExecutor && ladderGreen) {
    try {
      const criticSpec =
        opts.acceptanceSpec ??
        resolveAcceptanceSpecAuto(dir) ??
        'Evaluate completeness, craft density, cohesion, ergonomics, and runtime integrity of this deliverable.';
      const criticMinScore = opts.criticMinScore ?? resolveCriticBudget(dir).minScore;
      const criticScreenshots =
        visual && !visual.skipped && visionAvailable
          ? selectTemporalEvidence(visual.pages.map((pg) => pg.screenshots))
          : [];
      critic = await runAdversarialCritic({
        spec: criticSpec,
        projectRoot: dir,
        executor: opts.criticExecutor,
        visualNote: visualReport.trim() || undefined,
        interactionNote: interactionReport.trim() || undefined,
        screenshotPaths: criticScreenshots,
        minScore: criticMinScore,
      });
      criticReport = `\n${formatAdversarialReport(critic)}`;
      if (!critic.pass && !critic.parseError) {
        criticBlocks = true;
      }
    } catch {
      /* adversarial critic is fail-open when model is unreachable */
    }
  }

  // The header must reflect the OVERALL verdict, not just the objective ladder:
  // the ladder can pass while the visual/vision/acceptance/baseline gate blocks
  // (a broken-but-loading UI). Printing "VERIFIED ✓" then problems + exit 1 is
  // exactly how an agent mis-reads a failure as success and claims done.
  const blockedBy = [
    interactionBlocks && 'promised behaviour under real input',
    visualBlocks && 'visual/behavioral render',
    visionBlocks && 'aesthetic score',
    baselineBlocks && 'visual regression',
    tierBlocks && 'below quality tier',
    capabilityBlocks && 'capability regression',
    acceptanceBlocks && 'acceptance criteria',
    criticBlocks && 'adversarial critic',
  ].filter(Boolean) as string[];
  const overallPassed = ladder.passed && blockedBy.length === 0;
  const report =
    formatReport(ladder, overallPassed, blockedBy) +
    untestedReport +
    interactionReport +
    capabilityReport +
    visualReport +
    hollownessReport +
    acceptanceReport +
    criticReport;
  // Exit-code contract for the Stop hook: 0 = verified, 1 = a REAL gate failure
  // (the code is broken), 3 = INFRA failure (gate timed out / could not spawn /
  // killed by signal). The hook hard-blocks only on 1; 3 fails OPEN so a flaky
  // runner or a hung browser can never wedge a session on broken tooling.
  let exitCode = 0;
  if (!ladder.passed) {
    const realFailures = ladder.results.filter(
      (r) => !r.passed && !r.skipped && r.failureReason === 'exit'
    );
    exitCode = realFailures.length > 0 ? 1 : 3;
  }
  if (acceptanceBlocks && exitCode === 0) exitCode = 1;
  // Visual problems are REAL failures (blank canvas, static rAF scene,
  // runtime errors observed while watching) — they gate like broken code.
  // visionBlocks (max fidelity, low aesthetic score) and baselineBlocks (visual
  // regression drift) gate the same way.
  if ((visualBlocks || visionBlocks || baselineBlocks) && exitCode === 0) exitCode = 1;
  // A below-tier artifact in UAP_TIER_GATE=block mode gates the same way — the
  // operator pinned the bar explicitly, so refusing DONE here is the point.
  if (tierBlocks && exitCode === 0) exitCode = 1;
  // A behavioural failure is a REAL failure — the artifact ran and did not do
  // what it promised — so it gates like broken code rather than failing open.
  if (interactionBlocks && exitCode === 0) exitCode = 1;
  // A capability regression means the artifact runs and does LESS than the
  // pinned baseline. That is a real failure, not infra flakiness.
  if (capabilityBlocks && exitCode === 0) exitCode = 1;
  if (criticBlocks && exitCode === 0) exitCode = 1;
  return {
    passed: overallPassed,
    exitCode,
    empty: false,
    report,
    ladder,
    rungs,
    acceptance,
    visual,
    vision: visionEvidence,
    interaction,
    critic,
    hollownessFindings,
    blockedBy,
  };
}

function formatReport(ladder: LadderResult, overallPassed?: boolean, blockedBy: string[] = []): string {
  const lines: string[] = [];
  for (const r of ladder.results) {
    const mark = r.skipped ? 'SKIP' : r.passed ? 'PASS' : 'FAIL';
    lines.push(`  [${mark}] ${r.name}${r.failureReason ? ` — ${r.failureReason}` : ''}`);
    if (!r.passed && !r.skipped && r.outputTail) {
      lines.push(
        r.outputTail
          .split('\n')
          .slice(0, 12)
          .map((l) => `        ${l}`)
          .join('\n')
      );
    }
  }
  // Default to the ladder verdict, but let callers force NOT VERIFIED when a
  // non-ladder gate (visual/vision/acceptance) blocks even though the ladder
  // passed — so the header never says VERIFIED while the exit code is a failure.
  const passed = overallPassed ?? ladder.passed;
  const pct = Math.round(ladder.score * 100);
  const header = passed
    ? `VERIFIED ✓ (${pct}% of gates passed)`
    : `NOT VERIFIED ✗ (${pct}% of gates passed${blockedBy.length ? `; blocked by: ${blockedBy.join(', ')}` : ''})`;
  return `${header}\n${lines.join('\n')}`;
}

/** Completion options for the acceptance judge.
 *
 * The Stop-hook fast path (`--runtime-only --acceptance-auto`) must fit inside
 * a 60s harness Stop-hook timeout, so it disables upstream thinking, requests
 * JSON-grammar output, caps maxTokens at 4096 (also preventing 32k truncation
 * retries), and bounds the HTTP call to 25s. Full `--critic` keeps its own
 * fresh-context thinking-ON RoleExecutor unchanged.
 */
export function buildAcceptanceCompleteOptions(fast: boolean): ModelCompleteOptions {
  if (fast) {
    return {
      temperature: 0.1,
      thinking: false,
      jsonResponse: true,
      maxTokens: 4096,
      timeout: 25_000,
    };
  }
  return { temperature: 0.1 };
}

/** Build a text executor (prompt → completion) for the acceptance judge. */
async function buildAcceptanceExecutor(
  modelPreset?: string,
  endpoint?: string,
  opts?: { fast?: boolean }
): Promise<LoopExecutor> {
  const { OpenAICompatClient } = await import('../models/openai-compat-client.js');
  const { ModelPresets } = await import('../models/types.js');
  const presetId = modelPreset ?? process.env.UAP_DELIVER_MODEL ?? 'local-auto';
  const model = ModelPresets[presetId];
  if (!model) {
    throw new Error(`Unknown model preset '${presetId}'. Available: ${Object.keys(ModelPresets).join(', ')}. For the local inference stack use preset 'local-auto' (resolves the served model from the endpoint at call time); --endpoint <url> repoints any preset.`);
  }
  const resolved = endpoint ? { ...model, endpoint } : model;
  // Privacy signal: the acceptance gate ships project source to the model. Warn
  // when that endpoint is NOT local so a remote target is a conscious choice.
  const ep = resolved.endpoint ?? process.env.UAP_INFERENCE_ENDPOINT ?? '';
  if (ep && !/^https?:\/\/(localhost|127\.|0\.0\.0\.0|\[?::1\]?|192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/i.test(ep)) {
    process.stderr.write(`uap verify: acceptance gate will send project source to a NON-LOCAL endpoint (${ep}).\n`);
  }
  const completeOptions = buildAcceptanceCompleteOptions(Boolean(opts?.fast));
  const client = new OpenAICompatClient();
  return async (prompt: string) => {
    const r = await client.complete(resolved, prompt, completeOptions);
    return r.content;
  };
}

/** Build a fresh-context thinking-ON RoleExecutor for the adversarial critic (Option C1/C3). */
async function buildCriticExecutor(
  dir: string,
  modelPreset?: string,
  endpoint?: string
): Promise<RoleExecutor> {
  const { OpenAICompatClient } = await import('../models/openai-compat-client.js');
  const { ModelPresets } = await import('../models/types.js');
  const activePresetId = modelPreset ?? process.env.UAP_DELIVER_MODEL ?? 'local-auto';
  const basePreset = ModelPresets[activePresetId] ?? ModelPresets['local-auto'] ?? ModelPresets['qwen35-a3b'];
  const baseModel = endpoint ? { ...basePreset, endpoint } : basePreset;
  const routing = loadRoleRouting(dir, baseModel.id, baseModel.endpoint);
  const client = new OpenAICompatClient();
  return createRoleExecutor(client, routing.critic, baseModel);
}

/**
 * Auto-discover an acceptance/requirements spec for a DONE gate that has no
 * explicit --acceptance file (the completion gate / Stop hook). Priority:
 *   1. Explicit acceptance-criteria files (.uap/acceptance.md, REQUIREMENTS.md…)
 *   2. The completion ledger / TodoWrite plan — the agent's own declared plan of
 *      record for THIS session, so "did you actually finish what you set out to
 *      do?" is judged even in an interactive run with no deliver mission. Only
 *      the ledger's REMAINING items are judged: an item marked done is the
 *      agent's completion claim, already settled by `uap handsfree stop-check`
 *      (which allows the stop the moment every item is done) — re-judging it
 *      here re-asks stop-check's settled question with a judge whose evidence
 *      walk cannot see worktree/PR delivery (gatherEvidence skips .worktrees),
 *      so a 100%-done ledger blocked every session-end forever (pay2u
 *      2026-10-18: the Oct-02 bootstrap ledger, 7/7 done, was re-judged at
 *      every stop for two weeks).
 * Returns spec text, or null when nothing usable is found (→ acceptance skipped).
 */
export function resolveAcceptanceSpecAuto(dir: string): string | null {
  const read = (rel: string): string | null => {
    try {
      // Static ESM imports, not bare require(): this module ships as ESM, where
      // `require` is not a binding — it throws ReferenceError, the catch below
      // swallows it, and every acceptance-spec lookup silently returns null.
      // Type-checks and passes under vitest either way; only the shipped CLI
      // breaks. Found by test/no-bare-require-in-esm.test.ts.
      const p = joinPath(dir, rel);
      const t = readFileSync(p, 'utf-8').trim();
      return t || null;
    } catch {
      return null;
    }
  };
  // The mission file is the run's ORIGINAL instruction, persisted by `uap
  // deliver` at start. It ranks ahead of everything derived: the Phase 0
  // blueprint is the BUILDER's expansion of that instruction (auto-generated
  // quality targets beyond the original spec), and when it ranked ahead the
  // DONE-gate acceptance judge scored the mission against ~38 invented
  // binding targets — including ones that CONTRADICT the mission's explicit
  // choices (voxel-pagoda-ds4.1-7, 2026-12-04: blueprint demanded
  // "zero external asset requests" while the mission mandated an unpkg
  // importmap) — so the loop could not converge by construction.
  for (const rel of [
    '.uap/mission.md',
    '.uap/acceptance.md',
    '.uap/requirements.md',
    '.uap/blueprint.md',
    'ACCEPTANCE.md',
    'REQUIREMENTS.md',
    'SPEC.md',
  ]) {
    const t = read(rel);
    if (t) return t;
  }
  const bp = loadOutcomeBlueprint(dir);
  if (bp) return renderBlueprintMarkdown(bp);
  // The completion ledger is the agent's declared plan of record — its
  // REMAINING half. Same remaining-definition as completion-ledger.ts
  // remainingItems(): judged unless status is exactly 'done'. Items with no
  // status field (TodoWrite mirrors, bare arrays) stay judged.
  const raw = read('.uap/completion-ledger.json') ?? read('.uap/completion_ledger.json');
  if (raw) {
    try {
      const j = JSON.parse(raw);
      const items: unknown[] = Array.isArray(j) ? j : (j.items ?? j.todos ?? j.entries ?? []);
      const lines = items
        .filter((i) => typeof i === 'string' || String((i as Record<string, unknown>)?.status ?? 'pending') !== 'done')
        .map((i) => (typeof i === 'string' ? i : String((i as Record<string, unknown>)?.text ?? (i as Record<string, unknown>)?.content ?? (i as Record<string, unknown>)?.title ?? (i as Record<string, unknown>)?.task ?? '')))
        .map((s) => s.trim())
        .filter(Boolean);
      if (lines.length) {
        return 'The delivered work must actually satisfy EVERY requirement below (the agent\'s own plan of record):\n' + lines.map((l) => `- ${l}`).join('\n');
      }
    } catch {
      /* unparseable ledger → no auto spec */
    }
  }
  return null;
}

/** CLI entry: print the report and exit with the gate-derived code. */
export async function verifyCommand(
  options: VerifyOptions & { acceptanceFile?: string; acceptanceAuto?: boolean; model?: string; endpoint?: string }
): Promise<void> {
  // Resolve the acceptance spec (a file path) + model executor lazily so the
  // common `uap verify` path never touches the model layer.
  let opts: VerifyOptions = options;
  if (options.acceptanceFile) {
    const { readFileSync } = await import('fs');
    let spec: string;
    try {
      spec = readFileSync(options.acceptanceFile, 'utf-8');
    } catch {
      process.stderr.write(`uap verify: cannot read acceptance spec '${options.acceptanceFile}'\n`);
      process.exit(2);
      return;
    }
    const executor = await buildAcceptanceExecutor(options.model, options.endpoint);
    opts = { ...options, acceptanceSpec: spec, acceptanceExecutor: executor };
  } else if (options.acceptanceAuto) {
    // DONE-gate mode: judge behavioral requirements-completeness against an
    // auto-discovered spec. Fail OPEN if nothing to judge or no model is
    // configured — never wedge a DONE claim on missing spec/model, only on a
    // genuine unmet-requirement verdict (which blocks under max/strict fidelity).
    const dir = options.dir || process.cwd();
    const spec = resolveAcceptanceSpecAuto(dir);
    if (spec) {
      try {
        const executor = await buildAcceptanceExecutor(options.model, options.endpoint, {
          fast: Boolean(options.runtimeOnly),
        });
        opts = { ...options, acceptanceSpec: spec, acceptanceExecutor: executor };
      } catch {
        process.stderr.write('uap verify: --acceptance-auto found a spec but no acceptance model is configured — skipping the requirements judge (set UAP_INFERENCE_ENDPOINT/UAP_DELIVER_MODEL).\n');
      }
    }
  }
  // Option C1: wire fresh-context thinking-ON adversarial critic executor for
  // --critic (or automatically under fidelity.mode === 'max' unless opted out).
  // Fails open if no model/endpoint can be resolved.
  const verifyDir = options.dir || process.cwd();
  const fidelityForCritic = options.fidelity ?? resolveFidelity(verifyDir);
  const wantCritic =
    Boolean(options.critic) ||
    (fidelityForCritic.max && process.env.UAP_VERIFY_CRITIC !== '0' && !options.runtimeOnly);
  if (wantCritic && !opts.criticExecutor) {
    try {
      const criticExecutor = await buildCriticExecutor(verifyDir, options.model, options.endpoint);
      opts = { ...opts, criticExecutor };
    } catch {
      process.stderr.write(
        'uap verify: adversarial critic could not resolve a model endpoint — skipping (fail-open).\n'
      );
    }
  }
  const result = await runVerify(opts);
  if (options.json) {
    process.stdout.write(
      JSON.stringify(
        {
          passed: result.passed,
          empty: result.empty,
          report: result.report,
          score: result.ladder?.score ?? null,
          results: result.ladder?.results ?? [],
          acceptance: result.acceptance ?? null,
          // Without these a CI consumer sees `passed: false` and has nothing
          // machine-readable saying which gate blocked or why.
          interaction: result.interaction ?? null,
          visual: result.visual ?? null,
          vision: result.vision ?? null,
          critic: result.critic ?? null,
          hollownessFindings: result.hollownessFindings ?? [],
          blockedBy: result.blockedBy ?? [],
        },
        null,
        2
      ) + '\n'
    );
  } else {
    process.stdout.write(result.report + '\n');
  }
  process.exit(result.exitCode);
}
