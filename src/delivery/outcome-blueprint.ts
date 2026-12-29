/**
 * Phase 0 Outcome Blueprint (Option B1)
 *
 * Counters the local-model "minimum viable toy" first-draft bias on ANY
 * substantive task (web app, CLI, API, library, pipeline, game, 3D scene,
 * documentation). Before writing code, a thinking-ON planning turn expands
 * the user prompt into concrete subsystems, quantitative fidelity targets,
 * machine-checkable runtime invariants, verification perspectives, and
 * anti-patterns — persisted to `.uap/blueprint.json` and `.uap/blueprint.md`.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { extractJsonObject } from './acceptance-judge.js';
import {
  formatSceneContract,
  parseSceneContract,
  type SceneContract,
  type SceneJsonValue,
} from './scene-contract.js';
import { measureQueryComplexity } from '../utils/query-complexity.js';
import { chunkSpecification, mergeBlueprintChunks } from './blueprint-chunks.js';
import { runColliderExchange } from './creativity-collider.js';
import {
  REGIMES_INJECTION_TEXT,
  REGIMES_PROMPT_ITEMS,
  artDirectionContractSection,
  artDirectionMarkdownLines,
  cleanStringList,
  fillPriorRegimes,
  parseArtDirection,
  parseQualityRegimes,
  regimesContractSection,
  regimesMarkdownLines,
  type BlueprintArtDirection,
  type BlueprintQualityRegime,
  type RegimePayload,
} from './blueprint-regimes.js';

export type { BlueprintArtDirection, BlueprintQualityRegime } from './blueprint-regimes.js';

export interface BlueprintSubsystem {
  name: string;
  purpose: string;
  keyArtifacts: string[];
}

export interface BlueprintRuntimeInvariant {
  subsystem: string;
  invariant: string;
  howToVerify: string;
}

/** An implied requirement derived from qualitative task language (U-A). */
export interface BlueprintImpliedRequirement {
  /** The qualitative term from the task language (e.g. an adjective of quality/intensity). */
  term: string;
  /** What a flagship implementation of that term concretely requires beyond the literal feature list. */
  requirement: string;
  /** The subsystem/artifact that realizes it at runtime. */
  howRealized: string;
}

/** A source→path→sink continuity declaration; forbids orphan flows (U-D). */
export interface BlueprintContinuityFlow {
  /** The flowing/moving/dependent element the task language names. */
  element: string;
  /** What produces/emits/initiates the element — an effect with no source is hollow. */
  source: string;
  /** The observable path the element travels from source to sink. */
  path: string;
  /** What consumes/receives/terminates the element. */
  sink: string;
  /** How the whole chain is observable at runtime (what to look at/measure to prove it). */
  howObservable: string;
}

export interface OutcomeBlueprint {
  summary: string;
  subsystems: BlueprintSubsystem[];
  fidelityTargets: string[];
  runtimeInvariants: BlueprintRuntimeInvariant[];
  /** Derived from qualitative task language; absent in older blueprints. */
  impliedRequirements?: BlueprintImpliedRequirement[];
  /** No-orphan-flow declarations; absent in older blueprints. */
  continuityFlows?: BlueprintContinuityFlow[];
  /** Self-measured numeric quality regimes; absent in older blueprints (U-I). */
  qualityRegimes?: BlueprintQualityRegime[];
  /** The one chosen art direction; absent in older blueprints (U-I). */
  artDirection?: BlueprintArtDirection;
  /** Executable visual/runtime scene requirements; absent for nonvisual and legacy tasks. */
  sceneContract?: SceneContract;
  verificationPerspectives: string[];
  antiPatterns: string[];
  generatedAt: string;
}

export interface GenerateBlueprintOptions {
  instruction: string;
  projectRoot: string;
  executor: (prompt: string) => Promise<string>;
  repoHints?: string;
  persist?: boolean;
  /**
   * Observer for the fail-soft catch. Generation failing silently is how a
   * mission ends up with NO acceptance anchors — the executor then iterates
   * against structure-only gates and the behavioral contract is invisible
   * until DONE (measured: sevo-bench uap-agile r1/r2 built behaviorally
   * broken artifacts under 11 straight "100% of gates" turns). The default
   * behavior is unchanged: fail-soft, return null — but a caller that passes
   * onError hears about it.
   */
  onError?: (error: unknown) => void;
  /** Force the disagreeable-synthesizer exchange (creativity-collider) on or
   * off for blueprint generation. Default resolves UAP_CREATIVITY_EXCHANGE
   * (itself default on); false keeps the single-pass builder behavior. */
  creativityExchange?: boolean;
}

