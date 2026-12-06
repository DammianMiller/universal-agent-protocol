/** Install targets for syndicated artifacts: deterministic path derivation,
 *  safety guards (never into policies/waivers, never escaping the repo),
 *  pattern-index registration, and provenance-marked memory import. */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentContextConfig } from '../types/index.js';
import { loadUapConfig } from '../utils/config-loader.js';
import { storeLongTerm } from '../memory/long-term.js';

export type Entry = {
  type: string;
  key: string;
  payload: Record<string, unknown>;
  decision?: { verdict?: string; confidence?: number; decided_by?: string };
};

export function sha256(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

/** Path guards: always inside the repo, never into policies/waivers. */
export function safeTarget(repo: string, rel: string): string | null {
  if (!rel || rel.includes('..') || rel.startsWith('/')) return null;
  if (rel.startsWith('waivers/') || rel.includes('/waivers/')) return null;
  return join(repo, rel);
}

export function targetFor(repo: string, entry: Entry): string | null {
  const payloadPath = typeof entry.payload.path === 'string' ? entry.payload.path : '';
  switch (entry.type) {
    case 'skill': {
      // key skill-<slug> → .factory/skills/<slug>/SKILL.md when the payload
      // lacks a path (defensive: pushed skills always carry one).
      const name = payloadPath ? payloadPath.split('/')[2] : entry.key.replace(/^skill-/, '');
      if (!name) return null;
      return safeTarget(repo, `.factory/skills/${name}/SKILL.md`);
    }
    case 'droid':
      return payloadPath ? safeTarget(repo, `.factory/${payloadPath}`) : null;
    case 'policy_pack':
      return payloadPath ? safeTarget(repo, `policies/${payloadPath}`) : null;
    case 'pattern':
      return payloadPath ? safeTarget(repo, `.factory/patterns/${payloadPath}`) : null;
    default:
      return null;
  }
}

/** Append an imported pattern to .factory/patterns/index.json (best effort —
 *  a missing or unreadable index still installs the pattern file). */
export function registerPattern(repo: string, file: string, content: string): void {
  const indexPath = join(repo, '.factory', 'patterns', 'index.json');
  try {
    const title = content.match(/^#\s+(.+)$/m)?.[1] ?? file;
    const index = JSON.parse(readFileSync(indexPath, 'utf8'));
    if (!Array.isArray(index.patterns)) return;
    if (index.patterns.some((p: { file?: string }) => p.file === file)) return;
    const nextId = index.patterns.reduce((max: number, p: { id?: number }) => Math.max(max, p.id ?? 0), 0) + 1;
    index.patterns.push({
      id: nextId,
      file,
      title,
      abbreviation: file.replace(/\.md$/, '').slice(0, 16),
      category: 'Imported',
      keywords: ['syndicated'],
    });
    writeFileSync(indexPath, JSON.stringify(index, null, 2) + '\n');
  } catch {
    /* no index or unreadable — the pattern file itself is still installed */
  }
}

/** Import a memory into the long-term store, provenance-marked: imported
 *  memories are tagged and prefixed so recall can always tell plane-directed
 *  knowledge from locally earned knowledge. */
export async function installMemory(
  repo: string,
  entry: Entry,
): Promise<{ stored: boolean }> {
  const content = typeof entry.payload.content === 'string' ? entry.payload.content : '';
  const config: AgentContextConfig = loadUapConfig(repo) ?? {
    version: '1.0.0',
    project: { name: 'project', defaultBranch: 'main' },
  };
  const marked = `[syndicated from uapcp ${entry.key}] ${content}`;
  const result = await storeLongTerm(config, {
    content: marked,
    type: 'observation',
    importance: typeof entry.payload.importance === 'number' ? entry.payload.importance : 5,
    tags: ['syndicated', `plane:${entry.key}`],
    project: config.project?.name ?? 'unknown',
  });
  return { stored: result.stored };
}
