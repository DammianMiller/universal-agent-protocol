import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  CDN_MIRROR_PREFIX,
  cdnCacheRoot,
  mirrorRouteFor,
  rewriteExternalDependencies,
  serveMirrorRequest,
  specMandatesCdn,
} from '../src/delivery/cdn-mirror.js';
import { startStaticServer } from '../src/delivery/execution-gate.js';

const MANDATE = 'use an importmap pinned to unpkg three@0.170.0 (three + three/addons)';

describe('specMandatesCdn', () => {
  it('fires on a pinned CDN host / importmap mandate', () => {
    expect(specMandatesCdn(MANDATE)).toBe(true);
    expect(specMandatesCdn('build a fully offline app, vendor everything locally')).toBe(false);
    expect(specMandatesCdn(undefined)).toBe(false);
  });
});

describe('mirrorRouteFor / rewriteExternalDependencies', () => {
  it('maps known CDN hosts onto the mirror route, rejects unknown hosts', () => {
    expect(mirrorRouteFor('https://unpkg.com/three@0.170.0/build/three.module.js')).toBe(
      `${CDN_MIRROR_PREFIX}/unpkg.com/three@0.170.0/build/three.module.js`
    );
    expect(mirrorRouteFor('https://evil.example.com/steal.js')).toBeNull();
  });

  it('rewrites importmap entries and script srcs in served HTML', () => {
    const html = `<!DOCTYPE html><html><head>
      <script type="importmap">{"imports":{"three":"https://unpkg.com/three@0.170.0/build/three.module.js","three/addons/":"https://unpkg.com/three@0.170.0/examples/jsm/"}}</script>
      <script src="https://evil.example.com/no.js"></script>
    </head><body></body></html>`;
    const { html: out, rewritten } = rewriteExternalDependencies(html, '');
    expect(rewritten).toHaveLength(2);
    expect(out).toContain(`${CDN_MIRROR_PREFIX}/unpkg.com/three@0.170.0/build/three.module.js`);
    expect(out).toContain(`${CDN_MIRROR_PREFIX}/unpkg.com/three@0.170.0/examples/jsm/`);
    expect(out).toContain('https://evil.example.com/no.js'); // unknown host untouched
  });
});

describe('serveMirrorRequest', () => {
  let home: string;
  let prevCache: string | undefined;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'cdn-mirror-'));
    prevCache = process.env.UAP_CDN_CACHE_DIR;
    process.env.UAP_CDN_CACHE_DIR = join(home, 'cdn-cache');
  });
  afterEach(() => {
    if (prevCache === undefined) delete process.env.UAP_CDN_CACHE_DIR;
    else process.env.UAP_CDN_CACHE_DIR = prevCache;
    rmSync(home, { recursive: true, force: true });
  });

  it('fetches a pinned URL once, caches it, and serves later reads from cache', async () => {
    const calls: string[] = [];
    const fetchImpl = (async (url: string | URL | Request) => {
      calls.push(String(url));
      return new Response('export default 42;', { status: 200, headers: { 'content-type': 'text/javascript' } });
    }) as typeof fetch;

    const first = await serveMirrorRequest('unpkg.com/three@0.170.0/build/three.module.js', fetchImpl);
    expect(first?.status).toBe(200);
    expect(first?.fromCache).toBe(false);
    expect((first?.body ?? '').toString()).toBe('export default 42;');
    expect(calls).toEqual(['https://unpkg.com/three@0.170.0/build/three.module.js']);

    const second = await serveMirrorRequest('unpkg.com/three@0.170.0/build/three.module.js', fetchImpl);
    expect(second?.fromCache).toBe(true);
    expect(calls).toHaveLength(1); // no second network round-trip
  });

  it('rejects unknown hosts, traversal, and network failure (null → 502 at the server)', async () => {
    expect(await serveMirrorRequest('evil.example.com/x.js', (async () => new Response('', { status: 200 })) as typeof fetch)).toBeNull();
    expect(await serveMirrorRequest('unpkg.com/../../etc/passwd', (async () => new Response('', { status: 200 })) as typeof fetch)).toBeNull();
    expect(
      await serveMirrorRequest('unpkg.com/three@0.170.0/x.js', (async () => {
        throw new Error('offline');
      }) as typeof fetch)
    ).toBeNull();
  });
});

describe('startStaticServer with a spec-mandated CDN', () => {
  let dir: string;
  let home: string;
  let prevCache: string | undefined;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'static-mirror-'));
    home = mkdtempSync(join(tmpdir(), 'cdn-mirror-home-'));
    prevCache = process.env.UAP_CDN_CACHE_DIR;
    process.env.UAP_CDN_CACHE_DIR = join(home, 'cdn-cache');
  });
  afterEach(() => {
    if (prevCache === undefined) delete process.env.UAP_CDN_CACHE_DIR;
    else process.env.UAP_CDN_CACHE_DIR = prevCache;
    rmSync(dir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  it('rewrites the mandated importmap to the mirror and serves pinned files from the cache', async () => {
    writeFileSync(
      join(dir, 'index.html'),
      '<!DOCTYPE html><html><head><script type="importmap">{"imports":{"three":"https://unpkg.com/three@0.170.0/build/three.module.js"}}</script></head><body></body></html>'
    );
    // Seed the cache through the mirror handler itself (stubbed network).
    const seeded = await serveMirrorRequest(
      'unpkg.com/three@0.170.0/build/three.module.js',
      (async () => new Response('export const THREE = "mirrored";', { status: 200 })) as typeof fetch
    );
    expect(seeded?.status).toBe(200);
    expect(existsSync(join(cdnCacheRoot(), 'unpkg.com/three@0.170.0/build/three.module.js'))).toBe(true);

    const server = await startStaticServer(dir, 'index.html', { specText: MANDATE });
    try {
      const served = await fetch(server.url);
      const html = await served.text();
      expect(html).toContain(`${CDN_MIRROR_PREFIX}/unpkg.com/three@0.170.0/build/three.module.js`);
      expect(html).not.toContain('https://unpkg.com/');

      const mirrored = await fetch(`${new URL(server.url).origin}${CDN_MIRROR_PREFIX}/unpkg.com/three@0.170.0/build/three.module.js`);
      expect(mirrored.status).toBe(200);
      expect(await mirrored.text()).toContain('mirrored');

      // The artifact on disk stays byte-identical to the spec.
      expect(readFileSync(join(dir, 'index.html'), 'utf-8')).toContain('https://unpkg.com/');
    } finally {
      server.close();
    }
  });

  it('does NOT mirror when the spec does not mandate a CDN', async () => {
    writeFileSync(join(dir, 'index.html'), '<html><body></body></html>');
    const server = await startStaticServer(dir, 'index.html', { specText: 'fully offline app' });
    try {
      const res = await fetch(`${new URL(server.url).origin}${CDN_MIRROR_PREFIX}/unpkg.com/x.js`);
      // Mirror route inactive → falls through to a normal (404) file lookup.
      expect(res.status).toBe(404);
    } finally {
      server.close();
    }
  });
});
