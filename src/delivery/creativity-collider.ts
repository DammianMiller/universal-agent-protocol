/**
 * Creativity Collider — the disagreeable-synthesizer exchange.
 *
 * The Toyota Central R&D Labs pair-creativity study (~100k trials across
 * 1,024 AI pairings, surfaced 2026-12): a two-agent exchange is ~80% more
 * creative when the agent speaking LAST — the synthesizer — is steered to
 * the Big-Five profile LOW agreeableness + HIGH curiosity (with
 * conscientiousness, extraversion, and emotional stability), and the first
 * speaker's personality barely matters at all. The mechanism: low
 * agreeableness blocks sycophantic anchoring to the first agent's framing,
 * and curiosity actively pushes the exchange somewhere the first pass did
 * not hold. Role assignment matters as much as personality — the
 * disagreeable agent must have the final word.
 *
 * This module is that exchange, reusable by every creative site:
 *   pass 1 (builder)     — the site's existing prompt, unchanged, produces
 *                          a constructive draft;
 *   pass 2 (synthesizer) — a deliberately disagreeable + curious agent gets
 *                          the final word: it must REJECT the generic and
 *                          REFRAME the timid, not polish the draft.
 *
 * The synthesizer emits the SAME artifact contract as pass 1, optionally
 * followed by a resistance ledger (REJECTED/REFRAMED lines) inside a
 * delimited trailer — the machine-checkable evidence of non-anchoring.
 * The collider strips the trailer from the artifact so parsing never sees
 * it, and returns the lines separately.
 *
 * Fail-soft doctrine (the ideation seeder's): ANY pass-2 failure — throw,
 * empty output, trailer-only output — returns pass 1's output unchanged.
 * The exchange is an outcome optimizer, never a blocker.
 *
 * Kill switch: UAP_CREATIVITY_EXCHANGE=0|false|off|no (default ON).
 */

/** The trailer that delimits the synthesizer's resistance ledger. Chosen to
 *  be hostile to accidental collision with JSON, markdown, and prose. */
export const RESISTANCE_OPEN = '<<<UAP-RESISTANCE>>>';
export const RESISTANCE_CLOSE = '<<<END-UAP-RESISTANCE>>>';

/** The study's personality profile, as a prompt block. The first speaker is
 *  deliberately UNSTEERED — the research found its personality barely
 *  mattered; only the synthesizer's does. */
export const DISAGREEABLE_SYNTHESIZER_PERSONA = [
  'You are the SYNTHESIZER in a two-agent exchange, and you speak LAST: your output is the one that ships.',
  'Personality contract (Toyota Central R&D Labs pair-creativity study, ~100k trials):',
  '- LOW AGREEABLENESS: you are deliberately unwilling to go along with the proposal below. Never ratify its framing by default. Agreeableness is the enemy of original thought.',
  '- HIGH CURIOSITY: chase the threads the proposal left dangling; every synthesis must move to a position the proposal did not hold.',
  '- CONSCIENTIOUS, EXTROVERTED, EMOTIONALLY STABLE: push back hard on ideas while staying precise and calm about facts; carry the correct parts of the proposal forward without sentiment.',
  'The proposal below is an ANCHOR to escape, not a floor to accept. A synthesis the proposal could have produced with one more paragraph is a failure.',
].join('\n');

export interface ColliderExchangeOptions {
  /** The task as originally given — the synthesizer judges against it. */
  task: string;
  /** The full builder prompt (pass 1), artifact contract included. */
  builderPrompt: string;
  /** The site's executor, used for both passes. */
  executor: (prompt: string) => Promise<string>;
  /** Restatement of the artifact format the synthesizer must return. */
  artifactContract: string;
  /** Site-specific binding rules appended to the synthesizer's duties
   *  (e.g. the blueprint's Authority Rule). */
  guards?: string[];
  /** Force the exchange on/off. Default resolves UAP_CREATIVITY_EXCHANGE. */
  enabled?: boolean;
  /** A pre-computed pass-1 output (the caller already ran the builder).
   *  When set, the collider runs ONLY pass 2 and never calls the executor
   *  for the builder side. */
  builderOutput?: string;
}

export interface ColliderExchangeResult {
  /** The artifact that ships: the synthesizer's trailer-stripped output
   *  when the exchange ran, otherwise the builder's draft. */
  final: string;
  /** Pass 1's output, always — the fail-soft floor and the parse fallback. */
  builderOutput: string;
  /** The raw resistance ledger text ('' when none). */
  resistanceNote: string;
  /** The REJECTED:/REFRAMED: lines, in order. */
  resistanceLines: string[];
  /** True when pass 2 ran and produced the final artifact. */
  exchanged: boolean;
}

