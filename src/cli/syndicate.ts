import chalk from 'chalk';
import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';

/**
 * `uap syndicate` — push local artifacts (memories, patterns, skills, droids,
 * policy packs) to a UAP control plane for judged syndication, watch the
 * queue, and (for a signed-in admin user) sign org/global verdicts off.
 *
 * The plane classifies every pushed entry (the Jev Gate): private/team
 * verdicts apply automatically at team scope; org/global wait for a manual
 * sign-off (`uap syndicate apply`); blocked entries never leave.
 *
 * Push is idempotent by construction: the plane upserts on (org, type, key)
 * and only bumps the version when the payload actually changed.
 */

type SyndicateAction = 'push' | 'status' | 'apply' | 'override' | 'queue';

export interface SyndicateOptions {
  action?: SyndicateAction;
  url?: string;
  token?: string;
  userToken?: string;
  types?: string;
  team?: string;
  repo?: string;
  memoryLimit?: string;
  namespace?: string;
  verdict?: string;
  reason?: string;
  dryRun?: boolean;
  json?: boolean;
}

type PlaneCreds = { url: string; token?: string; userToken?: string; adminToken?: string };

type Artifact = {
  type: 'memory' | 'pattern' | 'skill' | 'droid' | 'policy_pack';
  key: string;
  payload: Record<string, unknown>;
};

/** Parse a .uap/plane.env (KEY=VALUE lines, `#` comments). Fail-soft. */
export function readPlaneEnv(repo: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const candidate of [join(repo, '.uap', 'plane.env'), join(repo, '..', '.uap', 'plane.env')]) {
    if (!existsSync(candidate)) continue;
    try {
      for (const line of readFileSync(candidate, 'utf8').split('\n')) {
        const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
        if (m) out[m[1]] = m[2].trim();
      }
      if (Object.keys(out).length > 0) return out;
    } catch {
      /* unreadable env file — fall through */
    }
  }
  return out;
}

function creds(o: SyndicateOptions): PlaneCreds {
  const env = readPlaneEnv(o.repo ?? process.cwd());
  const url = o.url ?? process.env.UAP_PLANE_URL ?? env.UAP_PLANE_URL;
  if (!url) {
    console.error(chalk.red('No plane URL. Pass --url, set UAP_PLANE_URL, or create .uap/plane.env.'));
    process.exitCode = 1;
    throw new Error('no plane url');
  }
  return {
    url: url.replace(/\/$/, ''),
    token: o.token ?? process.env.UAP_PLANE_TOKEN ?? env.UAP_PLANE_TOKEN,
    userToken:
      o.userToken ?? process.env.UAP_PLANE_USER_KEY ?? env.UAP_PLANE_USER_KEY,
    adminToken:
      process.env.UAP_PLANE_ADMIN_USER_KEY ?? env.UAP_PLANE_ADMIN_USER_KEY,
  };
}

async function planeFetch(
  base: string,
  token: string | undefined,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; data: any }> {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

/** Stable, human-readable registry key from a file path. */
function slug(name: string): string {
  return name.replace(/\.(md|json|txt)$/, '').replace(/[^a-zA-Z0-9._-]+/g, '-').slice(0, 96);
}

/** Recent insight memories from the local short-term store (the same rows
 *  the memory bridge mirrors; lifecycle logs excluded). Fail-soft. */
function collectMemories(repo: string, limit: number): Artifact[] {
  const dbPath = join(repo, 'agents', 'data', 'memory', 'short_term.db');
  if (!existsSync(dbPath)) return [];
  try {
    const db = new Database(dbPath, { readonly: true });
    const rows = db
      .prepare(
        `SELECT content, type, importance, created_at FROM memories
         WHERE type != 'action'
         ORDER BY
           CASE type WHEN 'lesson' THEN 0 WHEN 'decision' THEN 1 WHEN 'goal' THEN 2
                     WHEN 'thought' THEN 3 WHEN 'observation' THEN 4 ELSE 9 END,
           importance DESC, created_at DESC
         LIMIT ?`,
      )
      .all(limit) as Array<{ content: string; type: string; importance: number; created_at: string }>;
    db.close();
    return rows.map((r) => {
      const hash = createHash('sha256').update(r.content).digest('hex').slice(0, 12);
      return {
        type: 'memory' as const,
        key: `mem-${hash}`,
        payload: { content: r.content, memory_type: r.type, importance: r.importance, created_at: r.created_at },
      };
    });
  } catch {
    return [];
  }
}

function collectMarkdownDir(
  repo: string,
  rel: string,
  type: Artifact['type'],
  keyPrefix: string,
  exclude?: (relPath: string) => boolean,
): Artifact[] {
  const dir = join(repo, rel);
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return [];
  const out: Artifact[] = [];
  const walk = (d: string, relBase: string) => {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      const relPath = relBase ? `${relBase}/${entry.name}` : entry.name;
      if (exclude?.(relPath)) continue;
      const full = join(d, entry.name);
      if (entry.isDirectory()) {
        walk(full, relPath);
      } else if (/\.(md|json|txt)$/.test(entry.name)) {
        try {
          out.push({
            type,
            key: `${keyPrefix}-${slug(relPath)}`,
            payload: { content: readFileSync(full, 'utf8'), path: relPath },
          });
        } catch {
          /* unreadable file — skip */
        }
      }
    }
  };
  walk(dir, '');
  return out;
}

