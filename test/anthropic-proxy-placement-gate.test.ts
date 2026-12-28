import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

/**
 * Model placement admission gate (spec §4.3), exercised for real.
 *
 * The gate is behavioral, so — like the end-turn classifier tests — its
 * functions are sliced out of anthropic_proxy.py with their helpers and run
 * under python3 against the live shapes:
 *
 *   - mode=off is byte-identical: the gate returns None (forward) before
 *     touching anything, and _reconcile_wire_model still rewrites as today.
 *   - ask mode parks a non-resident id as 409 model_placement_pending with
 *     the contract body (placement_id, requested_model, retry_after_ms,
 *     resolve_with), and dedupes (client, model) retries onto one
 *     placement_id.
 *   - ask mode forwards a resident id and forwards on no-knowledge
 *     (upstream ids unprobed: the same fail-open direction the reconciler
 *     takes with the same cache).
 *   - a controller forward answer sets the per-request placement target,
 *     which the per-target semaphore budget keys off.
 *   - in ask mode the reconciler no longer silently rewrites an unserved id
 *     to ids[0] — parking is the operator's answer, not an automatic swap.
 *   - the per-target semaphore map gives non-default targets their own
 *     budget while the default bucket stays the module-global semaphore.
 *   - invalidate_upstream_caches clears every process-lifetime view of the
 *     upstream, and an operator pin (chat_template_kwargs=on) survives a
 *     swap while a probe result does not.
 */

const proxyPath = join(process.cwd(), 'tools', 'agents', 'scripts', 'anthropic_proxy.py');
const source = readFileSync(proxyPath, 'utf-8');

function sliceFunction(src: string, name: string, extraStops: string[] = []): string {
  // async defs first: 'def name(' would match INSIDE 'async def name(' and
  // slice off the async keyword.
  const asyncStart = src.indexOf(`async def ${name}(`);
  const start = asyncStart > -1 ? asyncStart : src.indexOf(`def ${name}(`);
  expect(start).toBeGreaterThan(-1);
  const end = src.indexOf('\ndef ', start);
  const endAsync = src.indexOf('\nasync def ', start);
  const stops = [end, endAsync, ...extraStops.map((p) => src.indexOf(p, start))].filter(
    (i) => i > start,
  );
  const stop = stops.length ? Math.min(...stops) : -1;
  return src.slice(start, stop === -1 ? undefined : stop + 1);
}

function sliceClass(src: string, name: string): string {
  // Column-0 boundaries only: the class BODY's indented defs/decorators
  // must not end the slice.
  const start = src.indexOf(`class ${name}(`);
  expect(start).toBeGreaterThan(-1);
  const stops = ['\nclass ', '\ndef ', '\nasync def ', '\n@']
    .map((p) => src.indexOf(p, start))
    .filter((i) => i > start);
  const stop = stops.length ? Math.min(...stops) : -1;
  return src.slice(start, stop === -1 ? undefined : stop + 1);
}

function runPython(body: string): Record<string, unknown> {
  const r = spawnSync('python3', ['-'], { input: body, encoding: 'utf-8', timeout: 60_000 });
  if (r.status !== 0) {
    throw new Error(`python3 harness failed (${r.status}): ${r.stdout}${r.stderr}`);
  }
  return JSON.parse(r.stdout) as Record<string, unknown>;
}

const GATE_PREAMBLE = `
import asyncio, contextvars, json, logging, re, time, uuid
from fastapi import Response

logger = logging.getLogger('t')

PROXY_PLACEMENT_MODE = '__MODE__'
PROXY_PLACEMENT_CONTROLLER = '__CONTROLLER__'
PROXY_PLACEMENT_HOLD_SECS = 0.0
_PLACEMENT_BURST_DEDUPE_SECS = 5.0
_PLACEMENT_TARGET_RE = re.compile(r"^[A-Za-z0-9_.\\-]+:\\S+$")
_PLACEMENT_STALE_RESIDENCY_PARKS = frozenset({"not_resident", "auto_failed", "auto_loading"})
_PLACEMENT_MAX_TARGETS = 8

http_client = None
LLAMA_CPP_BASE = 'http://harness.invalid/v1'
_upstream_model_ids = __IDS__
_upstream_ids_failed_at = 0.0
_UPSTREAM_IDS_RETRY_SECS = 5.0
_current_placement_target = contextvars.ContextVar('t', default=None)
_placement_pending = {}
_BYOK_LOCAL_RE = re.compile(r"^custom:.*-\\(UAP-local\\)-\\d+$")

${sliceFunction(source, '_placement_controller_admit')}
${sliceFunction(source, '_upstream_model_ids_cached')}
${sliceFunction(source, '_placement_ask_model')}
${sliceFunction(source, '_placement_park_response')}
${sliceFunction(source, '_placement_admit')}
`;

