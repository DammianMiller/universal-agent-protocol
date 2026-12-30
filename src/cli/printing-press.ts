/**
 * Printing Press integration
 *
 * printingpress.dev is a public, read-only catalog of agent-native CLIs. Each record carries
 * its install command and, when the CLI ships one, an MCP server binary, transports, auth
 * type, and required env vars. This turns a catalog hit into a router-ready `mcpServers`
 * entry so a discovered CLI is usable without hand-editing JSON.
 *
 * Two deliberate boundaries:
 *  - Install commands are rebuilt locally from a validated slug, never taken from the API
 *    response, so a hostile catalog entry cannot inject a command line.
 *  - Required env vars are written as ${VAR} placeholders. The router expands them at load
 *    time (src/mcp-router/config/parser.ts), so no secret value is ever stored in config.
 */

import chalk from 'chalk';
import { spawnSync } from 'child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs';
import { homedir } from 'os';
import { dirname, join } from 'path';
import type { McpServerConfig } from '../mcp-router/types.js';

const API_BASE = 'https://printingpress.dev/api/v1';
const INSTALL_PACKAGE = '@mvanhorn/printing-press-library';
/** Catalog slugs are lowercase path segments; anything else is rejected before use. */
const SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const FETCH_TIMEOUT_MS = 15_000;
const ENV_VAR_PATTERN = /^[A-Z][A-Z0-9_]*$/;

export interface PressSearchOptions {
  query?: string;
  category?: string;
  mcpReady?: string;
  limit?: string;
  json?: boolean;
}

export interface PressInstallOptions {
  yes?: boolean;
  cliOnly?: boolean;
}

export interface PressRegisterOptions {
  config?: string;
  global?: boolean;
  json?: boolean;
}

export interface PressSyncOptions extends PressRegisterOptions {
  query?: string;
  category?: string;
  yes?: boolean;
  limit?: string;
}

interface CliSummary {
  slug: string;
  display_name: string;
  category: string;
  description: string;
  mcp_ready: string;
}

interface CliRecord extends CliSummary {
  command?: string;
  mcp?: {
    binary?: string;
    transports?: string[];
    tool_count?: number;
    auth_type?: string;
    env_vars?: string[];
  };
  requirements?: { auth_type?: string; env_vars?: string[] };
  markdown_url?: string;
}

interface SearchResponse {
  items?: CliSummary[];
  total?: number;
}

