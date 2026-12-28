import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import os from 'os';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { EMBED_SERVICE_UNIT, ensureEmbedServiceRunning } from './embed-service.js';

/**
 * Read a file shipped with the UAP package (or, when running from a checkout,
 * from the repo root). Returns null when it is not present — callers degrade
 * rather than fail, since `package.json` "files" decides what actually ships.
 */
function readPackagedFile(relPath: string): string | null {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    join(here, '..', '..', relPath),
    join(here, '..', '..', '..', relPath),
    join(process.cwd(), relPath),
  ];
  for (const c of candidates) {
    try {
      if (existsSync(c)) return readFileSync(c, 'utf-8');
    } catch {
      /* unreadable — try the next */
    }
  }
  return null;
}

export interface SystemdServiceSetupOptions {
  force?: boolean;
  homeDir?: string;
  /**
   * Enable+start the embedding server after scaffolding when its binary and
   * model resolve. Default true; `uap setup --no-service-start` passes false.
   */
  startServices?: boolean;
}

export interface SystemdServiceSetupResult {
  installed: string[];
  skipped: string[];
  userServiceDir: string;
  envDir: string;
  /** Embedding-server enable/start outcome; undefined when startServices is false. */
  embedService?: Awaited<ReturnType<typeof ensureEmbedServiceRunning>>;
}

function writeIfMissing(
  filePath: string,
  content: string,
  installed: string[],
  skipped: string[],
  force = false
): void {
  if (existsSync(filePath) && !force) {
    skipped.push(filePath);
    return;
  }

  writeFileSync(filePath, content);
  installed.push(filePath);
}

