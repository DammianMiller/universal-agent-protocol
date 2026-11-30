/**
 * Pi coding agent — UAP models list
 *
 * Pi (earendil-works/pi-coding-agent) keeps its compatible-endpoint catalog in
 * `<agent-dir>/models.json` (agent dir = $PI_CODING_AGENT_DIR or ~/.pi/agent —
 * GLOBAL, like the Hermes config). This module builds and installs the `uap`
 * provider entry in that file: the local guardrail proxy on :4000 speaking
 * Anthropic Messages (pi's `api: "anthropic-messages"` posts {baseUrl}/v1/messages,
 * so the baseUrl is the ROOT — verified live 2026-11-30; a /v1 suffix 404s), plus
 * the model list every other picker on this box carries — the live alias from
 * the qwen38 model profile and the registry's 27B / gemma-4-31b / inkling2
 * family listings.
 *
 * CONTRACT — values are READ from the same sources the Droid sync reads
 * (config/model-registry.json + config/model-profiles/*.json), never
 * transcribed: a backend swap is a profile/registry edit, and re-running
 * `uap hooks install -t pi` (or scripts/sync-local-agent-configs.sh, which
 * converges this entry the same way) picks it up. The family pins must stay
 * identical to DROID_LOCAL_*_PIN/DISPLAY in scripts/lib/droid-sync-contracts.sh
 * and the caps to MAX_OUTPUT / GEMMA_CTX / GEMMA_OUT there —
 * test/cli/pi-models-list.test.ts pins that equality, the same one-contract
 * rule the sync sandbox uses. Fail-closed family listings: a pin the registry
 * no longer advertises is skipped, never guessed.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs';
import { homedir } from 'os';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

/** Package root (dist/cli -> package root; src/cli -> repo root under vitest). */
function packageRoot(): string {
  return join(__dirname, '..', '..');
}

// --- the UAP provider id pi sees -------------------------------------------

export const PI_PROVIDER_ID = 'uap';
export const PI_PROVIDER_NAME = 'UAP local stack (guardrail proxy)';
/** ROOT base — pi appends /v1/messages itself for anthropic-messages providers. */
export const PI_UAP_BASE_URL = 'http://127.0.0.1:4000';
/**
 * Placeholder key: the proxy currently runs unauthenticated. When
 * PROXY_AUTH_TOKEN is ever set, the agent-config sync refreshes this field
 * with the real token (the same refresh the Droid entries get).
 */
export const PI_UAP_API_KEY = 'sk-no-auth';

/** Header that selects the per-session context cap (proxy-enforced). */
const MODEL_PROFILE_HEADER = 'x-uap-model-profile';

/**
 * The client-facing output cap: the proxy's tool-turn clamp, NOT the
 * profile's completion budget. Mirrors MAX_OUTPUT in
 * scripts/sync-local-agent-configs.sh (pinned by the contract test).
 */
const PROXY_TOOL_TURN_MAX_TOKENS = 32768;

/**
 * The gemma arm's own geometry (no gemma profile exists): the 49152 window
 * minus output, because llama.cpp counts both inside the window. Mirrors
 * GEMMA_CTX/GEMMA_OUT in scripts/sync-local-agent-configs.sh.
 */
const GEMMA_CTX = 32768;
const GEMMA_OUT = 16384;

// --- family pins (must equal droid-sync-contracts.sh; test-pinned) ----------

const FAMILY_27B_PIN = 'Qwen3.8-27B';
const FAMILY_27B_DISPLAY = 'Qwen3.8 27B (UAP local)';
const FAMILY_GEMMA_PIN = 'gemma-4-31b-qat-ud-q4_k-xl-mtp';
const FAMILY_GEMMA_DISPLAY = 'Gemma 4 31B (UAP local)';
const FAMILY_INKLING2_PIN = 'Inkling 2 Mini';
const FAMILY_INKLING2_DISPLAY = 'Inkling 2 Mini (UAP local)';

// --- types ------------------------------------------------------------------

export interface PiUapModelEntry {
  id: string;
  name: string;
  reasoning: boolean;
  input: ('text' | 'image')[];
  contextWindow: number;
  maxTokens: number;
  headers?: Record<string, string>;
}

export interface PiUapProvider {
  name: string;
  baseUrl: string;
  api: 'anthropic-messages';
  apiKey: string;
  models: PiUapModelEntry[];
}

/** Everything the builder needs, resolvable without network or machine state. */
export interface PiUapSource {
  /** Live wire id (the qwen38 profile's model field — the one contract). */
  alias: string;
  /** Per-session context cap (the qwen38 profile's context_window). */
  ctxSession: number;
  /** Client-facing output cap (the proxy tool-turn clamp). */
  maxOutput: number;
  /** Profile name the alias/27B entries pin via the header. */
  profileName: string;
  family27b: { id: string } | null;
  gemma: { id: string; ctx: number; out: number } | null;
  inkling2: { id: string; ctx: number; out: number } | null;
}