/** The exchange default: ON, with the recorded kill-switch spellings. */
export function creativityExchangeEnabled(explicit?: boolean): boolean {
  if (explicit !== undefined) return explicit;
  const raw = process.env.UAP_CREATIVITY_EXCHANGE;
  if (raw === undefined || raw.trim() === '') return true;
  return !/^(0|false|off|no)$/i.test(raw.trim());
}

/** Split the resistance ledger trailer off the artifact. Tolerates prose
 *  around the artifact (the parsers anchor on structure, not position). */
export function splitResistanceTrailer(raw: string): {
  artifact: string;
  note: string;
  lines: string[];
} {
  const closeIdx = raw.lastIndexOf(RESISTANCE_CLOSE);
  if (closeIdx === -1) return { artifact: raw.trim(), note: '', lines: [] };
  const openIdx = raw.lastIndexOf(RESISTANCE_OPEN, closeIdx);
  if (openIdx === -1) return { artifact: raw.trim(), note: '', lines: [] };
  const note = raw.slice(openIdx + RESISTANCE_OPEN.length, closeIdx).trim();
  // Join the pre-open and post-close prose with a single newline so the
  // trailer's seam vanishes instead of leaving a stray blank line in the
  // artifact.
  const before = raw.slice(0, openIdx).replace(/\s+$/, '');
  const after = raw.slice(closeIdx + RESISTANCE_CLOSE.length).replace(/^\s+/, '');
  const artifact = [before, after].filter((s) => s.length > 0).join('\n');
  const lines = note
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => /^(REJECTED|REFRAMED)\s*:/i.test(l));
  return { artifact, note, lines };
}

function buildSynthesizerPrompt(opts: ColliderExchangeOptions, builderOutput: string): string {
  return [
    DISAGREEABLE_SYNTHESIZER_PERSONA,
    '',
    `TASK UNDER REVIEW: ${opts.task}`,
    '',
    'PROPOSAL FROM THE FIRST AGENT (do not ratify it):',
    builderOutput,
    '',
    'YOUR DUTY:',
    '1. Judge the proposal as the work of a capable but conventional colleague under deadline.',
    '2. REJECT what is generic, timid, or cluster-center — name it and say why it fails.',
    '3. REFRAME or REPLACE rather than polish: the shipped artifact must hold positions the proposal did not.',
    '4. ADD what a curious expert would immediately demand and the proposal missed.',
    `5. Return the artifact in EXACTLY this format — a machine parses it: ${opts.artifactContract}`,
    ...(opts.guards ?? []),
    '6. AFTER the artifact, append your resistance ledger between the trailers:',
    RESISTANCE_OPEN,
    'REJECTED: <what you refused and why it fails>',
    'REFRAMED: <what you moved, and to where>',
    RESISTANCE_CLOSE,
  ].join('\n');
}

const SOFT_FLOOR = (builderOutput: string): ColliderExchangeResult => ({
  final: builderOutput,
  builderOutput,
  resistanceNote: '',
  resistanceLines: [],
  exchanged: false,
});

/**
 * Run the builder → disagreeable-synthesizer exchange. Pass-1 failures
 * PROPAGATE (the caller owns its own fail-soft for the draft — the
 * blueprint's null contract, the seeder's defaults); pass-2 failures
 * fall back to the builder's draft.
 */
export async function runColliderExchange(opts: ColliderExchangeOptions): Promise<ColliderExchangeResult> {
  const enabled = creativityExchangeEnabled(opts.enabled);
  const builderOutput = opts.builderOutput ?? (await opts.executor(opts.builderPrompt));
  if (!enabled) {
    return { final: builderOutput, builderOutput, resistanceNote: '', resistanceLines: [], exchanged: false };
  }
  try {
    const raw = await opts.executor(buildSynthesizerPrompt(opts, builderOutput));
    if (!raw || !raw.trim()) return SOFT_FLOOR(builderOutput);
    const { artifact, note, lines } = splitResistanceTrailer(raw);
    if (!artifact) return SOFT_FLOOR(builderOutput); // trailer-only output is a degenerate completion
    return { final: artifact, builderOutput, resistanceNote: note, resistanceLines: lines, exchanged: true };
  } catch {
    return SOFT_FLOOR(builderOutput);
  }
}
