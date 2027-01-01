/**
 * Origin hardening for the always-on dashboard.
 *
 * The dashboard now rides along with `uap proxy` and is up for the whole agent
 * session rather than only while an operator runs `uap dash serve` by hand, so
 * two long-standing cross-origin holes had to close first:
 *
 *   1. `Access-Control-Allow-Origin: *` was set on EVERY response before
 *      routing — including the page that carries the policy-mutation token
 *      inline. Any page the operator visited could read `/`, scrape the token,
 *      and then drive every mutation route (policy toggles, deliver launches).
 *      The token control's own comment claimed CORS prevented this; it did not.
 *   2. WebSocket upgrades are exempt from both SOP and CORS, so any page could
 *      open ws://localhost:3847 and receive the full dashboard snapshot every
 *      tick (tasks, agents, model usage and cost).
 *
 * API reads stay open on purpose — they are localhost, read-only, and carry no
 * credential.
 */
import { describe, it, expect, afterEach } from 'vitest';
import WebSocket from 'ws';
import http from 'node:http';
import os from 'node:os';
import { startDashboardServer, isLoopbackPeer } from '../src/dashboard/server.js';

const HOST = '127.0.0.1';

let handle: { close: () => void; readonly port: number } | null = null;
afterEach(() => {
  try {
    handle?.close();
  } catch {
    /* ignore */
  }
  handle = null;
});

/** Start a server and resolve once it is really bound. */
function serve(): Promise<number> {
  return new Promise((resolve) => {
    handle = startDashboardServer({
      port: 0,
      host: HOST,
      updateIntervalMs: 3_600_000,
      onListening: ({ port }) => resolve(port),
    });
  });
}

describe('dashboard origin hardening', () => {
  it('does not expose the token-bearing page to cross-origin readers', async () => {
    const port = await serve();
    const res = await fetch(`http://${HOST}:${port}/`);
    expect(res.status).toBe(200);
    // No CORS grant on the page: a foreign origin's fetch is blocked by the
    // browser, so the inlined mutation token stays unreadable.
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('still allows cross-origin API reads (no credential in them)', async () => {
    const port = await serve();
    const res = await fetch(`http://${HOST}:${port}/health`);
    expect(res.status).toBe(200);
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
  });

  it('rejects a WebSocket upgrade from a foreign origin, accepts a same-origin one', async () => {
    const port = await serve();
    const url = `ws://${HOST}:${port}`;

    const connect = (origin?: string): Promise<'open' | 'rejected'> =>
      new Promise((resolve) => {
        const ws = new WebSocket(url, origin ? { origin } : undefined);
        const done = (r: 'open' | 'rejected') => {
          try {
            ws.close();
          } catch {
            /* ignore */
          }
          resolve(r);
        };
        ws.on('open', () => done('open'));
        ws.on('error', () => done('rejected'));
        setTimeout(() => done('rejected'), 4000);
      });

    expect(await connect('http://evil.example')).toBe('rejected');
    expect(await connect(`http://${HOST}:${port}`)).toBe('open');
    // Non-browser clients (CLI, curl, tests) send no Origin and keep working.
    expect(await connect()).toBe('open');
  });
});

/**
 * Host-header guard and loopback-only token handout (CWE-306/CWE-350,
 * private report GHSA-7rhh-ghp5-fr8q — F1Security Team HLML).
 *
 * The mutation token used to be embedded in the served page for EVERY GET /
 * regardless of who connected. Two checks close it: a foreign DNS name in
 * Host (the DNS-rebinding vector) is refused outright, and only a loopback
 * peer is handed the token at all.
 */
describe('dashboard host-header guard', () => {
  // Deterministic token so the loopback-handout assertions can match it.
  process.env.UAP_DASHBOARD_TOKEN = 'test-dashboard-token-fixed';

  /** Raw HTTP request with a hand-set Host header (fetch cannot set Host). */
  function get(
    port: number,
    path: string,
    host?: string
  ): Promise<{ status?: number; body: string }> {
    return new Promise((resolve, reject) => {
      const req = http.request(
        { host: HOST, port, path, headers: host ? { host } : {} },
        (res) => {
          let body = '';
          res.on('data', (c: Buffer) => (body += c));
          res.on('end', () => resolve({ status: res.statusCode, body }));
        }
      );
      req.on('error', reject);
      req.end();
    });
  }

  it('accepts localhost, the bind address, other IP literals', async () => {
    const port = await serve();
    for (const host of ['localhost', 'LOCALHOST', `${HOST}`, '[::1]', '[::1]:3847', '192.0.2.10', '192.0.2.10:3847']) {
      const { status } = await get(port, '/', host);
      expect(status, `Host: ${host}`).toBe(200);
    }
  });

  it('refuses a foreign DNS name in Host with 403 (DNS rebinding)', async () => {
    const port = await serve();
    for (const host of ['rebind.example', 'localhost.rebind.example', 'localhost.', 'myhost', '[not-an-ip]']) {
      const { status } = await get(port, '/', host);
      expect(status, `Host: ${host}`).toBe(403);
    }
  });

  it('hands the mutation token to a loopback peer only', async () => {
    const port = await serve();
    // Loopback visitor (the operator's own browser): page carries the token.
    const { body } = await get(port, '/', 'localhost');
    expect(body).toContain('test-dashboard-token-fixed');
    // Unit-level: the predicate decides the handout, covering the peers a
    // single machine cannot easily produce (a real LAN visitor).
    expect(isLoopbackPeer('127.0.0.1')).toBe(true);
    expect(isLoopbackPeer('::1')).toBe(true);
    expect(isLoopbackPeer('::ffff:127.0.0.1')).toBe(true);
    expect(isLoopbackPeer('192.0.2.20')).toBe(false);
    expect(isLoopbackPeer('::ffff:192.0.2.20')).toBe(false);
    expect(isLoopbackPeer(undefined)).toBe(false);
  });

  it('serves the page token-less to a non-loopback peer (real second address)', async () => {
    // Connect via this machine's own non-loopback interface: same machine,
    // but the server sees a non-loopback peer, exactly as a LAN visitor would.
    const nic = Object.values(os.networkInterfaces())
      .flat()
      .find((a) => a && a.family === 'IPv4' && !a.internal);
    if (!nic) return; // no non-loopback interface in this environment
    await new Promise<void>((resolve, reject) => {
      const h = startDashboardServer({
        port: 0,
        host: nic.address,
        updateIntervalMs: 3_600_000,
        onListening: ({ port }) => {
          const req = http.request({ host: nic.address, port, path: '/' }, (res) => {
            let body = '';
            res.on('data', (c: Buffer) => (body += c));
            res.on('end', () => {
              try {
                // No token in the page for a non-loopback peer...
                expect(body).not.toContain('test-dashboard-token-fixed');
                // ...and no raw placeholder left behind.
                expect(body).not.toContain('__UAP_DASHBOARD_TOKEN__');
                resolve();
              } catch (e) {
                reject(e);
              } finally {
                h.close();
              }
            });
          });
          req.on('error', () => {
            h.close();
            reject(new Error('request to non-loopback address failed'));
          });
          req.end();
        },
      });
    });
  });
});
