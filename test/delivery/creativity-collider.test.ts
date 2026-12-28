/**
 * Creativity Collider — the disagreeable-synthesizer exchange.
 *
 * Contracts under test: the synthesizer speaks LAST and its trailer-stripped
 * artifact ships; the resistance ledger (REJECTED/REFRAMED lines) is
 * machine-extractable evidence of non-anchoring; ANY pass-2 failure — throw,
 * empty output, trailer-only output — falls back to the builder's draft
 * (the exchange is an outcome optimizer, never a blocker); and the
 * UAP_CREATIVITY_EXCHANGE kill switch mirrors the project's gate-off
 * spellings.
 */
import { afterEach, describe, expect, it } from 'vitest';
import {
  DISAGREEABLE_SYNTHESIZER_PERSONA,
  RESISTANCE_CLOSE,
  RESISTANCE_OPEN,
  creativityExchangeEnabled,
  runColliderExchange,
  splitResistanceTrailer,
  type ColliderExchangeOptions,
} from '../../src/delivery/creativity-collider.js';

const TASK = 'design the placement rollback for failed model loads';
const BUILDER_PROMPT = `You are the builder. TASK: ${TASK}. Return a JSON plan.`;

const BUILDER_OUTPUT = '{"summary":"take the obvious path"}';

/** A call-counting executor: each entry is the response for one call. */
function scripted(responses: string[], calls?: string[]) {
  return async (prompt: string): Promise<string> => {
    calls?.push(prompt);
    const next = responses.shift();
    if (next === undefined) throw new Error('script exhausted');
    return next;
  };
}

function opts(overrides: Partial<ColliderExchangeOptions> = {}): ColliderExchangeOptions {
  return {
    task: TASK,
    builderPrompt: BUILDER_PROMPT,
    executor: async () => BUILDER_OUTPUT,
    artifactContract: 'one JSON object',
    ...overrides,
  };
}

