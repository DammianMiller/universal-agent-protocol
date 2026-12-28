import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';

const proxyPath = join(
  process.cwd(),
  'tools',
  'agents',
  'scripts',
  'anthropic_proxy.py'
);

describe('anthropic_proxy guardrails', () => {
  it('adds client rate logging controls', () => {
    const contents = readFileSync(proxyPath, 'utf-8');
    expect(contents).toContain('PROXY_CLIENT_RATE_WINDOW_SECS');
    expect(contents).toContain('PROXY_CLIENT_RATE_LOG_MIN_SECS');
    expect(contents).toContain('CLIENT_RATE:');
  });

  it('caps Opus 4.6 max_tokens at high context', () => {
    const contents = readFileSync(proxyPath, 'utf-8');
    expect(contents).toContain('PROXY_OPUS46_CTX_THRESHOLD');
    expect(contents).toContain('PROXY_OPUS46_MAX_TOKENS_HIGH_CTX');
    expect(contents).toContain('opus');
    expect(contents).toContain('4.6');
  });
});

describe('recon-convergence write-tool class', () => {
  it('recognizes OpenAI-style tool-loop write tools so agentic builds never count as recon', () => {
    const contents = readFileSync(proxyPath, 'utf-8');
    // uap deliver's agentic executor writes via write_file; if the recon
    // detector stops counting it as a write, the proxy re-poisons mid-build
    // agentic sessions with "synthesize now" directives (no_write_streak=62
    // observed live before this guard).
    expect(contents).toContain('"write_file"');
    expect(contents).toContain('"edit_file"');
  });
});

describe('no-tool thinking floor', () => {
  it('bumps small no-tool max_tokens so evaluator verdicts survive Qwen mandatory thinking', () => {
    const contents = readFileSync(proxyPath, 'utf-8');
    // Without this floor, acceptance-judge/critic/ideation calls (~4096
    // max_tokens, tools=0) are consumed entirely by <think> and come back as
    // unparseable de-tagged reasoning — observed live on every judgment.
    expect(contents).toContain('PROXY_THINKING_MIN_NO_TOOLS');
    expect(contents).toContain('thinking-floor (no-tool)');
  });
});

describe('json-response grammar (evaluator verdicts)', () => {
  it('grammar-constrains header-tagged no-tool requests so verdicts always parse', () => {
    const contents = readFileSync(proxyPath, 'utf-8');
    expect(contents).toContain('PROXY_JSON_RESPONSE_GRAMMAR');
    expect(contents).toContain('x-uap-json-response');
    expect(contents).toContain('_apply_json_response_grammar');
  });
});

describe('stuck-break guardrail (self-aware loop + rate-limited API)', () => {
  it('forces a terminal turn on sustained self-reported-stuck or API-retry loops', () => {
    const contents = readFileSync(proxyPath, 'utf-8');
    expect(contents).toContain('PROXY_STUCK_BREAK');
    expect(contents).toContain('_maybe_inject_stuck_break');
    expect(contents).toContain('note_assistant_text');
    // steers to the non-rate-limited channels
    expect(contents).toContain('api.github.com');
    expect(contents).toMatch(/git clone|browser tool/);
    // releases tool coercion so a plain text/synthesis turn is allowed
    expect(contents).toContain("openai_body[\"tool_choice\"] = \"auto\"");
  });
});