describe('proxy placement gate', () => {
  it('the preamble regexes are in sync with the source (stale copies fail loudly)', () => {
    // The harness hand-copies the regex constants into its stub namespace —
    // a source change without a preamble change would silently test the
    // OLD pattern. This guard pins the copies to the source byte-for-byte.
    expect(source).toContain('_BYOK_LOCAL_RE = re.compile(r"^custom:.*-\\(UAP-local\\)-\\d+$")');
    expect(source).toContain('_PLACEMENT_TARGET_RE = re.compile(r"^[A-Za-z0-9_.\\-]+:\\S+$")');
    // The live-upstream override set (2026-11-27 fleet fix): a preamble copy
    // missing one of these reasons would park a serving model out of spite.
    expect(source).toContain(
      '_PLACEMENT_STALE_RESIDENCY_PARKS = frozenset({"not_resident", "auto_failed", "auto_loading"})',
    );
  });

  it('a resolved custom-local id rides the wire as the served id (forward rewrite)', () => {
    // The basalt engine validates the model field (llama.cpp ignored it),
    // so a forwarded custom string 404s at the upstream; the gate rewrites
    // the WIRE body at the forward answer. Scoped to the custom-local
    // class: an unserved NON-custom id still parks — no blanket rewrite
    // returned with the reconciler's retirement.
    const out = runPython(GATE_PREAMBLE
      .replace('__MODE__', 'ask')
      .replace('__CONTROLLER__', '')
      .replace('__IDS__', "['served-arm-id']")
      + `
wire = {"model": "custom:Inkling-2-Mini-Basalt-NVFP4-q8-(UAP-local)-0"}
res = asyncio.run(_placement_admit(wire["model"], 'claude-code', 's1', None, wire))
other = {"model": "Qwen3.8-27B"}
res2 = asyncio.run(_placement_admit(other["model"], 'claude-code', 's2', None, other))
out = {
    "forwarded": res is None,
    "wire_model": wire["model"],
    "other_parked": res2 is not None,
    "other_model": other["model"],
    "pending_map": len(_placement_pending),
}
print(json.dumps(out))
`);
    expect(out.forwarded).toBe(true);
    expect(out.wire_model).toBe('served-arm-id');
    expect(out.other_parked).toBe(true);
    expect(out.other_model).toBe('Qwen3.8-27B');
    expect(out.pending_map).toBe(1);
  });

  it('mode=off is byte-identical: the gate forwards before touching anything', () => {
    const out = runPython(GATE_PREAMBLE
      .replace('__MODE__', 'off')
      .replace('__CONTROLLER__', 'http://127.0.0.1:3847')
      .replace('__IDS__', "['qwen3.8-flash-next-iq3_s']")
      + `
out = {"res": asyncio.run(_placement_admit('Qwen3.8-27B', 'claude-code', 's1')),
       "pending": len(_placement_pending)}
print(json.dumps(out))
`);
    // Forwarded (None), and nothing was recorded even though a controller was
    // configured and the model is not resident — off means off, first line.
    expect(out.res).toBeNull();
    expect(out.pending).toBe(0);
  });

  it('ask mode, no controller: parks a non-resident id as 409 model_placement_pending', () => {
    const out = runPython(GATE_PREAMBLE
      .replace('__MODE__', 'ask')
      .replace('__CONTROLLER__', '')
      .replace('__IDS__', "['qwen3.8-flash-next-iq3_s']")
      + `
resp = asyncio.run(_placement_admit('Qwen3.8-27B', 'claude-code', 's1'))
body = json.loads(resp.body)
out = {
    "status": resp.status_code,
    "media_type": resp.media_type,
    "retry_after_header": resp.headers.get("retry-after"),
    "type": body["type"],
    "error_type": body["error"]["type"],
    "message": body["error"]["message"],
    "placement_id": body["error"]["placement_id"],
    "requested_model": body["error"]["requested_model"],
    "reason": body["error"]["reason"],
    "has_retry": isinstance(body["error"].get("retry_after_ms"), int),
    "has_resolve": bool(body["error"].get("resolve_with")),
    "pending_map": len(_placement_pending),
}
print(json.dumps(out))
`);
    expect(out.status).toBe(409);
    expect(out.media_type).toBe('application/json');
    // The re-poll floor is also a header for non-SDK tooling.
    expect(out.retry_after_header).toBe('2');
    expect(out.type).toBe('error');
    expect(out.error_type).toBe('model_placement_pending');
    // message is the one field every Anthropic SDK surface renders to the
    // human — the operator instructions live there (api-designer sign-off).
    expect(String(out.message)).toContain('Qwen3.8-27B');
    expect(String(out.message)).toContain('uap models pending');
    expect(String(out.message)).toMatch(/plc-[0-9a-f]{6}/);
    expect(String(out.placement_id)).toMatch(/^plc-[0-9a-f]{6}$/);
    expect(out.requested_model).toBe('Qwen3.8-27B');
    // Read-only admission (no controller): a different operator action than
    // not_resident — start the dashboard / set PROXY_PLACEMENT_CONTROLLER.
    expect(out.reason).toBe('no_controller');
    expect(out.has_retry).toBe(true);
    expect(out.has_resolve).toBe(true);
    expect(out.pending_map).toBe(1);
  });

  it('auto mode reasons: auto_loading tells the client to retry, auto_failed falls back to operator resolve', () => {
    const out = runPython(GATE_PREAMBLE
      .replace('__MODE__', 'ask')
      .replace('__CONTROLLER__', '')
      .replace('__IDS__', "['qwen3.8-flash-next-iq3_s']")
      + `
loading = json.loads(_placement_park_response('qwen3.8-27b-iq3_s', 'plc-abc123', 'auto_loading').body)
failed = json.loads(_placement_park_response('qwen3.8-27b-iq3_s', 'plc-def456', 'auto_failed').body)
out = {
    "loading_type": loading["error"]["type"],
    "loading_reason": loading["error"]["reason"],
    "loading_message": loading["error"]["message"],
    "failed_reason": failed["error"]["reason"],
    "failed_message": failed["error"]["message"],
    "loading_retry": isinstance(loading["error"].get("retry_after_ms"), int),
    "failed_retry": isinstance(failed["error"].get("retry_after_ms"), int),
    "loading_resolve_with": loading["error"]["resolve_with"],
    "failed_resolve_with": failed["error"]["resolve_with"],
}
print(json.dumps(out))
`);
    // The controller is loading the model itself: the client's retry IS the
    // protocol — the message must not send the operator to `uap models pending`.
    expect(out.loading_type).toBe('model_placement_pending');
    expect(out.loading_reason).toBe('auto_loading');
    expect(String(out.loading_message)).toContain('qwen3.8-27b-iq3_s');
    expect(String(out.loading_message)).toContain('loaded automatically');
    expect(String(out.loading_message)).toContain('when the load completes');
    expect(String(out.loading_message)).not.toContain('uap models pending');
    expect(out.loading_retry).toBe(true);
    // resolve_with must not contradict the message: no `uap models apply`
    // step mid-auto-load (applying by hand would race the background run);
    // the only operator action is turning auto mode off.
    expect(String(out.loading_resolve_with)).not.toContain('uap models apply');
    expect(String(out.loading_resolve_with)).toContain('retry');
    expect(String(out.loading_resolve_with)).toContain('uap models auto --disable');
    // A failed auto attempt is back in the operator's hands.
    expect(out.failed_reason).toBe('auto_failed');
    expect(String(out.failed_message)).toContain('failed to load automatically');
    expect(String(out.failed_message)).toContain('uap models pending');
    expect(String(out.failed_message)).toContain('plc-def456');
    expect(String(out.failed_resolve_with)).toContain('uap models apply');
    expect(out.failed_retry).toBe(true);
  });

  it('auto-loading parks are MODEL-keyed: rotating the client-id header mints no fresh controller ask', () => {
    // The client id header is client-supplied, so (client, model) is no
    // brake against a fresh ask per request while the controller's
    // background load runs. The model-only burst key collapses it.
    const out = runPython(GATE_PREAMBLE
      .replace('__MODE__', 'ask')
      .replace('__CONTROLLER__', 'http://127.0.0.1:3847')
      .replace('__IDS__', "['qwen3.8-flash-next-iq3_s']")
      + `
asks = []
async def _placement_controller_admit(model_id, client_id, session_id, cells=None, reason=None, carries_image=False):
    asks.append([client_id, model_id])
    return {"decision": "park", "reason": "auto_loading", "placement_id": "plc-abc123"}
async def main():
    r1 = await _placement_admit('Qwen3.8-27B', 'claude-code', 's1')
    r2 = await _placement_admit('Qwen3.8-27B', 'rotated-attacker-id', 's2')
    b1 = json.loads(r1.body)["error"]
    b2 = json.loads(r2.body)["error"]
    return {"asks": asks, "pid1": b1["placement_id"], "pid2": b2["placement_id"],
            "reason2": b2["reason"]}
print(json.dumps(asyncio.run(main())))
`);
    // Exactly ONE controller ask: the second (rotated id) re-parked from the
    // model-only key without re-asking, with the SAME placement id.
    expect(out.asks).toEqual([['claude-code', 'Qwen3.8-27B']]);
    expect(out.pid1).toBe('plc-abc123');
    expect(out.pid2).toBe('plc-abc123');
    expect(out.reason2).toBe('auto_loading');
  });

  it('vision_auto_loading parks are VISION-model-keyed: rotated ids collapse, the model\'s text traffic never re-parks', () => {
    // An image request that parks under an in-flight image AUTO-SWITCH
    // writes the model-only key WITH the vision sentinel — the same
    // rotated-id collapse as auto_loading, but scoped so the model's TEXT
    // requests (which forward fine mid-switch) can never read the image
    // entry and 409 behind a switch they do not need.
    const out = runPython(GATE_PREAMBLE
      .replace('__MODE__', 'ask')
      .replace('__CONTROLLER__', 'http://127.0.0.1:3847')
      .replace('__IDS__', "['Inkling 2 Mini']")
      + `
asks = []
async def _placement_controller_admit(model_id, client_id, session_id, cells=None, reason=None, carries_image=False):
    asks.append([client_id, model_id, carries_image])
    return {"decision": "park", "reason": "vision_auto_loading", "placement_id": "plc-vis1"}
async def main():
    wire = {"model": "Inkling 2 Mini"}
    r1 = await _placement_admit('Inkling 2 Mini', 'claude-code', 's1', None, wire, carries_image=True)
    r2 = await _placement_admit('Inkling 2 Mini', 'rotated-id', 's2', None, wire, carries_image=True)
    b1 = json.loads(r1.body)["error"]
    b2 = json.loads(r2.body)["error"]
    return {"asks": asks, "pid1": b1["placement_id"], "pid2": b2["placement_id"],
            "reason1": b1["reason"], "reason2": b2["reason"],
            "auto_keys": [list(k) for k in _placement_pending.keys()]}
print(json.dumps(asyncio.run(main())))
`);
    // ONE ask for the two image requests — the rotated id re-parked from
    // the model-only __auto__ VISION key with the same placement id.
    expect(out.asks).toEqual([['claude-code', 'Inkling 2 Mini', true]]);
    expect(out.pid1).toBe('plc-vis1');
    expect(out.pid2).toBe('plc-vis1');
    expect(out.reason1).toBe('vision_auto_loading');
    expect(out.reason2).toBe('vision_auto_loading');
    // The auto entry carries the vision SENTINEL field (3-tuple keys) —
    // no ':vision'-suffixed model string can collide with it, and the
    // plain (client, model) TEXT key reads a different entry.
    expect(out.auto_keys).toContainEqual(['claude-code', 'Inkling 2 Mini', 'vision']);
    expect(out.auto_keys).toContainEqual(['__auto__', 'Inkling 2 Mini', 'vision']);
  });

  it('image-bearing requests split the burst key and pass carries_image to the controller (text-only arm class)', () => {
    // The squid5090 class: a text-only serving arm inside a vision family.
    // The image park is keyed model:vision so (a) a burst of image retries
    // collapses to one ask and (b) the model's TEXT traffic never re-parks
    // behind the image switch it does not need — the controller also gets
    // carries_image so it can scope the switch to image-capable configs.
    const out = runPython(GATE_PREAMBLE
      .replace('__MODE__', 'ask')
      .replace('__CONTROLLER__', 'http://127.0.0.1:3847')
      .replace('__IDS__', "['Inkling 2 Mini']")
      + sliceFunction(source, '_content_has_multimodal_block')
      + sliceFunction(source, '_request_carries_image')
      + `
asks = []
async def _placement_controller_admit(model_id, client_id, session_id, cells=None, reason=None, carries_image=False):
    asks.append([client_id, model_id, carries_image])
    return {"decision": "park", "reason": "vision_text_only_arm", "placement_id": f"plc-{len(asks)}"}

async def main():
    wire = {"model": "Inkling 2 Mini"}
    r1 = await _placement_admit('Inkling 2 Mini', 'claude-code', 's1', None, wire, carries_image=True)
    r2 = await _placement_admit('Inkling 2 Mini', 'claude-code', 's2', None, wire, carries_image=True)
    r3 = await _placement_admit('Inkling 2 Mini', 'claude-code', 's3', None, wire)
    b1 = json.loads(r1.body)["error"]
    b2 = json.loads(r2.body)["error"]
    b3 = json.loads(r3.body)["error"]
    return {
        "asks": asks,
        "pid1": b1["placement_id"], "pid2": b2["placement_id"], "pid3": b3["placement_id"],
        "reason1": b1["reason"], "msg1": b1["message"], "resolve1": b1["resolve_with"],
        "detect": {
            "anthropic_block": _request_carries_image({"messages": [{"role": "user", "content": [{"type": "image", "source": {"type": "base64", "data": "x"}}]}]}),
            "openai_block": _request_carries_image({"messages": [{"role": "user", "content": [{"type": "image_url", "image_url": {"url": "data:image/png;base64,x"}}]}]}),
            "nested_tool_result": _request_carries_image({"messages": [{"role": "user", "content": [{"type": "tool_result", "content": [{"type": "image", "source": {"type": "base64", "data": "x"}}]}]}]}),
            "document_block": _request_carries_image({"messages": [{"role": "user", "content": [{"type": "document", "source": {"type": "base64", "media_type": "application/pdf", "data": "x"}}]}]}),
            "nested_document": _request_carries_image({"messages": [{"role": "user", "content": [{"type": "tool_result", "content": [{"type": "document", "source": {"type": "base64", "media_type": "application/pdf", "data": "x"}}]}]}]}),
            "openai_audio": _request_carries_image({"messages": [{"role": "user", "content": [{"type": "input_audio", "input_audio": {"data": "x", "format": "wav"}}]}]}),
            "text_string": _request_carries_image({"messages": [{"role": "user", "content": "just text"}]}),
            "text_blocks": _request_carries_image({"messages": [{"role": "user", "content": [{"type": "text", "text": "hi"}]}]}),
        },
    }
print(json.dumps(asyncio.run(main())))
`);
    // ONE controller ask for the two image requests (the model:vision burst
    // key collapses them, same placement id re-parked); the text request
    // asked separately under the plain model key.
    expect(out.asks).toEqual([
      ['claude-code', 'Inkling 2 Mini', true],
      ['claude-code', 'Inkling 2 Mini', false],
    ]);
    expect(out.pid1).toBe('plc-1');
    expect(out.pid2).toBe('plc-1');
    expect(out.pid3).toBe('plc-2');
    expect(out.reason1).toBe('vision_text_only_arm');
    // The park must say what actually broke: the ARM is text-only, not the
    // request wrong or the memory short — and text requests still forward.
    expect(String(out.msg1)).toContain('TEXT-ONLY');
    expect(String(out.msg1)).toContain('Inkling 2 Mini');
    expect(String(out.msg1)).toContain('text requests');
    expect(String(out.resolve1)).toContain("family's image-capable arm");
    expect(String(out.resolve1)).toContain('unaffected');
    // Detection covers every non-text wire shape the text-only arms would
    // silently drop: the Anthropic image block, the OpenAI image_url, the
    // nested tool_result (image AND document), the Anthropic document
    // (base64 PDF — the shape Claude Code sends for PDF attachments), and
    // the OpenAI input_audio — and nothing text-shaped trips it.
    expect(out.detect).toEqual({
      anthropic_block: true,
      openai_block: true,
      nested_tool_result: true,
      document_block: true,
      nested_document: true,
      openai_audio: true,
      text_string: false,
      text_blocks: false,
    });
  });

  it('ask mode dedupes (client, model) retries onto one placement_id', () => {
    const out = runPython(GATE_PREAMBLE
      .replace('__MODE__', 'ask')
      .replace('__CONTROLLER__', '')
      .replace('__IDS__', "['qwen3.8-flash-next-iq3_s']")
      + `
r1 = asyncio.run(_placement_admit('Qwen3.8-27B', 'claude-code', 's1'))
r2 = asyncio.run(_placement_admit('Qwen3.8-27B', 'claude-code', 's2'))
r3 = asyncio.run(_placement_admit('Qwen3.8-27B', 'codex', 's3'))
out = {"ids": [json.loads(r.body)["error"]["placement_id"] for r in (r1, r2, r3)],
       "pending_map": len(_placement_pending)}
print(json.dumps(out))
`);
    const ids = out.ids as string[];
    expect(ids[0]).toBe(ids[1]); // same (client, model) → same id, one prompt
    expect(ids[2]).not.toBe(ids[0]); // different client → its own prompt
    expect(out.pending_map).toBe(2);
  });

  it('ask mode forwards a resident id, and forwards on no-knowledge (unprobed)', () => {
    const out = runPython(GATE_PREAMBLE
      .replace('__MODE__', 'ask')
      .replace('__CONTROLLER__', '')
      .replace('__IDS__', "['qwen3.8-flash-next-iq3_s', 'Qwen3.8-27B']")
      + `
resident = asyncio.run(_placement_admit('Qwen3.8-27B', 'claude-code', 's1'))
_upstream_model_ids = None   # cache cold: the same fail-open the reconciler takes
unknown = asyncio.run(_placement_admit('Qwen3.8-27B', 'claude-code', 's1'))
out = {"resident": resident, "unknown": unknown, "pending_map": len(_placement_pending)}
print(json.dumps(out))
`);
    expect(out.resident).toBeNull();
    expect(out.unknown).toBeNull();
    expect(out.pending_map).toBe(0);
  });

  it('a controller forward answer sets the per-request placement target', () => {
    const out = runPython(GATE_PREAMBLE
      .replace('__MODE__', 'ask')
      .replace('__CONTROLLER__', 'http://127.0.0.1:3847')
      .replace('__IDS__', 'None')
      + `
async def _placement_controller_admit(model_id, client_id, session_id, cells=None, reason=None, carries_image=False):
    return {"decision": "forward", "target_id": "gpu0:http://192.168.1.165:8080/v1"}

# Awaited directly inside ONE coroutine, like the real handler: the gate is
# awaited in the request handler's own context (asyncio.run would copy the
# context into a task and the set would not escape it).
async def main():
    res = await _placement_admit('Qwen3.8-27B', 'claude-code', 's1')
    return {"res": res, "target": _current_placement_target.get()}
print(json.dumps(asyncio.run(main())))
`);
    expect(out.res).toBeNull();
    expect(out.target).toBe('gpu0:http://192.168.1.165:8080/v1');
  });

  it('a controller park answer carries the controller placement_id and reason', () => {
    const out = runPython(GATE_PREAMBLE
      .replace('__MODE__', 'ask')
      .replace('__CONTROLLER__', 'http://127.0.0.1:3847')
      .replace('__IDS__', "['qwen3.8-flash-next-iq3_s']")
      + `
async def _placement_controller_admit(model_id, client_id, session_id, cells=None, reason=None, carries_image=False):
    return {"decision": "park", "placement_id": "plc-7f2a", "reason": "no_measured_config"}
resp = asyncio.run(_placement_admit('Qwen3.8-27B', 'claude-code', 's1'))
body = json.loads(resp.body)
out = {"status": resp.status_code, "id": body["error"]["placement_id"],
       "reason": body["error"]["reason"], "pending_map": len(_placement_pending)}
print(json.dumps(out))
`);
    expect(out.status).toBe(409);
    expect(out.id).toBe('plc-7f2a');
    expect(out.reason).toBe('no_measured_config');
    expect(out.pending_map).toBe(1);
  });

  it('parks with reason unroutable_target when the controller forwards an id this upstream does not serve', () => {
    // Multi-backend guard: the controller may vouch for a resident on ANOTHER
    // endpoint; this proxy posts to one discovered upstream, so an id the
    // upstream does not serve parks rather than being sent to it raw.
    const out = runPython(GATE_PREAMBLE
      .replace('__MODE__', 'ask')
      .replace('__CONTROLLER__', 'http://127.0.0.1:3847')
      .replace('__IDS__', "['qwen3.8-flash-next-iq3_s']")
      + `
async def _placement_controller_admit(model_id, client_id, session_id, cells=None, reason=None, carries_image=False):
    return {"decision": "forward", "target_id": "gpu1:http://192.168.1.166:8080/v1"}
async def main():
    resp = await _placement_admit('Qwen3.8-27B', 'claude-code', 's1')
    body = json.loads(resp.body)
    return {"status": resp.status_code, "reason": body["error"]["reason"],
            "target": _current_placement_target.get()}
print(json.dumps(asyncio.run(main())))
`);
    expect(out.status).toBe(409);
    expect(out.reason).toBe('unroutable_target');
    // The off-route target was never adopted as a concurrency budget key.
    expect(out.target).toBeNull();
  });
});

