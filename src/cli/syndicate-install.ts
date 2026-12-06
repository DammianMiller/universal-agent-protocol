/** uap syndicate install — the local consumer side of syndication.
 *
 *  Consumes GET /v1/syndication/export?width=… (org/global/team share
 *  bundle, signed-off entries only) and installs each artifact where the
 *  local tooling reads it: skill → .factory/skills/<slug>/SKILL.md,
 *  droid → .factory/droids/, policy_pack → policies/ (never waivers/),
 *  pattern → .factory/patterns/ (+ index.json), memory → long-term store.
 *
 *  Every written file is sha256-hashed into .uap/syndication/last-install.json
 *  so a later run can prove fidelity (export hash == disk hash) and
 *  idempotence (a second install changes 0 files unless --force).
 */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import chalk from 'chalk';
import { readPlaneEnv } from './syndicate.js';
import { installMemory, registerPattern, sha256, targetFor, type Entry } from './syndicate-install-targets.js';

export interface InstallOptions {
  url?: string;
  token?: string;
  width?: string;
  types?: string;
  repo?: string;
  dryRun?: boolean;
  force?: boolean;
}

type Installed = { type: string; key: string; path: string | null; sha256: string | null; action: 'installed' | 'unchanged' | 'stored' };

const WIDTHS = new Set(['team', 'org', 'global']);

/** Union of the local pattern index and the pushed index payload, by file
 *  name. Returns the merged JSON text, or null when either side is not a
 *  parseable index with a patterns array. */
function mergePatternIndex(rel: string, payload: string): string | null {
  try {
    const localPath = join(repo(), rel);
    const incoming = JSON.parse(payload) as { patterns?: { file?: string }[] };
    const local = existsSync(localPath)
      ? (JSON.parse(readFileSync(localPath, 'utf8')) as { patterns?: { file?: string }[] })
      : { patterns: [] };
    if (!Array.isArray(incoming.patterns) || !Array.isArray(local.patterns)) return null;
    const have = new Set(local.patterns.map((p) => p.file));
    const merged = [...local.patterns, ...incoming.patterns.filter((p) => !have.has(p.file))];
    return JSON.stringify({ ...incoming, patterns: merged }, null, 2) + '\n';
  } catch {
    return null;
  }
}

let repoRoot = process.cwd();
function repo(): string {
  return repoRoot;
}