function collectSkills(repo: string): Artifact[] {
  const dir = join(repo, '.factory', 'skills');
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return [];
  const out: Artifact[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const skillMd = join(dir, entry.name, 'SKILL.md');
    if (!existsSync(skillMd)) continue;
    try {
      out.push({
        type: 'skill',
        key: `skill-${slug(entry.name)}`,
        payload: { content: readFileSync(skillMd, 'utf8'), path: `.factory/skills/${entry.name}/SKILL.md` },
      });
    } catch {
      /* unreadable — skip */
    }
  }
  return out;
}

/** Collect every syndicable artifact under the repo root. */
export function collectArtifacts(repo: string, types: Set<string>, memoryLimit: number): Artifact[] {
  const out: Artifact[] = [];
  if (types.has('memory')) out.push(...collectMemories(repo, memoryLimit));
  if (types.has('pattern'))
    out.push(
      ...collectMarkdownDir(repo, '.factory/patterns', 'pattern', 'pattern'),
      // index.json lives beside the patterns; push it as the pattern index
    );
  if (types.has('skill')) out.push(...collectSkills(repo));
  if (types.has('droid')) out.push(...collectMarkdownDir(repo, '.factory/droids', 'droid', 'droid'));
  if (types.has('policy'))
    out.push(
      ...collectMarkdownDir(repo, 'policies', 'policy_pack', 'policy', (rel) =>
        rel.startsWith('waivers/') || rel.includes('/waivers/'),
      ),
    );
  return out;
}

async function push(o: SyndicateOptions, c: PlaneCreds): Promise<void> {
  if (!c.userToken) {
    console.error(
      chalk.red(
        'Push needs a USER key (uapuk_…): the plane drafts registry entries on behalf of a person. ' +
          'Pass --user-token, set UAP_PLANE_USER_KEY, or add it to .uap/plane.env.',
      ),
    );
    process.exitCode = 1;
    return;
  }
  const repo = o.repo ?? process.cwd();
  const types = new Set(
    (o.types ?? 'memory,pattern,skill,droid,policy').split(',').map((s) => s.trim()).filter(Boolean),
  );
  const memoryLimit = parseInt(o.memoryLimit ?? '20', 10);
  const artifacts = collectArtifacts(repo, types, memoryLimit);
  if (artifacts.length === 0) {
    console.log(chalk.yellow('Nothing to push — no artifacts found for types: ' + [...types].join(', ')));
    return;
  }
  console.log(chalk.dim(`Collected ${artifacts.length} artifact(s):`));
  const counts = new Map<string, number>();
  for (const a of artifacts) counts.set(a.type, (counts.get(a.type) ?? 0) + 1);
  for (const [t, n] of counts) console.log(`  ${t}: ${n}`);
  if (o.dryRun) {
    for (const a of artifacts) console.log(chalk.dim(`  would push ${a.type}/${a.key}`));
    return;
  }
  let pushed = 0;
  let failed = 0;
  for (const a of artifacts) {
    const body: Record<string, unknown> = { type: a.type, key: a.key, payload: a.payload, state: 'draft' };
    if (o.team) body.team = o.team;
    const { status, data } = await planeFetch(c.url, c.userToken, 'POST', '/v1/namespaces', body);
    if (status === 200 || status === 201) {
      pushed += 1;
      console.log(chalk.green(`  ✓ ${a.type}/${a.key} → ${data.state ?? 'draft'} (v${data.version ?? '?'})`));
    } else {
      failed += 1;
      console.log(chalk.red(`  ✗ ${a.type}/${a.key}: ${status} ${JSON.stringify(data).slice(0, 120)}`));
    }
  }
  console.log(chalk.bold(`Pushed ${pushed}/${artifacts.length}; ${failed} failed.`));
  if (failed > 0) process.exitCode = 1;
  console.log(chalk.dim('The plane now judges these entries (POST /v1/syndication/judge on the plane).'));
}

