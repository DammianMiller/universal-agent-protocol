/**
 * Convergence Loop
 *
 * Drives an underlying model through execute → apply → verify → feedback
 * iterations until the project's completion gates (verifier ladder) pass or
 * the turn budget is exhausted.
 *
 * The loop owns pluggable seams so phases extend without breaking changes:
 *  - executor: how a prompt becomes model output
 *  - applier: how model output is materialized into the project tree
 *  - promptBuilder: how instruction/feedback/critique compose a prompt
 *  - ladderRunner: how gates are verified
 *  - explorer (Phase 2): best-of-N candidate exploration with judge tie-break
 *  - critic (Phase 3): structured repair plans replacing raw gate dumps
 *  - onIteration: per-turn control hook (Phase 5 escalation controllers)
 */

import { join } from 'node:path';
import { execSync } from 'child_process';
import { existsSync, statSync } from 'fs';
import { ENDPOINT_UNREACHABLE } from '../models/long-fetch.js';

/**
 * Consecutive unreachable-endpoint turns before the run gives up. Two, so a
 * proxy restart (longer than the ~6s of per-request retries) does not read as
 * a dead endpoint.
 */
const UNREACHABLE_ABORT_LIMIT = 2;

import {
  bindFrozenFragments,
  resolveBoundVariant,
} from '../self-tuning/prompt-variants.js';
import type { GateRung, LadderResult, LadderOptions } from './verifier-ladder.js';
import { baselinePath } from './capability-profile.js';
import { mergeRedetectedRungs, detectRungs, runLadder } from './verifier-ladder.js';
import type { Applier, ApplyOptions, ApplyResult } from './applier.js';
import { applyFileBlocks, listGateConfigFiles, containsProtectedSegment } from './applier.js';
import { snapshotProtection } from './spec-imports.js';
import type { UnitLoopAdapter } from './unit-controller.js';
import {
  captureIntegrity,
  verifyAndRestore,
  integrityViolationFeedback,
  oracleConsistencyCheck,
  oracleConsistencyFeedback,
} from './integrity.js';
import { appendMissingFilesNote, missingMissionFiles } from './mission-files.js';
import { extractFailingFiles, editsMissedFailingFiles } from './failing-files.js';
import { detectExtractionMiss, repairedGateIsSound, SELF_GATE_REL_PATH } from './self-gate.js';
import { resolvePrinciplesSection } from '../principles/index.js';
import type { StrategySeed } from './explorer.js';
import { exploreAndCommit } from './explorer.js';
import type { Judge } from './judge.js';
import type { Critic } from './critic.js';
import { decodeBudgetStop } from './context-budget.js';

export type LoopExecutor = (prompt: string) => Promise<string>;

/** Pluggable ladder runner — production uses runLadder, tests inject a stub. */
export type LadderRunner = (
  rungs: GateRung[],
  projectRoot: string,
  options?: LadderOptions
) => LadderResult | Promise<LadderResult>;

export interface PromptContext {
  instruction: string;
  /** 1-based turn about to execute */
  turn: number;
  /** Model output from the previous turn (truncated) */
  previousOutput?: string;
  /** Gate feedback from the previous turn's ladder run */
  feedback?: string;
  /** Apply-stage error from the previous turn (e.g. no file blocks found) */
  applyError?: string;
  /** Files written by the previous turn */
  previousFiles?: string[];
  /** Structured repair steps from the critic (Phase 3) */
  critique?: string[];
  /** Best-practice guidance retrieved for this task (Phase 4) */
  practices?: string[];
  /**
   * Compact engineering-principles section (src/principles/render.ts). Carried
   * forward across turns like `practices`, so a retry is held to the same
   * standard as the first attempt.
   */
  principles?: string;
  /** Pre-existing test/oracle files the applier will refuse to modify */
  protectedFiles?: string[];
  /**
   * Operator guidance injected mid-run — steers the mission without stopping
   * it. Per-turn transient (re-polled each turn): unlike `practices`/
   * `protectedFiles`, it is NOT carried forward, so clearing the source on a
   * later turn removes it. Custom prompt builders should treat it as such.
   */
  guidance?: string;
  /** Include the autonomy policy in the prompt (default true; false opts out). */
  autonomous?: boolean;
  /**
   * Acceptance contract derived up front from the user-path manifest — the
   * concrete journeys + DOM selectors the real-client validator will drive.
   * Injected every turn so the model builds a COMPLETE, drivable artifact from
   * turn 1 rather than discovering the contract only via gate failures. Carried
   * forward like `practices` (not per-turn transient). See
   * user-paths.renderAcceptanceContract.
   */
  acceptanceContract?: string;
  /**
   * Quality-tier contract (Wave 1.3, wired): the digitized quality bar for every
   * tier the project resolves (project store over the fleet-global store) —
   * measured axes, thresholds, and the per-axis directive for each failing side,
   * derived up front by the CLI via quality/tier-contract. Injected every turn
   * like `acceptanceContract`: the executor builds TO the bar from turn 1
   * instead of discovering it through gate failures. Null for tier-less
   * projects (never invent a bar).
   */
  tierContract?: string;
  /**
   * Phase 0 Outcome Blueprint contract (Option B1): required subsystems,
   * quantitative fidelity targets, runtime invariants, and anti-patterns.
   * Injected every turn beside acceptanceContract/tierContract so the first
   * draft targets flagship completeness rather than a bare-bones stub.
   */
  blueprintContract?: string;
  /**
   * MIPRO (S8/3a): tuner-selected prompt-fragment variants (fragmentId→variantId,
   * from promptSelectionFromConfig). When absent the prompt is IDENTICAL to the
   * hand-authored default; when present, non-frozen fragments (e.g. executor.tone)
   * use the optimized variant. Frozen fragments (output/autonomy contracts) are
   * always bound to the real constants regardless of any selection.
   */
  promptSelection?: Record<string, string>;
  /**
   * Source files the previous turn's failing gates NAMED (compiler/tool
   * locations, project-relative). Rendered at the TOP of the repair prompt so
   * the executor cannot lose them in a truncated gate dump — the live failure
   * (run 20261006T042017) was 12 rounds spent editing a file the gates never
   * mentioned while every dump named the real one.
   */
  failingFiles?: string[];
  /** True when the previous turn wrote files but NONE of the failing set —
   * the executor is polishing the wrong file. Escalates the banner. */
  wrongFileTurn?: boolean;
  /** When set, ONLY these project-relative paths may be written this turn
   * (stagnation narrowing or a sanctioned gate-repair turn). The prompt states
   * it and the applier/executor enforce it. */
  writeRestriction?: string[];
  /**
   * Unit mode: the contract for the ONE object this turn is building, rendered
   * by the unit controller. Empty/absent means unit mode is off, and the prompt
   * is byte-identical to a non-unit run.
   */
  unitContract?: string;
  /**
   * A diagnosed acceptance-gate extraction bug (see detectExtractionMiss):
   * the gate cannot parse the artifact's real output, so this turn must repair
   * the gate script itself rather than the (already-green) artifact. Carries
   * the reason.
   */
  gateRepair?: string;
}

export type PromptBuilder = (context: PromptContext) => string;

export interface CandidateSummary {
  id: string;
  strategy: string;
  passed: boolean;
  score: number;
  error?: string;
}

export interface IterationRecord {
  /** Real 1-based loop turn (executor-error turns are recorded too) */
  turn: number;
  passed: boolean;
  /** Fraction of gates passed this iteration (0 when the turn never reached verification) */
  score: number;
  gateResults: LadderResult['results'];
  /** Files the applier wrote this turn */
  filesApplied: string[];
  /** Executor failure, if the model call itself errored */
  executorError?: string;
  /** Apply failure, if output could not be materialized */
  applyError?: string;
  /** Strategy seed of the committed candidate (explorer mode) */
  strategy?: string;
  /** All candidates evaluated this turn (explorer mode) */
  candidates?: CandidateSummary[];
  /** Judge rationale when a tie-break decided the winner (explorer mode) */
  judgeRationale?: string;
  /** Fraction of spec criteria met when the acceptance gate ran (0..1); undefined
   *  when no acceptance gate is configured or objective gates didn't pass. */
  acceptanceMet?: number;
  /**
   * True when this turn's executor session was hard-stopped by its context
   * token budget (rail sizing — see delivery/context-budget.ts). Callers use
   * this to route budget-exhausted work to the epic split path.
   */
  budgetStopped?: boolean;
  /**
   * The turn never reached a model: the endpoint could not be connected to.
   * Structured so the epic controller can stop retrying an epic that cannot
   * possibly run, rather than re-deriving it from summary text.
   */
  endpointUnreachable?: boolean;
  /**
   * Unit mode: the unit this turn was building, and the controller's verdict on
   * it. Absent on every non-unit run, so history consumers are unchanged.
   */
  unit?: string;
  unitVerdict?: 'baseline' | 'better' | 'equal' | 'regression' | 'advanced';
  durationMs: number;
}

export interface DeliveryResult {
  success: boolean;
  /** True when the baseline check found all gates already green (no turns ran) */
  alreadyDelivered: boolean;
  turns: number;
  /** Highest gate score observed across iterations */
  bestScore: number;
  /** Turn that achieved bestScore (0 when no iterations reached verification) */
  bestTurn: number;
  history: IterationRecord[];
  /** Feedback from the final ladder run (or apply/executor error context) */
  finalFeedback: string;
  /** Raw model output from the final turn */
  finalOutput: string;
  totalDurationMs: number;
  /**
   * The run ended because a cooperative stop was observed (operator STOP file,
   * wall-clock budget, or an epic-controller shouldStop) — interrupted and
   * resumable, not a gate failure. Consumers must not read a stopped run as
   * "the work failed": the project-level STOP file is consumed the moment it
   * is observed, so this flag is the only record of the stop that survives to
   * the end of the run (re-checking the filesystem at bookkeeping time races
   * that consumption and loses — observed 2026-08-15, four runs reported
   * 'failed' after cooperative stops and were needlessly relaunched).
   */
  stopped?: boolean;
  /**
   * The run changed the working tree (applier bookkeeping OR git
   * fingerprint — the latter covers agentic write_file, which bypasses the
   * applier). Lets the epic controller count prior-ATTEMPT work the same as
   * prior-epic work for the anti-no-op rail: a failed attempt's writes are
   * in the next attempt's baseline, so the retry legitimately zero-diffs
   * (octopus run D, 2026-07-16 — contracts attempt 2 was hard-withheld over
   * files attempt 1 had just written).
   */
  changedTree?: boolean;
  /**
   * Set when the loop aborted early because it was provably stuck rather than
   * merely slow: consecutive turns that both failed to improve the gate score
   * AND wrote nothing to the tree. Distinguishes "ran out of turns while making
   * progress" (retry may help) from "spinning" (retrying the same way cannot).
   */
  stallReason?: string;
  /**
   * Rung results of the BASELINE ladder run, set when the run short-circuited
   * as alreadyDelivered — `history` is empty on that path, and the gate
   * evidence seam (uplift 1.4) needs real gate outcomes to bind to HEAD even
   * when no turns ran, or "re-run `uap deliver`" would dead-end forever on an
   * already-green tree.
   */
  baselineGates?: LadderResult['results'];
  /**
   * Adversarial red-team gate outcome (HLG stage 5), set by the deliver CLI
   * when the stage ran on this result's converged state. Compact by design —
   * this object rides run-state and the JSON output. The full per-round
   * detail stays in the CLI's AdversarialGateReport; the one-line `summary`
   * is what the gate-evidence artifact records.
   */
  adversarial?: {
    status: 'survived' | 'breached' | 'no-surface' | 'disabled';
    rounds: number;
    authored: number;
    ran: number;
    failed: number;
    summary: string;
  };
}

export interface ExplorerSettings {
  /** Candidates per turn (default 3) */
  candidates?: number;
  seeds?: StrategySeed[];
  judge?: Judge;
  /** Per-candidate isolated workspaces → concurrent candidate verification. */
  workspaceProvider?: import('./candidate-workspace.js').WorkspaceProvider;
}

/**
 * Directive returned from onIteration to steer the loop (Phase 5).
 * All fields are optional; an empty object (or void) means "continue".
 * 'stop' (string) remains supported for backward compatibility.
 */
export interface IterationDirective {
  /** Abort the loop after this turn */
  stop?: boolean;
  /** Raise the turn budget to this absolute value (ignored if ≤ current) */
  raiseMaxTurns?: number;
  /** Enable/resize best-of-N exploration starting next turn */
  setCandidates?: number;
  /** Turn the structured critic on starting next turn */
  enableCritic?: boolean;
  /** Swap the model/executor (model escalation) */
  switchExecutor?: LoopExecutor;
  /**
   * Regenerate divergent strategy seeds (requires ConvergenceConfig.seedGenerator).
   * Used by the escalation ladder when the loop stagnates: fresh, feedback-aware
   * seeds re-diversify exploration instead of retrying the same failed strategies.
   */
  regenerateSeeds?: boolean;
  /**
   * GEPA reflect (S6): replace the instruction fed to the next PromptBuilder
   * with a reflected rewrite of the approach (distinct from switchExecutor,
   * which changes the MODEL — this changes the APPROACH). Applied before the
   * next turn's prompt is built.
   */
  mutateInstruction?: string;
  /**
   * GEPA reflect (S6): request the async reflect turn (ConvergenceConfig.
   * reflectProvider) — the loop awaits a rewritten approach and applies it as
   * the next instruction. Distinct from mutateInstruction, which supplies the
   * rewrite synchronously; requestReflect asks the loop to GENERATE one.
   */
  requestReflect?: boolean;
  /** Human-readable reason, surfaced in logs and the iteration record */
  note?: string;
}

