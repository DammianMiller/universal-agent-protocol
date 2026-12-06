/** uap connect — point a local repo at a UAP control plane tenant.
 *
 *  Merges the plane URL + org key into .uap/plane.env (preserving any other
 *  lines), then verifies the key against the plane's /v1/whoami and prints
 *  what the tenant can do. The org key is the plane-side credential that
 *  syndication export/push run under.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import chalk from 'chalk';

export interface ConnectOptions {
  url?: string;
  orgKey?: string;
  repo?: string;
}

const ENV_KEYS = new Set(['UAP_PLANE_URL', 'UAP_PLANE_TOKEN', 'UAP_PLANE_USER_KEY', 'UAP_PLANE_ADMIN_USER_KEY']);

/** Merge KEY=VALUE pairs into .uap/plane.env, preserving unknown lines. */
export function mergePlaneEnv(existing: string, updates: Record<string, string>): string {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const line of existing.split('\n')) {
    const m = line.match(/^([A-Z0-9_]+)=/);
    if (m && ENV_KEYS.has(m[1]) && updates[m[1]] !== undefined) {
      out.push(`${m[1]}=${updates[m[1]]}`);
      seen.add(m[1]);
    } else {
      out.push(line);
    }
  }
  for (const [k, v] of Object.entries(updates)) {
    if (!seen.has(k)) out.push(`${k}=${v}`);
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n') + (existing.endsWith('\n') || existing === '' ? '' : '\n');
}

export async function connectCommand(options: ConnectOptions = {}): Promise<void> {
  const repo = options.repo ?? process.cwd();
  if (!options.url || !options.orgKey) {
    console.error(chalk.red('Usage: uap connect --url <plane-url> --org-key <uapok_…>'));
    process.exitCode = 1;
    return;
  }
  const url = options.url.replace(/\/$/, '');
  const envPath = join(repo, '.uap', 'plane.env');
  const current = existsSync(envPath) ? readFileSync(envPath, 'utf8') : '';
  const updated = mergePlaneEnv(current, { UAP_PLANE_URL: url, UAP_PLANE_TOKEN: options.orgKey });
  if (!existsSync(envPath)) {
    const { mkdirSync } = await import('node:fs');
    mkdirSync(join(repo, '.uap'), { recursive: true });
  }
  writeFileSync(envPath, updated);

  // Verify before claiming success: the key must actually authenticate.
  const res = await fetch(`${url}/v1/whoami`, { headers: { authorization: `Bearer ${options.orgKey}` } });
  const data = (await res.json().catch(() => ({}))) as { scope?: string; agent?: string; capabilities?: string[] };
  if (res.status !== 200) {
    console.error(chalk.red(`✗ the plane rejected this key: ${res.status} ${JSON.stringify(data).slice(0, 160)}`));
    console.error(chalk.dim('  .uap/plane.env was still updated — fix the key and rerun.'));
    process.exitCode = 1;
    return;
  }
  console.log(chalk.green(`✓ connected to ${url}`));
  console.log(`  scope:        ${data.scope}`);
  if (data.agent) console.log(`  org identity: ${data.agent}`);
  const caps = data.capabilities ?? [];
  console.log(`  capabilities: ${caps.length > 0 ? caps.join(', ') : '(none)'}`);
  console.log(chalk.dim('  Next: uap syndicate status, or uap syndicate install to pull plane-directed artifacts.'));
}