describe('proxy placement: reconciler and per-target budget', () => {
  it('ask mode disables the silent rewrite; off mode keeps it (byte-identical)', () => {
    const harness = (mode: string, ids: string | null, model: string) => `
import asyncio, json, logging, time, uuid
logger = logging.getLogger('t')

PROXY_PLACEMENT_MODE = '${mode}'
http_client = None
_upstream_model_ids = ${ids ?? 'None'}
_rewritten_model_ids = set()

${sliceFunction(source, '_upstream_model_ids_cached')}
${sliceFunction(source, '_reconcile_wire_model')}

async def main():
    body = {"model": "${model}"}
    await _reconcile_wire_model(body)
    return body["model"]
print(json.dumps({"model": asyncio.run(main())}))
`;
    // off: the legacy silent fallback rewrites an unserved id to ids[0].
    expect(runPython(harness('off', "['strata-id']", 'Qwen3.8-27B')).model).toBe('strata-id');
    // ask: the gate replaces the fallback — an unserved id is NEVER rewritten.
    expect(runPython(harness('ask', "['strata-id']", 'Qwen3.8-27B')).model).toBe('Qwen3.8-27B');
    // off, served id: untouched (the reconciler only touches what it must).
    expect(runPython(harness('off', "['Qwen3.8-27B']", 'Qwen3.8-27B')).model).toBe('Qwen3.8-27B');
  });

  it('per-target semaphore map: default is the legacy global, others get their own budget', () => {
    const out = runPython(`
import asyncio, json, re, os
PROXY_CONCURRENCY_LIMIT = 1
PROXY_CONCURRENCY_EXPLICIT = False
upstream_semaphore = asyncio.Semaphore(1)
_upstream_semaphores = {}
_PLACEMENT_MAX_TARGETS = 8
_upstream_slot_count = 0

# Stub of the proxy's _effective_concurrency_limit (the real one sits ~4000
# lines above _semaphore_for in source, so slicing it drags in half the
# placement config block; its semantics are pinned by the guardrails
# contract test and a live import check instead).
def _effective_concurrency_limit():
    if PROXY_CONCURRENCY_EXPLICIT:
        return PROXY_CONCURRENCY_LIMIT
    return max(1, _upstream_slot_count)

${sliceFunction(source, '_semaphore_for')}

async def main():
    default_sem = _semaphore_for(None)
    named_sem = _semaphore_for('gpu0:http://192.168.1.165:8080/v1')
    cached_sem = _semaphore_for('gpu0:http://192.168.1.165:8080/v1')
    # Independent budgets: the named target's slot does not touch default's.
    async with named_sem:
        default_free = not default_sem.locked()
    return {
        "default_is_global": default_sem is upstream_semaphore,
        "default_before_init_is_none": _semaphore_for('never-inited') is not upstream_semaphore,
        "named_distinct": named_sem is not upstream_semaphore,
        "named_cached": named_sem is cached_sem,
        "independent": default_free,
    }
print(json.dumps(asyncio.run(main())))
`);
    expect(out.default_is_global).toBe(true);
    expect(out.default_before_init_is_none).toBe(true);
    expect(out.named_distinct).toBe(true);
    expect(out.named_cached).toBe(true);
    expect(out.independent).toBe(true);
  });

  it('slot recheck: lanes auto-match engine slot changes mid-serving', () => {
    const out = runPython(`
import asyncio, json, logging
logger = logging.getLogger('t')

PROXY_CONCURRENCY_LIMIT = 1
PROXY_CONCURRENCY_EXPLICIT = False
upstream_semaphore = asyncio.Semaphore(1)
_upstream_semaphores = {'gpu0:other-arm': asyncio.Semaphore(1)}
_upstream_slot_count = 8

# Stub of the proxy's _effective_concurrency_limit (same reason as the
# per-target test above): its resolver semantics are pinned separately.
def _effective_concurrency_limit():
    if PROXY_CONCURRENCY_EXPLICIT:
        return PROXY_CONCURRENCY_LIMIT
    return max(1, _upstream_slot_count)

${sliceFunction(source, '_rebind_upstream_semaphores')}
${sliceFunction(source, '_track_slot_count_change', ['\n# ---------------------------------------------------------------------------'])}

boot_sem = upstream_semaphore
_track_slot_count_change(4)
shrink = {
    "count": _upstream_slot_count,
    "lanes": upstream_semaphore._value,
    "rebound": upstream_semaphore is not boot_sem,
    "per_target_cleared": 'gpu0:other-arm' not in _upstream_semaphores,
}
same_sem = upstream_semaphore
_track_slot_count_change(4)
noop = {"same_sem": upstream_semaphore is same_sem, "count": _upstream_slot_count}
_track_slot_count_change(16)
grow = {"lanes": upstream_semaphore._value, "count": _upstream_slot_count}
_track_slot_count_change(0)
degenerate = {"count": _upstream_slot_count, "lanes": upstream_semaphore._value}
print(json.dumps({"shrink": shrink, "noop": noop, "grow": grow, "degenerate": degenerate}))
`);
    expect(out.shrink).toMatchObject({ count: 4, lanes: 4, rebound: true, per_target_cleared: true });
    expect(out.noop).toMatchObject({ same_sem: true, count: 4 });
    expect(out.grow).toMatchObject({ lanes: 16, count: 16 });
    // A 0-slot report (server down, empty list) never zeroes the lanes.
    expect(out.degenerate).toMatchObject({ count: 16, lanes: 16 });
  });

  it('slot recheck: an explicit PROXY_CONCURRENCY_LIMIT pins the lanes', () => {
    const out = runPython(`
import asyncio, json, logging
logger = logging.getLogger('t')

PROXY_CONCURRENCY_LIMIT = 3
PROXY_CONCURRENCY_EXPLICIT = True
upstream_semaphore = asyncio.Semaphore(3)
_upstream_semaphores = {}
_upstream_slot_count = 8

def _effective_concurrency_limit():
    if PROXY_CONCURRENCY_EXPLICIT:
        return PROXY_CONCURRENCY_LIMIT
    return max(1, _upstream_slot_count)

${sliceFunction(source, '_rebind_upstream_semaphores')}
${sliceFunction(source, '_track_slot_count_change', ['\n# ---------------------------------------------------------------------------'])}

boot_sem = upstream_semaphore
_track_slot_count_change(2)
print(json.dumps({
    "count": _upstream_slot_count,
    "pinned_lanes": upstream_semaphore._value,
    "untouched": upstream_semaphore is boot_sem,
}))
`);
    // The engine change is recorded and logged, but the operator's pin
    // holds: the semaphore keeps its boot size.
    expect(out).toMatchObject({ count: 2, pinned_lanes: 3, untouched: true });
  });

  it('slot recheck: the periodic context-window recheck feeds the tracker', () => {
    const out = runPython(`
import asyncio, json, logging, time
logger = logging.getLogger('t')

LLAMA_CPP_BASE = 'http://harness.invalid/v1'
_CTX_RECHECK_INTERVAL = 60.0
_last_ctx_recheck_ts = 0.0
default_context_window = 0
_context_window_measured = False
_upstream_slot_count = 0
upstream_semaphore = asyncio.Semaphore(1)
_upstream_semaphores = {}
PROXY_CONCURRENCY_LIMIT = 1
PROXY_CONCURRENCY_EXPLICIT = False

def _effective_concurrency_limit():
    if PROXY_CONCURRENCY_EXPLICIT:
        return PROXY_CONCURRENCY_LIMIT
    return max(1, _upstream_slot_count)

class _Resp:
    status_code = 200
    def json(self):
        return [{"n_ctx": 262144, "id": i} for i in range(6)]
class _Client:
    async def get(self, url, timeout=None):
        self.last_url = url
        return _Resp()
http_client = _Client()

${sliceFunction(source, '_rebind_upstream_semaphores')}
${sliceFunction(source, '_track_slot_count_change', ['\n# ---------------------------------------------------------------------------'])}
${sliceFunction(source, '_maybe_recheck_context_window')}

async def main():
    await _maybe_recheck_context_window()
    return {
        "ctx": default_context_window,
        "measured": _context_window_measured,
        "slots": _upstream_slot_count,
        "lanes": upstream_semaphore._value,
        "probed_slots_url": http_client.last_url.endswith('/slots'),
    }
print(json.dumps(asyncio.run(main())))
`);
    expect(out).toMatchObject({
      ctx: 262144,
      measured: true,
      slots: 6,
      lanes: 6,
      probed_slots_url: true,
    });
  });

  it('invalidate_upstream_caches clears every view; operator pins survive, probe results do not', () => {
    // Probe-era state ('auto'): everything resets.
    const resultAuto = runPython(rawHarness('auto', 'True', 'True'));
    expect(resultAuto.cleared).toContain('upstream_model_ids');
    expect(resultAuto.cleared).toContain('chat_template_kwargs_probe');
    expect(resultAuto.cleared).toContain('context_window');
    expect(resultAuto.cleared).toContain('vision');
    expect(resultAuto.ids_none).toBe(true);
    expect(resultAuto.ctx).toBe(0);
    expect(resultAuto.ctx_measured).toBe(false);
    expect(resultAuto.vision).toBe(false);
    expect(resultAuto.vision_recheck_armed).toBe(true);
    expect(resultAuto.admitted).toBe(0);
    // A parked request does not keep re-parking after a swap: the burst map
    // clears with everything else (spec §4.6 step 7).
    expect(resultAuto.cleared).toContain('placement_pending');
    expect(resultAuto.placement_pending).toBe(0);
    // And the degrade window clears too: the switched arm must not inherit
    // the starved arm's window (it would park that arm's healthy images
    // for the window's remainder).
    expect(resultAuto.cleared).toContain('vision_oom_window');
    expect(resultAuto.vision_oom_window).toBe(0);
    // The /models failure-window backoff retires with the ids view — the
    // swap itself is new upstream knowledge (a backoff left standing would
    // serve stale-None ids and park custom-local asks raw for up to the
    // retry window after the refresh).
    expect(resultAuto.cleared).toContain('upstream_ids_backoff');
    expect(resultAuto.ids_backoff_reset).toBe(true);
    expect(resultAuto.ctk_supported).toBeNull();
    expect(resultAuto.ctk_probed).toBe(false);
    expect(resultAuto.ctk_attempts).toBe(0);
    // Operator pin ('on'): the pin survives the swap — it is an assertion
    // about THIS operator's backends, not a probe result to re-run.
    const resultPin = runPython(rawHarness('on', 'True', 'True'));
    expect((resultPin.cleared as string[])).not.toContain('chat_template_kwargs_probe');
    expect(resultPin.ctk_supported).toBe(true);
  });

  function rawHarness(ctk: string, supported: string, probed: string): string {
    return `
import json, logging, time
logger = logging.getLogger('t')
from collections import OrderedDict

PROXY_CHAT_TEMPLATE_KWARGS = '${ctk}'
_upstream_model_ids = ['strata-id']
_rewritten_model_ids = {'old-id'}
_ctk_supported = ${supported}
_ctk_probed = ${probed}
_ctk_probe_attempts = 3
default_context_window = 114688
_context_window_measured = True
_last_ctx_recheck_ts = 123.0
upstream_vision = True
_last_vision_recheck_ts = 5.0
# The vision-encoder-OOM degrade window (uplift: dynamic vision switching):
# a live window parks image requests; a swap clears it — the switched arm
# gets its images back without waiting out the old arm's window.
_upstream_vision_broken_until = 5.0
_admitted_sessions = OrderedDict({'s1': 1.0, 's2': 2.0})
# The /models failure-window backoff (uplift: full automation): seeded
# nonzero — a swap retires it with the ids view, or the resolver asks raw
# (spurious operator park) for up to the retry window after the refresh.
_upstream_ids_failed_at = 123.0
_now = time.time()
_placement_pending = {
    ('claude-code', 'Qwen3.8-27B'): {
        'placement_id': 'plc-stale', 'reason': 'not_resident',
        'created_at': _now, 'expires_at': _now + 3.0,
    }
}

${sliceFunction(source, 'invalidate_upstream_caches')}

cleared = invalidate_upstream_caches()
print(json.dumps({
    "cleared": cleared,
    "ids_none": _upstream_model_ids is None,
    "ids_backoff_reset": _upstream_ids_failed_at == 0.0,
    "ctx": default_context_window,
    "ctx_measured": _context_window_measured,
    "vision": upstream_vision,
    "vision_recheck_armed": _last_vision_recheck_ts == 0.0,
    "vision_oom_window": _upstream_vision_broken_until,
    "admitted": len(_admitted_sessions),
    "placement_pending": len(_placement_pending),
    "ctk_supported": _ctk_supported,
    "ctk_probed": _ctk_probed,
    "ctk_attempts": _ctk_probe_attempts,
}))
`;
  }
});