export type OnIteration = (record: IterationRecord) => void | 'stop' | IterationDirective;

/**
 * Compose several onIteration hooks (progress printer, HALO tracer,
 * coordination heartbeat, escalation controller…) into one. Hooks run in
 * order; their directives merge: `stop`/`enableCritic` OR together,
 * `raiseMaxTurns` takes the max, scalar fields last-writer-wins, notes join.
 */
export function composeIterationHooks(
  ...hooks: Array<OnIteration | undefined>
): OnIteration {
  const active = hooks.filter((h): h is OnIteration => typeof h === 'function');
  return (record) => {
    const merged: IterationDirective = {};
    const notes: string[] = [];
    for (const hook of active) {
      // Isolate hook failures: the loop calls onIteration uncaught, so one
      // throwing observer (progress printer, tracer) must not abort the run
      // or starve later hooks (heartbeat, escalation) of the record.
      let directive: IterationDirective;
      try {
        directive = normalizeDirective(hook(record));
      } catch {
        continue;
      }
      if (directive.stop) merged.stop = true;
      if (directive.enableCritic) merged.enableCritic = true;
      if (directive.regenerateSeeds) merged.regenerateSeeds = true;
      if (directive.requestReflect) merged.requestReflect = true;
      if (directive.mutateInstruction) merged.mutateInstruction = directive.mutateInstruction;
      if (directive.switchExecutor) merged.switchExecutor = directive.switchExecutor;
      if (typeof directive.setCandidates === 'number') merged.setCandidates = directive.setCandidates;
      if (
        typeof directive.raiseMaxTurns === 'number' &&
        directive.raiseMaxTurns > (merged.raiseMaxTurns ?? 0)
      ) {
        merged.raiseMaxTurns = directive.raiseMaxTurns;
      }
      if (directive.note) notes.push(directive.note);
    }
    if (notes.length > 0) merged.note = notes.join('; ');
    return merged;
  };
}

/** Retrieve best-practice guidance for a task (Phase 4). */
export type PracticeProvider = (instruction: string) => string[] | Promise<string[]>;

export interface ConvergenceConfig {
  /** Maximum execute→apply→verify iterations (default 5) */
  maxTurns?: number;
  /** Project whose gates define "delivered" */
  projectRoot: string;
  /** Override auto-detected gates (e.g. subset via CLI --gates) */
  rungs?: GateRung[];
  /** Ladder options forwarded to the runner */
  ladderOptions?: LadderOptions;
  /**
   * Run the ladder once before turn 1 (default true). When the baseline is
   * already green there is nothing to converge on — the loop returns
   * alreadyDelivered without calling the model, preventing false-success
   * outcomes from polluting adaptive routing.
   */
  baselineCheck?: boolean;
  /** Max characters of prior model output included in retry prompts (default 3000) */
  previousOutputChars?: number;
  /**
   * Run gates every turn even when the applier wrote no files. Required for
   * executors that mutate the project directly (e.g. the agentic tool-loop
   * executor with a no-op applier) — otherwise the "skip gates when nothing
   * applied" optimization permanently scores such turns 0%.
   */
  alwaysVerify?: boolean;
  /**
   * Withhold acceptance until the run has actually changed the tree
   * (default true). An LLM acceptance judge must never be the only thing
   * standing between a zero-diff run and "delivered" (2026-07-13 incident:
   * a mission on a gates-green repo "delivered" after writing nothing).
   * Change detection: files the applier wrote, else a git tree fingerprint
   * (covers the direct-mutation agentic executor). Fail-closed when neither
   * signal shows a change; skipped automatically on resume (prior-session
   * turns may have written) and via --allow-noop for genuinely no-op
   * missions.
   */
  requireDiffForAcceptance?: boolean;
  /**
   * Re-detect gates each turn and merge any that newly become available. Gate
   * detection runs once at t0, so a FROM-SCRATCH build (empty dir) never picks
   * up the runtime execution gate or build/test gates — the artifact doesn't
   * exist yet. With this on, once the model writes files (e.g. an index.html),
   * the execution gate (and build/test/lint) join the required set and gate the
   * remaining turns. Existing rungs (incl. an authored self-gate) are preserved;
   * merge is union-by-id. Default off to keep other consumers unchanged.
   *
   * NOTE: re-detection runs at the top of each turn (before that turn's
   * execute/apply), so a freshly-written artifact is gated starting the NEXT
   * turn (one-turn lag). Multi-turn builds — the common case — are covered; a
   * task that fully passes in a single turn, before its artifact existed at
   * detection time, can still finish without the execution gate.
   */
  redetectRungs?: boolean;
  /**
   * Predicate limiting which re-detected rungs may be merged (honor the CLI's
   * tier ceiling / --gates subset / --no-integration). When omitted, only the
   * cheap always-safe tiers (fast + runtime) are merged, so re-detection never
   * silently escalates to integration/deploy-dev work.
   */
  redetectFilter?: (rung: GateRung) => boolean;
  /** Best-of-N exploration per turn (Phase 2); omit for single-candidate turns */
  explorer?: ExplorerSettings;
  /** Structured critique of failed turns (Phase 3) */
  critic?: Critic;
  /** Best-practice guidance injected into prompts (Phase 4) */
  practiceProvider?: PracticeProvider;
  /** Factory the escalation controller uses to build a critic when it
   * enables one mid-run (Phase 5). Receives the current executor so the
   * critic uses the same (possibly escalated) model as generation. */
  criticFactory?: (executor: LoopExecutor) => Critic;
  /**
   * Called after every iteration. Return 'stop' or an IterationDirective to
   * steer the loop (Phase 5 escalation controllers hook in here).
   */
  onIteration?: OnIteration;
  /**
   * Refuse model writes to pre-existing test/spec files (default true).
   * Gate integrity: rewriting the spec to satisfy the gates is not delivery.
   */
  protectTests?: boolean;
  /**
   * Refuse model writes to deploy/IaC files (Dockerfile, compose, *.tf,
   * pulumi, serverless). Separate from protectTests so operators can keep
   * test protection while allowing IaC edits. Default false (permissive).
   */
  protectIac?: boolean;
  /**
   * Extra project-relative paths to include in the runtime integrity snapshot
   * beyond the auto-detected tests/oracle — e.g. the self-authored acceptance
   * gate script (`.uap-deliver/verify.sh`), which the model could otherwise
   * rewrite via run_bash to pass vacuously (security audit X1). Restored if
   * mutated during a gate run, discarding that turn.
   */
  extraProtectedPaths?: string[];
  /**
   * Polled once before each turn for operator guidance to steer the mission
   * WITHOUT stopping it: any returned text is injected into that turn's
   * prompt as high-priority guidance. Return undefined/'' for no change.
   * Fail-soft — a throwing provider is ignored. This is the natural-language
   * steering channel; onIteration remains the execution-level control channel.
   */
  guidanceProvider?: () => string | undefined | Promise<string | undefined>;
  /**
   * Inject the mission-autonomy policy into prompts (default true): the model
   * is told to complete the whole task without stopping to ask. Set false for
   * ambiguity-sensitive tasks where "proceed on assumptions" is undesirable.
   */
  autonomous?: boolean;
  /**
   * Run the acceptance gate even when the verifier ladder is RED. Off by default
   * (a broken build should not be judged). Set under max fidelity so the vision
   * aesthetic review — a BLOCKING release gate — still runs and feeds findings
   * when the ONLY red rung is a synthetic anti-vacuous self-gate: otherwise the
   * self-gate starves the vision loop and the model stalls with no visual
   * feedback while verify blocks delivery on that same score (Generator≠Evaluator).
   * Safe because the mission-acceptance gate re-checks operational (execution) and
   * behavioral (user-paths) itself before grading pixels.
   */
  runAcceptanceDespiteLadder?: boolean;
  /**
   * Acceptance contract (user-path journeys + required selectors), derived up
   * front by the CLI from the manifest and injected into every executor prompt
   * so the model builds a complete, validator-drivable artifact. Optional and
   * carried forward unchanged each turn.
   */
  acceptanceContract?: string;
  /**
   * Quality-tier contract (Wave 1.3, wired): the digitized quality bar for
   * every tier the project resolves (project store over the fleet-global
   * store), derived up front by the CLI via quality/tier-contract
   * (tierContractText/tierKeysFor) and injected into every executor prompt —
   * the measured axes, thresholds, and per-axis directives — so the model
   * builds TO the bar from turn 1. Optional; carried forward like
   * acceptanceContract. Null for tier-less projects (never invent a bar).
   */
  tierContract?: string;
  /**
   * Phase 0 Outcome Blueprint contract (Option B1): injected into every
   * executor prompt alongside acceptanceContract and tierContract.
   */
  blueprintContract?: string;
  /**
   * Persist until delivered (full autonomy): keep iterating past `maxTurns`
   * until every required gate passes, the `maxTurnsCeiling` is reached, or
   * progress stalls (no score improvement for several consecutive turns).
   * Bounded by the ceiling and the stagnation guard so it cannot loop forever.
   */
  untilDelivered?: boolean;
  /**
   * End this run after N consecutive turns that moved NEITHER the gate score
   * nor the acceptance score. Off (undefined) unless a caller sets it.
   *
   * WHY THIS IS OPT-IN, AND WHY IT IS NOT A SECOND STAGNATION RAIL
   * A previous attempt at plateau detection lived here unconditionally and was
   * removed: `untilDelivered` already stops EXTENDING at STAGNATION_LIMIT, and
   * an always-on rail was measured unreachable (its streak can never exceed
   * `stagnantTurns`) or redundant. Nothing about that changed.
   *
   * What changed is the CALLER. An epic attempt has somewhere better to spend
   * the time — a fresh attempt on the same epic — and the epic controller is
   * the only layer that knows whether one is left. So this is set only when a
   * retry remains, and the decision it encodes is "yield to a fresh attempt",
   * not "give up on the mission". On the LAST attempt it stays off and the run
   * plays out exactly as before.
   *
   * MEASURED (2026-08-20, rust-pg-ext, qwen3.8-27b), four flat attempts:
   *   fix-bioband-derive  a1: 5 turns flat @60%  -> a2 PASSED in 2 turns
   *   fix-slope-arithmetic a1: 5 turns flat @40%, a2: 5 turns flat @40%
   * At the shipped threshold those three attempts give back 21.2 minutes of
   * wall clock. What that buys is narrower than it first looks, and the first
   * draft of this comment overstated it twice:
   *
   *   - No turn budget is TRANSFERRED. Every attempt gets its own `maxTurns`
   *     regardless, so a fresh attempt is not lengthened by an earlier one
   *     ending sooner; the epic's total exploration shrinks. Wall clock is the
   *     saving, and the only one.
   *   - That run did not die on its clock one epic short. All seven epics were
   *     attempted; `fix-slope-arithmetic` failed on merit after three attempts
   *     and a re-plan ("epic controller incomplete — failed epic(s): …").
   *     Reclaiming its minutes would not have changed that outcome.
   *
   * The real case is still good: time spent on turns whose score is provably
   * not moving is time no longer available to the other epics, to the re-plan,
   * or to the run's wall-clock budget.
   */
  abortOnFlatTurns?: number;
  /**
   * Hard upper bound on turns when untilDelivered is set. Library default 50;
   * the `uap deliver --until-delivered` CLI defaults it to 30 (override with
   * `--ceiling`). Also caps escalation's raiseMaxTurns under untilDelivered.
   */
  maxTurnsCeiling?: number;
  /**
   * Called after every completed turn with serializable loop state so callers
   * can persist it (durable runs). Fail-soft: a throwing callback is ignored.
   */
  onCheckpoint?: (checkpoint: LoopCheckpoint) => void;
  /**
   * Cooperative cancel: polled before each turn. Returning true breaks the loop
   * so the caller can mark the run interrupted (dashboard/operator stop-file).
   */
  shouldStop?: () => boolean | Promise<boolean>;
  /**
   * Resume an interrupted run from a persisted checkpoint: prior history,
   * prompt context, and stagnation counters are restored and the loop
   * continues at checkpoint.turn + 1 with a fresh `maxTurns` budget.
   */
  resumeFrom?: LoopCheckpoint;
  /**
   * Regenerates divergent strategy seeds mid-run (see IterationDirective.
   * regenerateSeeds). Receives the instruction plus the latest gate feedback so
   * fresh seeds steer AWAY from the failing region of solution space.
   */
  seedGenerator?: (instruction: string, feedback?: string) => Promise<StrategySeed[]>;
  /**
   * GEPA reflect (S6): the async reflect TURN. When a directive requests reflect
   * (IterationDirective.requestReflect), the loop awaits this with the current
   * instruction + latest gate feedback; a returned non-empty string becomes the
   * rewritten APPROACH for subsequent turns (via activeInstruction). Fail-soft —
   * undefined/empty/throw keeps the current instruction.
   */
  reflectProvider?: (instruction: string, feedback?: string) => Promise<string | undefined>;
  /**
   * MIPRO (S8/3a): tuner-selected prompt-fragment variants (fragmentId→variantId,
   * from promptSelectionFromConfig). Threaded into every PromptContext so
   * defaultPromptBuilder can apply the optimized non-frozen fragments. Absent =
   * the hand-authored default prompt (byte-identical).
   */
  promptSelection?: Record<string, string>;
  /**
   * Error-anchored steering (U1): when a turn stagnates (no gate progress for
   * STAGNATION_NARROW_AFTER turns) AND the failing gates name concrete source
   * files, the loop narrows the next turn's writable set to those files (plus
   * mission-named files that are still missing). The prompt says so, the
   * file-block applier rejects other writes, and — when writeAllowlistRef is
   * wired to an agentic executor — its write tools refuse them too. Default ON;
   * false restores the unbounded behavior.
   */
  disableWriteNarrowing?: boolean;
  /**
   * Mutable ref shared with an agentic executor: each turn the loop sets
   * `.current` to this turn's allowed-write set (or undefined when writes are
   * unbounded) BEFORE invoking the executor. The executor's write_file/
   * edit_file consult it at call time — the executor is constructed once per
   * run, the narrowing is per-turn, so the ref is the only seam that carries
   * per-turn state into a once-constructed executor.
   */
  writeAllowlistRef?: { current: ReadonlySet<string> | undefined };
  /**
   * Unit mode (one object at a time): the controller that sequences the run
   * through a unit plan. Absent (the default) means every unit hook in the loop
   * is skipped, so non-unit runs take byte-identical code paths.
   */
  unitController?: UnitLoopAdapter;
}

