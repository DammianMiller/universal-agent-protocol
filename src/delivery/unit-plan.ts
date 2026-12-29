/**
 * Unit plan — the one-object-at-a-time sequence the delivery loop walks.
 *
 * The practice this models (local-model three.js work, 2026-12): building ONE
 * object at a time and iterating on it beat building the whole scene in one
 * pass with FEWER rounds and far fewer tokens, because a cheap iteration buys
 * more tries. UAP already had the measurement machinery for that loop
 * (best-of-N, visual captures, keep-best) and the plan to sequence (the Phase 0
 * blueprint's subsystems) — what it lacked was anything that SEQUENCED them.
 * The autonomy contract argued the other way on purpose: "Complete the ENTIRE
 * task… not a single tiny step."
 *
 * So this module stays small: it turns blueprint subsystems into an ordered
 * list of gradeable units and renders the per-turn contract. Sequencing lives
 * in unit-controller.ts, grading in unit-measure.ts. Nothing here touches the
 * filesystem or a model.
 *
 * A unit is gradeable only when there is something to point a camera at:
 * declared artifacts, or scene assertions naming it. A unit with neither
 * cannot be measured, and an unmeasurable unit would let the loop claim
 * progress it cannot show — so it is dropped rather than kept as a stub.
 */
import type { OutcomeBlueprint } from './outcome-blueprint.js';
import type { SceneAssertionContract, SceneContract } from './scene-contract.js';

/** One buildable, measurable object in the artifact. */
export interface UnitPlanEntry {
  /** Stable identifier for ledgers and prompt text (derived from the name). */
  id: string;
  name: string;
  purpose: string;
  /** Project-relative paths this unit owns. Empty when the blueprint named none. */
  artifacts: string[];
  /** Scene assertions belonging to this unit (scoped grading input). */
  assertions: SceneAssertionContract[];
}

export interface UnitPlan {
  /** Declaration order: the blueprint already emits dependency order. */
  units: UnitPlanEntry[];
  /** The scene contract the assertions came from, when the task has one. */
  sceneContract?: SceneContract;
}

/**
 * Ceiling on units per mission. Beyond this the plan is a wish list, not a
 * sequence: at three turns a unit it outspends any real turn budget, and a
 * blueprint that granular is describing lines of code rather than objects.
 */
export const MAX_UNITS = 12;

/** Fewer gradeable units than this and sequencing is not worth arming. */
export const MIN_UNITS = 2;

/**
 * Words that carry no identity, so a generic assertion ("the value exists")
 * cannot claim every unit, and 'unit'/'scene' cannot make unrelated units
 * collide.
 */
const NAME_STOPWORDS = new Set([
  'the', 'and', 'with', 'that', 'this', 'from', 'must', 'when', 'are', 'not', 'for',
  'its', 'each', 'can', 'will', 'use', 'all', 'any', 'into', 'than', 'then', 'only',
  'there', 'which', 'while', 'does', 'other', 'after', 'before', 'over', 'under',
  'more', 'less', 'such', 'very', 'your', 'file', 'code', 'view', 'scene', 'state',
  'unit', 'assertion', 'check', 'value', 'returns', 'return', 'present', 'exists',
]);

/** Significant lowercase words of a name or sentence. */
function sigWords(text: string): Set<string> {
  const out = new Set<string>();
  for (const raw of text.toLowerCase().split(/[^a-z0-9]+/)) {
    if (raw.length < 3) continue;
    if (NAME_STOPWORDS.has(raw)) continue;
    out.add(raw);
  }
  return out;
}

/**
 * True when an assertion's identity text overlaps the unit's name. Matched on
 * whole significant words, not substrings: 'water shader' must match an
 * assertion about waterShader, and 'shader' must not be claimed by 'flashlight'.
 */
function assertionNamesUnit(assertion: SceneAssertionContract, unitWords: Set<string>): boolean {
  if (unitWords.size === 0) return false;
  const haystack = [assertion.id, assertion.path, assertion.description ?? ''].join(' ');
  for (const word of sigWords(haystack)) {
    if (unitWords.has(word)) return true;
  }
  return false;
}