export interface PiInstallResult {
  path: string;
  changed: boolean;
  modelCount: number;
  /** Family listings the registry no longer advertises (skipped, fail-closed). */
  skippedFamilies: string[];
}

export interface PiUapStatus {
  modelsConfigured: boolean;
  modelIds: string[];
  baseUrl: string | null;
  mcpConfigured: boolean;
}

// --- source resolution (registry + profiles; no transcription) -------------

function readJson(path: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf-8')) as Record<string, unknown>;
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** Advertises list of one registry family ([] when the family is absent). */
function advertisesOf(registry: Record<string, unknown>, familyKey: string): string[] {
  const models = (registry['models'] as Record<string, unknown> | undefined) ?? {};
  const family = (models[familyKey] as Record<string, unknown> | undefined) ?? {};
  const list = family['advertises'];
  return Array.isArray(list) ? list.filter((a): a is string => typeof a === 'string') : [];
}

/** { model, context_window } from a model profile — the profile is the contract. */
function profileGeometry(path: string, label: string): { model: string; contextWindow: number } {
  const p = readJson(path);
  const model = p?.['model'];
  const ctx = p?.['context_window'];
  if (typeof model !== 'string' || typeof ctx !== 'number') {
    throw new Error(`cannot read model + context_window from ${path} — ${label} profile shape broke; fix the profile before installing the Pi models list`);
  }
  return { model, contextWindow: ctx };
}

/** Resolve the models-list content from the packaged registry + profiles. */
export function resolvePiUapSource(): PiUapSource {
  const root = packageRoot();
  const registry = readJson(join(root, 'config', 'model-registry.json')) ?? {};
  const qwen = profileGeometry(join(root, 'config', 'model-profiles', 'qwen38.json'), 'qwen38');

  const family27b = advertisesOf(registry, 'qwen3.8-27b').includes(FAMILY_27B_PIN)
    ? { id: FAMILY_27B_PIN }
    : null;
  const gemma = advertisesOf(registry, 'gemma-4-31b').includes(FAMILY_GEMMA_PIN)
    ? { id: FAMILY_GEMMA_PIN, ctx: GEMMA_CTX, out: GEMMA_OUT }
    : null;
  let inkling2: PiUapSource['inkling2'] = null;
  if (advertisesOf(registry, 'inkling2').includes(FAMILY_INKLING2_PIN)) {
    const ink = profileGeometry(join(root, 'config', 'model-profiles', 'inkling2.json'), 'inkling2');
    inkling2 = { id: FAMILY_INKLING2_PIN, ctx: ink.contextWindow, out: PROXY_TOOL_TURN_MAX_TOKENS };
  }

  return {
    alias: qwen.model,
    ctxSession: qwen.contextWindow,
    maxOutput: PROXY_TOOL_TURN_MAX_TOKENS,
    profileName: 'qwen38',
    family27b,
    gemma,
    inkling2,
  };
}

// --- builder ----------------------------------------------------------------

/** Build the `uap` provider entry from a resolved source (pure). */
export function buildPiUapProvider(src: PiUapSource): PiUapProvider {
  const models: PiUapModelEntry[] = [
    {
      // The live-alias entry — the canonical listing every sync converges on.
      id: src.alias,
      name: 'Qwen3.8 (UAP local)',
      reasoning: true,
      input: ['text', 'image'],
      contextWindow: src.ctxSession,
      maxTokens: src.maxOutput,
      headers: { [MODEL_PROFILE_HEADER]: src.profileName },
    },
  ];

  if (src.family27b) {
    models.push({
      id: src.family27b.id,
      name: FAMILY_27B_DISPLAY,
      // Same session-sized cap as the alias entry — conservative under every
      // 27B arm's window (the Droid 27B listing's rule).
      reasoning: true,
      input: ['text', 'image'],
      contextWindow: src.ctxSession,
      maxTokens: src.maxOutput,
      headers: { [MODEL_PROFILE_HEADER]: src.profileName },
    });
  }

  if (src.gemma) {
    models.push({
      id: src.gemma.id,
      name: FAMILY_GEMMA_DISPLAY,
      // The arm has no mmproj — text-only — and no profile: client-side caps.
      reasoning: false,
      input: ['text'],
      contextWindow: src.gemma.ctx,
      maxTokens: src.gemma.out,
    });
  }

  if (src.inkling2) {
    models.push({
      id: src.inkling2.id,
      name: FAMILY_INKLING2_DISPLAY,
      // Family vision is dynamic on the basalt arm; the placement gate parks
      // image traffic and auto-switches — advertising vision is honest.
      reasoning: true,
      input: ['text', 'image'],
      contextWindow: src.inkling2.ctx,
      maxTokens: src.inkling2.out,
      headers: { [MODEL_PROFILE_HEADER]: 'inkling2' },
    });
  }

  return {
    name: PI_PROVIDER_NAME,
    baseUrl: PI_UAP_BASE_URL,
    api: 'anthropic-messages',
    apiKey: PI_UAP_API_KEY,
    models,
  };
}

// --- install (merge-safe, idempotent, atomic) -------------------------------

/** Atomic JSON write — a pi session starting now never sees a partial file. */
function atomicWriteJson(path: string, doc: Record<string, unknown>): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.uap-${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(doc, null, 2) + '\n');
  renameSync(tmp, path);
}