/** The one sentence of the exchange the synthesizer may not override: the task
 *  specification's explicit choices are binding even while it rejects the
 *  obvious around them. Same authority rule dropSpecContradictions enforces
 *  post-merge for external-dependency mandates — defense in depth. */
const BLUEPRINT_AUTHORITY_GUARD =
  "AUTHORITY RULE (unchanged by the exchange): the task specification's EXPLICIT, checkable choices are binding — add, reframe, and extend, but never countermand them.";

const BLUEPRINT_ARTIFACT_CONTRACT =
  'the structured JSON blueprint exactly as specified above — one JSON object, no commentary outside it';

interface RawBlueprintSubsystem {
  name?: string;
  purpose?: string;
  keyArtifacts?: string[];
  key_artifacts?: string[];
}

interface RawBlueprintInvariant {
  subsystem?: string;
  invariant?: string;
  howToVerify?: string;
  how_to_verify?: string;
}

interface RawImpliedRequirement {
  term?: string;
  requirement?: string;
  howRealized?: string;
  how_realized?: string;
}

interface RawContinuityFlow {
  element?: string;
  source?: string;
  path?: string;
  sink?: string;
  howObservable?: string;
  how_observable?: string;
}

interface RawBlueprintPayload extends RegimePayload {
  summary?: string;
  sceneContract?: SceneJsonValue;
  scene_contract?: SceneJsonValue;
  subsystems?: RawBlueprintSubsystem[];
  fidelityTargets?: string[];
  fidelity_targets?: string[];
  runtimeInvariants?: RawBlueprintInvariant[];
  runtime_invariants?: RawBlueprintInvariant[];
  impliedRequirements?: RawImpliedRequirement[];
  implied_requirements?: RawImpliedRequirement[];
  continuityFlows?: RawContinuityFlow[];
  continuity_flows?: RawContinuityFlow[];
  verificationPerspectives?: string[];
  verification_perspectives?: string[];
  antiPatterns?: string[];
  anti_patterns?: string[];
}

/** Parse implied requirements (tolerant of absence — older blueprints predate them). */
function parseImpliedRequirements(obj: RawBlueprintPayload): BlueprintImpliedRequirement[] {
  const raw = obj.impliedRequirements ?? obj.implied_requirements ?? [];
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((r): r is RawImpliedRequirement => Boolean(r && typeof r === 'object'))
    .map((r) => ({
      term: typeof r.term === 'string' ? r.term.trim() : '',
      requirement: typeof r.requirement === 'string' ? r.requirement.trim() : '',
      howRealized:
        typeof (r.howRealized ?? r.how_realized) === 'string'
          ? String(r.howRealized ?? r.how_realized).trim()
          : '',
    }))
    .filter((r) => r.term.length > 0 && r.requirement.length > 0)
    .slice(0, 10);
}

/** Parse continuity flows (tolerant of absence). */
function parseContinuityFlows(obj: RawBlueprintPayload): BlueprintContinuityFlow[] {
  const raw = obj.continuityFlows ?? obj.continuity_flows ?? [];
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((f): f is RawContinuityFlow => Boolean(f && typeof f === 'object'))
    .map((f) => ({
      element: typeof f.element === 'string' ? f.element.trim() : '',
      source: typeof f.source === 'string' ? f.source.trim() : '',
      path: typeof f.path === 'string' ? f.path.trim() : '',
      sink: typeof f.sink === 'string' ? f.sink.trim() : '',
      howObservable:
        typeof (f.howObservable ?? f.how_observable) === 'string'
          ? String(f.howObservable ?? f.how_observable).trim()
          : '',
    }))
    .filter((f) => f.element.length > 0 && f.source.length > 0)
    .slice(0, 10);
}

/** Each declared flow becomes a binding runtime invariant: source must reach sink. */
function continuityToInvariant(flow: BlueprintContinuityFlow): BlueprintRuntimeInvariant {
  return {
    subsystem: flow.element,
    invariant: `Continuity: "${flow.source}" → ${flow.element} → "${flow.sink}"${
      flow.path ? ` via ${flow.path}` : ''
    } — no orphan flow (visible effect without a producer, or producer without a path to its effect)`,
    howToVerify: flow.howObservable || 'observe the full source→element→sink chain at runtime',
  };
}