/**
 * Serializable loop state persisted after every turn so an interrupted run can
 * be resumed (`uap deliver --resume`). Contains only harness-owned data plus
 * the truncated prompt-context strings the next turn would have received —
 * no functions, no full model transcripts.
 */
export interface LoopCheckpoint {
  /** Last completed 1-based turn. */
  turn: number;
  history: IterationRecord[];
  /** Prompt context carried into the next turn (practices/principles/protectedFiles are re-derived on resume). */
  prevContext: {
    previousOutput?: string;
    feedback?: string;
    applyError?: string;
    previousFiles?: string[];
    critique?: string[];
    failingFiles?: string[];
    wrongFileTurn?: boolean;
    gateRepair?: string;
  }
  /** One gate-repair turn per run — a resume must not mint a second. */
  gateRepairDone?: boolean;
  bestSoFar: number;
  bestAcceptance: number;
  stagnantTurns: number;
  /** No-progress circuit-breaker state, persisted so a run that is interrupted
   *  and resumed cannot reset its stall detection every boundary and spin
   *  indefinitely across process restarts (the hands-free resume loop). Both
   *  default to their fresh values (0 / -1) when absent, so an old checkpoint
   *  resumes safely. */
  noProgressStreak?: number;
  bestScoreSeen?: number;
  /** Escalation state applied mid-run, so a resumed run is NOT silently
   *  de-escalated: exploration width + seeds and the critic are restored by
   *  the loop; a model switch cannot serialize, so `modelEscalated` is a
   *  signal the CLI uses to re-bind the stronger executor before resuming. */
  candidates?: number;
  seeds?: StrategySeed[];
  criticEnabled?: boolean;
  modelEscalated?: boolean;
}

const DEFAULT_MAX_TURNS = 5;
const DEFAULT_MAX_TURNS_CEILING = 50;
/** Consecutive non-improving turns after which untilDelivered stops extending. */
const STAGNATION_LIMIT = 4;
/**
 * Consecutive turns that both made no gate progress AND left the working tree
 * byte-identical, after which the loop aborts outright. Lower than
 * STAGNATION_LIMIT because a turn that changes nothing carries strictly less
 * information than one that does: once the executor is reading in circles,
 * further turns are pure waste. Turns the executor never completed (transient
 * API failures) are excluded — they are missing data, not evidence of a stall.
 */
const NO_APPLY_ABORT_LIMIT = 3;
const DEFAULT_PREVIOUS_OUTPUT_CHARS = 3_000;
/**
 * Stagnant turns (no gate progress) after which write-narrowing kicks in when
 * the failing gates name concrete files: at that point the executor has had
 * STAGNATION_NARROW_AFTER free attempts, and the live failure mode it guards
 * against (12 rounds editing the wrong file) argues for force, not hint.
 */
const STAGNATION_NARROW_AFTER = 2;

const OUTPUT_CONTRACT = [
  'You are an autonomous software delivery agent. Complete the task by emitting complete file contents.',
  '',
  'OUTPUT FORMAT — emit every file you create or modify as a fenced block:',
  '```file:relative/path/from/project/root',
  '<entire file content>',
  '```',
  'Use a longer fence (````file:path) when the file itself contains ``` sequences.',
  'Files are written to disk verbatim, then real gates (build, type-check, tests) run.',
  'Emit file blocks plus a one-line progress note: what you changed and what remains.',
].join('\n');

/**
 * Behavioral autonomy policy — included by defaultPromptBuilder unless the run
 * opts out (PromptContext.autonomous === false). Kept separate from the
 * output-format contract so consumers can disable the "proceed on sensible
 * assumptions" stance for ambiguity-sensitive tasks without replacing the
 * whole prompt builder. Default-on: this loop is unattended by construction.
 */
const AUTONOMY_CONTRACT = [
  'MISSION AUTONOMY — this loop runs unattended to completion:',
  '- Complete the ENTIRE task — every file and step needed to make the gates pass.',
  '- Never stop to ask questions or request confirmation. If a detail is unspecified, pick a sensible default, state the assumption in one line, and proceed.',
  '- Do not hand back partial work for approval or pause between steps/phases. Keep going until the whole task is done.',
  '- Do not invent requirements the task and gates do not imply — satisfy the spec, do not expand it.',
  '- Each turn, do as much complete, correct work as you can — not a single tiny step.',
].join('\n');

function truncateHead(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n…(truncated)…`;
}

/** Coerce the onIteration return (void | 'stop' | directive) to a directive. */
function normalizeDirective(value: void | 'stop' | IterationDirective): IterationDirective {
  if (value === 'stop') return { stop: true };
  if (!value) return {};
  return value;
}

/** Render the protected pre-existing test files as a prompt section. */
function protectedSection(protectedFiles?: string[]): string[] {
  if (!protectedFiles || protectedFiles.length === 0) return [];
  const shown = protectedFiles.slice(0, 10);
  const more = protectedFiles.length - shown.length;
  return [
    '',
    'PROTECTED FILES (tests + the fixtures/helpers they use) — existing content is locked for this run: never remove, rename, or weaken existing tests; implement the source so they pass. You MAY append NEW test cases to an existing test file (all existing tests and assertions must remain), and you may create new test files:',
    ...shown.map((f) => `- ${f}`),
    ...(more > 0 ? [`…and ${more} more`] : []),
  ];
}

/** Include the autonomy policy unless explicitly opted out (default on). */
function autonomySection(autonomous?: boolean): string[] {
  if (autonomous === false) return [];
  return ['', AUTONOMY_CONTRACT];
}

/**
 * Render mid-run operator guidance as a high-priority prompt section. This is
 * how the mission is steered without stopping — the loop keeps running and the
 * model incorporates the guidance on its next turn.
 */
function guidanceSection(guidance?: string): string[] {
  if (!guidance || !guidance.trim()) return [];
  return ['', 'OPERATOR GUIDANCE (incorporate this now and keep going — do NOT stop):', guidance.trim()];
}

/**
 * Render the engineering principles as a prompt section.
 *
 * How the code should be written, as opposed to what it must do — so it sits
 * with the other standing instructions rather than next to the task. Already
 * line-capped by the renderer; the empty check keeps it free when the feature
 * is off.
 */
function principlesSection(principles?: string): string[] {
  if (!principles || !principles.trim()) return [];
  return ['', principles.trim()];
}

/** Render retrieved best-practice cards as a prompt section. */
function practiceSection(practices?: string[]): string[] {
  if (!practices || practices.length === 0) return [];
  const lines = ['', 'PROVEN PRACTICES for tasks like this — follow them:'];
  practices.forEach((p, i) => lines.push(`${i + 1}. ${p}`));
  return lines;
}

/**
 * Render the acceptance contract (the up-front user-path journeys + required
 * selectors) as a high-priority prompt section. Placed next to the TASK so the
 * model treats the validator's journeys as build requirements — the generic
 * completeness rail that closes the author→implement loop.
 */
function contractSection(acceptanceContract?: string): string[] {
  if (!acceptanceContract || !acceptanceContract.trim()) return [];
  return ['', acceptanceContract.trim()];
}

/** The digitized quality bar rides beside the acceptance contract, every turn. */
function tierContractSection(tierContract?: string): string[] {
  if (!tierContract || !tierContract.trim()) return [];
  return [tierContract.trim()];
}

/** Phase 0 Outcome Blueprint rides beside acceptanceContract and tierContract. */
function blueprintContractSection(blueprintContract?: string): string[] {
  if (!blueprintContract || !blueprintContract.trim()) return [];
  return ['', blueprintContract.trim()];
}

/**
 * Unit mode: the current unit's contract, placed AFTER the whole-scene blueprint
 * so the per-object instruction sits closest to the task. Nothing is removed —
 * the scene contract still applies, the unit just says which part of it this
 * turn is responsible for.
 */
function unitContractSection(unitContract?: string): string[] {
  if (!unitContract || !unitContract.trim()) return [];
  return ['', unitContract.trim()];
}

/** Default prompt strategy: lean contract + structured retry context. */
export const defaultPromptBuilder: PromptBuilder = (ctx) => {
  // 3a: source the FROZEN output contract through the binding so it is always the
  // real OUTPUT_CONTRACT (never the optimizer's __BIND_FROM__ placeholder). This
  // is a strict no-op by default (bound to the same constant); a tuner selection
  // only affects NON-frozen fragments like executor.tone.
  const frozen = bindFrozenFragments({
    outputContract: OUTPUT_CONTRACT,
    autonomyGuardrails: AUTONOMY_CONTRACT,
  });
  const outputContract = resolveBoundVariant('output.contract', ctx.promptSelection, frozen);
  // Opt-in tunable executor tone: only added when the tuner explicitly selected it.
  const toneSection = ctx.promptSelection?.['executor.tone']
    ? ['', resolveBoundVariant('executor.tone', ctx.promptSelection, frozen)]
    : [];

  if (ctx.turn === 1) {
    // Merge note: master's MIPRO work made the output contract a resolved
    // variable and added the tuner-selected tone section; 580 appends the
    // up-front acceptance contract. Both apply — the contract goes last so the
    // concrete journeys sit closest to the task.
    return [outputContract, ...toneSection, ...autonomySection(ctx.autonomous), ...guidanceSection(ctx.guidance), ...protectedSection(ctx.protectedFiles), ...principlesSection(ctx.principles), ...practiceSection(ctx.practices), '', `TASK: ${ctx.instruction}`, ...blueprintContractSection(ctx.blueprintContract), ...unitContractSection(ctx.unitContract), ...contractSection(ctx.acceptanceContract), ...tierContractSection(ctx.tierContract)].join('\n');
  }

  const sections = [outputContract, ...toneSection, ...autonomySection(ctx.autonomous), ...guidanceSection(ctx.guidance), ...protectedSection(ctx.protectedFiles), ...principlesSection(ctx.principles), ...practiceSection(ctx.practices), '', `TASK: ${ctx.instruction}`, ...blueprintContractSection(ctx.blueprintContract), ...unitContractSection(ctx.unitContract), ...contractSection(ctx.acceptanceContract), ...tierContractSection(ctx.tierContract), ''];
  sections.push(`PREVIOUS ATTEMPT (turn ${ctx.turn - 1}):`);

  // Error-anchored steering: the files the failing gates NAMED go at the very
  // top of the repair context, before any gate dump can bury them. A wrong-file
  // turn (writes that touched none of the failing set) gets the louder form —
  // the live failure this guards against was 12 rounds of edits to a file the
  // gates never mentioned.
  if (ctx.gateRepair) {
    sections.push('');
    sections.push(`ACCEPTANCE GATE REPAIR — the gate itself is broken, not the work: ${ctx.gateRepair}.`);
    sections.push(
      'The other gates are green and the artifact runs, so this turn you must fix the gate ' +
        `script's extraction (${SELF_GATE_REL_PATH}): run the artifact, read its ACTUAL output format, ` +
        'and re-write the failing checks to parse the real lines. On a check failure, print the ' +
        'raw output line you tried to parse. Do not touch the artifact or the source.'
    );
  }
  if (ctx.failingFiles && ctx.failingFiles.length > 0) {
    sections.push('');
    if (ctx.wrongFileTurn) {
      sections.push(
        `YOU EDITED THE WRONG FILE. Every failing gate points at: ${ctx.failingFiles.join(', ')}. ` +
          'Fix THOSE files — the failure locations above are where the errors live.'
      );
    } else {
      sections.push(`THE FAILING FILES — fix these: ${ctx.failingFiles.join(', ')}`);
    }
  }
  if (ctx.writeRestriction && ctx.writeRestriction.length > 0) {
    sections.push('');
    sections.push(
      `THIS TURN ONLY THESE FILES MAY BE EDITED: ${ctx.writeRestriction.join(', ')}. ` +
        'Writes to anything else will be rejected.'
    );
  }
  if (ctx.previousFiles && ctx.previousFiles.length > 0) {
    sections.push(`Files you emitted: ${ctx.previousFiles.join(', ')}`);
  }
  if (ctx.applyError) {
    sections.push(`Your output could not be applied: ${ctx.applyError}`);
  }

  // A structured repair plan outranks the raw gate dump: one concrete action
  // per line is what small models can actually execute.
  if (ctx.critique && ctx.critique.length > 0) {
    sections.push('');
    sections.push('REPAIR PLAN — apply these fixes exactly:');
    ctx.critique.forEach((step, i) => sections.push(`${i + 1}. ${step}`));
  }

  if (ctx.feedback) {
    sections.push('');
    sections.push(ctx.feedback);
  }
  if (ctx.previousOutput) {
    sections.push('');
    sections.push('Your previous output (truncated):');
    sections.push(truncateHead(ctx.previousOutput, DEFAULT_PREVIOUS_OUTPUT_CHARS));
  }

  sections.push('');
  sections.push('Fix the issues and emit corrected file blocks.');
  return sections.join('\n');
};

