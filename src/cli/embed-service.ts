import { execFileSync } from 'child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';

/**
 * The embedding server as a systemd user service.
 *
 * UAP's semantic recall dies silently without a reachable embedding endpoint
 * (the provider chain falls back to TF-IDF and every agent gets keyword-only
 * recall). The unit lives beside the proxy/llama units and must be installed,
 * ENABLED, and STARTED by setup --systemd-services — scaffolding alone leaves
 * recall degraded, which is how the hand-made unit on the operator box sat
 * "enabled but inactive" for weeks.
 *
 * Nothing here hardcodes a machine: the llama-server binary and the
 * nomic-embed GGUF resolve at runtime (env file -> env vars -> discovery),
 * so the unit survives binary upgrades, model moves, and fresh machines.
 */

export const EMBED_SERVICE_UNIT = 'uap-embed-server.service';

/** Same default the TS provider uses (src/memory/embeddings.ts). */
export const EMBED_DEFAULT_PORT = 8081;

export interface EmbedServiceOptions {
  homeDir?: string;
  /** Injectable for tests; defaults to real systemctl/loginctl. */
  run?: (cmd: string, args: string[]) => string;
}

export interface EmbedServiceResult {
  /** 'started' = enabled and /health answered; 'enabled' = started but not yet healthy. */
  status: 'started' | 'enabled' | 'not-ready' | 'failed';
  detail: string;
  /** Set when linger was missing and enable-linger ran (or failed). */
  linger?: 'enabled' | 'failed';
}

function defaultRun(cmd: string, args: string[]): string {
  return execFileSync(cmd, args, { encoding: 'utf-8', timeout: 20000 }).toString();
}

/** Read one KEY=value from a systemd EnvironmentFile (last assignment wins). */
export function readEnvFileValue(envFilePath: string, key: string): string | null {
  if (!existsSync(envFilePath)) return null;
  let value: string | null = null;
  for (const line of readFileSync(envFilePath, 'utf-8').split('\n')) {
    if (line.startsWith(key + '=')) value = line.slice(key.length + 1);
  }
  return value && value.length > 0 ? value : null;
}

/**
 * Resolve the llama-server binary: explicit env value first, then
 * under ~/.local/share/llama-embed-server (newest mtime wins), then
 * 'command -v llama-server'. Null when nothing executable is found.
 */
export function resolveEmbedBinary(
  homeDir: string = homedir(),
  run: (cmd: string, args: string[]) => string = defaultRun
): string | null {
  const envBin = process.env.UAP_EMBED_BIN;
  if (envBin && existsSync(envBin)) return envBin;
  const root = join(homeDir, '.local', 'share', 'llama-embed-server');
  if (existsSync(root)) {
    const candidates: Array<{ path: string; mtime: number }> = [];
    for (const dir of readdirSync(root)) {
      const p = join(root, dir, 'llama-server');
      try {
        if (existsSync(p)) candidates.push({ path: p, mtime: statSync(p).mtimeMs });
      } catch {
        /* unreadable candidate — skip */
      }
    }
    if (candidates.length > 0) {
      candidates.sort((a, b) => b.mtime - a.mtime);
      return candidates[0].path;
    }
  }
  try {
    const found = run('bash', ['-lc', 'command -v llama-server']).trim();
    if (found && existsSync(found)) return found;
  } catch {
    /* not on PATH */
  }
  return null;
}

/**
 * Resolve the embedding GGUF: explicit env value first, then
 * ~/models/embeddings and the per-volume models/embeddings dirs
 * under /run/media, preferring
 * nomic-embed files. Null when no GGUF is found (the model may live on an
 * unmounted external volume — that is a skip, not an error).
 */
