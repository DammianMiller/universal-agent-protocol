import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { spawnSync } from 'child_process';

const PROXY = 'tools/agents/scripts/anthropic_proxy.py';

// The repo's slice-real-code pattern (see anthropic-proxy-garble-loop.test.ts):
// slice the actual Python helpers out of the proxy and exercise them with the
// payloads they see in production, so the test can never drift from the
// implementation it verifies.
const source = readFileSync(PROXY, 'utf-8');

const havePython = spawnSync('python3', ['-c', 'print(1)']).status === 0;

function sliceFunction(src: string, name: string): string {
  const start = src.indexOf(`def ${name}(`);
  expect(start).toBeGreaterThan(-1);
  const end = src.indexOf('\ndef ', start);
  return src.slice(start, end === -1 ? undefined : end);
}

const harness = (scenario: string, escapeEnabled = true) => `
${sliceFunction(source, '_stuck_break_escape_active')}

PROXY_STUCK_BREAK_TEMP_ESCAPE = ${escapeEnabled ? 'True' : 'False'}

class FakeMonitor:
    def __init__(self, should=False, raises=False):
        self._should = should
        self._raises = raises
    def should_force_stuck_break(self):
        if self._raises:
            raise RuntimeError("monitor boom")
        return (self._should, "identical tool call x5" if self._should else "")

${scenario}
`;

function runScenario(scenario: string, escapeEnabled = true) {
  const result = spawnSync('python3', ['-'], {
    input: harness(scenario, escapeEnabled),
    timeout: 30_000,
    encoding: 'utf-8',
  });
  return { out: (result.stdout ?? '') + (result.stderr ?? ''), status: result.status ?? -1 };
}

describe.skipIf(!havePython)('stuck-break attractor escape (_stuck_break_escape_active)', () => {
  it('arms the attractor escape when a stuck-break condition is already true for this turn', () => {
    const r = runScenario(`
print(_stuck_break_escape_active(FakeMonitor(should=True), False))
`);
    expect(r.status).toBe(0);
    expect(r.out.trim().endsWith('True')).toBe(true);
  });

  it('leaves the sampler untouched when no break condition holds', () => {
    const r = runScenario(`
print(_stuck_break_escape_active(FakeMonitor(should=False), False))
`);
    expect(r.status).toBe(0);
    expect(r.out.trim().endsWith('False')).toBe(true);
  });

  it('keeps an already-armed attractor correction regardless of the break state', () => {
    const r = runScenario(`
print(_stuck_break_escape_active(FakeMonitor(should=False), True))
`);
    expect(r.status).toBe(0);
    expect(r.out.trim().endsWith('True')).toBe(true);
  });

  it('PROXY_STUCK_BREAK_TEMP_ESCAPE=off restores the pre-escape behavior (no re-arming)', () => {
    const r = runScenario(
      `
print(_stuck_break_escape_active(FakeMonitor(should=True), False))
print(_stuck_break_escape_active(FakeMonitor(should=False), True))
`,
      false,
    );
    expect(r.status).toBe(0);
    expect(r.out.trim().split('\n')).toEqual(['False', 'True']);
  });

  it('fails open to the deterministic clamp when the monitor raises', () => {
    const r = runScenario(`
print(_stuck_break_escape_active(FakeMonitor(raises=True), False))
`);
    expect(r.status).toBe(0);
    expect(r.out.trim().endsWith('False')).toBe(true);
  });

  it('is wired into the tool-turn temperature block of the request builder', () => {
    // The coupling point: the builder must consult the escape helper before the
    // attractor branch so the break turn itself samples hot (the inject at
    // request-build time alone would arm only the FOLLOWING turn).
    expect(source).toContain('attractor_active = _stuck_break_escape_active(');
    expect(source).toContain('PROXY_STUCK_BREAK_TEMP_ESCAPE = os.environ.get(');
  });
});

describe.skipIf(!havePython)('attractor repeat pressure (_attractor_sampling_overrides)', () => {
  // Live 2027-01-01 16:32, after the temp escape shipped: a venus-125B session
  // STILL re-emitted the identical Script call x13 while the full ladder fired
  // (temp 1.20 -> cycle hint -> HARD tool strip -> suppressed structured
  // calls). The ngram/MTP draft replays the prior turn and the target accepts
  // it at 97-99% regardless of sampler temperature, so temperature alone
  // cannot break the attractor. The override therefore also sets
  // repeat_penalty on the breaker turn: tokens already present in the penalty
  // window get expensive, the replayed continuation loses target agreement,
  // and the turn must diverge.
  const env = 'PROXY_ATTRACTOR_REPEAT_PENALTY = 1.15\n';
  const fn = sliceFunction(source, '_attractor_sampling_overrides');

  function runOverrides(bodyLiteral: string): { out: string; status: number | null } {
    const py = `${fn}\n${env}\nprint(_attractor_sampling_overrides(${bodyLiteral}, 1.2))\n`;
    const r = spawnSync('python3', ['-'], { input: py, encoding: 'utf-8', timeout: 30_000 });
    return { out: (r.stdout ?? '') + (r.stderr ?? ''), status: r.status ?? -1 };
  }

  it('sets repeat_penalty alongside the hot temperature on a breaker turn', () => {
    const r = runOverrides('{}');
    expect(r.status).toBe(0);
    const parsed = JSON.parse(r.out.trim().replace(/'/g, '"'));
    expect(parsed).toEqual({ temperature: 1.2, repeat_penalty: 1.15 });
  });

  it('overrides a weaker client repeat_penalty but respects a stronger one', () => {
    const weaker = runOverrides('{"repeat_penalty": 1.0}');
    expect(weaker.status).toBe(0);
    expect(weaker.out).toContain("'repeat_penalty': 1.15");

    const stronger = runOverrides('{"repeat_penalty": 1.3}');
    expect(stronger.status).toBe(0);
    const parsed = JSON.parse(stronger.out.trim().replace(/'/g, '"'));
    expect(parsed).toEqual({ temperature: 1.2 });
  });

  it('fails open to the configured default on an unparseable client value', () => {
    const r = runOverrides('{"repeat_penalty": "abc"}');
    expect(r.status).toBe(0);
    const parsed = JSON.parse(r.out.trim().replace(/'/g, '"'));
    expect(parsed).toEqual({ temperature: 1.2, repeat_penalty: 1.15 });
  });

  it('is wired into the attractor branch of the request builder', () => {
    expect(source).toContain('_attractor_sampling_overrides(openai_body, target_temp)');
    expect(source).toContain('PROXY_ATTRACTOR_REPEAT_PENALTY = float(');
  });
});