/**
 * Explicit external-dependency mandate in a task specification: a pinned CDN
 * host, an importmap host, or an https script source. When the spec contains
 * one, the dependency strategy is ALREADY DECIDED and no derived blueprint
 * entry may demand zero external requests / full offline self-containment —
 * that contradiction is un-satisfiable by construction (voxel-pagoda,
 * 2026-12-04: blueprint R7/R12/R32 demanded "zero external asset requests"
 * while the mission mandated `importmap pinned to unpkg three@0.170.0`).
 * Canonical definition + mirror live in cdn-mirror.ts.
 */
import { EXTERNAL_DEPENDENCY_MANDATE } from './cdn-mirror.js';

/** A blueprint entry that bans external requests — the contradiction class above. */
const EXTERNAL_REQUEST_BAN =
  /\bzero\s+external|no\s+external\s+(?:asset|resource|network|script|http)|\bexternal\s+(?:asset|resource|network|http)s?\s+requests?\b|network\s+log\s+contains\s+(?:only|no)|fully?\s+offline\b/i;

export interface SpecContradictionDrop {
  /** The section the entry came from. */
  section: string;
  /** The dropped entry text (first line). */
  text: string;
}

export interface SpecContradictionResult {
  blueprint: OutcomeBlueprint;
  dropped: SpecContradictionDrop[];
}

/**
 * Enforce the authority rule deterministically: when the ORIGINAL spec
 * mandates an external dependency source, drop every blueprint entry that
 * bans external requests (self-containment invariants, implied requirements,
 * anti-patterns, perspectives, fidelity targets). Narrow by design — this
 * catches the observed un-satisfiable contradiction class, not broad style.
 */
export function dropSpecContradictions(
  bp: OutcomeBlueprint,
  instruction: string
): SpecContradictionResult {
  const dropped: SpecContradictionDrop[] = [];
  if (!EXTERNAL_DEPENDENCY_MANDATE.test(instruction)) {
    return { blueprint: bp, dropped };
  }
  const banHits = (text: string): boolean => EXTERNAL_REQUEST_BAN.test(text);

  const invariants = bp.runtimeInvariants.filter((inv) => {
    if (banHits(inv.invariant) || banHits(inv.howToVerify)) {
      dropped.push({ section: 'runtimeInvariants', text: inv.invariant.split('\n')[0] });
      return false;
    }
    return true;
  });
  const implied = (bp.impliedRequirements ?? []).filter((r) => {
    if (banHits(r.requirement) || banHits(r.howRealized)) {
      dropped.push({ section: 'impliedRequirements', text: `${r.term}: ${r.requirement}`.split('\n')[0] });
      return false;
    }
    return true;
  });
  const antiPatterns = bp.antiPatterns.filter((a) => {
    // Anti-patterns may also forbid the mandated strategy directly (e.g.
    // "loading dependencies from a CDN").
    if (banHits(a) || /\bcdns?\b|external\s+(?:fetch|request|dependenc)/i.test(a)) {
      dropped.push({ section: 'antiPatterns', text: a.split('\n')[0] });
      return false;
    }
    return true;
  });
  const fidelityTargets = bp.fidelityTargets.filter((t) => {
    if (banHits(t)) {
      dropped.push({ section: 'fidelityTargets', text: t.split('\n')[0] });
      return false;
    }
    return true;
  });
  const perspectives = bp.verificationPerspectives.filter((p) => {
    if (banHits(p)) {
      dropped.push({ section: 'verificationPerspectives', text: p.split('\n')[0] });
      return false;
    }
    return true;
  });

  if (dropped.length === 0) return { blueprint: bp, dropped };
  return {
    blueprint: {
      ...bp,
      runtimeInvariants: invariants,
      impliedRequirements: implied,
      antiPatterns,
      fidelityTargets,
      verificationPerspectives: perspectives,
    },
    dropped,
  };
}

