import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Mock the OS-touching seams so the test never needs systemd or a real unit.
const mockExecFileSync = vi.hoisted(() => vi.fn());
const mockExistsSync = vi.hoisted(() => vi.fn());
vi.mock('child_process', () => ({ execFileSync: mockExecFileSync }));
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return { ...actual, existsSync: mockExistsSync };
});

import {
  ensureEmbeddingServer,
  isEmbedServerUnitPresent,
  stopEmbedServer,
} from '../src/memory/embed-server.js';

function jsonResponse(ok: boolean): Response {
  return new Response(JSON.stringify({ status: ok ? 'ok' : 'err' }), {
    status: ok ? 200 : 503,
  });
}

describe('ensureEmbeddingServer', () => {
  const savedEndpoint = process.env.UAP_EMBEDDING_ENDPOINT;
  beforeEach(() => {
    vi.resetModules();
    mockExecFileSync.mockReset();
    mockExistsSync.mockReset();
    vi.stubGlobal('fetch', vi.fn());
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    if (savedEndpoint === undefined) delete process.env.UAP_EMBEDDING_ENDPOINT;
    else process.env.UAP_EMBEDDING_ENDPOINT = savedEndpoint;
  });

  it('is a no-op when the server already answers /health', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(true));
    vi.stubGlobal('fetch', fetchMock);

    const result = await ensureEmbeddingServer();

    expect(result).toEqual({ healthy: true, unitPresent: true, started: false });
    expect(mockExecFileSync).not.toHaveBeenCalled();
    // Probed exactly once — an already-running unit must not be touched.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toMatch(/\/health$/);
  });

  it('reports degraded without throwing when no unit is installed', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockRejectedValue(new Error('ECONNREFUSED'))
    );
    mockExistsSync.mockReturnValue(false);

    const result = await ensureEmbeddingServer({ waitMs: 50, intervalMs: 10 });

    expect(result.healthy).toBe(false);
    expect(result.unitPresent).toBe(false);
    expect(mockExecFileSync).not.toHaveBeenCalled();
  });

  it('enables and starts a present-but-stopped unit, healthy after poll', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(jsonResponse(false)) // initial probe: down
        .mockResolvedValueOnce(jsonResponse(true)) // poll: came up
    );
    mockExistsSync.mockReturnValue(true);

    const result = await ensureEmbeddingServer({ waitMs: 2000, intervalMs: 10 });

    expect(result).toEqual({ healthy: true, unitPresent: true, started: true });
    expect(mockExecFileSync).toHaveBeenCalledWith(
      'systemctl',
      ['--user', 'enable', '--now', 'uap-embed-server.service'],
      expect.objectContaining({ timeout: expect.any(Number) })
    );
  });

  it('reports failure (never false success) when the unit cannot come up', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockRejectedValue(new Error('ECONNREFUSED'))
    );
    mockExistsSync.mockReturnValue(true);
    mockExecFileSync.mockImplementation(() => {
      throw new Error('drive not mounted');
    });

    const result = await ensureEmbeddingServer({ waitMs: 30, intervalMs: 10 });

    expect(result.healthy).toBe(false);
    expect(result.started).toBe(false);
  });

  it('isEmbedServerUnitPresent checks the systemd user config path', () => {
    mockExistsSync.mockImplementation((p: unknown) =>
      String(p).endsWith('.config/systemd/user/uap-embed-server.service')
    );
    expect(isEmbedServerUnitPresent()).toBe(true);

    mockExistsSync.mockReturnValue(false);
    expect(isEmbedServerUnitPresent()).toBe(false);
  });

  it('stopEmbedServer stops the unit but never disables it', () => {
    mockExistsSync.mockReturnValue(true);
    expect(stopEmbedServer()).toBe(true);
    expect(mockExecFileSync).toHaveBeenCalledWith(
      'systemctl',
      ['--user', 'stop', 'uap-embed-server.service'],
      expect.objectContaining({ timeout: expect.any(Number) })
    );
    const allArgs = mockExecFileSync.mock.calls.map((c) => c[1].join(' '));
    expect(allArgs.some((a) => a.includes('disable'))).toBe(false);
  });
});