describe('unexpected-end-turn guardrail retry', () => {
  it('disables thinking on the retry so tool_choice=required cannot be defeated by <think> runaway', () => {
    const contents = readFileSync(proxyPath, 'utf-8');
    // Reproduced live 2026-09-17 on qwen38-gsq-rco-27b: with thinking on, a
    // required retry burned 5917 reasoning chars and hit the length cap with
    // zero tool_calls; thinking-off + required returned a clean tool_call.
    // The retry is a recovery path — determinism beats reasoning depth there.
    const fnStart = contents.indexOf('async def _apply_unexpected_end_turn_guardrail');
    expect(fnStart).toBeGreaterThan(-1);
    const fnBody = contents.slice(fnStart, fnStart + 4000);
    expect(fnBody).toContain('_set_thinking(retry_body, False)');
  });

  it('keeps the retry forced (tool_choice=required) and non-stream', () => {
    const contents = readFileSync(proxyPath, 'utf-8');
    const fnStart = contents.indexOf('async def _apply_unexpected_end_turn_guardrail');
    expect(fnStart).toBeGreaterThan(-1);
    const fnBody = contents.slice(fnStart, fnStart + 4000);
    // The retry is forced through the capability choke point (epic 400): it
    // applies 'required' when the live engine supports it and degrades to
    // 'auto' once the engine has 400'd the field (latched process-wide) —
    // a direct 'required' literal here would re-wedge those engines.
    expect(fnBody).toContain('_force_tool_choice_required(retry_body)');
    expect(fnBody).toContain('retry_body["stream"] = False');
    // thinking-off must land on the retry body BEFORE the grammar application
    // and upstream POST, not leak onto the caller's original request body
    expect(fnBody.indexOf('_set_thinking(retry_body, False)')).toBeLessThan(
      fnBody.indexOf('_apply_tool_call_grammar(retry_body')
    );
    expect(fnBody).not.toContain('_set_thinking(openai_body, False)');
  });
});

describe('loop-steer signature quality (ledger 2026-09-25..10-18)', () => {
  it('anchors tracebacks on the decisive line and rejects content-free signatures', () => {
    const contents = readFileSync(proxyPath, 'utf-8');
    expect(contents).toContain('_CONTENT_FREE_SIGNATURES');
    expect(contents).toContain('_TRACEBACK_DECISIVE_RE');
    expect(contents).toContain('_traceback_decisive_line');
    expect(contents).toContain('_first_meaningful_signature');
  });

  it('excludes error tokens glued into larger names (openobserve-error-scan incident)', () => {
    const contents = readFileSync(proxyPath, 'utf-8');
    expect(contents).toContain('_EMBEDDED_ERROR_TOKEN_RE');
  });

  it('adds known fixes for the uncovered ledger classes', () => {
    const contents = readFileSync(proxyPath, 'utf-8');
    expect(contents).toContain('fe_sendauth');
    expect(contents).toContain('gen_random_bytes');
    expect(contents).toContain('page not found');
  });

  it('routes read-only payloads without is_error away from the failure streak', () => {
    const contents = readFileSync(proxyPath, 'utf-8');
    expect(contents).toContain('tool_names=_latest_tr_tools');
  });

  it('injects the doubling pivot at the tail, not system-top', () => {
    const contents = readFileSync(proxyPath, 'utf-8');
    const fn = contents.slice(
      contents.indexOf('def _maybe_inject_doubling_break'),
      contents.indexOf('def _maybe_inject_deferral_break')
    );
    expect(fn).toContain('_inject_tail_directive(openai_body, directive)');
    expect(fn).not.toContain('msgs.insert(0');
  });

  it('redacts secret-shaped material from signatures and owns unnameable identical failures', () => {
    const contents = readFileSync(proxyPath, 'utf-8');
    expect(contents).toContain('_SECRET_KV_RE');
    expect(contents).toContain('_HIGH_ENTROPY_RE');
    expect(contents).toContain('_declares_failure_shape(text)');
    expect(contents).toContain('_first_meaningful_signature(text)');
  });
});

