/**
 * Spec-mandated CDN mirror for the offline validation browser.
 *
 * The validation browser has NO NETWORK by design (determinism, no accidental
 * exfiltration). When the ORIGINAL SPEC explicitly mandates an external
 * dependency source — a pinned CDN host, an importmap URL — a fully compliant
 * artifact cannot render in that browser at all: the CDN fetch fails, the page
 * renders blank, and the visual floor fails on a CORRECT build
 * (voxel-pagoda-ds4.1-7, 2026-12-04: `importmap pinned to unpkg three@0.170.0`).
 *
 * The fix keeps both properties: the artifact on disk stays byte-identical to
 * the spec, and the browser stays offline. The SERVING layer rewrites the
 * mandated CDN URLs to a same-origin mirror route (`/__uap-cdn/<host>/<path>`)
 * whose handler fetches the pinned URL once over the host network, caches it
 * on disk, and serves it. Unmandated CDN failures keep the existing
 * vendor-locally advice unchanged.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';

/** CDN hosts a spec may pin. Same list the blueprint authority rule guards. */
export const CDN_HOSTS = [
  'unpkg.com',
  'cdn.jsdelivr.net',
  'cdn.jsdelivr.com',
  'esm.sh',
  'esm.run',
  'skypack.dev',
  'jspm.dev',
  'cdnjs.cloudflare.com',
] as const;

/** Route prefix the serving origin exposes the mirror under. */
export const CDN_MIRROR_PREFIX = '/__uap-cdn';

/**
 * An explicit external-dependency mandate in a task specification: a pinned CDN
 * host, an importmap host, or an https script source. When present, the
 * dependency strategy is ALREADY DECIDED and derived "zero external requests"
 * blueprint entries contradict the spec (see dropSpecContradictions).
 */
export const EXTERNAL_DEPENDENCY_MANDATE =
  /\b(?:unpkg\.com|cdn\.jsdelivr\.net|cdn\.jsdelivr\.com|esm\.sh|esm\.run|skypack\.dev|jspm\.dev)\b|importmap\s+(?:pinned\s+)?to|<script[^>]*\ssrc\s*=\s*["']https?:/i;

/** True when the spec explicitly mandates loading a dependency from a CDN. */
export function specMandatesCdn(specText: string | undefined | null): boolean {
  return Boolean(specText && EXTERNAL_DEPENDENCY_MANDATE.test(specText));
}

/** The mirror route for an absolute CDN URL, or null when the host is not mirrored. */
export function mirrorRouteFor(url: string): string | null {
  try {
    const u = new URL(url);
    if (!(CDN_HOSTS as readonly string[]).includes(u.hostname)) return null;
    return `${CDN_MIRROR_PREFIX}/${u.hostname}${u.pathname}${u.search}`;
  } catch {
    return null;
  }
}

export interface RewriteResult {
  html: string;
  /** The absolute CDN URLs that were remapped to the mirror. */
  rewritten: string[];
}

/**
 * Rewrite absolute known-CDN URLs in a served HTML document to same-origin
 * mirror routes. Matches importmap "imports" values, module specifiers in
 * import statements, and script/link srcs — anywhere the full URL appears.
 */
export function rewriteExternalDependencies(html: string, origin: string): RewriteResult {
  const rewritten: string[] = [];
  let out = html;
  for (const host of CDN_HOSTS) {
    const re = new RegExp(`https?://${host.replace(/\./g, '\\.')}/[^\\s"'<>\\\\)]+`, 'g');
    out = out.replace(re, (url) => {
      const route = mirrorRouteFor(url);
      if (!route) return url;
      rewritten.push(url);
      return `${origin}${route}`;
    });
  }
  return { html: out, rewritten };
}

/** Disk cache root for mirrored CDN responses (shared across projects). */
export function cdnCacheRoot(): string {
  return process.env.UAP_CDN_CACHE_DIR ?? join(homedir(), '.uap', 'cdn-cache');
}

export interface MirrorResponse {
  status: number;
  body: string | Buffer;
  contentType: string;
  /** True when this response came from the disk cache (no network round-trip). */
  fromCache: boolean;
}

const FETCH_TIMEOUT_MS = 20_000;

/**
 * Serve `/<host>/<path>` from the cache, fetching over the host network on
 * first miss. Hosts outside the known list, traversal segments, and
 * network failures are rejected (502) so the gate's existing
 * "external resource failed" feedback path still fires.
 */
export async function serveMirrorRequest(
  hostAndPath: string,
  fetchImpl: typeof fetch = fetch
): Promise<MirrorResponse | null> {
  const [rawHost, ...pathParts] = hostAndPath.split('/');
  const host = (rawHost ?? '').toLowerCase();
  if (!(CDN_HOSTS as readonly string[]).includes(host)) return null;
  const path = pathParts.join('/');
  if (!path || path.split('/').some((seg) => seg === '..' || seg.includes('\\'))) return null;

  const cacheFile = join(cdnCacheRoot(), host, path);
  if (existsSync(cacheFile)) {
    return {
      status: 200,
      body: readFileSync(cacheFile),
      contentType: mimeFor(path),
      fromCache: true,
    };
  }

  let res: Response;
  try {
    res = await fetchImpl(`https://${host}/${path}`, {
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      redirect: 'follow',
    });
  } catch {
    return null;
  }
  if (!res.ok) return null;

  const body = Buffer.from(await res.arrayBuffer());
  try {
    mkdirSync(join(cacheFile, '..'), { recursive: true });
    writeFileSync(cacheFile, body);
  } catch {
    /* cache write is best-effort */
  }
  return {
    status: 200,
    body,
    contentType: res.headers.get('content-type') ?? mimeFor(path),
    fromCache: false,
  };
}

function mimeFor(path: string): string {
  if (path.endsWith('.mjs') || path.endsWith('.js')) return 'text/javascript';
  if (path.endsWith('.css')) return 'text/css';
  if (path.endsWith('.json')) return 'application/json';
  if (path.endsWith('.wasm')) return 'application/wasm';
  return 'application/octet-stream';
}