/** Build the generalized Phase 0 Outcome Blueprint prompt for ANY task/domain. */
export function buildBlueprintPrompt(
  instruction: string,
  repoHints?: string,
  chunkContext: { chunkIndex?: number; chunkCount?: number } = {},
): string {
  const chunks = chunkSpecification(instruction);
  const offset = chunkContext.chunkIndex ?? 0;
  const total = chunkContext.chunkCount ?? chunks.length;
  const specification = chunks.map((text, index) =>
    `TASK SPECIFICATION — COMPLETE CHUNK ${offset + index + 1}/${total} (bounded source excerpt; preserve every requirement):
${text}`
  ).join('\n\n');
  return [
    'You are a Principal Systems Architect creating a Phase 0 Outcome Blueprint BEFORE any code is written.',
    'Your job is to raise the deliverable from a "minimum viable toy" to a complete, cohesive, flagship-quality outcome appropriate to the task domain.',
    '',
    'Produce a structured JSON blueprint with:',
    '1. "summary": 1-2 sentences defining the flagship end state.',
    '2. "subsystems": every concrete functional subsystem required (name, purpose, keyArtifacts). Cover all stated and implied requirements — no omitted features. keyArtifacts are REQUIRED and must be concrete project-relative file paths the subsystem actually owns (for a single-file app, name that file plus the sections inside it); a subsystem with no named artifact cannot be built or graded one at a time.',
    '3. "fidelityTargets": 4-8 quantitative, domain-appropriate craft/scale/completeness bars distinguishing a flagship deliverable from a bare-bones prototype.',
    '4. "runtimeInvariants": 4-8 machine-checkable RUNTIME truths (what must actually populate, execute, render, respond, or compute at runtime — NOT "it compiles").',
    '5. "verificationPerspectives": 3-6 distinct angles, states, inputs, or edge cases that must be verified independently.',
    '6. "antiPatterns": 3-6 hollow shortcuts to forbid (e.g., stubbed arrays, undefined lookup keys, dead controls, single-file monolith thrashing, unexercised error paths, top-level browser-global access that breaks headless import and blinds every automated gate).',
    'AUTHORITY RULE: the task specification\'s EXPLICIT, checkable choices are binding decisions you must carry into the blueprint verbatim — never countermand them. If the spec pins a dependency source (a CDN URL, an importmap host, a package version), mandates or forbids a specific mechanism, or names exact libraries, then no implied requirement, runtime invariant, anti-pattern, or quality regime may contradict that choice. Derive what the qualitative language IMPLIES around the explicit choices, never against them: a spec that mandates loading three.js from unpkg via an importmap has ALREADY decided its dependency strategy — do not derive a "zero external requests / fully self-contained" requirement from the word "self-contained" (voxel-pagoda, 2026-12-04: that invented requirement contradicted the mission\'s own mandate and the run could not converge).',
    '7. "impliedRequirements": scan the task language for QUALITATIVE or INTENSIVE terms (adjectives of quality, motion, richness, realism, or completeness — and intensifiers attached to them). For EACH, derive what a flagship implementation concretely REQUIRES beyond the literal feature list — the systems and behaviors that make the term TRUE at runtime, not merely named. Capture as {"term","requirement","howRealized"}. These are binding: the build is incomplete until each is realized. For any artifact that runs in a browser/UI runtime, headless importability is a STANDING implied requirement: browser-only APIs (document/window/canvas) must sit behind lazy initialization so the module graph imports under Node and automated gates can exercise its logic without a DOM.',
    '8. "continuityFlows": NO ORPHAN FLOWS. For every element the task names that flows, moves, streams, feeds, animates, emits, or depends on another, declare its SOURCE (what produces it), its PATH (the observable route it travels), its SINK (what receives/terminates it), and HOW the whole chain is observable at runtime. An effect with no visible upstream producer — or a producer with no path to its effect — is a hollow artifact. Capture each as {"element","source","path","sink","howObservable"}.',
    ...REGIMES_PROMPT_ITEMS,
    'SCENE CONTRACT (optional): for interactive, rendered, animated, simulation, game, or other visual-runtime tasks, add "sceneContract". Describe OBSERVABLE requirements, not a renderer implementation: {"reportGlobal":"__uapSceneReport","viewGlobal":"__uapSceneView","viewport":{"width":960,"height":960},"views":[{"id":"...","description":"canonical camera/state and safe framing"}],"captures":[{"id":"...","view":"...","atMs":0,"reference":"optional-ref-id"}],"assertions":[{"id":"stable-requirement-id","path":"dotted.report.path","operator":"eq|neq|gt|gte|lt|lte|includes|exists","expected":true,"view":"optional-view-id","description":"..."}]}. sceneContract.assertions is the binding requirement ledger: use stable unique IDs and include safe-framing assertions proving the subject and every required extremity (including roofs/finials) remain inside the safe frame. Use assertions for required/forbidden objects, counts, materials, lighting, animation, and framing. The report must contain measured live state, never hardcoded answers. Omit sceneContract for nonvisual tasks.',
    '',
    specification,
    repoHints ? `\nEXISTING REPO CONTEXT:\n${repoHints.slice(0, 2000)}` : '',
    '',
    'Respond with a single JSON object matching this exact schema:',
    '{"summary":"...","sceneContract":{"reportGlobal":"__uapSceneReport","viewGlobal":"__uapSceneView","views":[{"id":"canonical","description":"..."}],"assertions":[{"id":"...","path":"...","operator":"gte","expected":1,"description":"..."}]},"subsystems":[{"name":"...","purpose":"...","keyArtifacts":["..."]}],"fidelityTargets":["..."],"runtimeInvariants":[{"subsystem":"...","invariant":"...","howToVerify":"..."}],"impliedRequirements":[{"term":"...","requirement":"...","howRealized":"..."}],"continuityFlows":[{"element":"...","source":"...","path":"...","sink":"...","howObservable":"..."}],"qualityRegimes":[{"axis":"...","range":"...","howMeasured":"..."}],"artDirection":{"stance":"...","principles":["..."]},"verificationPerspectives":["..."],"antiPatterns":["..."]}',
  ]
    .filter(Boolean)
    .join('\n');
}