/** Slug for ledger keys; unique within the plan by numeric suffix. */
function uniqueId(name: string, used: Set<string>): string {
  let base = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  if (!base) base = 'unit';
  let id = base;
  let n = 2;
  while (used.has(id)) {
    id = base + '-' + n;
    n += 1;
  }
  used.add(id);
  return id;
}

/**
 * Derive the unit sequence from a blueprint. Returns null when the mission is
 * not worth sequencing — no blueprint, fewer than MIN_UNITS gradeable units —
 * so the caller keeps whole-task behavior instead of arming a controller that
 * has nothing to measure.
 */
export function deriveUnitPlan(
  blueprint: OutcomeBlueprint | null | undefined
): UnitPlan | null {
  if (!blueprint || !Array.isArray(blueprint.subsystems) || blueprint.subsystems.length === 0) {
    return null;
  }
  const sceneContract = blueprint.sceneContract;
  const assertions = sceneContract?.assertions ?? [];
  const usedIds = new Set<string>();
  // An assertion is claimed by the FIRST unit that names it: subsystem order is
  // dependency order, so the owner is the earliest unit that mentions it.
  const claimed = new Set<string>();

  const units: UnitPlanEntry[] = [];
  for (const subsystem of blueprint.subsystems) {
    const name = typeof subsystem.name === 'string' ? subsystem.name.trim() : '';
    if (!name) continue;
    const artifacts = (subsystem.keyArtifacts ?? [])
      .map((a) => (typeof a === 'string' ? a.trim() : ''))
      .filter((a) => a.length > 0);
    const unitWords = sigWords(name);
    const owned = assertions.filter((assertion) => {
      if (claimed.has(assertion.id)) return false;
      if (!assertionNamesUnit(assertion, unitWords)) return false;
      claimed.add(assertion.id);
      return true;
    });
    if (artifacts.length === 0 && owned.length === 0) continue;
    units.push({
      id: uniqueId(name, usedIds),
      name,
      purpose: typeof subsystem.purpose === 'string' ? subsystem.purpose.trim() : '',
      artifacts,
      assertions: owned,
    });
    if (units.length >= MAX_UNITS) break;
  }

  if (units.length < MIN_UNITS) return null;
  return { units, ...(sceneContract ? { sceneContract } : {}) };
}

/**
 * The per-turn contract: the ONE unit this turn builds. It rides beside the
 * blueprint contract, which stays whole-task — the destination and the current
 * step are different answers and the model needs both.
 *
 * The "do not touch the others" line is the point of the feature, so it is a
 * prohibition, not a preference. The failure mode this exists for is a model
 * that re-derives the whole scene every turn, which makes it impossible to
 * read whether one object got better — so the measurement it feeds is noise.
 */
export function unitContractSection(
  plan: UnitPlan | null,
  index: number,
  settled?: ReadonlyMap<string, string>
): string {
  if (!plan) return '';
  const unit = plan.units[index];
  if (!unit) return '';
  const lines: string[] = [
    'BUILD UNIT ' + (index + 1) + '/' + plan.units.length + ': ' + unit.name,
  ];
  if (unit.purpose) lines.push('Purpose: ' + unit.purpose);
  if (unit.artifacts.length > 0) lines.push('This unit owns: ' + unit.artifacts.join(', '));
  if (unit.assertions.length > 0) {
    lines.push('Its own runtime checks (must hold once this unit runs):');
    for (const a of unit.assertions) {
      lines.push('  - ' + a.id + ': ' + a.path + ' ' + a.operator + ' ' + JSON.stringify(a.expected));
    }
  }
  lines.push('');
  lines.push('RULE: this turn builds ONE unit. Do not add, restyle, or restructure any');
  lines.push('other object, and do not re-derive what is already built. A change that');
  lines.push('touches several objects at once cannot be attributed, so the loop cannot');
  lines.push('tell whether this unit got better. When this unit is complete, stop;');
  lines.push('the loop advances it.');
  if (settled && settled.size > 0) {
    const done = plan.units
      .slice(0, index)
      .map((u) => u.name + ' (' + (settled.get(u.id) ?? 'settled') + ')');
    if (done.length > 0) {
      lines.push('');
      lines.push('Already built — leave them alone: ' + done.join('; '));
    }
  }
  return lines.join('\n');
}
