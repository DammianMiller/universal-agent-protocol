import { spawnSync } from 'child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';

/**
 * Shared store for ops incidents (`.uap/incidents/` at the MAIN checkout root).
 *
 * An incident is declared when something went wrong with real consequences
 * (e.g. a bad push rewrote shared history). The Post Incident Review policy
 * gates ship actions while an incident is open and unreviewed, forcing the
 * root-cause -> preventive-policy -> validation loop before the team moves on.
 */

export interface Incident {
  id: string;
  title: string;
  declaredAt: string;
  source: string;
  /** Grace window (minutes) during which corrective pushes are still allowed. */
  graceMinutes?: number;
  closedAt?: string;
}

export const INCIDENTS_DIR = '.uap/incidents';
export const REQUIRED_REVIEW_SECTIONS = [
  '## Root cause',
  '## Preventive policy',
  '## Validation against this incident',
] as const;
const PLACEHOLDER_MARK = '<<fill';

export function mainRepoRoot(): string {
  if (process.env.UAP_REPO_ROOT) return process.env.UAP_REPO_ROOT;
  const r = spawnSync('git', ['rev-parse', '--git-common-dir'], { encoding: 'utf8' });
  if (r.status === 0 && r.stdout.trim()) {
    const p = r.stdout.trim();
    return join(process.cwd(), p, '..');
  }
  return process.cwd();
}

export function incidentsDir(root?: string): string {
  return join(root ?? mainRepoRoot(), INCIDENTS_DIR);
}

function openPath(root?: string): string {
  return join(incidentsDir(root), 'open.json');
}

export function readOpenIncidents(root?: string): Incident[] {
  const p = openPath(root);
  if (!existsSync(p)) return [];
  try {
    const parsed = JSON.parse(readFileSync(p, 'utf8'));
    return Array.isArray(parsed) ? (parsed as Incident[]) : [];
  } catch {
    return [];
  }
}

function writeOpenIncidents(incidents: Incident[], root?: string): void {
  const dir = incidentsDir(root);
  mkdirSync(dir, { recursive: true });
  writeFileSync(openPath(root), JSON.stringify(incidents, null, 2) + '\n');
}

export function declareIncident(
  title: string,
  source = 'manual',
  graceMinutes = 120,
  root?: string
): Incident {
  const incident: Incident = {
    id: `inc-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    title,
    declaredAt: new Date().toISOString(),
    source,
    graceMinutes,
  };
  const open = readOpenIncidents(root);
  open.push(incident);
  writeOpenIncidents(open, root);
  return incident;
}

export function closeIncident(id: string, root?: string): boolean {
  const open = readOpenIncidents(root);
  const idx = open.findIndex((i) => i.id === id);
  if (idx === -1) return false;
  const [closed] = open.splice(idx, 1);
  writeOpenIncidents(open, root);
  const dir = incidentsDir(root);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'closed.json'),
    JSON.stringify([...readClosedIncidents(root), { ...closed, closedAt: new Date().toISOString() }], null, 2) + '\n'
  );
  return true;
}

export function readClosedIncidents(root?: string): Incident[] {
  const p = join(incidentsDir(root), 'closed.json');
  if (!existsSync(p)) return [];
  try {
    const parsed = JSON.parse(readFileSync(p, 'utf8'));
    return Array.isArray(parsed) ? (parsed as Incident[]) : [];
  } catch {
    return [];
  }
}

export function reviewPath(id: string, root?: string): string {
  return join(incidentsDir(root), `${id}-review.md`);
}

function sectionBody(content: string, heading: string): string {
  const idx = content.indexOf(heading);
  if (idx === -1) return '';
  const rest = content.slice(idx + heading.length);
  const next = rest.indexOf('\n## ');
  const body = (next === -1 ? rest : rest.slice(0, next)).trim();
  return body;
}

/**
 * A review satisfies the policy only when all three required sections exist
 * with real content — placeholder text from the scaffold does not count.
 */
export function reviewIsComplete(id: string, root?: string): boolean {
  const p = reviewPath(id, root);
  if (!existsSync(p)) return false;
  let content: string;
  try {
    content = readFileSync(p, 'utf8');
  } catch {
    return false;
  }
  for (const heading of REQUIRED_REVIEW_SECTIONS) {
    const body = sectionBody(content, heading);
    if (!body || body.includes(PLACEHOLDER_MARK)) return false;
  }
  return true;
}

/**
 * Incidents blocking ship actions: open, past their grace window, without a
 * complete review. Grace-protected incidents are corrective-push allowances.
 */
export function blockingIncidents(now = Date.now(), root?: string): Array<Incident & { reason: string }> {
  const blocked: Array<Incident & { reason: string }> = [];
  for (const incident of readOpenIncidents(root)) {
    if (reviewIsComplete(incident.id, root)) continue;
    const graceMin = incident.graceMinutes ?? 120;
    const graceMs = graceMin * 60_000;
    const elapsed = now - new Date(incident.declaredAt).getTime();
    if (elapsed <= graceMs) continue;
    blocked.push({ ...incident, reason: 'no complete post-incident review' });
  }
  return blocked;
}

export const REVIEW_TEMPLATE = (id: string, title: string): string =>
  `# Post-incident review: ${id}

Incident: ${title}
Declared: see open.json

## Root cause

<<fill in what actually went wrong, with evidence (commands, refs, diff)

## Preventive policy

<<fill in the new or updated UAP policy/check that prevents recurrence, and where it is enforced

## Validation against this incident

<<fill in how you tested that the new policy WOULD have caught this incident
`;