/** Parse a model response into a validated OutcomeBlueprint, or null on invalid output. */
export function parseOutcomeBlueprint(raw: string): OutcomeBlueprint | null {
  const obj = extractJsonObject(raw) as RawBlueprintPayload | null;
  if (!obj || typeof obj !== 'object') return null;

  const rawSubs = Array.isArray(obj.subsystems) ? obj.subsystems : [];
  const subsystems: BlueprintSubsystem[] = rawSubs
    .filter((s): s is RawBlueprintSubsystem => Boolean(s && typeof s === 'object'))
    .map((s) => ({
      name: typeof s.name === 'string' ? s.name.trim() : '',
      purpose: typeof s.purpose === 'string' ? s.purpose.trim() : '',
      keyArtifacts: cleanStringList(s.keyArtifacts ?? s.key_artifacts, 8),
    }))
    .filter((s) => s.name.length > 0)
    .slice(0, 14);

  const rawInvs = Array.isArray(obj.runtimeInvariants ?? obj.runtime_invariants)
    ? (obj.runtimeInvariants ?? obj.runtime_invariants ?? [])
    : [];
  const runtimeInvariants: BlueprintRuntimeInvariant[] = rawInvs
    .filter((inv): inv is RawBlueprintInvariant => Boolean(inv && typeof inv === 'object'))
    .map((inv) => ({
      subsystem: typeof inv.subsystem === 'string' ? inv.subsystem.trim() : 'core',
      invariant: typeof inv.invariant === 'string' ? inv.invariant.trim() : '',
      howToVerify:
        typeof (inv.howToVerify ?? inv.how_to_verify) === 'string'
          ? String(inv.howToVerify ?? inv.how_to_verify).trim()
          : 'verify via runtime test/execution',
    }))
    .filter((inv) => inv.invariant.length > 0)
    .slice(0, 12);

  const fidelityTargets = cleanStringList(obj.fidelityTargets ?? obj.fidelity_targets, 10);
  const verificationPerspectives = cleanStringList(
    obj.verificationPerspectives ?? obj.verification_perspectives,
    8
  );
  const antiPatterns = cleanStringList(obj.antiPatterns ?? obj.anti_patterns, 8);
  const summary = typeof obj.summary === 'string' ? obj.summary.trim() : '';
  // Scene contract is optional: absent for nonvisual/legacy tasks; an invalid
  // payload degrades to absence rather than rejecting the blueprint.
  const sceneContract = parseSceneContract(obj.sceneContract ?? obj.scene_contract);
  const impliedRequirements = parseImpliedRequirements(obj);
  const continuityFlows = parseContinuityFlows(obj);

  if (subsystems.length === 0 && fidelityTargets.length === 0 && runtimeInvariants.length === 0) {
    return null;
  }

  return {
    summary: summary || 'Outcome blueprint for the requested deliverable.',
    subsystems,
    fidelityTargets,
    runtimeInvariants: [...runtimeInvariants, ...continuityFlows.map(continuityToInvariant)],
    impliedRequirements,
    continuityFlows,
    qualityRegimes: parseQualityRegimes(obj),
    artDirection: parseArtDirection(obj),
    ...(sceneContract ? { sceneContract } : {}),
    verificationPerspectives,
    antiPatterns,
    generatedAt: new Date().toISOString(),
  };
}