export async function installSystemdUserServices(
  projectDir: string,
  options: SystemdServiceSetupOptions = {}
): Promise<SystemdServiceSetupResult> {
  const installed: string[] = [];
  const skipped: string[] = [];
  const force = options.force === true;

  const scriptsDir = join(projectDir, 'scripts');
  mkdirSync(scriptsDir, { recursive: true });

  const proxyScriptPath = join(scriptsDir, 'run-anthropic-proxy-continuity.sh');
  const llamaScriptPath = join(scriptsDir, 'run-llama-server-continuity.sh');

  // The upstream resolver is copied from the package rather than re-inlined
  // here. This template and the repo's own launcher have to agree, and a second
  // hand-maintained copy of the resolver is exactly how the .claude/hooks vs
  // templates/hooks drift happened.
  const libDir = join(scriptsDir, 'lib');
  const upstreamLib = readPackagedFile(join('scripts', 'lib', 'llama-upstream.sh'));
  if (upstreamLib) {
    mkdirSync(libDir, { recursive: true });
    writeIfMissing(join(libDir, 'llama-upstream.sh'), upstreamLib, installed, skipped, force);
  }

  writeIfMissing(
    proxyScriptPath,
    [
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      '',
      'ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"',
      '',
      'export PROXY_PORT="${PROXY_PORT:-4000}"',
      'export LLAMA_CPP_BASE="${LLAMA_CPP_BASE:-http://127.0.0.1:8080/v1}"',
      'export PROXY_LOG_LEVEL="${PROXY_LOG_LEVEL:-INFO}"',
      '',
      '# The pin above goes stale whenever llama moves (Unsloth Studio picks a new',
      '# random port every launch), after which every request 529s. Keep the pin',
      '# while it answers; otherwise discover the live server. Sourced defensively:',
      '# aborting here would crash-loop the unit with no proxy at all.',
      '_upstream_lib="${ROOT_DIR}/scripts/lib/llama-upstream.sh"',
      'if [ -r "$_upstream_lib" ]; then',
      '    . "$_upstream_lib"',
      '    _resolved_base="$(llama_upstream_resolve "$LLAMA_CPP_BASE")"',
      '    [ -n "$_resolved_base" ] || _resolved_base="$LLAMA_CPP_BASE"',
      '    if [ "$_resolved_base" != "$LLAMA_CPP_BASE" ]; then',
      '        echo "[proxy-startup] pinned upstream ${LLAMA_CPP_BASE} is unreachable;' +
        ' using discovered ${_resolved_base}"',
      '        export LLAMA_CPP_BASE="$_resolved_base"',
      '    fi',
      '    # Watcher only under a supervisor that will restart us (systemd sets',
      '    # INVOCATION_ID). Unsupervised, stopping the proxy is the end of it.',
      '    _watch="${UAP_LLAMA_UPSTREAM_WATCH:-auto}"',
      '    if [ "$_watch" = "on" ] || { [ "$_watch" = "auto" ] && [ -n "${INVOCATION_ID:-}" ]; }; then',
      '        llama_upstream_watch "$LLAMA_CPP_BASE" "$$" &',
      '    fi',
      'fi',
      '',
      'export PROXY_LOOP_BREAKER="${PROXY_LOOP_BREAKER:-on}"',
      'export PROXY_LOOP_WINDOW="${PROXY_LOOP_WINDOW:-6}"',
      'export PROXY_LOOP_REPEAT_THRESHOLD="${PROXY_LOOP_REPEAT_THRESHOLD:-8}"',
      'export PROXY_FORCED_THRESHOLD="${PROXY_FORCED_THRESHOLD:-15}"',
      'export PROXY_NO_PROGRESS_THRESHOLD="${PROXY_NO_PROGRESS_THRESHOLD:-4}"',
      'export PROXY_CONTEXT_RELEASE_THRESHOLD="${PROXY_CONTEXT_RELEASE_THRESHOLD:-0.90}"',
      'export PROXY_GUARDRAIL_RETRY="${PROXY_GUARDRAIL_RETRY:-on}"',
      'export PROXY_SESSION_TTL_SECS="${PROXY_SESSION_TTL_SECS:-7200}"',
      '',
      'cd "$ROOT_DIR"',
      'exec python3 tools/agents/scripts/anthropic_proxy.py',
      '',
    ].join('\n'),
    installed,
    skipped,
    force
  );

  writeIfMissing(
    llamaScriptPath,
    [
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      '',
      'LLAMA_BIN="${LLAMA_BIN:-$HOME/llama.cpp/build-cuda/bin/llama-server}"',
      'LLAMA_MODEL="${LLAMA_MODEL:-$HOME/Downloads/Qwen3.5-35B-A3B-UD-IQ4_XS.gguf}"',
      '',
      'if [[ ! -x "$LLAMA_BIN" ]]; then',
      '  echo "ERROR: LLAMA_BIN is not executable: $LLAMA_BIN" >&2',
      '  exit 1',
      'fi',
      '',
      'if [[ ! -f "$LLAMA_MODEL" ]]; then',
      '  echo "ERROR: LLAMA_MODEL not found: $LLAMA_MODEL" >&2',
      '  exit 1',
      'fi',
      '',
      'export LLAMA_HOST="${LLAMA_HOST:-0.0.0.0}"',
      'export LLAMA_PORT="${LLAMA_PORT:-8080}"',
      'export LLAMA_CTX_SIZE="${LLAMA_CTX_SIZE:-262144}"',
      'export LLAMA_THREADS="${LLAMA_THREADS:-32}"',
      'export LLAMA_GPU_LAYERS="${LLAMA_GPU_LAYERS:-99}"',
      'export LLAMA_BATCH_SIZE="${LLAMA_BATCH_SIZE:-512}"',
      'export LLAMA_UBATCH_SIZE="${LLAMA_UBATCH_SIZE:-512}"',
      'export LLAMA_SPEC_TYPE="${LLAMA_SPEC_TYPE:-ngram-cache}"',
      'export LLAMA_HYBRID_ROLLBACK_MODE="${LLAMA_HYBRID_ROLLBACK_MODE:-strict}"',
      'export LLAMA_LOG_FILE="${LLAMA_LOG_FILE:-llama-server.log}"',
      '',
      'exec "$LLAMA_BIN" \\',
      '  --model "$LLAMA_MODEL" \\',
      '  --host "$LLAMA_HOST" \\',
      '  --port "$LLAMA_PORT" \\',
      '  --threads "$LLAMA_THREADS" \\',
      '  --ctx-size "$LLAMA_CTX_SIZE" \\',
      '  --cache-type-k q4_0 \\',
      '  --cache-type-v q4_0 \\',
      '  --gpu-layers "$LLAMA_GPU_LAYERS" \\',
      '  --flash-attn on \\',
      '  --batch-size "$LLAMA_BATCH_SIZE" \\',
      '  --ubatch-size "$LLAMA_UBATCH_SIZE" \\',
      '  --parallel 1 \\',
      '  --no-context-shift \\',
      '  --n-predict 32768 \\',
      '  --repeat-penalty 1.0 \\',
      '  --defrag-thold 0.1 \\',
      '  --spec-type "$LLAMA_SPEC_TYPE" \\',
      '  --log-file "$LLAMA_LOG_FILE"',
      '',
    ].join('\n'),
    installed,
    skipped,
    force
  );

  chmodSync(proxyScriptPath, 0o755);
  chmodSync(llamaScriptPath, 0o755);

  const homeDir = options.homeDir || os.homedir();
  const userServiceDir = join(homeDir, '.config', 'systemd', 'user');
  const envDir = join(homeDir, '.config', 'uap');
  mkdirSync(userServiceDir, { recursive: true });
  mkdirSync(envDir, { recursive: true });

  const proxyServicePath = join(userServiceDir, 'uap-anthropic-proxy.service');
  const llamaServicePath = join(userServiceDir, 'uap-llama-server.service');
  const proxyEnvPath = join(envDir, 'anthropic-proxy.env');
  const llamaEnvPath = join(envDir, 'llama-server.env');

  writeIfMissing(
    proxyServicePath,
    [
      '[Unit]',
      'Description=UAP Anthropic Proxy (continuity mode)',
      'After=network-online.target uap-llama-server.service',
      'Wants=network-online.target',
      '',
      '[Service]',
      'Type=simple',
      `WorkingDirectory=${projectDir}`,
      `EnvironmentFile=${proxyEnvPath}`,
      `ExecStart=${proxyScriptPath}`,
      'Restart=always',
      'RestartSec=3',
      'TimeoutStopSec=20',
      '',
      '[Install]',
      'WantedBy=default.target',
      '',
    ].join('\n'),
    installed,
    skipped,
    force
  );

  writeIfMissing(
    llamaServicePath,
    [
      '[Unit]',
      'Description=llama.cpp server (continuity profile)',
      'After=network-online.target',
      'Wants=network-online.target',
      '',
      '[Service]',
      'Type=simple',
      `WorkingDirectory=${projectDir}`,
      `EnvironmentFile=${llamaEnvPath}`,
      `ExecStart=${llamaScriptPath}`,
      'Restart=always',
      'RestartSec=5',
      'TimeoutStopSec=20',
      '',
      '[Install]',
      'WantedBy=default.target',
      '',
    ].join('\n'),
    installed,
    skipped,
    force
  );

  writeIfMissing(
    proxyEnvPath,
    [
      'PROXY_PORT=4000',
      'LLAMA_CPP_BASE=http://127.0.0.1:8080/v1',
      'PROXY_LOG_LEVEL=INFO',
      '',
      'PROXY_LOOP_BREAKER=on',
      'PROXY_LOOP_WINDOW=6',
      'PROXY_LOOP_REPEAT_THRESHOLD=8',
      'PROXY_FORCED_THRESHOLD=15',
      'PROXY_NO_PROGRESS_THRESHOLD=4',
      'PROXY_CONTEXT_RELEASE_THRESHOLD=0.90',
      'PROXY_GUARDRAIL_RETRY=on',
      'PROXY_SESSION_TTL_SECS=7200',
      '',
      '# Anthropic passthrough — empty forwards all claude- models to the real',
      '# Anthropic API (planner/reviewer tiers) while local ids stay on llama.',
      '# "__local_only__" forces every model local. Auto-managed by',
      '# `uap model routing use` and `uap setup` from the chosen routing preset.',
      // Carry an operator LOCAL-ONLY pin across forced regeneration: `uap
      // setup --force` used to rewrite this line to the empty (cloud
      // passthrough) default, silently reversing the pin that `uap model
      // routing use` goes out of its way to honor (readProxyEnvVar below).
      `ANTHROPIC_PASSTHROUGH_MODELS=${
        readProxyEnvVar('ANTHROPIC_PASSTHROUGH_MODELS') === '__local_only__' ? '__local_only__' : ''
      }`,
      '',
    ].join('\n'),
    installed,
    skipped,
    force
  );

  writeIfMissing(
    llamaEnvPath,
    [
      '# Set to your llama-server binary; empty lets the script default',
      '# ($HOME/llama.cpp/build-cuda/bin/llama-server) apply.',
      'LLAMA_BIN=',
      '# Set to your model file; empty lets the script default apply.',
      'LLAMA_MODEL=',
      '',
      'LLAMA_HOST=0.0.0.0',
      'LLAMA_PORT=8080',
      'LLAMA_CTX_SIZE=262144',
      'LLAMA_THREADS=32',
      'LLAMA_GPU_LAYERS=99',
      'LLAMA_BATCH_SIZE=512',
      'LLAMA_UBATCH_SIZE=512',
      'LLAMA_SPEC_TYPE=ngram-cache',
      'LLAMA_HYBRID_ROLLBACK_MODE=strict',
      'LLAMA_LOG_FILE=llama-server.log',
      '',
    ].join('\n'),
    installed,
    skipped,
    force
  );

  // Orchestrator daemon — the loop clock over the mission ledger. Node and
  // the CLI entrypoint are captured ABSOLUTE at install time: a systemd user
  // unit's PATH does not include nvm, so `node`/`uap` lookups would fail.
  //
  // The `:-` defaults are deliberately UNQUOTED: inside a double-quoted
  // assignment the enclosing quotes already make the expansion one word
  // (spaces included), while single quotes would become LITERAL characters
  // — `UAP_NODE="${X:-'/path'}"` yields a value starting with ' and the
  // exec fails with 127 (observed live on first enable, 2026-10-03).
  const orchScriptPath = join(scriptsDir, 'run-orch-poll-continuity.sh');
  writeIfMissing(
    orchScriptPath,
    [
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      '',
      'ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"',
      `UAP_NODE="\${UAP_ORCH_NODE:-${process.execPath}}"`,
      `UAP_CLI="\${UAP_ORCH_CLI:-${join(projectDir, 'dist', 'bin', 'cli.js')}}"`,
      '',
      '# The poll loop owns mission completion: every cycle re-decides what',
      '# each active mission needs (supervise / launch / relaunch / salvage).',
      'cd "$ROOT_DIR"',
      'exec "$UAP_NODE" "$UAP_CLI" mission poll --loop --interval "${UAP_ORCH_POLL_INTERVAL:-300}"',
      '',
    ].join('\n'),
    installed,
    skipped,
    force
  );
  chmodSync(orchScriptPath, 0o755);

  const orchServicePath = join(userServiceDir, 'uap-orchestrator.service');
  writeIfMissing(
    orchServicePath,
    [
      '[Unit]',
      'Description=UAP Mission Orchestrator (durable goal loop clock)',
      'After=network-online.target uap-anthropic-proxy.service',
      'Wants=network-online.target',
      '',
      '[Service]',
      'Type=simple',
      `WorkingDirectory=${projectDir}`,
      `ExecStart=${orchScriptPath}`,
      'Restart=always',
      'RestartSec=10',
      'TimeoutStopSec=20',
      '',
      '[Install]',
      'WantedBy=default.target',
      '',
    ].join('\n'),
    installed,
    skipped,
    force
  );

  // Embedding server — the semantic-memory substrate. Without a reachable
  // endpoint the provider chain silently falls back to TF-IDF and every
  // agent's recall degrades to keyword-only, so this unit is not optional
  // garnish: it is scaffolded here and (unless startServices=false) enabled
  // and started below.
  const embedEnvPath = join(envDir, 'embed-server.env');
  writeIfMissing(
    embedEnvPath,
    [
      '# Embedding server runtime (uap-embed-server.service).',
      '# Leave BIN/MODEL empty for runtime discovery (llama-embed-server dirs,',
      '# ~/models/embeddings, /run/media/*/*/models/embeddings — nomic-embed',
      '# preferred). Set them to pin a specific binary/GGUF.',
      'UAP_EMBED_BIN=',
      'UAP_EMBED_MODEL=',
      'UAP_EMBED_PORT=8081',
      'UAP_EMBED_THREADS=8',
      'UAP_EMBED_CTX=1024',
      'UAP_EMBED_BATCH=2048',
      'UAP_EMBED_UBATCH=512',
      '# CPU-only by default; the fleet VRAM belongs to the LLM arms.',
      'UAP_EMBED_NGL=0',
      '',
    ].join('\n'),
    installed,
    skipped,
    force
  );

  const embedScriptPath = join(scriptsDir, 'run-embed-server-continuity.sh');
  const embedLauncher = readPackagedFile(join('scripts', 'run-embed-server-continuity.sh'));
  if (embedLauncher) {
    writeIfMissing(embedScriptPath, embedLauncher, installed, skipped, force);
    chmodSync(embedScriptPath, 0o755);
  }

  const embedServicePath = join(userServiceDir, EMBED_SERVICE_UNIT);
  writeIfMissing(
    embedServicePath,
    [
      '[Unit]',
      'Description=UAP embedding server (nomic-embed-text-v2-moe, llama.cpp, loopback 8081) - semantic-memory substrate',
      'Documentation=https://huggingface.co/nomic-ai/nomic-embed-text-v2-moe-GGUF',
      'After=network.target',
      '',
      '[Service]',
      'Type=simple',
      `EnvironmentFile=${embedEnvPath}`,
      `ExecStart=${embedScriptPath}`,
      'Restart=on-failure',
      'RestartSec=3',
      'CPUWeight=20',
      '',
      '[Install]',
      'WantedBy=default.target',
      '',
    ].join('\n'),
    installed,
    skipped,
    force
  );

  const embedDropinDir = join(userServiceDir, `${EMBED_SERVICE_UNIT}.d`);
  mkdirSync(embedDropinDir, { recursive: true });
  writeIfMissing(
    join(embedDropinDir, '10-resources.conf'),
    [
      '# Cap the footprint and protect the substrate from the OOM killer.',
      '# Drop-in, not unit-body edits: survives reinstalls.',
      '[Service]',
      'MemoryMax=2G',
      'OOMScoreAdjust=-600',
      '',
    ].join('\n'),
    installed,
    skipped,
    force
  );
  let embedService: SystemdServiceSetupResult['embedService'];
  if (options.startServices !== false) {
    embedService = await ensureEmbedServiceRunning({ homeDir });
  }

  return {
    installed,
    skipped,
    userServiceDir,
    envDir,
    embedService,
  };
}