export async function installCommand(options: InstallOptions = {}): Promise<void> {
  const repo = options.repo ?? process.cwd();
  repoRoot = repo;
  const env = readPlaneEnv(repo);
  const url = (options.url ?? process.env.UAP_PLANE_URL ?? env.UAP_PLANE_URL)?.replace(/\/$/, '');
  const token = options.token ?? process.env.UAP_PLANE_TOKEN ?? env.UAP_PLANE_TOKEN;
  if (!url || !token) {
    console.error(chalk.red('Install needs the plane URL and an org key: run `uap connect` first (or pass --url/--token).'));
    process.exitCode = 1;
    return;
  }
  const width = options.width ?? 'global';
  if (!WIDTHS.has(width)) {
    console.error(chalk.red(`width must be one of ${[...WIDTHS].join(', ')}`));
    process.exitCode = 1;
    return;
  }
  // 'policy' is the user-facing name; the plane's registry type is policy_pack.
  const wanted = new Set(
    (options.types ?? 'skill,droid,policy,pattern,memory')
      .split(',').map((s) => s.trim()).filter(Boolean)
      .map((t) => (t === 'policy' ? 'policy_pack' : t)),
  );
  const res = await fetch(`${url}/v1/syndication/export?width=${width}`, {
    headers: { authorization: `Bearer ${token}` },
  });
  const data = (await res.json().catch(() => ({}))) as { entries?: Entry[] };
  if (res.status !== 200 || !Array.isArray(data.entries)) {
    console.error(chalk.red(`export: ${res.status} ${JSON.stringify(data).slice(0, 200)}`));
    process.exitCode = 1;
    return;
  }
  const entries = data.entries.filter((e) => wanted.has(e.type));
  if (entries.length === 0) {
    console.log(chalk.yellow(`Nothing to install at width ${width} for types: ${[...wanted].join(', ')}`));
    return;
  }

  const receipt: { timestamp: string; url: string; width: string; installed: Installed[] } = {
    timestamp: new Date().toISOString(),
    url,
    width,
    installed: [],
  };
  let changed = 0;
  let refused = 0;
  for (const entry of entries) {
    if (entry.type === 'memory') {
      if (options.dryRun) {
        console.log(chalk.dim(`  would store memory ${entry.key}`));
        continue;
      }
      const r = await installMemory(repo, entry);
      receipt.installed.push({ type: entry.type, key: entry.key, path: null, sha256: null, action: r.stored ? 'stored' : 'unchanged' });
      console.log(chalk.green(`  ✓ memory ${entry.key} → long-term store`));
      continue;
    }
    const isIndex = entry.type === 'pattern' && (entry.key === 'pattern-index' || entry.key.endsWith('index'));
    const target = isIndex ? join(repo, '.factory', 'patterns', 'index.json') : targetFor(repo, entry);
    if (!target) {
      refused += 1;
      console.log(chalk.yellow(`  ⚠ ${entry.type}/${entry.key}: no safe install target — skipped`));
      continue;
    }
    const content = typeof entry.payload.content === 'string' ? entry.payload.content : '';
    if (!options.dryRun) mkdirSync(dirname(target), { recursive: true });
    const rel = target.slice(repo.length + 1);
    // The pattern index is shared ground: it is pushed as an artifact AND
    // maintained locally by registerPattern. Overwriting it would clobber
    // locally registered patterns — merge by file name instead.
    if (isIndex) {
      if (options.dryRun) {
        console.log(chalk.dim(`  would merge ${rel} (${entry.key})`));
        continue;
      }
      const merged = mergePatternIndex(rel, content);
      if (merged === null) {
        refused += 1;
        console.log(chalk.yellow(`  ⚠ ${entry.type}/${entry.key}: unreadable index payload — skipped`));
        continue;
      }
      const before = existsSync(target) ? readFileSync(target, 'utf8') : null;
      const row: Installed = { type: entry.type, key: entry.key, path: rel, sha256: sha256(merged), action: before === merged ? 'unchanged' : 'installed' };
      if (row.action === 'installed') {
        writeFileSync(target, merged);
        changed += 1;
        console.log(chalk.green(`  ✓ ${entry.type}/${entry.key} → ${rel} (merged)`));
      } else {
        console.log(chalk.dim(`  = ${entry.type}/${entry.key} already merged (${rel})`));
      }
      receipt.installed.push(row);
      continue;
    }
    const onDisk = existsSync(target) && statSync(target).isFile() ? readFileSync(target, 'utf8') : null;
    if (!options.force && onDisk !== null && sha256(onDisk) === sha256(content)) {
      receipt.installed.push({ type: entry.type, key: entry.key, path: rel, sha256: sha256(content), action: 'unchanged' });
      console.log(chalk.dim(`  = ${entry.type}/${entry.key} already installed (${rel})`));
      continue;
    }
    if (options.dryRun) {
      console.log(chalk.dim(`  would write ${rel} (${entry.key})`));
      continue;
    }
    writeFileSync(target, content);
    if (entry.type === 'pattern') registerPattern(repo, rel.split('/').pop()!, content);
    receipt.installed.push({ type: entry.type, key: entry.key, path: rel, sha256: sha256(content), action: 'installed' });
    changed += 1;
    console.log(chalk.green(`  ✓ ${entry.type}/${entry.key} → ${rel}`));
  }
  if (options.dryRun) {
    console.log(chalk.dim('Dry run — nothing written.'));
    return;
  }
  const receiptPath = join(repo, '.uap', 'syndication', 'last-install.json');
  mkdirSync(dirname(receiptPath), { recursive: true });
  writeFileSync(receiptPath, JSON.stringify(receipt, null, 2) + '\n');
  console.log(chalk.bold(`Installed ${changed} file(s), ${receipt.installed.length - changed} unchanged, ${refused} refused.`));
  console.log(chalk.dim(`Receipt: ${receiptPath}`));
}