/** Render the OutcomeBlueprint as readable Markdown persisted to `.uap/blueprint.md`. */
export function renderBlueprintMarkdown(bp: OutcomeBlueprint): string {
  const lines: string[] = [
    '# Outcome Blueprint',
    '',
    bp.summary,
    '',
  ];
  if (bp.subsystems.length > 0) {
    lines.push('## Subsystems');
    for (const s of bp.subsystems) {
      const arts = s.keyArtifacts.length > 0 ? ` (${s.keyArtifacts.join(', ')})` : '';
      lines.push(`- **${s.name}**${arts}: ${s.purpose}`);
    }
    lines.push('');
  }
  if (bp.fidelityTargets.length > 0) {
    lines.push('## Fidelity Targets');
    for (const t of bp.fidelityTargets) lines.push(`- ${t}`);
    lines.push('');
  }
  if (bp.runtimeInvariants.length > 0) {
    lines.push('## Runtime Invariants');
    for (const inv of bp.runtimeInvariants) {
      lines.push(`- [${inv.subsystem}] ${inv.invariant} *(verify: ${inv.howToVerify})*`);
    }
    lines.push('');
  }
  if (bp.impliedRequirements && bp.impliedRequirements.length > 0) {
    lines.push('## Implied Requirements (binding)');
    for (const r of bp.impliedRequirements) {
      lines.push(`- **${r.term}**: ${r.requirement} *(realized by: ${r.howRealized})*`);
    }
    lines.push('');
  }
  if (bp.continuityFlows && bp.continuityFlows.length > 0) {
    lines.push('## Continuity Flows (no orphan flows)');
    for (const f of bp.continuityFlows) {
      const path = f.path ? ` → ${f.path}` : '';
      lines.push(`- **${f.element}**: ${f.source}${path} → ${f.sink} *(observable: ${f.howObservable})*`);
    }
    lines.push('');
  }
  lines.push(...regimesMarkdownLines(bp.qualityRegimes), ...artDirectionMarkdownLines(bp.artDirection));
  const sceneMarkdown = formatSceneContract(bp.sceneContract);
  if (sceneMarkdown) {
    lines.push('## Scene Contract', '', sceneMarkdown, '');
  }
  if (bp.verificationPerspectives.length > 0) {
    lines.push('## Verification Perspectives');
    for (const v of bp.verificationPerspectives) lines.push(`- ${v}`);
    lines.push('');
  }
  if (bp.antiPatterns.length > 0) {
    lines.push('## Anti-Patterns to Avoid');
    for (const a of bp.antiPatterns) lines.push(`- ${a}`);
    lines.push('');
  }
  return lines.join('\n').trim() + '\n';
}

/** Concise prompt contract injected into ConvergenceLoop beside acceptanceContract/tierContract. */
export function formatBlueprintContract(bp: OutcomeBlueprint): string {
  const sections: string[] = ['OUTCOME BLUEPRINT (build to this flagship bar — not a minimal toy):'];
  if (bp.summary) sections.push(`Goal: ${bp.summary}`);
  if (bp.subsystems.length > 0) {
    sections.push(
      'Required subsystems:\n' +
        bp.subsystems
          .map((s) => `  - ${s.name}: ${s.purpose}${s.keyArtifacts.length ? ` [${s.keyArtifacts.join(', ')}]` : ''}`)
          .join('\n')
    );
  }
  if (bp.fidelityTargets.length > 0) {
    sections.push('Fidelity targets:\n' + bp.fidelityTargets.map((t) => `  - ${t}`).join('\n'));
  }
  if (bp.runtimeInvariants.length > 0) {
    sections.push(
      'Runtime invariants (must hold at runtime, not just compile):\n' +
        bp.runtimeInvariants.map((i) => `  - [${i.subsystem}] ${i.invariant}`).join('\n')
    );
  }
  if (bp.impliedRequirements && bp.impliedRequirements.length > 0) {
    sections.push(
      'Implied requirements (qualitative task terms made binding — the build is incomplete until each is realized):\n' +
        bp.impliedRequirements
          .map((r) => `  - ${r.term}: ${r.requirement} (realized by ${r.howRealized})`)
          .join('\n')
    );
  }
  if (bp.continuityFlows && bp.continuityFlows.length > 0) {
    sections.push(
      'Continuity (every named flow must RUN source → element → sink — an effect with no producer, or a producer with no path to its effect, is hollow):\n' +
        bp.continuityFlows
          .map(
            (f) =>
              `  - ${f.element}: ${f.source} → ${f.element} → ${f.sink}` +
              (f.path ? ` (via ${f.path})` : '')
          )
          .join('\n')
    );
  }
  const regimesSection = regimesContractSection(bp.qualityRegimes);
  if (regimesSection) sections.push(regimesSection);
  const artSection = artDirectionContractSection(bp.artDirection);
  if (artSection) sections.push(artSection);
  const sceneSection = formatSceneContract(bp.sceneContract);
  if (sceneSection) sections.push(sceneSection);
  if (bp.antiPatterns.length > 0) {
    sections.push('Avoid these hollow shortcuts:\n' + bp.antiPatterns.map((a) => `  - ${a}`).join('\n'));
  }
  return sections.join('\n');
}

