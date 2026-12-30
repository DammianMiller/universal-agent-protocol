/**
 * Embedding-server supervisor (systemd user unit `uap-embed-server.service`).
 *
 * The llama.cpp embedding server on :8081 is the substrate for semantic
 * recall: with it down, every agent silently degrades to keyword search.
 * Until now nothing started it — `uap memory start` only handled Qdrant,
 * so the server stayed down across reboots until someone thought to run
 * systemctl. This module makes starting it a normal, verifiable step.
 *
 * The unit file itself is NOT shipped from here: the operator's unit points
 * at model weights on an external drive (machine-specific paths), so the
 * CLI's job is only to probe health, enable/start the unit when one exists,
 * and report honestly when it cannot.
 */

import { execFileSync } from 'child_process';
import { existsSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';

export const EMBED_SERVER_UNIT = 'uap-embed-server.service';

export interface EmbedServerStatus {
  /** /health answered ok — semantic embeddings are live. */
  healthy: boolean;
  /** The systemd user unit exists (installed, wherever systemd looks). */
  unitPresent: boolean;
}

/** Resolve the probe endpoint: env override first, then the shipped default. */
export function embedHealthEndpoint(): string {
  const raw = process.env.UAP_EMBEDDING_ENDPOINT || 'http://127.0.0.1:8081';
  return raw.replace(/\/+$/, '');
}

async function healthOk(timeoutMs: number): Promise<boolean> {
  try {
    const res = await fetch(`${embedHealthEndpoint()}/health`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/** True when the llama-server embedding endpoint answers /health. */
export async function isEmbedServerHealthy(timeoutMs = 2000): Promise<boolean> {
  return healthOk(timeoutMs);
}

/**
 * Does the user unit exist? Checked in ~/.config and ~/.config/systemd/user
 * plus /etc — enough to distinguish "nobody installed it" from "installed
 * but stopped", which changes what the fix should say.
 */
export function isEmbedServerUnitPresent(): boolean {
  const home = homedir();
  return [
    join(home, '.config', 'systemd', 'user', EMBED_SERVER_UNIT),
    join(home, '.config', EMBED_SERVER_UNIT),
    join('/etc', 'systemd', 'user', EMBED_SERVER_UNIT),
  ].some((p) => existsSync(p));
}

export async function getEmbedServerStatus(): Promise<EmbedServerStatus> {
  const healthy = await isEmbedServerHealthy();
  return { healthy, unitPresent: healthy ? true : isEmbedServerUnitPresent() };
}

function systemctlUser(args: string[], timeoutMs: number): void {
  execFileSync('systemctl', ['--user', ...args], {
    encoding: 'utf-8',
    stdio: 'pipe',
    timeout: timeoutMs,
  });
}

/**
 * Bring up the embedding server. Order matters: an already-running server is
 * a no-op (never touch a working unit), and only a present-but-stopped unit
 * gets `enable --now`. Never claims success without a health hit — consistent
 * with the loud-degradation posture of recall-health.
 */
export async function ensureEmbeddingServer(
  opts: { waitMs?: number; intervalMs?: number } = {}
): Promise<{ healthy: boolean; unitPresent: boolean; started: boolean }> {
  if (await isEmbedServerHealthy()) {
    return { healthy: true, unitPresent: true, started: false };
  }
  const unitPresent = isEmbedServerUnitPresent();
  if (!unitPresent) {
    return { healthy: false, unitPresent: false, started: false };
  }

  let started = false;
  try {
    systemctlUser(['enable', '--now', EMBED_SERVER_UNIT], 15000);
    started = true;
  } catch {
    // enable --now can fail while the unit is mid-restart; the poll below
    // still gets a chance if something else brings it up.
  }

  const deadline = Date.now() + (opts.waitMs ?? 30000);
  const interval = opts.intervalMs ?? 1000;
  let healthy = false;
  while (Date.now() < deadline) {
    healthy = await healthOk(1500);
    if (healthy) break;
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
  return { healthy, unitPresent, started };
}

/**
 * Symmetric counterpart for `uap memory stop`: stops the unit but leaves it
 * ENABLED, so it autostarts at next login. Disable it explicitly to take the
 * embedding server down permanently.
 */
export function stopEmbedServer(): boolean {
  if (!isEmbedServerUnitPresent()) return false;
  try {
    systemctlUser(['stop', EMBED_SERVER_UNIT], 15000);
    return true;
  } catch {
    return false;
  }
}