interface TurnOutcome {
  output: string;
  filesApplied: string[];
  ladder: LadderResult | null;
  executorError?: string;
  applyError?: string;
  strategy?: string;
  candidates?: CandidateSummary[];
  judgeRationale?: string;
}

/**
 * Identity of a FAILING turn for the convergence-stall breaker: which rungs
 * failed, the first line of the ladder feedback, and the SET of files this
 * turn touched. Deliberately coarse — turn prose varies (timestamps, model
 * phrasing), but the failing rung set, the headline complaint, and the touched
 * region are what "stuck on the same problem" means. The file set keeps this
 * breaker disjoint from legitimate broad iteration: a model writing DIFFERENT
 * files each turn against the same flat failure is exploring (the no-progress
 * breaker's test pins that as alive); re-editing the SAME region against the
 * SAME failure for three turns is the measured r1/r2 thrash.
 * Returns null for passing/absent-ladder turns (nothing to stall on).
 */
function stallKey(outcome: TurnOutcome, filesApplied: readonly string[]): string | null {
  if (outcome.ladder?.passed) return null;
  const failing = (outcome.ladder?.results ?? [])
    .filter((r) => !r.passed && !r.skipped)
    .map((r) => r.id)
    .sort()
    .join(',');
  const headline = (outcome.ladder?.feedback ?? outcome.applyError ?? '').trim().split('\n')[0] ?? '';
  if (!failing && !headline) return null;
  const files = [...filesApplied].sort().join(',').slice(0, 300);
  return `${failing}|${headline.slice(0, 200)}|${files}`;
}

/**
 * Optional behavioral-completeness gate, run AFTER objective gates pass: judges
 * whether the spec's requirements are actually implemented and returns
 * `{ passed, feedback }` (feedback = the unmet criteria). Injected by the CLI so
 * the loop stays decoupled from the acceptance-judge module. The implementation
 * is expected to fail open internally (a judgment must not wedge delivery).
 */
/**
 * @param ctx.ladderPassed state of the objective ladder for THIS turn. Before
 *   `runAcceptanceDespiteLadder` existed the gate only ever ran on a green
 *   ladder, so implementations could safely assume it. They no longer can: a
 *   gate that tells its judge "objective gates ALL PASSED" without checking
 *   would be asserting the opposite of the truth on a red turn, and any
 *   consecutive-rejection breaker would be counting red turns it was never
 *   meant to count. Undefined means "not supplied" — treat as unknown, not green.
 */
export type AcceptanceGate = (
  projectRoot: string,
  ctx?: { ladderPassed: boolean }
) => Promise<{
  passed: boolean;
  feedback: string;
  /** Fraction of spec criteria met (0..1); lets the loop see acceptance progress. */
  score?: number;
}>;

export class ConvergenceLoop {
  private readonly config: ConvergenceConfig;
  private readonly executor: LoopExecutor;
  private readonly ladderRunner: LadderRunner;
  private readonly applier: Applier;
  private readonly promptBuilder: PromptBuilder;
  private readonly acceptanceGate?: AcceptanceGate;
  /** Every file the applier has written this run (union across turns). */
  private appliedFilesTotal = new Set<string>();
  /** Git tree fingerprint at run start; null when unavailable (non-git). */
  private runStartTreeFingerprint: string | null = null;

  constructor(
    config: ConvergenceConfig,
    executor: LoopExecutor,
    seams: {
      ladderRunner?: LadderRunner;
      applier?: Applier;
      promptBuilder?: PromptBuilder;
      acceptanceGate?: AcceptanceGate;
    } = {}
  ) {
    this.config = config;
    this.executor = executor;
    this.ladderRunner = seams.ladderRunner ?? runLadder;
    this.applier = seams.applier ?? applyFileBlocks;
    this.promptBuilder = seams.promptBuilder ?? defaultPromptBuilder;
    this.acceptanceGate = seams.acceptanceGate;
  }

  /**
   * Cheap, stable fingerprint of the working tree: porcelain status (covers
   * untracked adds/removes) + diff stat (covers content edits). Returns null
   * outside a git repo or on any git failure.
   *
   * LIMITATION (by design): if the project TRACKS a build artifact that a gate
   * rebuilds every run (a committed dist/bundle, a lockfile the test step
   * rewrites), `git diff HEAD --stat` reports it as changed on every turn, so
   * the no-progress breaker sees the tree "move" and never fires. Untracked gate
   * output is already safe (`.uap/` is filtered; other untracked status lines
   * are name-only, not content). We do NOT filter the tracked diff by a guessed
   * artifact list — that would risk hiding a REAL mission edit and silently
   * accepting a no-op. The reliable remedy is project `.gitignore` hygiene:
   * don't commit generated artifacts. The breaker degrades safely here (it fails
   * to abort a stuck run early; maxTurns still bounds it) rather than dangerously
   * (it never false-aborts a productive run).
   */
  private fingerprintTree(): string | null {
    try {
      const opts = {
        cwd: this.config.projectRoot,
        timeout: 10_000,
        maxBuffer: 8 * 1024 * 1024,
        // Silence the "not a git repository" stderr noise from probes in
        // non-git projects (the fail-closed path is expected there).
        stdio: ['ignore', 'pipe', 'ignore'] as ['ignore', 'pipe', 'ignore'],
      };
      const statusRaw = execSync('git status --porcelain=v1 --untracked-files=all', opts).toString();
      // Drop harness-owned bookkeeping. `.uap/` is OUR state, never mission
      // output: run-state rewrites state.json (fresh `updatedAt`) at every
      // checkpoint and the visual gate rewrites screenshots on every ladder
      // run. Counting those as "the tree moved" makes the fingerprint change
      // on every single turn, which silently disables the no-progress breaker
      // in exactly the fresh-scaffold repos it was written for.
      const isHarnessOwned = (rel: string): boolean => /(^|\/)\.uap\//.test(rel);
      const status = statusRaw
        .split('\n')
        .filter((line) => line.trim() && !isHarnessOwned(line.slice(3).trim()))
        .join('\n');
      // `?? path` says a file is untracked and NOTHING about its contents, and
      // `git diff HEAD` only covers TRACKED files — so in a repo that has
      // commits but whose source was never `git add`ed, rewriting a file moves
      // neither half of the fingerprint. The rail then reads "nothing
      // happened" while the model works, and the no-progress breaker reads
      // "tree untouched" on every productive turn (measured on a pgrx crate
      // sitting untracked in its parent repo: 6 stagnant turns out of 7).
      //
      // Size+mtime rather than a content hash: a false "changed" merely lets a
      // run continue, while a false "unchanged" aborts a run that is working,
      // so the cheap signal errs in the safe direction — and byte-identical
      // rewrites never reach the disk anyway, the NO-OP write guard refuses
      // them upstream.
      const statLines = (lines: string[]): string =>
        lines
          .map((line) => line.slice(3).trim())
          .filter(Boolean)
          .map((rel) => {
            try {
              const st = statSync(join(this.config.projectRoot, rel));
              return `${rel} ${st.size} ${Math.floor(st.mtimeMs)}`;
            } catch {
              // Unstattable (a race against deletion, a broken symlink). The
              // marker is for humans reading a fingerprint diff — swapping it
              // for any other constant is an EQUIVALENT MUTANT and no test
              // kills it, because a path that comes or goes has already moved
              // the `??` listing above.
              return `${rel} gone`;
            }
          })
          .join('\n');
      const untrackedLines = status.split('\n').filter((line) => line.startsWith('??'));

      let diff: string;
      try {
        diff = `${execSync('git diff HEAD --stat', opts).toString()}\n${statLines(untrackedLines)}`;
      } catch {
        // Unborn HEAD (a repo with no commits yet — the fresh-scaffold case):
        // `git diff HEAD` fails, and one throw here used to null the WHOLE
        // fingerprint, making hasAppliedChanges() permanently false for
        // agentic writes — the anti-no-op rail then withheld acceptance
        // forever no matter how many files the model wrote (octopus runs
        // D/F, 2026-07-17). In an unborn repo every file is untracked, so
        // `?? path` lines never change on content edits — stat the listed
        // files (size + mtime) to cover edits instead. Every file is untracked
        // in an unborn repo, so this stats the whole listing.
        diff = statLines(status.split('\n'));
      }
      return `${status}\n---\n${diff}`;
    } catch {
      return null;
    }
  }


  /**
   * Has this run changed the project tree yet? Applier-written files are
   * authoritative; the git fingerprint covers direct-mutation executors
   * (agentic write_file bypasses the applier). FAIL-CLOSED: when neither
   * signal shows a change — including when git is unavailable — the answer
   * is false. See requireDiffForAcceptance.
   */
  private hasAppliedChanges(treeFp?: string | null): boolean {
    if (this.appliedFilesTotal.size > 0) return true;
    if (this.runStartTreeFingerprint !== null) {
      // `treeFp` is the caller's already-computed fingerprint for THIS turn
      // (see the `turnFp` const in the turn loop). Passing it makes the sharing
      // explicit and local; omitting it reads git fresh. `null` is a real value
      // (git unavailable), so only `undefined` means "not supplied".
      const now = treeFp !== undefined ? treeFp : this.fingerprintTree();
      if (now !== null) return now !== this.runStartTreeFingerprint;
    }
    return false;
  }

  /**
   * Behavioral-completeness check, run ONCE on a committed verdict (the baseline
   * or a turn's final/winner ladder) — never per explorer candidate. When the
   * objective gates passed but the spec's requirements aren't all met, flip the
   * verdict to not-passed and append the gaps as feedback so the loop iterates to
   * complete the spec. Fails open (returns the objective verdict) on any error.
   * Returns the (possibly-flipped) ladder and the criteria-met fraction so the
   * caller can treat acceptance progress as forward motion for stagnation.
   */
  private async judgeAcceptance(
    ladder: LadderResult,
    opts: { atBaseline?: boolean; treeFp?: string | null } = {}
  ): Promise<{ ladder: LadderResult; acceptanceMet?: number }> {
    if (!this.acceptanceGate) return { ladder };
    if (!ladder.passed && !this.config.runAcceptanceDespiteLadder) return { ladder };
    // Anti-no-op rail (P0, 2026-07-13): acceptance is deterministically
    // withheld until the run has changed the tree — this also stops the
    // baseline check from short-circuiting a coding mission as
    // alreadyDelivered on a gates-green repo. At baseline nothing can have
    // changed by definition. Skipped on resume (prior-session turns already
    // wrote; their changes are invisible to this process's fingerprint).
    const unchanged = opts.atBaseline ? true : !this.hasAppliedChanges(opts.treeFp);
    // A trailing epic in a decomposition legitimately produces zero diff: an
    // earlier epic already wrote the files its goal names, so THIS loop applies
    // nothing even though the goal is met. Hard-withholding there fails the epic
    // as a no-op and the controller re-splits it forever (the "already
    // delivered" churn; verified 2026-07-16). When the epic controller signals
    // that prior epics already changed the tree (UAP_EPIC_PRIOR_CHANGES=1) —
    // the same "prior work exists" case the resumeFrom skip covers across
    // sessions — don't hard-withhold; fall through to the acceptance judge,
    // which accepts iff the goal is actually met and rejects a genuine no-op.
    const priorEpicChanges = process.env.UAP_EPIC_PRIOR_CHANGES === '1';
    if ((this.config.requireDiffForAcceptance ?? true) && !this.config.resumeFrom && unchanged && !priorEpicChanges) {
      return {
        ladder: {
          ...ladder,
          passed: false,
          feedback:
            `${ladder.feedback}\n\nAcceptance withheld: this run has not changed any files yet — a no-op cannot be "delivered". Apply the mission's changes (or re-run with --allow-noop if no change is genuinely required).`.trim(),
        },
        acceptanceMet: 0,
      };
    }
    let acc: { passed: boolean; feedback: string; score?: number };
    try {
      acc = await this.acceptanceGate(this.config.projectRoot, { ladderPassed: ladder.passed });
    } catch {
      // Fail open in general — the judge must never block delivery. EXCEPT on
      // the relaxed zero-diff path (unchanged tree + prior-epic changes): there
      // the deterministic anti-no-op rail stood down specifically because the
      // judge would decide, so a judge failure must fail CLOSED or a no-op
      // gets accepted with no verdict at all (review follow-up of the
      // initialPriorChanged fix).
      const railStoodDown =
        (this.config.requireDiffForAcceptance ?? true) &&
        !this.config.resumeFrom &&
        unchanged &&
        priorEpicChanges;
      if (railStoodDown) {
        return {
          ladder: {
            ...ladder,
            passed: false,
            feedback:
              `${ladder.feedback}\n\nAcceptance withheld: this epic changed no files and the acceptance judge was unavailable — a zero-diff epic cannot be accepted without a judge verdict. Retry, or apply the epic's changes.`.trim(),
          },
          acceptanceMet: 0,
        };
      }
      return { ladder }; // fail open — the judge must never block delivery
    }
    if (acc.passed || !acc.feedback) return { ladder, acceptanceMet: acc.score };
    return {
      ladder: { ...ladder, passed: false, feedback: `${ladder.feedback}\n\n${acc.feedback}`.trim() },
      acceptanceMet: acc.score,
    };
  }