function fail(message: string): never {
  console.error(chalk.red(message));
  // Exit rather than throw: an action rejection would print a stack under an expected
  // failure such as an unconfirmed install.
  process.exit(1);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function fetchJson(url: string): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(url, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch (err) {
    fail(`printingpress.dev unreachable: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!response.ok) fail(`printingpress.dev returned HTTP ${response.status} for ${url}`);
  try {
    return await response.json();
  } catch {
    fail(`printingpress.dev returned a non-JSON body for ${url}`);
  }
}

/** Build the install argv ourselves rather than running the catalog's command string. */
export function installArgv(slug: string, cliOnly = false): string[] {
  if (!SLUG_PATTERN.test(slug)) throw new Error(`invalid catalog slug: ${slug}`);
  const args = ['-y', INSTALL_PACKAGE, 'install', slug];
  if (cliOnly) args.push('--cli-only');
  return args;
}

/** Placeholders, not values: the router expands ${VAR} when it loads the config. */
export function placeholderEnv(vars: string[]): Record<string, string> {
  return Object.fromEntries(vars.map((v) => [v, '${' + v + '}']));
}

function requiredVars(record: CliRecord): string[] {
  return (record.mcp?.env_vars ?? record.requirements?.env_vars ?? []).filter(
    (v): v is string => typeof v === 'string' && ENV_VAR_PATTERN.test(v),
  );
}

/** Translate a catalog record into a router server entry. Null when nothing is registrable. */
export function toServerConfig(record: CliRecord): { key: string; config: McpServerConfig } | null {
  const binary = record.mcp?.binary;
  if (!binary || typeof binary !== 'string') return null;
  const transports = Array.isArray(record.mcp?.transports) ? record.mcp.transports : [];
  const config: McpServerConfig = { command: binary, args: [] };
  // stdio is the only transport constructible offline; an http entry needs a URL the catalog
  // does not publish, so stdio wins whenever it is offered.
  if (transports.length > 0 && !transports.includes('stdio')) {
    config.transport = transports.includes('http') ? 'http' : 'sse';
  } else {
    config.transport = 'stdio';
  }
  const vars = requiredVars(record);
  if (vars.length > 0) config.env = placeholderEnv(vars);
  return { key: `${record.slug}-pp`, config };
}

function resolveConfigPath(options: PressRegisterOptions): string {
  if (options.config) return options.config;
  if (options.global) return join(homedir(), '.factory', 'mcp.json');
  // The router reads ./mcp.json last, so it wins over every harness config.
  return join(process.cwd(), 'mcp.json');
}

function readConfigFile(path: string): Record<string, unknown> {
  if (!existsSync(path)) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf-8'));
  } catch {
    fail(`${path} is not valid JSON - refusing to overwrite it`);
  }
  if (!isRecord(parsed)) fail(`${path} must contain a JSON object`);
  if (parsed.mcpServers !== undefined && !isRecord(parsed.mcpServers)) {
    fail(`${path} has a non-object "mcpServers" key - refusing to write`);
  }
  return parsed;
}

/** Write atomically, keeping one timestamped sibling backup of the previous bytes. */
function writeConfigFile(path: string, data: Record<string, unknown>): void {
  if (existsSync(path)) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '');
    try {
      writeFileSync(`${path}.bak-${stamp}`, readFileSync(path));
    } catch {
      /* backup is best-effort; the atomic rename below still protects the target */
    }
  }
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n');
  renameSync(tmp, path);
}

function upsertServers(
  path: string,
  entries: Array<{ key: string; config: McpServerConfig }>,
): number {
  const data = readConfigFile(path);
  const servers = isRecord(data.mcpServers) ? data.mcpServers : {};
  let added = 0;
  for (const { key, config } of entries) {
    if (servers[key]) continue;
    servers[key] = config;
    added += 1;
  }
  data.mcpServers = servers;
  writeConfigFile(path, data);
  return added;
}

function missingEnv(record: CliRecord): string[] {
  return requiredVars(record).filter((v) => !process.env[v]);
}

export async function pressSearch(options: PressSearchOptions = {}): Promise<void> {
  const params = new URLSearchParams();
  if (options.query) params.set('q', options.query);
  if (options.category) params.set('category', options.category);
  if (options.mcpReady) params.set('mcp_ready', options.mcpReady);
  params.set('limit', options.limit ?? '25');
  const body = (await fetchJson(`${API_BASE}/clis?${params}`)) as SearchResponse;
  const items = Array.isArray(body.items) ? body.items : [];
  if (options.json) {
    console.log(JSON.stringify({ total: body.total ?? items.length, items }, null, 2));
    return;
  }
  if (items.length === 0) {
    console.log(chalk.yellow('No CLIs match. Try a broader term: uap pp search slack'));
    return;
  }
  console.log(chalk.bold(`\n${body.total ?? items.length} catalog match(es), showing ${items.length}\n`));
  for (const item of items) {
    const tag =
      item.mcp_ready === 'full'
        ? chalk.green('mcp')
        : item.mcp_ready === 'partial'
          ? chalk.yellow('mcp~')
          : chalk.gray('cli ');
    console.log(`  ${tag} ${chalk.cyan(item.slug.padEnd(26))} ${chalk.gray(item.category)} - ${item.display_name}`);
  }
  console.log(chalk.gray('\n  uap pp show <slug> for install, MCP binary, and required env\n'));
}

export async function pressCategories(options: { json?: boolean } = {}): Promise<void> {
  const body = (await fetchJson(`${API_BASE}/categories`)) as { items?: Array<{ slug: string; title: string; count: number }> };
  const cats = Array.isArray(body.items) ? body.items : [];
  if (options.json) {
    console.log(JSON.stringify({ items: cats }, null, 2));
    return;
  }
  console.log(chalk.bold(`\n${cats.length} catalog categories\n`));
  for (const cat of cats) {
    console.log(`  ${chalk.cyan(String(cat.count).padStart(4))}  ${cat.slug.padEnd(24)} ${chalk.gray(cat.title)}`);
  }
  console.log(chalk.gray('\n  uap pp search --category <slug> to browse one\n'));
}

export async function pressShow(slug: string, options: { json?: boolean } = {}): Promise<void> {
  if (!SLUG_PATTERN.test(slug)) fail(`invalid slug "${slug}" - expected lowercase letters, digits, hyphens`);
  const record = (await fetchJson(`${API_BASE}/clis/${encodeURIComponent(slug)}`)) as CliRecord;
  if (options.json) {
    console.log(JSON.stringify(record, null, 2));
    return;
  }
  console.log(`\n${chalk.bold(record.display_name)} ${chalk.gray(`(${record.slug})`)} - ${record.category}`);
  console.log(`  ${record.description}\n`);
  console.log(`  command    ${record.command ?? chalk.gray('(unknown)')}`);
  console.log(
    `  MCP        ${record.mcp?.binary ?? chalk.gray('none published')} ${chalk.gray(`[${(record.mcp?.transports ?? []).join(', ') || 'no transports'}]`)}`,
  );
  if (record.mcp?.tool_count) console.log(`  tools      ${record.mcp.tool_count}`);
  const vars = requiredVars(record);
  if (vars.length) {
    const missing = missingEnv(record);
    console.log(
      `  env        ${vars.join(', ')}${missing.length ? chalk.yellow(`  (unset: ${missing.join(', ')})`) : chalk.green('  (all set)')}`,
    );
  }
  console.log(`  install    npx ${installArgv(slug).join(' ')}`);
  console.log(`  register   uap pp register ${slug}`);
  if (record.markdown_url) console.log(chalk.gray(`  docs       ${record.markdown_url}\n`));
}

export async function pressInstall(slug: string, options: PressInstallOptions = {}): Promise<void> {
  if (!SLUG_PATTERN.test(slug)) fail(`invalid slug "${slug}" - expected lowercase letters, digits, hyphens`);
  if (!options.yes) {
    fail(`installing runs third-party code from npm. Re-run with --yes to confirm: uap pp install ${slug} --yes`);
  }
  const argv = installArgv(slug, !!options.cliOnly);
  console.log(chalk.cyan(`\nnpx ${argv.join(' ')}\n`));
  const result = spawnSync('npx', argv, { stdio: 'inherit' });
  if (result.error) fail(`could not start npx: ${result.error.message}`);
  if (result.status !== 0) fail(`installer exited ${result.status ?? 'on signal'}`);
  console.log(chalk.green(`\nInstalled ${slug}.`));
  console.log(`  uap pp register ${slug}   add its MCP server to the router config`);
}

export async function pressRegister(slug: string, options: PressRegisterOptions = {}): Promise<void> {
  if (!SLUG_PATTERN.test(slug)) fail(`invalid slug "${slug}" - expected lowercase letters, digits, hyphens`);
  const record = (await fetchJson(`${API_BASE}/clis/${encodeURIComponent(slug)}`)) as CliRecord;
  const entry = toServerConfig(record);
  if (!entry) {
    fail(`${slug} publishes no MCP server (mcp_ready: ${record.mcp_ready}). Install the CLI instead: uap pp install ${slug} --yes`);
  }
  const path = resolveConfigPath(options);
  const added = upsertServers(path, [entry]);
  if (options.json) {
    console.log(JSON.stringify({ path, key: entry.key, added, server: entry.config }, null, 2));
    return;
  }
  console.log(added ? chalk.green(`\nRegistered ${entry.key} in ${path}`) : chalk.yellow(`\n${entry.key} already present in ${path}`));
  const missing = missingEnv(record);
  if (missing.length) {
    console.log(chalk.yellow(`  export ${missing.join('=... ')}=... before starting the router - the config stores placeholders, not values`));
  }
  console.log(chalk.gray('  verify with: uap mcp-router list\n'));
}

export async function pressUnregister(slug: string, options: PressRegisterOptions = {}): Promise<void> {
  if (!SLUG_PATTERN.test(slug)) fail(`invalid slug "${slug}" - expected lowercase letters, digits, hyphens`);
  const key = `${slug}-pp`;
  const path = resolveConfigPath(options);
  const data = readConfigFile(path);
  const servers = isRecord(data.mcpServers) ? data.mcpServers : {};
  if (!servers[key]) {
    console.log(chalk.yellow(`${key} is not in ${path}`));
    return;
  }
  delete servers[key];
  data.mcpServers = servers;
  writeConfigFile(path, data);
  console.log(chalk.green(`Removed ${key} from ${path}`));
}

export async function pressSync(options: PressSyncOptions = {}): Promise<void> {
  const params = new URLSearchParams();
  if (options.query) params.set('q', options.query);
  if (options.category) params.set('category', options.category);
  params.set('mcp_ready', 'full');
  params.set('limit', options.limit ?? '50');
  const body = (await fetchJson(`${API_BASE}/clis?${params}`)) as SearchResponse;
  const items = Array.isArray(body.items) ? body.items : [];
  if (items.length === 0) {
    console.log(chalk.yellow('Nothing MCP-ready matched. Narrow with --category or --query.'));
    return;
  }
  console.log(chalk.bold(`\n${items.length} MCP-ready CLI(s) in scope:`));
  for (const item of items) console.log(`  ${chalk.cyan(item.slug)}`);
  const path = resolveConfigPath(options);
  if (!options.yes) {
    console.log(chalk.yellow(`\nDry run. Re-run with --yes to write up to ${items.length} entries to ${path}`));
    return;
  }
  const entries: Array<{ key: string; config: McpServerConfig }> = [];
  for (const item of items) {
    if (!SLUG_PATTERN.test(item.slug)) continue;
    const record = (await fetchJson(`${API_BASE}/clis/${encodeURIComponent(item.slug)}`)) as CliRecord;
    const entry = toServerConfig(record);
    if (entry) entries.push(entry);
  }
  const added = upsertServers(path, entries);
  console.log(chalk.green(`\nRegistered ${added} new of ${entries.length} resolvable servers in ${path}`));
  console.log(chalk.gray('Binaries still need installing: uap pp install <slug> --yes\n'));
}