/** Persist blueprint JSON + Markdown under `<projectRoot>/.uap/`. */
export function saveOutcomeBlueprint(projectRoot: string, bp: OutcomeBlueprint): void {
  const dir = join(projectRoot, '.uap');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'blueprint.json'), JSON.stringify(bp, null, 2) + '\n', 'utf-8');
  writeFileSync(join(dir, 'blueprint.md'), renderBlueprintMarkdown(bp), 'utf-8');
}

/** Load an existing OutcomeBlueprint from `<projectRoot>/.uap/blueprint.json` (or null). */
export function loadOutcomeBlueprint(projectRoot: string): OutcomeBlueprint | null {
  const file = join(projectRoot, '.uap', 'blueprint.json');
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf-8')) as OutcomeBlueprint;
    if (parsed && typeof parsed === 'object' && Array.isArray(parsed.subsystems)) {
      const { sceneContract: rawScene, ...rest } = parsed;
      const sceneContract = parseSceneContract(rawScene as SceneJsonValue | undefined);
      return { ...rest, ...(sceneContract ? { sceneContract } : {}) };
    }
  } catch {
    /* ignore malformed blueprint file */
  }
  return null;
}

/** Generate (and optionally persist) the Phase 0 Outcome Blueprint. Fail-soft on errors. */
export async function generateOutcomeBlueprint(
  opts: GenerateBlueprintOptions
): Promise<OutcomeBlueprint | null> {
  try {
    const chunks = chunkSpecification(opts.instruction);
    const extracted: OutcomeBlueprint[] = [];
    for (let index = 0; index < chunks.length; index++) {
      const instruction = chunks[index];
      if (instruction === undefined) return null;
      const prompt = buildBlueprintPrompt(instruction, opts.repoHints, {
        chunkIndex: index,
        chunkCount: chunks.length,
      });
      // Disagreeable-synthesizer exchange (creativity-collider): the builder
      // drafts, the synthesizer gets the final word. Fail-soft both ways —
      // an unusable synthesis falls back to the builder's draft, and the
      // collider must never make the blueprint worse than the single pass
      // it replaced.
      const exchange = await runColliderExchange({
        task: instruction,
        builderPrompt: prompt,
        executor: opts.executor,
        artifactContract: BLUEPRINT_ARTIFACT_CONTRACT,
        guards: [BLUEPRINT_AUTHORITY_GUARD],
        enabled: opts.creativityExchange,
      });
      if (exchange.resistanceLines.length > 0) {
        process.stderr.write(
          `uap blueprint: synthesizer resistance on chunk ${index + 1}/${chunks.length} (${exchange.resistanceLines.length}):\n` +
            exchange.resistanceLines.map((l) => `  · ${l.slice(0, 160)}`).join('\n') +
            '\n'
        );
      }
      let parsed = parseOutcomeBlueprint(exchange.final);
      if (!parsed && exchange.exchanged) {
        // Fail-soft to the builder's draft: the collider must never make the
        // blueprint WORSE than the single pass it replaced. The fallback is
        // only worth reporting when it actually rescues the chunk — when the
        // builder draft is unparsable too, the single terminal error below
        // says it once.
        parsed = parseOutcomeBlueprint(exchange.builderOutput);
        if (parsed) {
          opts.onError?.(
            new Error(
              `blueprint chunk ${index + 1}/${chunks.length}: synthesizer output did not parse; using the builder draft`
            )
          );
        }
      }
      if (!parsed) {
        opts.onError?.(new Error(`blueprint chunk ${index + 1}/${chunks.length}: executor output did not parse`));
        return null;
      }
      extracted.push(parsed);
    }
    const parsed = mergeBlueprintChunks(extracted);
    if (!parsed) {
      opts.onError?.(new Error(`blueprint merge produced no valid blueprint from ${extracted.length} chunk(s)`));
      return null;
    }
    // Authority rule, enforced: an explicit external-dependency mandate in the
    // spec beats any derived self-containment/zero-external-request entry.
    const { blueprint: bp, dropped } = dropSpecContradictions(parsed, opts.instruction);
    if (dropped.length > 0) {
      process.stderr.write(
        `uap blueprint: dropped ${dropped.length} blueprint entr(y/ies) contradicting the spec's explicit dependency mandate:\n` +
          dropped.map((d) => `  · [${d.section}] ${d.text.slice(0, 140)}`).join('\n') +
          '\n'
      );
    }
    // U-I auto-merge: a blueprint that declared no self-measurable regimes for
    // a rendered-visual artifact gets the harvested frontier class prior as
    // its binding regimes — a thin blueprint still carries the numeric bar,
    // measured on the artifact's own captures with no reference media.
    fillPriorRegimes(bp, opts.instruction);
    if (opts.persist !== false) {
      saveOutcomeBlueprint(opts.projectRoot, bp);
    }
    return bp;
  } catch (error) {
    opts.onError?.(error);
    return null;
  }
}