  /**
   * Re-run gate detection and return `rungs` plus any newly-detectable gates
   * (union by id; existing rungs are kept and take precedence). Fail-soft: a
   * detection error returns the current set unchanged.
   */
  private mergeDetectedRungs(rungs: GateRung[]): GateRung[] {
    let detected: GateRung[];
    try {
      detected = detectRungs(this.config.projectRoot);
    } catch {
      return rungs;
    }
    // Single-source policy: see mergeRedetectedRungs in verifier-ladder.ts.
    return mergeRedetectedRungs(rungs, detected, this.config.redetectFilter);
  }

  /** Single-candidate turn: execute → apply → verify. */
  private async runSingleTurn(
    prompt: string,
    rungs: GateRung[],
    executor: LoopExecutor,
    ladderRunner: LadderRunner,
    applyOptions?: ApplyOptions
  ): Promise<TurnOutcome> {
    let output = '';
    let executorError: string | undefined;
    try {
      output = await executor(prompt);
    } catch (err) {
      executorError = err instanceof Error ? err.message : String(err);
    }

    let applyResult: ApplyResult | null = null;
    let applyError: string | undefined;
    if (!executorError) {
      applyResult = await this.applier(output, this.config.projectRoot, applyOptions);
      if (applyResult.error) {
        applyError = applyResult.error;
      } else if (applyResult.rejected.length > 0) {
        applyError = `Rejected blocks: ${applyResult.rejected
          .map((r) => `${r.path} (${r.reason})`)
          .join('; ')}`;
      }
    }

    // Verify — only when something was applied; otherwise the tree is
    // unchanged and re-running gates would waste minutes for no signal.
    const filesApplied = applyResult?.filesWritten ?? [];
    let ladder: LadderResult | null = null;
    if (!executorError && (filesApplied.length > 0 || this.config.alwaysVerify)) {
      ladder = await ladderRunner(rungs, this.config.projectRoot, this.config.ladderOptions);
    }

    return { output, filesApplied, ladder, executorError, applyError };
  }

  /** Explorer turn: best-of-N candidates, commit the winner (Phase 2). */
  private async runExplorerTurn(
    instruction: string,
    prompt: string,
    rungs: GateRung[],
    settings: ExplorerSettings,
    executor: LoopExecutor,
    ladderRunner: LadderRunner,
    applyOptions?: ApplyOptions
  ): Promise<TurnOutcome> {
    const exploration = await exploreAndCommit(instruction, prompt, executor, {
      candidates: settings.candidates,
      seeds: settings.seeds,
      judge: settings.judge,
      workspaceProvider: settings.workspaceProvider,
      projectRoot: this.config.projectRoot,
      rungs,
      ladderOptions: this.config.ladderOptions,
      ladderRunner,
      applyOptions,
    });

    const summaries: CandidateSummary[] = exploration.candidates.map((c) => ({
      id: c.id,
      strategy: c.strategy,
      passed: c.passed,
      score: c.score,
      error: c.error,
    }));

    const winner = exploration.winner;
    if (!winner) {
      // Distinguish executor failure (no usable model output) from apply
      // failure (output produced but no file blocks) so the retry prompt
      // carries the right guidance — matching single-turn feedback quality.
      const execErrors = exploration.candidates.map((c) => c.error).filter(Boolean);
      if (execErrors.length === exploration.candidates.length && execErrors.length > 0) {
        return {
          output: '',
          filesApplied: [],
          ladder: null,
          executorError: execErrors.join('; '),
          candidates: summaries,
        };
      }
      const applyErr =
        exploration.candidates.map((c) => c.applyResult?.error).find(Boolean) ??
        'No candidate produced applicable file blocks.';
      return {
        output: '',
        filesApplied: [],
        ladder: null,
        applyError: applyErr,
        candidates: summaries,
      };
    }

    let applyError: string | undefined;
    if (winner.applyResult?.error) {
      applyError = winner.applyResult.error;
    } else if (winner.applyResult && winner.applyResult.rejected.length > 0) {
      applyError = `Rejected blocks: ${winner.applyResult.rejected
        .map((r) => `${r.path} (${r.reason})`)
        .join('; ')}`;
    }

    return {
      output: winner.output,
      filesApplied: winner.applyResult?.filesWritten ?? [],
      ladder: exploration.ladder,
      applyError,
      strategy: winner.strategy,
      candidates: summaries,
      judgeRationale: exploration.judgeRationale,
    };
  }