// The proxy-env readers moved to src/placement/proxy-env.ts (the placement
// domain must not import from the CLI surface layer). Imported for the
// internal uses below, re-exported for existing callers.
import { proxyEnvPath, readProxyEnvVar } from '../placement/proxy-env.js';
export { proxyEnvPath, readProxyEnvVar };


/**
 * Idempotently set KEY=value lines in the proxy's systemd EnvironmentFile — the
 * file the running uap-anthropic-proxy service reads. Creates the file/dir if
 * missing; for each key, replaces its last existing assignment (matching
 * systemd EnvironmentFile last-wins semantics) or appends it, preserving all
 * other lines and comments. Returns the path written. The running service picks
 * the change up on `systemctl --user restart uap-anthropic-proxy`.
 */
export function upsertProxyEnvVars(
  vars: Record<string, string>,
  homeDir: string = os.homedir()
): string {
  const path = proxyEnvPath(homeDir);
  mkdirSync(join(homeDir, '.config', 'uap'), { recursive: true });
  const existing = existsSync(path) ? readFileSync(path, 'utf8') : '';
  const lines = existing.length ? existing.split('\n') : [];
  for (const [key, value] of Object.entries(vars)) {
    const assignment = `${key}=${value}`;
    let replaced = false;
    for (let i = lines.length - 1; i >= 0; i--) {
      if (lines[i].startsWith(`${key}=`)) {
        lines[i] = assignment;
        replaced = true;
        break;
      }
    }
    if (!replaced) {
      if (lines.length && lines[lines.length - 1] === '') lines.pop();
      lines.push(assignment);
    }
  }
  let out = lines.join('\n');
  if (!out.endsWith('\n')) out += '\n';
  writeFileSync(path, out);
  return path;
}