/**
 * Reactor injection (direct sessions):
 * - If `.uap/blueprint.md` already exists in the project, surface a concise excerpt.
 * - Otherwise, for substantive multi-subsystem prompts (moderate/complex per
 *   `measureQueryComplexity`, >= 60 chars, domain-agnostic), inject a Phase 0
 *   Outcome Blueprint discipline directive so direct-mode agents plan subsystems,
 *   fidelity targets, and runtime invariants before editing.
 */
export function maybeBlueprintInjection(cwd: string, promptText: string): string | null {
  const existingJson = join(cwd, '.uap', 'blueprint.json');
  if (existsSync(existingJson)) {
    const bp = loadOutcomeBlueprint(cwd);
    if (bp) return `Active Phase 0 Outcome Blueprint (.uap/blueprint.json — verify every requirement):
${formatBlueprintContract(bp).slice(0, 2600)}`;
  }
  const existingMd = join(cwd, '.uap', 'blueprint.md');
  if (existsSync(existingMd)) {
    try {
      const md = readFileSync(existingMd, 'utf-8').trim();
      if (md) {
        return `Active project blueprint (.uap/blueprint.md — verify all subsystems & runtime invariants):\n${md.slice(0, 1400)}`;
      }
    } catch {
      /* ignore unreadable blueprint */
    }
  }

  const trimmed = promptText.trim();
  if (trimmed.length < 60) return null;
  const complexity = measureQueryComplexity(trimmed);
  if (complexity === 'simple') return null;

  return (
    'Before writing code on this multi-part task, establish a Phase 0 Outcome Blueprint and REQUIRED save to `.uap/blueprint.json` (Markdown alone is insufficient). ' +
    'Minimum shape: {"summary":"...","subsystems":[{"name":"...","purpose":"...","keyArtifacts":["..."]}],"fidelityTargets":["..."],"runtimeInvariants":[{"subsystem":"...","invariant":"...","howToVerify":"..."}],"verificationPerspectives":["..."],"antiPatterns":["..."],"generatedAt":"ISO-8601"}. ' +
    '(1) list every required subsystem and artifact, ' +
    '(2) set concrete quantitative fidelity/completeness targets so the first draft is flagship quality rather than a bare-bones stub, ' +
    '(3) define runtime invariants that must hold when executed (not just compile-green), ' +
    '(4) derive IMPLIED requirements from qualitative terms in the task language (every quality/intensity word names concrete systems it takes to be true at runtime — make each binding), and ' +
    '(5) declare CONTINUITY for every element that flows/moves/feeds/depends: its source, path, and sink — an effect with no producer or a producer with no path to its effect is hollow, ' +
    '(6) plan multi-angle behavioral verification before finishing, ' +
    'For interactive/rendered/animated/visual tasks, sceneContract is REQUIRED with reportGlobal, viewGlobal, views, captures, and sceneContract.assertions as the requirement ledger with stable unique IDs. Include safe-framing assertions for every canonical view proving the complete subject and required extremities (roof peaks/finials included) stay inside safe margins; use IDs such as roof-top-safe where applicable. ' +
    REGIMES_INJECTION_TEXT
  );
}