export function resolveEmbedModel(homeDir: string = homedir()): string | null {
  const envModel = process.env.UAP_EMBED_MODEL;
  if (envModel && existsSync(envModel)) return envModel;
  const dirs = [join(homeDir, 'models', 'embeddings')];
  const media = '/run/media';
  // Only the default (real) home scans /run/media; an explicit homeDir must
  // stay host-independent so tests never pick up this machine's volumes.
  if (homeDir === homedir() && existsSync(media)) {
    try {
      for (const user of readdirSync(media)) {
        const userDir = join(media, user);
        try {
          for (const vol of readdirSync(userDir)) {
            dirs.push(join(userDir, vol, 'models', 'embeddings'));
          }
        } catch {
          /* volume unmounted or unreadable between listing and scan */
        }
      }
    } catch {
      /* no /run/media entries */
    }
  }
  const found: string[] = [];
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    try {
      for (const f of readdirSync(dir)) {
        if (f.toLowerCase().endsWith('.gguf')) found.push(join(dir, f));
      }
    } catch {
      /* unreadable dir — skip */
    }
  }
  if (found.length === 0) return null;
  const nomic = found.filter((p) => /nomic[-_]embed/i.test(p));
  return (nomic.length > 0 ? nomic : found).sort()[0];
}
/**
 * Enable and start the embedding server unit, then verify /health.
 * Returns 'not-ready' (without touching systemctl) when the binary or model
 * cannot be resolved — the caller prints the exact next steps instead.
 * Never throws: a systemctl failure degrades to status 'failed'.
 */
export async function ensureEmbedServiceRunning(
  options: EmbedServiceOptions = {}
): Promise<EmbedServiceResult> {
  const homeDir = options.homeDir || homedir();
  const run = options.run || defaultRun;
  const envFile = join(homeDir, '.config', 'uap', 'embed-server.env');
  // Env-file pins win over discovery; a pinned-but-missing path falls back.
  const pinnedBin = readEnvFileValue(envFile, 'UAP_EMBED_BIN');
  const binary =
    pinnedBin && existsSync(pinnedBin) ? pinnedBin : resolveEmbedBinary(homeDir, run);
  const pinnedModel = readEnvFileValue(envFile, 'UAP_EMBED_MODEL');
  const model = pinnedModel && existsSync(pinnedModel) ? pinnedModel : resolveEmbedModel(homeDir);
  if (!binary || !model) {
    const missing = [!binary ? 'llama-server binary' : null, !model ? 'embedding GGUF model' : null]
      .filter(Boolean)
      .join(' and ');
    return {
      status: 'not-ready',
      detail:
        missing +
        ' not found — set UAP_EMBED_BIN/UAP_EMBED_MODEL in ' +
        envFile +
        ', then systemctl --user restart ' +
        EMBED_SERVICE_UNIT,
    };
  }
  let linger: EmbedServiceResult['linger'];
  try {
    const user = process.env.USER || '';
    const state = run('loginctl', ['show-user', user, '-p', 'Linger']).trim();
    if (state.endsWith('=no')) {
      run('loginctl', ['enable-linger', user]);
      linger = 'enabled';
    }
  } catch {
    linger = 'failed';
  }

  try {
    run('systemctl', ['--user', 'daemon-reload']);
    run('systemctl', ['--user', 'enable', '--now', EMBED_SERVICE_UNIT]);
  } catch (err) {
    return {
      status: 'failed',
      detail:
        'systemctl --user enable --now ' +
        EMBED_SERVICE_UNIT +
        ' failed: ' +
        (err instanceof Error ? err.message : String(err)),
      linger,
    };
  }

  const port = readEnvFileValue(envFile, 'UAP_EMBED_PORT') || String(EMBED_DEFAULT_PORT);
  const healthy = await probeEmbedHealth(port);
  return {
    status: healthy ? 'started' : 'enabled',
    detail: healthy
      ? 'embedding server healthy on http://127.0.0.1:' + port + '/health'
      : 'unit started but /health not answering on :' + port +
        ' yet — check: journalctl --user -u ' + EMBED_SERVICE_UNIT,
    linger,
  };
}

async function probeEmbedHealth(port: string): Promise<boolean> {
  try {
    const res = await fetch('http://127.0.0.1:' + port + '/health', {
      signal: AbortSignal.timeout(3000),
    });
    return res.ok;
  } catch {
    return false;
  }
}