describe('runColliderExchange', () => {
  it('the synthesizer speaks LAST and its artifact ships, trailer stripped', async () => {
    const calls: string[] = [];
    const synthArtifact = '{"summary":"the reframed path"}';
    const raw = await runColliderExchange(
      opts({
        executor: scripted(
          [
            BUILDER_OUTPUT,
            `${synthArtifact}\n${RESISTANCE_OPEN}\nREJECTED: the obvious path anchors on the existing loader\nREFRAMED: moved the rollback to the ledger level\n${RESISTANCE_CLOSE}`,
          ],
          calls
        ),
      })
    );
    expect(calls).toHaveLength(2);
    // Pass 2 is prompted with the persona and the builder's draft — the
    // anchor it must escape.
    expect(calls[1]).toContain(DISAGREEABLE_SYNTHESIZER_PERSONA);
    expect(calls[1]).toContain(BUILDER_OUTPUT);
    expect(calls[1]).toContain(TASK);
    expect(calls[1]).toContain('one JSON object');
    // Final word wins, and the trailer never reaches the artifact parser.
    expect(raw.exchanged).toBe(true);
    expect(raw.final).toBe(synthArtifact);
    expect(raw.final).not.toContain(RESISTANCE_OPEN);
    expect(raw.builderOutput).toBe(BUILDER_OUTPUT);
    expect(raw.resistanceLines).toEqual([
      'REJECTED: the obvious path anchors on the existing loader',
      'REFRAMED: moved the rollback to the ledger level',
    ]);
  });

  it('site guards are appended to the synthesizer duties', async () => {
    const calls: string[] = [];
    await runColliderExchange(
      opts({
        executor: scripted([BUILDER_OUTPUT, '{"ok":true}'], calls),
        guards: ['AUTHORITY RULE: explicit spec choices are binding'],
      })
    );
    expect(calls).toHaveLength(2);
    // The guard binds the RESISTANCE pass — the builder drafts freely.
    expect(calls[0]).not.toContain('AUTHORITY RULE');
    expect(calls[1]).toContain('AUTHORITY RULE: explicit spec choices are binding');
  });

  it('a pre-computed builderOutput runs ONLY the synthesizer pass', async () => {
    const calls: string[] = [];
    const raw = await runColliderExchange(
      opts({
        executor: scripted([`{"reframed":true}\n${RESISTANCE_OPEN}\nREFRAMED: replaced the draft\n${RESISTANCE_CLOSE}`], calls),
        builderOutput: BUILDER_OUTPUT,
      })
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain(BUILDER_OUTPUT);
    expect(raw.final).toBe('{"reframed":true}');
  });

  it('pass-2 throw falls back to the builder draft (fail-soft)', async () => {
    let seen = 0;
    const raw = await runColliderExchange(
      opts({
        executor: async () => {
          seen += 1;
          if (seen === 2) throw new Error('synthesizer endpoint down');
          return BUILDER_OUTPUT;
        },
      })
    );
    expect(raw.final).toBe(BUILDER_OUTPUT);
    expect(raw.exchanged).toBe(false);
    expect(raw.resistanceLines).toEqual([]);
  });

  it('pass-2 empty and trailer-only outputs fall back to the builder draft', async () => {
    const empty = await runColliderExchange(
      opts({ builderOutput: BUILDER_OUTPUT, executor: scripted(['   ']) })
    );
    expect(empty.final).toBe(BUILDER_OUTPUT);
    expect(empty.exchanged).toBe(false);

    const trailerOnly = await runColliderExchange(
      opts({
        builderOutput: BUILDER_OUTPUT,
        executor: scripted([`${RESISTANCE_OPEN}\nREJECTED: everything\n${RESISTANCE_CLOSE}`]),
      })
    );
    expect(trailerOnly.final).toBe(BUILDER_OUTPUT);
    expect(trailerOnly.exchanged).toBe(false);
  });

  it('a synthesizer output with no trailer still ships (ledger is optional)', async () => {
    const raw = await runColliderExchange(
      opts({ builderOutput: BUILDER_OUTPUT, executor: scripted(['{"plain":true}']) })
    );
    expect(raw.final).toBe('{"plain":true}');
    expect(raw.exchanged).toBe(true);
    expect(raw.resistanceNote).toBe('');
    expect(raw.resistanceLines).toEqual([]);
  });

  it('disabled via opts: a single builder pass, no exchange', async () => {
    const calls: string[] = [];
    const raw = await runColliderExchange(
      opts({ executor: scripted([BUILDER_OUTPUT], calls), enabled: false })
    );
    expect(calls).toHaveLength(1);
    expect(raw.final).toBe(BUILDER_OUTPUT);
    expect(raw.exchanged).toBe(false);
  });
});

describe('creativityExchangeEnabled (kill switch)', () => {
  const ENV = 'UAP_CREATIVITY_EXCHANGE';
  let prev: string | undefined;
  afterEach(() => {
    if (prev === undefined) delete process.env[ENV];
    else process.env[ENV] = prev;
  });

  it('defaults ON; the recorded off-spellings disable; anything else stays on', () => {
    prev = process.env[ENV];
    delete process.env[ENV];
    expect(creativityExchangeEnabled()).toBe(true);
    for (const off of ['0', 'false', 'off', 'no', ' FALSE ', 'Off']) {
      process.env[ENV] = off;
      expect(creativityExchangeEnabled()).toBe(false);
    }
    process.env[ENV] = '1';
    expect(creativityExchangeEnabled()).toBe(true);
    // An explicit argument outranks the env either way.
    process.env[ENV] = '1';
    expect(creativityExchangeEnabled(false)).toBe(false);
    process.env[ENV] = '0';
    expect(creativityExchangeEnabled(true)).toBe(true);
  });

  it('the env kill switch reaches the exchange', async () => {
    prev = process.env[ENV];
    process.env[ENV] = 'off';
    const calls: string[] = [];
    const raw = await runColliderExchange(
      opts({ executor: scripted([BUILDER_OUTPUT], calls), builderOutput: BUILDER_OUTPUT })
    );
    expect(calls).toHaveLength(0);
    expect(raw.exchanged).toBe(false);
    expect(raw.final).toBe(BUILDER_OUTPUT);
  });
});

describe('splitResistanceTrailer', () => {
  it('tolerates prose around the artifact and keeps only marker lines', () => {
    const raw = [
      'Sure — here is the plan:',
      '{"a":1}',
      RESISTANCE_OPEN,
      'I refuse the framing below.',
      'REJECTED: the cache-first default (single replica = stale reads)',
      'some unparsed commentary',
      'REFRAMED:  replica-aware counters instead',
      RESISTANCE_CLOSE,
      '(end of response)',
    ].join('\n');
    const { artifact, note, lines } = splitResistanceTrailer(raw);
    expect(artifact).toBe('Sure — here is the plan:\n{"a":1}\n(end of response)');
    expect(note).toContain('REJECTED: the cache-first default');
    expect(lines).toEqual([
      'REJECTED: the cache-first default (single replica = stale reads)',
      'REFRAMED:  replica-aware counters instead',
    ]);
  });

  it('a close marker without an open marker leaves the artifact untouched', () => {
    const raw = `{"a":1}\nstray ${RESISTANCE_CLOSE} here`;
    const { artifact, lines } = splitResistanceTrailer(raw);
    expect(artifact).toBe(raw);
    expect(lines).toEqual([]);
  });
});