async function status(o: SyndicateOptions, c: PlaneCreds): Promise<void> {
  const q = await planeFetch(c.url, c.token, 'GET', '/v1/syndication/queue');
  if (q.status !== 200) {
    console.error(chalk.red(`queue: ${q.status} ${JSON.stringify(q.data).slice(0, 200)}`));
    process.exitCode = 1;
    return;
  }
  console.log(chalk.bold('Syndication queue'), chalk.dim(`(${c.url})`));
  console.log(`  pending (never judged): ${q.data.pending}`);
  console.log(`  decided:                ${q.data.decided}`);
  const verdict = o.verdict ? `?verdict=${o.verdict}` : '';
  const d = await planeFetch(c.url, c.token, 'GET', `/v1/syndication/decisions${verdict}`);
  if (d.status !== 200 || !Array.isArray(d.data)) {
    console.log(chalk.dim('  (decision log unreadable)'));
    return;
  }
  const byStatus = new Map<string, number>();
  for (const row of d.data) byStatus.set(row.status, (byStatus.get(row.status) ?? 0) + 1);
  for (const [s, n] of byStatus) console.log(`  ${s}: ${n}`);
  const show = d.data.slice(0, 20);
  for (const row of show) {
    const signer = row.applied_by ? ` by ${row.applied_by}` : '';
    console.log(
      `  ${row.status.padEnd(15)} ${String(row.verdict).padEnd(8)} ${row.type}/${row.key}${signer}`,
    );
  }
  const waiting = d.data.filter((r: any) => r.status === 'pending_signoff');
  if (waiting.length > 0) {
    console.log(chalk.yellow(`\n  ${waiting.length} entr(ies) await a human sign-off: uap syndicate apply <namespace-id>`));
  }
}

async function apply(o: SyndicateOptions, c: PlaneCreds): Promise<void> {
  if (!o.namespace) {
    console.error(chalk.red('Usage: uap syndicate apply <namespace-id>'));
    process.exitCode = 1;
    return;
  }
  // The sign-off is a signed-in admin user; push may run as a member, but the
  // person applying must hold the org admin role — hence a separate key.
  const signer = c.adminToken ?? c.userToken;
  if (!signer) {
    console.error(chalk.red('Sign-off needs a signed-in admin USER key (uapuk_…), never an org key.'));
    process.exitCode = 1;
    return;
  }
  const { status, data } = await planeFetch(c.url, signer, 'POST', '/v1/syndication/apply', {
    namespace: o.namespace,
  });
  if (status === 200) {
    console.log(chalk.green(`✓ applied: ${data.type}/${data.key} (${data.verdict}, status=${data.status}, signed by ${data.applied_by})`));
  } else {
    console.error(chalk.red(`✗ ${status}: ${JSON.stringify(data).slice(0, 200)}`));
    process.exitCode = 1;
  }
}

async function override(o: SyndicateOptions, c: PlaneCreds): Promise<void> {
  if (!o.namespace || !o.verdict) {
    console.error(chalk.red('Usage: uap syndicate override <namespace-id> <private|team|org|global|blocked> --reason "why"'));
    process.exitCode = 1;
    return;
  }
  if (!c.token && !c.userToken) {
    console.error(chalk.red('Override needs a token with syndication:override (an org admin key).'));
    process.exitCode = 1;
    return;
  }
  const { status, data } = await planeFetch(c.url, c.token ?? c.userToken, 'POST', '/v1/syndication/override', {
    namespace: o.namespace,
    verdict: o.verdict,
    reason: o.reason ?? 'operator override via uap syndicate',
  });
  if (status === 200) {
    console.log(chalk.green(`✓ overridden: ${data.type}/${data.key} → ${data.verdict} (was ${data.overridden_from})`));
  } else {
    console.error(chalk.red(`✗ ${status}: ${JSON.stringify(data).slice(0, 200)}`));
    process.exitCode = 1;
  }
}

async function queue(o: SyndicateOptions, c: PlaneCreds): Promise<void> {
  // Trigger a judge run (needs syndication:judge — an org admin key).
  const { status, data } = await planeFetch(c.url, c.token, 'POST', '/v1/syndication/judge', {
    limit: parseInt(o.memoryLimit ?? '50', 10),
  });
  if (status !== 200) {
    console.error(chalk.red(`judge: ${status} ${JSON.stringify(data).slice(0, 200)}`));
    process.exitCode = 1;
    return;
  }
  console.log(chalk.bold(`Judged ${data.judged} entr(ies)`), chalk.dim(`llm_used=${data.llm_used} floor_blocked=${data.floor_blocked}`));
  for (const [v, n] of Object.entries(data.verdicts ?? {}) as Array<[string, number]>) {
    if (n > 0) console.log(`  ${v}: ${n}`);
  }
}

export async function syndicateCommand(
  action: SyndicateAction,
  options: SyndicateOptions = {},
): Promise<void> {
  const c = creds(options);
  switch (action) {
    case 'push':
      await push(options, c);
      break;
    case 'status':
      await status(options, c);
      break;
    case 'apply':
      await apply(options, c);
      break;
    case 'override':
      await override(options, c);
      break;
    case 'queue':
      await queue(options, c);
      break;
    default:
      console.error(chalk.red(`unknown syndicate action: ${action}`));
      process.exitCode = 1;
  }
}
