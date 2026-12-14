#!/usr/bin/env node
/**
 * Paradigm-bench capture proxy — the neutral measurement point.
 *
 * Forwards OpenAI-compatible traffic to the fleet server unchanged while
 * recording one JSONL line per chat completion with the response's exact
 * usage (prompt_tokens / completion_tokens). Streams get
 * `stream_options.include_usage` injected (verified live on the basalt
 * endpoint 2026-12-14: the final chunk then carries usage); non-stream
 * responses are parsed from their JSON body. Nothing is estimated: a
 * response without usage is logged with nulls, not a guess.
 *
 * Usage: PARADIGM_CAPTURE_LOG=out.jsonl node capture-proxy.mjs [targetURL]
 * Default target: http://127.0.0.1:8080 (the fleet arm; the /v1 path is
 * forwarded as-is).
 */
import { createServer, request as httpRequest } from 'node:http';
import { appendFileSync } from 'node:fs';

const TARGET = process.argv[2] ?? 'http://127.0.0.1:8080';
const LOG = process.env.PARADIGM_CAPTURE_LOG;
const PORT = Number(process.env.PARADIGM_CAPTURE_PORT ?? 4102);
const target = new URL(TARGET);

function record(entry) {
  if (!LOG) return;
  try {
    appendFileSync(LOG, JSON.stringify(entry) + '\n');
  } catch {
    /* capture must never break the run it is measuring */
  }
}

/** Pull the usage object out of one SSE data chunk or a full JSON body. */
function usageOf(json) {
  const u = json?.usage;
  if (!u || typeof u !== 'object') return null;
  return {
    prompt_tokens: u.prompt_tokens ?? null,
    completion_tokens: u.completion_tokens ?? null,
    cached_tokens: u.prompt_tokens_details?.cached_tokens ?? null,
  };
}

function withUsageOption(body) {
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    return body;
  }
  if (parsed?.stream !== true || parsed?.stream_options?.include_usage) return body;
  parsed.stream_options = { ...(parsed.stream_options ?? {}), include_usage: true };
  return JSON.stringify(parsed);
}

const server = createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const raw = Buffer.concat(chunks);
    const isChat = req.method === 'POST' && /\/v1\/chat\/completions$/.test(req.url ?? '');
    const out = isChat ? withUsageOption(raw.toString('utf8')) : raw;
    const headers = { ...req.headers };
    delete headers['content-length'];
    delete headers.host;
    if (isChat) headers['content-type'] = 'application/json';
    const upstream = httpRequest(
      { hostname: target.hostname, port: target.port, path: req.url, method: req.method, headers },
      (ur) => {
        res.writeHead(ur.statusCode ?? 502, ur.headers);
        if (!isChat) {
          ur.pipe(res);
          return;
        }
        const ctype = String(ur.headers['content-type'] ?? '');
        if (ctype.includes('text/event-stream')) {
          let pending = '';
          // Amendment 2: the :4000 gateway strips stream usage even with
          // include_usage — record usage when a chunk carries it, otherwise
          // exactly ONE null-usage line per request at stream end, so
          // per-arm request counts stay exact and nothing is invented.
          let recorded = false;
          const scan = (text) => {
            for (const line of text.split('\n')) {
              const m = line.match(/^data:\s*(.+)$/);
              if (!m || m[1] === '[DONE]') continue;
              try {
                const u = usageOf(JSON.parse(m[1]));
                if (u) {
                  recorded = true;
                  record({ ts: Date.now(), model: null, ...u });
                }
              } catch {
                /* not a JSON chunk */
              }
            }
          };
          ur.on('data', (c) => {
            res.write(c);
            pending += c.toString('utf8');
            const lines = pending.split('\n');
            pending = lines.pop() ?? '';
            scan(lines.join('\n'));
          });
          ur.on('end', () => {
            if (pending) scan(pending); // final chunk may lack the trailing newline
            if (!recorded) record({ ts: Date.now(), model: null, prompt_tokens: null, completion_tokens: null, cached_tokens: null });
            res.end();
          });
        } else {
          const parts = [];
          ur.on('data', (c) => {
            res.write(c);
            parts.push(c);
          });
          ur.on('end', () => {
            try {
              const u = usageOf(JSON.parse(Buffer.concat(parts).toString('utf8')));
              record({ ts: Date.now(), model: null, ...(u ?? { prompt_tokens: null, completion_tokens: null, cached_tokens: null }) });
            } catch {
              /* non-JSON body */
              record({ ts: Date.now(), model: null, prompt_tokens: null, completion_tokens: null, cached_tokens: null });
            }
            res.end();
          });
        }
      },
    );
    upstream.on('error', () => {
      res.writeHead(502);
      res.end('capture proxy upstream error');
    });
    upstream.end(out);
  });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[capture] :${PORT} -> ${TARGET}${LOG ? ` log=${LOG}` : ' (log disabled)'}`);
});