  /**
   * Run the loop for an instruction until all required gates pass or the
   * turn budget is exhausted. Returns the full iteration history so callers
   * can record outcomes and inspect convergence behavior.
   */
  async deliver(instruction: string): Promise<DeliveryResult> {
    const start = Date.now();
    let rungs =
      this.config.rungs && this.config.rungs.length > 0
        ? [...this.config.rungs]
        : detectRungs(this.config.projectRoot);

    if (rungs.length === 0) {
      throw new Error(
        `No verifiable gates for ${this.config.projectRoot} — pass explicit rungs or add package.json scripts.`
      );
    }


    // Mutable run-state — a Phase 5 escalation directive can raise the budget,
    // switch the model, enable exploration, or turn on the critic mid-run.
    let maxTurns = this.config.maxTurns ?? DEFAULT_MAX_TURNS;
    if (!Number.isInteger(maxTurns) || maxTurns < 1) {
      throw new Error(`maxTurns must be a positive integer, got ${String(this.config.maxTurns)}`);
    }
    // Persist-until-delivered run-state. The ceiling is a hard stop; the
    // stagnation counter aborts a run that can no longer improve, so "loop
    // until 100% delivered" can never become an unbounded loop.
    const untilDelivered = this.config.untilDelivered ?? false;
    const maxTurnsCeiling = Math.max(maxTurns, this.config.maxTurnsCeiling ?? DEFAULT_MAX_TURNS_CEILING);
    let bestSoFar = -1;
    let bestAcceptance = -1;
    let stagnantTurns = 0;
    // One sanctioned acceptance-gate repair turn per run (U3): a second
    // extraction miss after a repair turn means the repair itself failed and
    // the loop should stop trying.
    let gateRepairDone = false;
    // Consecutive turns that both left the tree byte-identical AND failed to
    // improve the best gate score. A flat score alone can still be real work (a
    // turn that rewrites a file without moving the needle), so the tree
    // fingerprint is what separates "working but not yet passing" from "reading
    // in circles". Observed live: 4 turns / 2h20m of pure re-reading, because
    // the gate feedback named a file that was not the defect.
    let noProgressStreak = 0;
    // Consecutive turns whose executor could not reach the model endpoint.
    let unreachableStreak = 0;
    // Seeded AFTER the baseline ladder run (see below) for the same reason
    // runStartTreeFingerprint is: files the gates themselves create on first
    // run must not read as turn-1 movement.
    let lastTurnFingerprint: string | null = null;
    let bestScoreSeen = -1;
    // Yield-rail state (opt-in; see abortOnFlatTurns). Sanitised once here so
    // a caller-supplied value cannot be NaN/fractional/negative downstream.
    const rawFlatLimit = this.config.abortOnFlatTurns;
    const flatTurnLimit =
      typeof rawFlatLimit === 'number' && Number.isFinite(rawFlatLimit) && rawFlatLimit >= 1
        // SCALED to the turn budget, never below what the caller asked for.
        //
        // A fixed count is wrong across budgets. Replaying this rail over 157
        // deliver logs (51 attempts where it would arm), every breakthrough it
        // still destroys at the default is a LONG attempt — 6 to 8 turns, from
        // runs whose maxTurns is 20, where three flat turns is a much weaker
        // signal than it is out of five. Quartering the budget tracks that:
        // maxTurns 5 -> 3 (the floor), maxTurns 20 -> 5.
        ? Math.max(Math.floor(rawFlatLimit), Math.ceil(maxTurns / 4))
        : undefined;
    let flatTurnStreak = 0;
    // Acceptance high-water for the yield rail only — NOT bestAcceptance, which
    // untilDelivered advances in a block ABOVE this one (comparing against it
    // here is always false) and never advances at all without untilDelivered
    // (making every judged turn look like progress). Both readings were wrong.
    let bestAcceptanceSeen = -1;
    let stallReason: string | undefined;
    let executor = this.executor;
    let explorerSettings = this.config.explorer;
    let critic = this.config.critic;
    let modelEscalated = false;

    const history: IterationRecord[] = [];
    const previousOutputChars = this.config.previousOutputChars ?? DEFAULT_PREVIOUS_OUTPUT_CHARS;

    // Baseline: a green tree means there is nothing for the loop to deliver.
    // Acceptance gaps count as "not delivered", so an objective-green project
    // with an incomplete spec still runs turns instead of short-circuiting.
    if (this.config.baselineCheck ?? true) {
      const rawBaseline = await this.ladderRunner(rungs, this.config.projectRoot, this.config.ladderOptions);
      const baseline = (await this.judgeAcceptance(rawBaseline, { atBaseline: true })).ladder;
      if (baseline.passed) {
        return {
          success: true,
          alreadyDelivered: true,
          turns: 0,
          bestScore: baseline.score,
          bestTurn: 0,
          history,
          finalFeedback: baseline.feedback,
          finalOutput: '',
          totalDurationMs: Date.now() - start,
          changedTree: false,
          baselineGates: baseline.results,
        };
      }
    }

    // t0 tree fingerprint for the anti-no-op acceptance rail — taken AFTER
    // the baseline ladder run so files the gates themselves create on first
    // run (e.g. snapshots, lockfiles) don't read as mission changes.
    this.runStartTreeFingerprint = this.fingerprintTree();
    // Same baseline for the no-progress breaker, so turn 1 is compared against
    // a post-baseline tree rather than a pre-baseline one.
    lastTurnFingerprint = this.runStartTreeFingerprint;

    // Gate-integrity snapshot, taken AFTER the baseline ladder run so files
    // the gates themselves create on first run (e.g. __snapshots__/*.snap)
    // are included. Test files existing now are protected for the whole run;
    // tests the model creates later remain editable. Fail-soft — an
    // unreadable tree just yields an empty set.
    const protectTests = this.config.protectTests ?? true;
    let protectedFiles: Set<string> | undefined;
    let protectedList: string[] | undefined;
    if (protectTests) {
      try {
        // Tests plus the oracle material (helpers/fixtures/data) their
        // import graphs reference — see spec-imports.ts for the scope.
        const snapshot = snapshotProtection(this.config.projectRoot);
        protectedFiles = snapshot.protectedFiles.size > 0 ? snapshot.protectedFiles : undefined;
        protectedList = snapshot.display.length > 0 ? snapshot.display : undefined;
      } catch {
        protectedFiles = undefined;
        protectedList = undefined;
      }
    }
    // Additional harness-owned paths to snapshot for integrity (security audit
    // X1): the self-authored gate script (.uap-deliver/verify.sh). The applier
    // now blocks write_file/file-block overwrites of it, but run_bash bypasses
    // the applier — snapshotting it here means a run_bash rewrite to `exit 0`
    // is detected and restored, discarding that turn like any oracle tamper.
    if (this.config.extraProtectedPaths?.length) {
      protectedList = [...(protectedList ?? []), ...this.config.extraProtectedPaths];
    }
    // Runner/compiler CONFIGS join the integrity capture (security review F1):
    // the applier already refuses config writes, but run_bash and test-executed
    // code bypass the applier — and a config edit re-points what the ORACLE
    // rungs execute, which silently bounds what the oracle-consistency check
    // below can guarantee. Snapshot them so a runtime config mutation is
    // tampering, same as a test-file mutation.
    if (protectTests) {
      try {
        const cfgs = listGateConfigFiles(this.config.projectRoot, 2, 'test');
        if (cfgs.length > 0) protectedList = [...new Set([...(protectedList ?? []), ...cfgs])];
      } catch {
        /* fail-soft: capture stays as it was */
      }
    }
    // IaC/deploy configs join the capture only when protectIac is on
    // (default false = permissive — IaC edits are allowed).
    const protectIac = this.config.protectIac ?? false;
    if (protectIac) {
      try {
        const iacCfgs = listGateConfigFiles(this.config.projectRoot, 2, 'iac');
        if (iacCfgs.length > 0) protectedList = [...new Set([...(protectedList ?? []), ...iacCfgs])];
      } catch {
        /* fail-soft: capture stays as it was */
      }
    }
    // The capability BASELINE joins the capture for the same reason as the gate
    // script and the runner configs: it is a trust anchor that run_bash can
    // reach. It lived in `.uap/`, which the applier protects but the bash sweep
    // SKIPS by design (the harness writes there constantly) and this capture did
    // not cover — so `echo '{}' > .uap/capability/baseline.json`, or simply
    // deleting it, silently disarmed both the acceptance check AND the keep-best
    // veto that stops a gutted tree becoming the run's best snapshot.
    //
    // `current.json` is deliberately NOT protected: the gate rewrites it every
    // run, so it is an output, not an anchor.
    try {
      const capBaseline = baselinePath(this.config.projectRoot);
      if (existsSync(capBaseline)) {
        protectedList = [...new Set([...(protectedList ?? []), capBaseline])];
      }
    } catch {
      /* fail-soft */
    }
    const applyOptions: ApplyOptions | undefined = protectTests || protectIac
      ? {
          protectedFiles,
          protectGateConfigs: protectTests,
          protectIac,
        }
      : undefined;

    // Runtime tamper guard: the applier filter cannot stop a model-authored
    // test file from writeFileSync-ing over a protected oracle while the
    // gates execute. Snapshot bytes now; after every gate run verify and
    // restore, discarding tampered results. Wrapping the runner here also
    // covers explorer candidate evaluations, which receive this runner.
    let ladderRunner: LadderRunner = this.ladderRunner;
    if (protectTests && protectedList && protectedList.length > 0) {
      try {
        const integrity = captureIntegrity(this.config.projectRoot, protectedList);
        const inner = this.ladderRunner;
        ladderRunner = async (gateRungs, root, opts) => {
          const ladderResult = await inner(gateRungs, root, opts);
          // Verify the tree the gates actually ran in — under workspace
          // isolation `root` is a per-candidate worktree, and checking the
          // main tree would both miss in-workspace tampering and race
          // concurrent candidates' restores.
          const check = verifyAndRestore(root, integrity);
          if (check.tampered.length > 0) {
            return {
              ...ladderResult,
              passed: false,
              feedback: `${integrityViolationFeedback(check)}\n\n${ladderResult.feedback}`,
            };
          }
          // Behavioral control behind the additive carve-out: a PASSING tree
          // that contains sanctioned appends to protected test files must
          // ALSO pass with the original oracle bytes restored — otherwise the
          // append is what makes it pass, which is oracle-weakening the
          // textual rule cannot see. Off-switch for operators diagnosing the
          // checker itself: UAP_ORACLE_CONSISTENCY=0.
          if (
            ladderResult.passed &&
            check.sanctionedAdditive.length > 0 &&
            process.env.UAP_ORACLE_CONSISTENCY !== '0'
          ) {
            const oracle = oracleConsistencyCheck(root, integrity, check.sanctionedAdditive, gateRungs);
            if (!oracle.consistent) {
              return {
                ...ladderResult,
                passed: false,
                feedback: `${oracleConsistencyFeedback(oracle)}\n\n${ladderResult.feedback}`,
              };
            }
            // A failed candidate-byte restoration means the tree silently
            // LOST the sanctioned append — never report that as a clean pass.
            if (oracle.restoreFailed && oracle.restoreFailed.length > 0) {
              return {
                ...ladderResult,
                passed: false,
                feedback:
                  `ORACLE-CONSISTENCY: could not restore the appended content of ${oracle.restoreFailed.join(', ')} ` +
                  `after the recheck — the tree now holds the original test content. Re-apply the appended tests.\n\n${ladderResult.feedback}`,
              };
            }
            // The recheck EXECUTED model-authored test code once more — the
            // exact class the runtime tamper guard exists for. Verify again so
            // a mutation during the re-run cannot persist into a passing turn
            // (review finding 2).
            const recheck = verifyAndRestore(root, integrity);
            if (recheck.tampered.length > 0) {
              return {
                ...ladderResult,
                passed: false,
                feedback: `${integrityViolationFeedback(recheck)}\n\n${ladderResult.feedback}`,
              };
            }
          }
          return ladderResult;
        };
      } catch {
        // Guard is fail-soft; applier-level protection still applies.
      }
    }

    // Phase 4: retrieve best-practice cards once — they are task-level and
    // stable across turns. Fail-soft so retrieval never blocks delivery.
    let practices: string[] | undefined;
    if (this.config.practiceProvider) {
      try {
        const fetched = await this.config.practiceProvider(instruction);
        practices = fetched.length > 0 ? fetched : undefined;
      } catch {
        practices = undefined;
      }
    }

    // Engineering principles: how the code should be written. Resolved once —
    // it is project-level, not turn-level — and fail-soft, since a missing
    // stance must never stop a delivery (an unattended run assumes `preserve`).
    let principles: string | undefined;
    try {
      principles = resolvePrinciplesSection(this.config.projectRoot);
    } catch {
      principles = undefined;
    }

    let success = false;
    let finalOutput = '';
    let finalFeedback = '';
    // Convergence-stall breaker state: the last 3 failing-turn signatures.
    let stallHistory: string[] = [];
    let prevContext: Omit<PromptContext, 'instruction' | 'turn'> = { practices, principles, protectedFiles: protectedList };
    // GEPA reflect (S6): the live instruction fed to the PromptBuilder. A reflect
    // directive (IterationDirective.mutateInstruction) rewrites the APPROACH here
    // for the next turn, distinct from switchExecutor which swaps the MODEL.
    let activeInstruction = instruction;

    // Resume: restore prior history/context/counters and continue where the
    // interrupted run left off, with a fresh `maxTurns` budget on top.
    let startTurn = 1;
    const resume = this.config.resumeFrom;
    if (resume && resume.turn >= 1 && resume.history.length > 0) {
      history.push(...resume.history);
      // practices/principles/protectedFiles are re-derived on resume rather than
      // restored, so a resumed run gets the CURRENT stance, not the one that was
      // live when the run was interrupted.
      prevContext = { ...resume.prevContext, practices, principles, protectedFiles: protectedList };
      bestSoFar = resume.bestSoFar ?? -1;
      bestAcceptance = resume.bestAcceptance ?? -1;
      stagnantTurns = resume.stagnantTurns ?? 0;
      gateRepairDone = resume.gateRepairDone ?? false;
      // Restore the no-progress breaker counters so a resumed run keeps its
      // stall detection instead of restarting it. Clamped to sane ranges — the
      // run-state file is untrusted (repo content can plant values).
      noProgressStreak = Math.max(0, Math.min(resume.noProgressStreak ?? 0, NO_APPLY_ABORT_LIMIT));
      // Scores live in [0,1] (-1 is the "unset" sentinel). Guard against a
      // planted NaN/Infinity/out-of-range value from the untrusted run-state
      // file: an unbounded bestScoreSeen would make `record.score > bestScoreSeen`
      // permanently false and silently disable the breaker's scoreMoved reset.
      bestScoreSeen = Number.isFinite(resume.bestScoreSeen)
        ? Math.max(-1, Math.min(resume.bestScoreSeen as number, 1))
        : -1;
      startTurn = resume.turn + 1;
      // Restore mid-run escalation state so resume is not a silent downgrade.
      if (typeof resume.candidates === 'number' && resume.candidates >= 2) {
        explorerSettings = {
          ...(explorerSettings ?? {}),
          candidates: resume.candidates,
          seeds: resume.seeds && resume.seeds.length >= 2 ? resume.seeds : explorerSettings?.seeds,
        };
      }
      if (resume.criticEnabled && !critic && this.config.criticFactory) {
        critic = this.config.criticFactory(executor);
      }
      modelEscalated = Boolean(resume.modelEscalated);
      // Fresh budget of `maxTurns` more turns from the resume point — but the
      // until-delivered ceiling stays a HARD cap across process boundaries:
      // repeated interrupt+resume must never grant unbounded turns.
      maxTurns = untilDelivered
        ? Math.min(resume.turn + maxTurns, maxTurnsCeiling)
        : resume.turn + maxTurns;
    }

    let stoppedByPredicate = false;
    // True once unit mode refused a gates-green turn because units were still
    // open. Declared outside the turn loop because finalFeedback is rewritten by
    // every later ladder pass, and this refusal is the one thing an operator
    // reading the run summary must be able to see.
    let unitsRefusedPass = false;
    let unitHoldNotice = '';
    for (let turn = startTurn; turn <= maxTurns; turn++) {
      const turnStart = Date.now();

      // Cooperative cancel (dashboard/operator): stop BEFORE any model work this
      // turn. Fail-open — a broken predicate must never wedge the loop.
      if (this.config.shouldStop) {
        try {
          if (await this.config.shouldStop()) {
            stoppedByPredicate = true;
            break;
          }
        } catch {
          /* ignore predicate errors */
        }
      }

      // Re-detect gates: a from-scratch build has no artifact at t0, so the
      // execution gate (and build/test/lint) only become detectable once the
      // model has written files. Merge any newly-available gates (union by id;
      // existing rungs incl. a self-gate are preserved) so the remaining turns
      // are gated on the real artifact, not just the t0 fallback.
      if (this.config.redetectRungs) {
        rungs = this.mergeDetectedRungs(rungs);
      }

      // Poll for operator guidance to steer this turn without stopping the
      // mission. Fail-soft — guidance is a best-effort steering channel.
      let guidance: string | undefined;
      if (this.config.guidanceProvider) {
        try {
          const g = await this.config.guidanceProvider();
          guidance = g && g.trim() ? g.trim() : undefined;
        } catch {
          guidance = undefined;
        }
      }

      // Write-narrowing (U1) and gate-repair turns (U3): after
      // STAGNATION_NARROW_AFTER stagnant turns with gates that NAME files,
      // this turn may only edit those (plus still-missing mission files). A
      // diagnosed gate-repair turn narrows to the gate script alone — the
      // sanctioned exception that lets the model fix its gate's extraction
      // without opening the protected segment generally.
      let writeRestriction: string[] | undefined = prevContext.gateRepair
        ? [SELF_GATE_REL_PATH]
        : undefined;
      if (
        !writeRestriction &&
        !this.config.disableWriteNarrowing &&
        stagnantTurns >= STAGNATION_NARROW_AFTER &&
        prevContext.failingFiles &&
        prevContext.failingFiles.length > 0
      ) {
        const missing = missingMissionFiles(this.config.projectRoot, instruction);
        // Protected-segment paths are dropped BEFORE composition (review
        // X3/arch F1): the candidates come from gate output and mission prose
        // the MODEL influences, and an allowlisted protected path is exempt
        // from the segment block. Without this filter a stagnated run can
        // mint sanctioned writes into `.github/`/`.husky/`/`.uap/` paths. The
        // one sanctioned protected-segment target (the gate script) is set
        // ONLY by the diagnosed gate-repair branch above, never here.
        const candidates = [...prevContext.failingFiles, ...missing].filter(
          (f) => containsProtectedSegment(f) === null
        );
        writeRestriction = [...new Set(candidates)];
        if (writeRestriction.length === 0) writeRestriction = undefined;
      }
      // Unit mode: while a unit is open, the turn is scoped to that unit's
      // declared artifacts. It sits BELOW the two restrictions above on purpose
      // — a diagnosed gate-repair turn and a stagnation narrowing both name the
      // files the GATES are complaining about, and narrowing to a unit's
      // artifacts at that moment would forbid the only fix available.
      if (!writeRestriction && this.config.unitController?.armed) {
        const unitRestriction = this.config.unitController.directive().writeRestriction;
        if (unitRestriction && unitRestriction.length > 0) writeRestriction = [...new Set(unitRestriction)];
      }
      // The agentic executor consults this ref at every write (it is
      // constructed once per run; the narrowing is per-turn).
      if (this.config.writeAllowlistRef) {
        this.config.writeAllowlistRef.current = writeRestriction ? new Set(writeRestriction) : undefined;
      }
      const turnApplyOptions: ApplyOptions | undefined = writeRestriction
        ? { ...(applyOptions ?? {}), writeAllowlist: new Set(writeRestriction) }
        : applyOptions;

      const prompt = this.promptBuilder({
        instruction: activeInstruction,
        turn,
        ...prevContext,
        writeRestriction,
        unitContract: this.config.unitController?.armed ? this.config.unitController.directive().contract : undefined,
        guidance,
        autonomous: this.config.autonomous,
        blueprintContract: this.config.blueprintContract,
        acceptanceContract: this.config.acceptanceContract,
        tierContract: this.config.tierContract,
        promptSelection: this.config.promptSelection,
      });

      const outcome = explorerSettings
        ? await this.runExplorerTurn(instruction, prompt, rungs, explorerSettings, executor, ladderRunner, turnApplyOptions)
        : await this.runSingleTurn(prompt, rungs, executor, ladderRunner, turnApplyOptions);

      // Anti-no-op rail bookkeeping: fold this turn's applier writes into the
      // run-wide union BEFORE the acceptance judge consults it.
      for (const f of outcome.filesApplied) this.appliedFilesTotal.add(f);

      // ONE git read per turn, taken here — after the executor has written and
      // before the first consumer — and threaded explicitly to everything in
      // this turn that needs it (the acceptance rail below, the breaker further
      // down). `fingerprintTree` shells out to `git status`+`diff` via blocking
      // execSync; a turn used to pay that up to 3× on identical post-write
      // state. Being a turn-LOCAL const rather than instance state, it cannot go
      // stale across turns and needs no manual invalidation — the scope IS the
      // invariant, which is why this replaced an instance-field memo.
      //
      // This snapshot is taken BEFORE the re-verify below, which can rebuild
      // TRACKED gate artifacts that `fingerprintTree` does report as changes
      // (only `.uap/` is filtered — see its doc). So the breaker's turn-N
      // snapshot excludes those artifacts while turn N+1's includes them, which
      // can read as "tree moved" and reset the no-progress streak once. That
      // fails OPEN (a stuck run takes one more turn to abort; a productive run
      // is never falsely aborted) and only on a turn where re-detection actually
      // added rungs — at most about once per run, since `rungs` only grows.
      const turnFp = this.fingerprintTree();

      // Acceptance: judge ONCE on this turn's committed verdict (single-turn
      // result or explorer winner) — not per candidate — flipping it to
      // not-passed with gap feedback when the spec isn't fully implemented.
      let acceptanceMet: number | undefined;
      if (outcome.ladder) {
        const judged = await this.judgeAcceptance(outcome.ladder, { treeFp: turnFp });
        outcome.ladder = judged.ladder;
        acceptanceMet = judged.acceptanceMet;
      }

      // Close the one-turn re-detection lag: a turn that PASSES having just
      // written the project's first artifact was verified against pre-artifact
      // gates (the execution/build/test gates only became detectable after the
      // apply). Re-detect NOW and, if new gates joined, re-verify this same
      // turn against the full set before declaring success.
      if (
        outcome.ladder?.passed &&
        this.config.redetectRungs &&
        (outcome.filesApplied.length > 0 || this.config.alwaysVerify)
      ) {
        const merged = this.mergeDetectedRungs(rungs);
        if (merged.length > rungs.length) {
          rungs = merged;
          let reladder = await ladderRunner(rungs, this.config.projectRoot, this.config.ladderOptions);
          const rejudged = await this.judgeAcceptance(reladder, { treeFp: turnFp });
          reladder = rejudged.ladder;
          acceptanceMet = rejudged.acceptanceMet ?? acceptanceMet;
          outcome.ladder = reladder;
        }
      }

      // Post-repair sanity check (U3, review X2/arch F2): a PASS that follows
      // a sanctioned gate-repair turn must survive the repaired script's own
      // authoring-time properties — a repaired gate that no longer executes
      // the artifact, or is trivially passing, is a rigged gate, not a
      // delivered mission. Guards EVERY pass after the repair, not just the
      // repair turn's own (the rigged gate usually passes one turn LATER,
      // after prevContext.gateRepair has been consumed). Reverts the pass.
      if (gateRepairDone && outcome.ladder?.passed) {
        const unsound = repairedGateIsSound(this.config.projectRoot);
        if (unsound) {
          const reason =
            `GATE REPAIR REJECTED: ${unsound}. The repaired gate script can no longer ` +
            `discriminate done from not-done — this run does NOT count as delivered.`;
          outcome.ladder = {
            ...outcome.ladder,
            passed: false,
            score: 0,
            feedback: reason,
            results: outcome.ladder.results.map((r) =>
              r.id === 'acceptance' ? { ...r, passed: false, outputTail: reason } : r
            ),
          };
        }
      }

      finalOutput = outcome.output || finalOutput;
      if (outcome.ladder) {
        finalFeedback = outcome.ladder.feedback;
      }

      const record: IterationRecord = {
        turn,
        passed: outcome.ladder?.passed ?? false,
        score: outcome.ladder?.score ?? 0,
        gateResults: outcome.ladder?.results ?? [],
        filesApplied: outcome.filesApplied,
        executorError: outcome.executorError,
        applyError: outcome.applyError,
        strategy: outcome.strategy,
        candidates: outcome.candidates,
        judgeRationale: outcome.judgeRationale,
        acceptanceMet,
        ...(decodeBudgetStop(outcome.output) ? { budgetStopped: true } : {}),
        ...(outcome.executorError?.includes(ENDPOINT_UNREACHABLE) ? { endpointUnreachable: true } : {}),
        durationMs: Date.now() - turnStart,
      };
      // Unit mode bookkeeping, BEFORE the pass-break: the controller decides
      // whether the unit is settled, and the pass-break below reads that. With no
      // controller nothing here runs, so the turn arithmetic every pinned test
      // depends on is untouched.
      let unitAllowPass = true;
      if (this.config.unitController) {
        const unitVerdict = await this.config.unitController.observeTurn({
          turn,
          filesApplied: outcome.filesApplied,
          projectRoot: this.config.projectRoot,
        });
        if (unitVerdict) {
          record.unit = unitVerdict.unit;
          record.unitVerdict = unitVerdict.verdict;
          if (unitVerdict.feedback) {
            finalFeedback = finalFeedback
              ? finalFeedback + '\n' + unitVerdict.feedback
              : unitVerdict.feedback;
          }
        }
        // Read the pass gate AFTER the turn is folded in: the turn that settles
        // the last unit must be allowed to end the run, not one turn later.
        unitAllowPass = this.config.unitController.allowPass();
      }

      history.push(record);

      if (outcome.ladder?.passed) {
        // Unit mode: gates green is necessary, not sufficient. A whole-scene pass
        // with units still open means the scene looks finished while objects
        // nobody graded are missing - keep building instead of declaring done.
        if (this.config.unitController && !unitAllowPass) {
          unitsRefusedPass = true;
          unitHoldNotice =
            'GATES GREEN BUT UNITS REMAIN - the scene passes as a whole, but units are ' +
            'still open. Build the next unit named above; this is not delivered yet.';
          finalFeedback = (finalFeedback ? finalFeedback + '\n' : '') + unitHoldNotice;
          this.config.onIteration?.(record);
          continue;
        }
        success = true;
        if (unitsRefusedPass) {
          finalFeedback =
            'NOTE: unit mode held this run open after an earlier gates-green turn because units ' +
            'were still open; every unit is now settled.\n' + finalFeedback;
        }
        this.config.onIteration?.(record);
        break;
      }

      // Convergence-stall breaker (sevo-bench 2026-12-15): a run whose failing
      // feedback is IDENTICAL for three consecutive turns is not converging —
      // it is re-deriving the same dead end (measured: r1 burned 15 turns and
      // r2 burned 22 re-planning around the same two behavioral failures,
      // ~2h each, with the tier escalation re-firing every time). Stopping at
      // the stall preserves the keep-best state for the end-of-run rollback
      // instead of letting later regressive turns displace it, and returns
      // hours of endpoint budget.
      //
      // Gated on a model switch ALREADY having happened: the designed
      // stagnation machinery (escalation ladders, write narrowing, acceptance
      // progress) acts WITHOUT a switch and needs its runway — every such flow
      // fails turns with stable feedback on purpose (until-delivered extension
      // arithmetic, escalation-practice e2e, failure-replay narrowing all pin
      // exact turn counts). The breaker's territory is strictly the
      // post-intervention loop: the executor was switched and the failure
      // STILL repeats identically. Writes-only scope: the no-progress breaker
      // (octopus stall, 2026-07-20) owns the unchanged-tree case; two breakers
      // racing the same run makes their abort-turn arithmetic unpredictable.
      const stallSignature = record.filesApplied.length > 0 ? stallKey(outcome, record.filesApplied) : null;
      if (stallSignature) {
        stallHistory = stallHistory.slice(-2);
        stallHistory.push(stallSignature);
        if (
          modelEscalated &&
          stallHistory.length >= 3 &&
          stallHistory[0] === stallHistory[1] &&
          stallHistory[1] === stallHistory[2]
        ) {
          finalFeedback =
            `${finalFeedback ?? ''}\nConvergence stall: the same failure persisted for 3 consecutive ` +
            `turns after the executor switch with no measurable change — stopping rather than burning the remaining budget.`.trim();
          break;
        }
      } else {
        stallHistory = [];
      }

      const directive = normalizeDirective(this.config.onIteration?.(record));
      if (directive.stop) {
        break;
      }

      // Apply escalation directives to the run-state for subsequent turns
      if (directive.switchExecutor) {
        executor = directive.switchExecutor;
        modelEscalated = true;
      }
      // GEPA reflect (S6): a reflect directive rewrites the APPROACH for the next
      // turn's prompt (distinct from switchExecutor, which swaps the model).
      if (directive.mutateInstruction && directive.mutateInstruction.trim() !== '') {
        activeInstruction = directive.mutateInstruction;
      }
      if (typeof directive.setCandidates === 'number') {
        explorerSettings = { ...(explorerSettings ?? {}), candidates: directive.setCandidates };
      }
      if (directive.enableCritic && !critic && this.config.criticFactory) {
        // Bind to the current (possibly just-switched) executor, not the base.
        critic = this.config.criticFactory(executor);
      }
      if (directive.regenerateSeeds && this.config.seedGenerator && explorerSettings) {
        // Reseed REPLACES seeds on an already-active explorer; it must never
        // bootstrap exploration on a run whose executor can't use it (agentic).
        // Stagnation-triggered ideation: fresh, feedback-aware divergent seeds
        // re-diversify exploration away from the failing region. Fail-soft —
        // a generator error keeps the current seeds.
        try {
          const fresh = await this.config.seedGenerator(
            instruction,
            outcome.ladder?.feedback ?? outcome.applyError
          );
          if (fresh.length >= 2) {
            explorerSettings = {
              ...(explorerSettings ?? {}),
              seeds: fresh,
              candidates: explorerSettings?.candidates ?? Math.min(fresh.length, 4),
            };
          }
        } catch {
          // keep current seeds
        }
      }
      // GEPA reflect (S6): a requested reflect turn rewrites the APPROACH for
      // subsequent turns. Fail-soft — an empty/undefined/throwing provider keeps
      // the current instruction. A synchronous mutateInstruction (applied above)
      // WINS if both are present, so skip the async reflect when one is set.
      if (directive.requestReflect && !directive.mutateInstruction && this.config.reflectProvider) {
        try {
          const rewrite = await this.config.reflectProvider(
            activeInstruction,
            outcome.ladder?.feedback ?? outcome.applyError
          );
          if (typeof rewrite === 'string' && rewrite.trim() !== '') {
            activeInstruction = rewrite;
          }
        } catch {
          // keep the current instruction
        }
      }
      if (typeof directive.raiseMaxTurns === 'number' && directive.raiseMaxTurns > maxTurns) {
        // The ceiling is ALWAYS a hard cap on escalation raises — with or
        // without untilDelivered — so an operator's explicit --max-turns
        // (which the CLI mirrors into the ceiling) cannot be exceeded, and
        // the "never an unbounded loop" guarantee holds even with --escalate.
        maxTurns = Math.max(maxTurns, Math.min(directive.raiseMaxTurns, maxTurnsCeiling));
      }

      // Stagnation tracking (U1 write-narrowing input): maintained
      // UNCONDITIONALLY now, not only under untilDelivered. Progress = a
      // better objective score OR more acceptance criteria met. Without the
      // acceptance term, an objective-green run pins score at 1.0, so
      // acceptance-driven completion would always read as "stagnant" and the
      // narrow-after-2 steering would fire against a run that was converging.
      // (The live wrong-file failure, 20261006T042017, ran WITHOUT
      // untilDelivered — stagnation steering that only counts under that flag
      // would have done nothing, which is why this moved out of the branch.)
      {
        const objectiveProgress = record.score > bestSoFar;
        const acceptanceProgress = acceptanceMet !== undefined && acceptanceMet > bestAcceptance;
        // Unit mode: advancing to the next unit IS progress even when the
        // whole-scene score did not move - finishing one object and starting the
        // next is the movement this rail exists to reward.
        const unitProgress = record.unitVerdict === 'advanced';
        if (objectiveProgress || acceptanceProgress || unitProgress) {
          if (objectiveProgress) bestSoFar = record.score;
          if (acceptanceProgress) bestAcceptance = acceptanceMet as number;
          stagnantTurns = 0;
        } else {
          stagnantTurns++;
        }
      }
      // Persist-until-delivered: extend the budget one turn at a time while we
      // are at the edge of it, below the ceiling, and still making progress.
      // Stop extending (let the loop end) once progress stalls — an
      // unattended run must converge or give up, never spin forever.
      if (untilDelivered) {
        // Extend only at the budget edge, below the ceiling, while improving.
        // When stagnant, we simply stop extending and the loop ends.
        if (turn === maxTurns && maxTurns < maxTurnsCeiling && stagnantTurns < STAGNATION_LIMIT) {
          maxTurns += 1;
        }
      }

      // Circuit-breaker: consecutive turns that made no gate progress AND left
      // the tree untouched. Every remaining turn would re-run the same executor
      // against the same tree and the same feedback, so it can only reproduce
      // the same result — burning wall-clock and tokens.
      //
      // Deliberately does NOT key off `stagnantTurns`: that counter is only
      // maintained inside the `untilDelivered` branch above, so borrowing it
      // would make this breaker silently inert on a default bounded run.
      //
      // Deliberately does NOT key off `filesApplied` alone: the agentic
      // executor writes through its own tools and its applier only reports
      // what the run write ledger observed (deliver-hardening 2026-07-13 —
      // before the ledger this was empty BY CONSTRUCTION, which is why the
      // breaker never trusted it). A ledger gap (shell write with the sweep
      // disabled, a deletion) would read as idle. The git fingerprint is the
      // signal that survives every executor and every tracking gap.
      const treeNow = turnFp;
      const treeMoved = treeNow !== null && treeNow !== lastTurnFingerprint;
      if (treeNow !== null) lastTurnFingerprint = treeNow;
      // Fail OPEN when the fingerprint is unavailable (non-git project, git
      // failure): never abort a run we cannot prove is idle. COVERAGE GAP (rare,
      // documented not fixed): a NON-git project therefore never trips the
      // breaker. We could use `filesApplied.length === 0` as the idle signal for
      // the blind/real-applier executor there (filesApplied is authoritative for
      // it), but not for the agentic executor (empty by construction), and the
      // loop can't cleanly tell them apart from here. Non-git deliver targets are
      // rare — the worktree gate requires a git repo — so this stays fail-open
      // rather than risk aborting a productive agentic run.
      const provablyIdle = treeNow !== null && !treeMoved && outcome.filesApplied.length === 0;
      const scoreMoved = record.score > bestScoreSeen;
      if (scoreMoved) bestScoreSeen = record.score;
      // A turn the executor never completed (transient 429, proxy 5xx, restarted
      // backend) produces no ladder verdict and no writes. That is missing
      // information, not proof of a stuck loop — three flaky turns must not kill
      // an otherwise healthy run.
      const inconclusive = Boolean(outcome.executorError) || !outcome.ladder;
      // An escalation directive applied above (model switch, critic, reseed)
      // changes the configuration the NEXT turn runs under, and the escalation
      // ladder exists precisely to break stagnation. Aborting now would kill the
      // repair pass before it ever executes, so give the new configuration a
      // turn to prove itself.
      const escalated = Boolean(
        directive.switchExecutor ||
          directive.enableCritic ||
          directive.regenerateSeeds ||
          directive.requestReflect ||
          directive.mutateInstruction
      );
      // An unreachable endpoint is fatal to the RUN, not to this turn. The
      // no-progress rail below cannot catch it: an errored turn counts as
      // `inconclusive`, which RESETS the streak, so a dead endpoint would keep
      // the loop alive until the turn and epic budgets ran out (live 2026-08-09
      // with the proxy down: 5 turns x 3 attempts + a re-plan, all reporting a
      // gate percentage, none of which ever called a model). Stop on the first
      // one and say what is actually wrong.
      if (outcome.executorError?.includes(ENDPOINT_UNREACHABLE)) {
        unreachableStreak++;
        // Two in a row, not one. A single ECONNREFUSED is also what a proxy
        // RESTART looks like, and the per-request retries only span ~6s — less
        // than a restart takes. A second failed turn costs another ~6s and
        // distinguishes "restarting" from "gone".
        if (unreachableStreak >= UNREACHABLE_ABORT_LIMIT) {
          stallReason = outcome.executorError;
          break;
        }
      } else {
        unreachableStreak = 0;
      }
      if (inconclusive || scoreMoved || !provablyIdle || escalated) noProgressStreak = 0;
      else noProgressStreak++;
      if (noProgressStreak >= NO_APPLY_ABORT_LIMIT) {
        stallReason =
          `stuck: ${noProgressStreak} consecutive turns left the working tree unchanged and made no gate ` +
          `progress. The loop is spinning, not converging — the gate feedback is likely naming a file that ` +
          `is not the defect, or stating a requirement that no edit can satisfy. Re-running as-is will ` +
          `reproduce this result.`;
        break;
      }
      // The YIELD rail (opt-in — see abortOnFlatTurns). Deliberately unlike the
      // rail above: it does NOT require provablyIdle, because the attempts it
      // exists for wrote real edits on every turn and were invisible to that
      // check. Acceptance movement counts as progress for the same reason
      // untilDelivered counts it — an objective-green run pins the gate score
      // at 1.0 while a multi-criterion spec completes criterion by criterion.
      //
      // Escalation does NOT reset it, and that is the one exemption this rail
      // drops. In all FOUR flat attempts measured, `↑ turn 3: enable critic`
      // fired and the score did not move once afterwards. Yielding to a fresh
      // attempt is a bigger change of approach than enabling a critic inside
      // the attempt that is already failing — and the fresh attempt gets the
      // escalation ladder too.
      if (flatTurnLimit !== undefined) {
        const acceptanceMoved = acceptanceMet !== undefined && acceptanceMet > bestAcceptanceSeen;
        if (acceptanceMoved) bestAcceptanceSeen = acceptanceMet as number;
        // A directive that REPLACES THE EXECUTOR is exempt — and only that.
        //
        // The first version of this rail exempted no escalation at all, on the
        // evidence that `↑ turn 3: enable critic` fired in four measured flat
        // attempts and moved the score in none. That evidence is about the
        // CRITIC tier and does not reach the tier above it: with a stronger
        // model configured, `defaultEscalationLadder` appends a `switchExecutor`
        // tier at turn 5, and `createRepairEscalation` returns one whenever
        // compile errors are RISING — i.e. on exactly the flat turn this rail
        // fires. Measured against the real ladder: unexempted, an attempt that
        // master delivers on turn 6 with the stronger model was abandoned on
        // turn 3, and the one-shot repair pass never ran once.
        //
        // A directive is decided on THIS turn and consumed by the NEXT one, so
        // breaking here discards it. Give a new executor the single turn it
        // needs to prove itself; the critic and reseed tiers stay unexempted,
        // because those are the ones the measurement found worthless.
        const executorChanged = Boolean(directive.switchExecutor);
        // `inconclusive` stays exempt: a turn that never reached a model is
        // missing data, not a flat result, and flaky turns must not burn an
        // attempt.
        if (inconclusive || scoreMoved || acceptanceMoved || executorChanged) flatTurnStreak = 0;
        else flatTurnStreak++;
        if (flatTurnStreak >= flatTurnLimit) {
          // SHORT by design. This is prepended to finalFeedback, and
          // epic-mission slices that to 400 chars to build the next attempt's
          // `lastFailure` — so every character here evicts a character of real
          // gate feedback from the retry's steering. The 339-char first draft
          // left ~58 chars of gate output and cut the actionable line, which
          // defeated the recovery the rail depends on. Rationale lives above,
          // not on the wire. Deliberately does NOT claim the tree changed: this
          // rail never consults `provablyIdle` or `filesApplied`.
          stallReason =
            `plateau: ${flatTurnStreak} turns with no gate (best ` +
            `${(bestScoreSeen * 100).toFixed(0)}%) or acceptance progress — yielding to a fresh attempt.`;
          break;
        }
      }

      // Phase 3: structured critique of the failed turn (fail-soft). Skipped
      // on the last turn — prevContext is never consumed, so it would waste
      // a model call.
      let critique: string[] | undefined;
      if (critic && !outcome.executorError && turn < maxTurns) {
        try {
          const result = await critic({
            instruction,
            record,
            feedback: outcome.ladder?.feedback ?? outcome.applyError ?? '',
            attemptOutput: truncateHead(outcome.output, previousOutputChars),
          });
          critique = result.fixList.length > 0 ? result.fixList : undefined;
        } catch {
          critique = undefined;
        }
      }

      // Error-anchored steering (U1): pull the concrete files the failing
      // gates named out of the dumps, and flag a turn whose writes touched
      // none of them — the executor editing the wrong file while the gate
      // output holds the answer is the live failure this exists for.
      const failingFiles =
        outcome.ladder && !outcome.ladder.passed
          ? extractFailingFiles(outcome.ladder.results, this.config.projectRoot)
          : undefined;
      const wrongFileTurn = failingFiles
        ? editsMissedFailingFiles(outcome.filesApplied, failingFiles)
        : false;

      // Gate-repair detection (U3): the self-authored acceptance gate failed
      // only because it cannot PARSE the artifact's output (extraction-miss
      // signals) while every other executed rung is green. The artifact is
      // done; the gate is broken; a repair turn beats scoring the mission
      // failed. The sanctioned write exception for the gate script flows from
      // here (writeRestriction = [SELF_GATE_REL_PATH]).
      let gateRepair: string | undefined;
      if (outcome.ladder && !outcome.ladder.passed && !gateRepairDone) {
        const acceptance = outcome.ladder.results.find(
          (r) => r.id === 'acceptance' && !r.passed && !r.skipped
        );
        const othersFailed = outcome.ladder.results.some(
          (r) => r.id !== 'acceptance' && !r.passed && !r.skipped
        );
        if (acceptance && !othersFailed) {
          // Full-output detection when the rung pre-computed it (a long
          // acceptance dump can push the wording out of the truncated tail —
          // review quality F9); the tail guess is the fallback.
          const miss =
            (acceptance as { extractionMiss?: boolean }).extractionMiss === true
              ? 'the gate could not extract an expected value from the program output'
              : detectExtractionMiss(acceptance.outputTail ?? '');
          if (miss) {
            gateRepair = miss;
            gateRepairDone = true; // one repair turn per run; a second miss means the repair failed
          }
        }
      }

      prevContext = {
        previousOutput: outcome.executorError
          ? undefined
          : truncateHead(outcome.output, previousOutputChars),
        feedback: outcome.executorError
          ? `Model call failed: ${outcome.executorError}`
          : appendMissingFilesNote(outcome.ladder?.feedback, this.config.projectRoot, instruction),
        applyError: outcome.applyError,
        previousFiles: outcome.filesApplied.length > 0 ? outcome.filesApplied : undefined,
        critique,
        practices,
        principles,
        protectedFiles: protectedList,
        failingFiles: failingFiles && failingFiles.length > 0 ? failingFiles : undefined,
        wrongFileTurn: wrongFileTurn || undefined,
        gateRepair,
      };

      // Durable runs: persist serializable loop state so an interrupted run
      // can resume at this exact point. Fail-soft by contract.
      if (this.config.onCheckpoint) {
        try {
          this.config.onCheckpoint({
            turn,
            history: [...history],
            prevContext: {
              previousOutput: prevContext.previousOutput,
              feedback: prevContext.feedback,
              applyError: prevContext.applyError,
              previousFiles: prevContext.previousFiles,
              critique: prevContext.critique,
              failingFiles: prevContext.failingFiles,
              wrongFileTurn: prevContext.wrongFileTurn,
              gateRepair: prevContext.gateRepair,
            },
            // One repair turn per run — a resumed run must not mint a second
            // (review quality F8).
            gateRepairDone,
            bestSoFar,
            bestAcceptance,
            stagnantTurns,
            noProgressStreak,
            bestScoreSeen,
            candidates: explorerSettings?.candidates,
            seeds: explorerSettings?.seeds,
            criticEnabled: Boolean(critic),
            modelEscalated,
          });
        } catch {
          // checkpointing must never break the run
        }
      }
    }

    let bestScore = 0;
    let bestTurn = 0;
    for (const record of history) {
      if (record.score > bestScore) {
        bestScore = record.score;
        bestTurn = record.turn;
      }
    }

    // Surface the stall through finalFeedback as well as the dedicated field.
    // finalFeedback is what actually reaches the operator's terminal, the epic
    // summary, the split planner and the recorded task outcome; a consumer that
    // only reads it would otherwise see an early abort as indistinguishable
    // from ordinary budget exhaustion — which defeats the point of detecting it.
    // PREPEND, do not append. The epic summary truncates this to 400 chars
    // (`epic-mission.ts`: `finalFeedback...slice(0, 400)`) before handing it to
    // the split planner as `lastFailure`. Gate feedback with output tails
    // routinely exceeds that, so an appended marker is sliced off exactly where
    // it is needed most. Prepending also matches the house pattern for
    // "why this failed" banners and puts the diagnosis above the gate wall in
    // the operator's terminal.
    if (stallReason) {
      finalFeedback = finalFeedback ? `⛔ ${stallReason}\n\n${finalFeedback}` : `⛔ ${stallReason}`;
    }

    // `changedTree` below calls hasAppliedChanges() with NO treeFp, so it reads
    // git fresh — the final value must reflect the true end state, not any
    // per-turn value (a turn may have broken out before its verification ran).

    return {
      success,
      alreadyDelivered: false,
      turns: history.length,
      bestScore,
      bestTurn,
      history,
      // The unit-hold notice rides its own field so a later ladder pass cannot
      // erase it: it is the record that a green scene was NOT enough.
      finalFeedback:
        unitHoldNotice && !finalFeedback.includes(unitHoldNotice)
          ? finalFeedback + '\n' + unitHoldNotice
          : finalFeedback,
      finalOutput,
      totalDurationMs: Date.now() - start,
      changedTree: this.hasAppliedChanges(),
      stallReason,
      ...(stoppedByPredicate && !success ? { stopped: true } : {}),
    };
  }
}