describe('executor tools survive cycle-break (Droid qwen-flash-next strand, 2026-12-28)', () => {
  // Reproduced live 2026-12-28: a Droid qwen-flash-next client repeating
  // identical Script audit calls had Script excluded by CYCLE BREAK
  // narrowing (4 -> 3 tools). The remaining toolset held only
  // AskUser/WaitFor/TodoWrite, so the model could neither run the checks its
  // operator approved nor perform the approved deletion of
  // ~/.cache/huggingface, and it cycled the same three confirmation
  // questions (~8 AskUser calls, every answer already delivered as a
  // tool_result) until the session was killed. Script/Execute are this
  // client's Bash and must be treated exactly like it: hint, never strip.
  it('lists Droid executor names in _EXPLORATION_ESCAPE_TOOLS so cycle-break never strips them', () => {
    const contents = readFileSync(proxyPath, 'utf-8');
    const setStart = contents.indexOf('_EXPLORATION_ESCAPE_TOOLS = frozenset({');
    expect(setStart).toBeGreaterThan(-1);
    const setBody = contents.slice(setStart, contents.indexOf('})', setStart));
    expect(setBody).toContain('"execute"');
    expect(setBody).toContain('"script"');
  });

  it('lists Droid executor names in _CORE_TOOL_NAMES so request-time narrowing never drops them', () => {
    const contents = readFileSync(proxyPath, 'utf-8');
    const setStart = contents.indexOf('_CORE_TOOL_NAMES = frozenset({');
    expect(setStart).toBeGreaterThan(-1);
    const setBody = contents.slice(setStart, contents.indexOf('})', setStart));
    expect(setBody).toContain('"execute"');
    expect(setBody).toContain('"script"');
  });

  it('steers interactive-question cycling toward the already-given answers, not tool variety', () => {
    const contents = readFileSync(proxyPath, 'utf-8');
    // The generic hint ("use a DIFFERENT tool") is unsatisfiable advice for
    // a stranded client; the ask-cycling branch must name the answers.
    expect(contents).toContain('_INTERACTIVE_QUESTION_TOOLS');
    expect(contents).toContain('"askuser"');
    expect(contents).toContain('operator ALREADY answered');
    expect(contents).toContain('Act on those answers');
  });
});

describe('upstream concurrency auto-matches engine slots (2026-12-28 parallelism fix)', () => {
  // Reproduced live 2026-12-28: the proxy initialized its upstream semaphore
  // at limit=1 (a stale "llama runs --parallel 1" assumption) while the
  // basalt qwen3.8-flash-next arm serves 8 slots. Six concurrent qwen
  // clients serialized behind that one lane: each client's turn waited for
  // everyone else's generation, so from the operator's seat every client
  // showed "no GPU activity, no progress" for long stretches while the GPU
  // only ever worked on whoever held the single lane.
  it('records the engine slot count from the /slots probe', () => {
    const contents = readFileSync(proxyPath, 'utf-8');
    expect(contents).toContain('_upstream_slot_count');
    // the probe must populate it from the same response that logs slot count
    expect(contents).toContain('_upstream_slot_count = len(slots)');
  });

  it('defaults the lane count to the detected slots and lets PROXY_CONCURRENCY_LIMIT pin it', () => {
    const contents = readFileSync(proxyPath, 'utf-8');
    expect(contents).toContain('PROXY_CONCURRENCY_EXPLICIT');
    expect(contents).toContain('_effective_concurrency_limit');
    // pin wins; otherwise one lane per engine slot, floored at 1
    expect(contents).toContain('return PROXY_CONCURRENCY_LIMIT');
    expect(contents).toContain('return max(1, _upstream_slot_count)');
  });

  it('rebinds the semaphore after the probe while no request is in flight', () => {
    const contents = readFileSync(proxyPath, 'utf-8');
    // lifespan runs before serving, so the rebind is race-free; the log line
    // names the env pin so an operator can override deliberately.
    expect(contents).toContain('CONCURRENCY: auto-matched engine slots');
    expect(contents).toContain('(set PROXY_CONCURRENCY_LIMIT to pin)');
    // per-target placement semaphores must use the same resolver, not the
    // stale import-time default
    expect(contents).toContain('Semaphore(_effective_concurrency_limit())');
  });
});