/**
 * Converge the `uap` provider in `<agent-dir>/models.json`. Foreign providers
 * are preserved untouched; our entry is rebuilt wholesale (idempotent: no
 * change => the file is left byte-identical).
 */
export function installPiModelsList(agentDir: string, source: PiUapSource = resolvePiUapSource()): PiInstallResult {
  const path = join(agentDir, 'models.json');
  let doc: Record<string, unknown> = {};
  if (existsSync(path)) {
    const parsed = readJson(path);
    if (!parsed) {
      throw new Error(`${path} is not a JSON object — fix or remove it before installing the UAP provider`);
    }
    doc = parsed;
  }

  const rawProviders = doc['providers'];
  const providers = (rawProviders && typeof rawProviders === 'object' && !Array.isArray(rawProviders)
    ? (rawProviders as Record<string, unknown>)
    : {});
  const provider = buildPiUapProvider(source);
  const changed = JSON.stringify(providers[PI_PROVIDER_ID]) !== JSON.stringify(provider);
  if (changed) {
    providers[PI_PROVIDER_ID] = provider;
    doc['providers'] = providers;
    if (!doc['$schema']) doc['$schema'] = 'https://pi.dev/schemas/models.schema.json';
    atomicWriteJson(path, doc);
  }

  const skippedFamilies: string[] = [];
  if (!source.family27b) skippedFamilies.push(FAMILY_27B_PIN);
  if (!source.gemma) skippedFamilies.push(FAMILY_GEMMA_PIN);
  if (!source.inkling2) skippedFamilies.push(FAMILY_INKLING2_PIN);

  return { path, changed, modelCount: provider.models.length, skippedFamilies };
}

/** Converge the UAP MCP router entry in `<agent-dir>/mcp.json` (ours, wholesale). */
export function installPiMcpRouter(agentDir: string): { path: string; changed: boolean } {
  const path = join(agentDir, 'mcp.json');
  let doc: Record<string, unknown> = {};
  if (existsSync(path)) {
    const parsed = readJson(path);
    if (!parsed) {
      throw new Error(`${path} is not a JSON object — fix or remove it before installing the UAP MCP server`);
    }
    doc = parsed;
  }
  const rawServers = doc['mcpServers'];
  const servers = (rawServers && typeof rawServers === 'object' && !Array.isArray(rawServers)
    ? (rawServers as Record<string, unknown>)
    : {});
  const ours: Record<string, unknown> = {
    command: 'uap',
    args: ['mcp-router', 'start'],
    enabled: true,
    description: 'UAP hierarchical MCP router (memory, patterns, tasks, experts)',
  };
  const changed = JSON.stringify(servers[PI_PROVIDER_ID]) !== JSON.stringify(ours);
  if (changed) {
    servers[PI_PROVIDER_ID] = ours;
    doc['mcpServers'] = servers;
    atomicWriteJson(path, doc);
  }
  return { path, changed };
}

// --- status -----------------------------------------------------------------

/** Read-only status for `uap hooks status`/`doctor` (never writes). */
export function readPiUapStatus(agentDir: string): PiUapStatus {
  const modelsDoc = readJson(join(agentDir, 'models.json')) ?? {};
  const providers = (modelsDoc['providers'] as Record<string, unknown> | undefined) ?? {};
  const ours = (providers[PI_PROVIDER_ID] as Record<string, unknown> | undefined) ?? {};
  const modelList = ours['models'];
  const modelIds = Array.isArray(modelList)
    ? modelList
        .map((m) => (m && typeof m === 'object' ? (m as Record<string, unknown>)['id'] : undefined))
        .filter((id): id is string => typeof id === 'string')
    : [];
  const mcpDoc = readJson(join(agentDir, 'mcp.json')) ?? {};
  const servers = (mcpDoc['mcpServers'] as Record<string, unknown> | undefined) ?? {};
  return {
    modelsConfigured: modelIds.length > 0,
    modelIds,
    baseUrl: typeof ours['baseUrl'] === 'string' ? (ours['baseUrl'] as string) : null,
    mcpConfigured: typeof servers[PI_PROVIDER_ID] === 'object' && servers[PI_PROVIDER_ID] !== null,
  };
}

/** Pi agent directory: $PI_CODING_AGENT_DIR or ~/.pi/agent. */
export function piAgentDir(): string {
  return process.env.PI_CODING_AGENT_DIR || join(homedir(), '.pi', 'agent');
}