describe('proxy placement: in-flight view at the send() choke point', () => {
  it('generation calls register per target; probes and controller posts do not', () => {
    // Found live: the first registration guarded only _post_with_retry, and
    // a real request went through a guardrail pass that posts directly —
    // the drain view showed an empty list mid-generation. The registration
    // belongs where every call site funnels: the client's send().
    const out = runPython(`
import asyncio, contextvars, json, logging, os, re, time, uuid
import httpx
logger = logging.getLogger('t')

_current_placement_target = contextvars.ContextVar('tgt', default=None)
_current_request_client = contextvars.ContextVar('cli', default=None)
_current_request_session = contextvars.ContextVar('sess', default=None)
_placement_inflight = {}

${sliceFunction(source, '_placement_inflight_register')}
${sliceFunction(source, '_placement_inflight_remove', ['\n\n\n#'])}

def main():
    # Not generation calls: a slot probe GET, the controller admit POST,
    # and a loopback refresh POST stay out of the drain view.
    t_probe, e_probe = _placement_inflight_register(httpx.Request('GET', 'http://h/slots'))
    t_admit, e_admit = _placement_inflight_register(httpx.Request('POST', 'http://h/api/placement/admit'))
    probes_out = dict(_placement_inflight)

    # Default bucket: a chat completion with no target set.
    _current_request_client.set('claude-code')
    t_def, e_def = _placement_inflight_register(httpx.Request('POST', 'http://h/v1/chat/completions'))
    default_keys = sorted(_placement_inflight.keys())
    default_entry = dict(_placement_inflight['default'][0])
    _placement_inflight_remove(t_def, e_def)
    default_clean = dict(_placement_inflight)

    # Target bucket: the admission gate set device:endpoint for this request.
    _current_placement_target.set('gpu0:http://192.168.1.165:8080/v1')
    t_tgt, e_tgt = _placement_inflight_register(httpx.Request('POST', 'http://h/completions'))
    target_keys = sorted(_placement_inflight.keys())
    _placement_inflight_remove(t_tgt, e_tgt)
    target_clean = dict(_placement_inflight)

    # Double-remove is a no-op (the ValueError path), not a crash.
    _placement_inflight_remove(t_tgt, e_tgt)
    double_remove_ok = all(len(v) == 0 for v in _placement_inflight.values())

    # Non-generation calls returned (None, None) markers.
    return {
        "probe_skipped": t_probe is None and e_probe is None,
        "admit_skipped": t_admit is None and e_admit is None,
        "probes_out": probes_out,
        "default_keys": default_keys,
        "default_entry": default_entry,
        # Empty list KEPT: "target known, nothing in flight" — the honest
        # session-idle signal the §4.5 preview distinguishes from unknown.
        "default_clean": default_clean,
        "target_keys": target_keys,
        "target_clean": target_clean,
        "double_remove_ok": double_remove_ok,
    }
print(json.dumps(main()))
`);
    expect(out.probe_skipped).toBe(true);
    expect(out.admit_skipped).toBe(true);
    expect(out.probes_out).toEqual({});
    expect(out.default_keys).toEqual(['default']);
    expect(out.default_entry.client).toBe('claude-code');
    expect(out.default_entry.started_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(out.default_clean).toEqual({ default: [] });
    // 'default' is KEPT (empty) from the default-bucket removal above —
    // keys persist once a target is known; lists go empty, not absent.
    expect(out.target_keys).toEqual(['default', 'gpu0:http://192.168.1.165:8080/v1']);
    expect(out.target_clean).toEqual({
      default: [],
      'gpu0:http://192.168.1.165:8080/v1': [],
    });
    expect(out.double_remove_ok).toBe(true);
  });

  it('the send() choke point wires the registration, and _post_with_retry no longer double-registers', () => {
    // Structure, not behavior: send() must bracket super().send with the
    // register/remove pair (the wiring the live smoke verified), and
    // _post_with_retry must NOT append to _placement_inflight anymore (it
    // did before the move; double registration would double-count).
    const sendSrc = sliceClass(source, 'DisconnectAwareClient');
    expect(sendSrc).toContain('_placement_inflight_register(request)');
    expect(sendSrc).toContain('_placement_inflight_remove(_inflight_target, _inflight_entry)');
    // Streaming: removal is handed to the response (close/read), because
    // send(stream=True) returns at HEADERS while generation continues.
    expect(sendSrc).toContain('kwargs.get("stream")');
    expect(sendSrc).toContain('_placement_inflight_hold_stream(resp, _inflight_target, _inflight_entry)');
    expect(sendSrc).toContain('_inflight_entry = None  # the response owns removal now');
    const retrySrc = sliceFunction(source, '_post_with_retry');
    expect(retrySrc).not.toContain('_placement_inflight.setdefault');
    expect(retrySrc).toContain('_release_upstream_slot(_placement_target)');
  });

  it('streaming entries live until the response closes or is fully read (send() returns at headers)', () => {
    // The blocker found by review: a streamed generation runs on AFTER
    // send() returns (headers only). Removing at send()'s finally reported
    // idle mid-stream, and a drain acting on that view hard-kills the
    // active generation. Removal must fire on close/read — and once only.
    const out = runPython(`
import asyncio, contextvars, json, logging, os, re, time, uuid
import httpx
logger = logging.getLogger('t')

_current_placement_target = contextvars.ContextVar('tgt', default=None)
_current_request_client = contextvars.ContextVar('cli', default=None)
_current_request_session = contextvars.ContextVar('sess', default=None)
_placement_inflight = {}

${sliceFunction(source, '_placement_inflight_register')}
${sliceFunction(source, '_placement_inflight_remove', ['\n\n\n#'])}
${sliceFunction(source, '_placement_inflight_hold_stream', ['\n\n\n#'])}

class FakeStreamedResponse:
    """Duck-typed httpx.Response: only the four close/read surfaces."""
    def __init__(self):
        self.closed = False
    def close(self):
        self.closed = True
    async def aclose(self):
        self.closed = True
    def read(self):
        return b""
    async def aread(self):
        return b""

def snap():
    # DEEP-enough snapshot: dict(...) is shallow, so the shared entry list
    # would keep mutating under later removals and lie about past states.
    return {k: list(v) for k, v in _placement_inflight.items()}

def main():
    _current_placement_target.set('gpu0:http://192.168.1.165:8080/v1')
    resp = FakeStreamedResponse()
    target, entry = _placement_inflight_register(
        httpx.Request('POST', 'http://h/v1/chat/completions')
    )
    _placement_inflight_hold_stream(resp, target, entry)
    # send() has returned at headers; the entry must still be live.
    mid_stream_live = len(_placement_inflight.get('gpu0:http://192.168.1.165:8080/v1', [])) == 1
    asyncio.run(resp.aclose())  # aclose is async — await it or it never runs
    after_close = snap()
    resp.close()  # idempotent: second hook does not resurrect or crash
    resp.read()
    after_double = snap()
    # Full read instead of close: aread() exhausts and removes.
    resp2 = FakeStreamedResponse()
    t2, e2 = _placement_inflight_register(
        httpx.Request('POST', 'http://h/v1/chat/completions')
    )
    _placement_inflight_hold_stream(resp2, t2, e2)
    before_read_live = len(_placement_inflight.get('gpu0:http://192.168.1.165:8080/v1', [])) == 1
    asyncio.run(resp2.aread())
    after_read = snap()
    # Entries are identity-distinct (uuid id): two identical requests do not
    # alias each other on removal.
    t3, e3 = _placement_inflight_register(
        httpx.Request('POST', 'http://h/v1/chat/completions')
    )
    t4, e4 = _placement_inflight_register(
        httpx.Request('POST', 'http://h/v1/chat/completions')
    )
    distinct = e3["id"] != e4["id"]
    _placement_inflight_remove(t3, e3)
    _placement_inflight_remove(t4, e4)
    return {
        "mid_stream_live": mid_stream_live,
        "after_close": after_close,
        "after_double": after_double,
        "before_read_live": before_read_live,
        "after_read": after_read,
        "distinct_ids": distinct,
    }
print(json.dumps(main()))
`);
    expect(out.mid_stream_live).toBe(true);
    // Empty list KEPT after removal: the target is known-idle, not unknown.
    expect(out.after_close).toEqual({ 'gpu0:http://192.168.1.165:8080/v1': [] });
    expect(out.after_double).toEqual({ 'gpu0:http://192.168.1.165:8080/v1': [] });
    expect(out.before_read_live).toBe(true);
    expect(out.after_read).toEqual({ 'gpu0:http://192.168.1.165:8080/v1': [] });
    expect(out.distinct_ids).toBe(true);
  });

  it('sends the request context need (cells) to the controller — small-pool backends stay placeable', () => {
    const out = runPython(GATE_PREAMBLE
      .replace('__MODE__', 'ask')
      .replace('__CONTROLLER__', 'http://127.0.0.1:3847')
      .replace('__IDS__', "['luce-dflash']")
      + `
PLACEMENT_CELLS_FLOOR = 1024
PLACEMENT_GENERATION_HEADROOM_CELLS = 2048
# Deterministic stand-in for the char-per-token estimator: the cells test
# cares about the arithmetic (floor + headroom), not the heuristic.
def estimate_total_tokens(anthropic_body):
    return int(anthropic_body.get("n", 0))
${sliceFunction(source, '_placement_request_cells')}
${sliceFunction(source, '_placement_controller_admit')}

seen = {}
class _CapturingClient:
    async def post(self, url, json=None, timeout=None):
        seen['url'] = url
        seen['payload'] = json
        class _R:
            status_code = 200
            def json(self):
                return {"decision": "park", "reason": "not_resident", "placement_id": "plc-aaa111"}
        return _R()
http_client = _CapturingClient()

cells_small = _placement_request_cells({"n": 100})
cells_zero = _placement_request_cells({"n": 0})
resp = asyncio.run(_placement_admit('qwen3.6-27b', 'ugc-factory', 's1', cells_small))
out = {
    "cells_small": cells_small,
    "cells_zero": cells_zero,
    "parked": resp is not None and resp.status_code == 409,
    "payload_has_cells": seen['payload'].get("cells"),
    "payload_model": seen['payload'].get("model_id"),
}
print(json.dumps(out))
`);
    // estimate(100) + 2048 generation headroom.
    expect(out.cells_small).toBe(2148);
    // The floor keeps a degenerate estimate positive; headroom still applies.
    expect(out.cells_zero).toBe(2048);
    expect(out.parked).toBe(true);
    // The controller MUST see the request's real need: without it a
    // 16k-pool config is fail-closed-refused even for a 1.5k-token call.
    expect(out.payload_has_cells).toBe(2148);
    expect(out.payload_model).toBe('qwen3.6-27b');
  });

  it('omits cells from the payload when the caller has none — older controllers stay compatible', () => {
    const out = runPython(GATE_PREAMBLE
      .replace('__MODE__', 'ask')
      .replace('__CONTROLLER__', 'http://127.0.0.1:3847')
      .replace('__IDS__', "['luce-dflash']")
      + `
seen = {}
class _CapturingClient:
    async def post(self, url, json=None, timeout=None):
        seen['payload'] = json
        class _R:
            status_code = 200
            def json(self):
                return {"decision": "park", "reason": "not_resident", "placement_id": "plc-bbb222"}
        return _R()
http_client = _CapturingClient()

resp = asyncio.run(_placement_admit('qwen3.6-27b', 'ugc-factory', 's1'))
out = {
    "parked": resp is not None and resp.status_code == 409,
    "cells_in_payload": 'cells' in seen['payload'],
}
print(json.dumps(out))
`);
    expect(out.parked).toBe(true);
    expect(out.cells_in_payload).toBe(false);
  });
});
