/**
 * Harness integrity events (loss 7 remediation, COMPARISON.md option 7:A).
 *
 * `--dangerously-skip-permissions` bypasses harness hooks BY DESIGN, and a
 * project's harness config files are writable by the very agent they gate.
 * The bwrap sandbox is the compensating control for the highest-risk plane;
 * this module is the telemetry complement: it does not close the hole, it
 * makes its use a RECORDED FACT.
 *
 * Two detections, both advisory:
 *  - skip-permissions relaunches: harness processes visible in `ps` carrying
 *    the gateless flag.
 *  - harness config mutations: sha256 drift on the config files the policy
 *    gate wires into (snapshot in .uap/integrity/, compared at session start).
 *
 * Events append to `.uap/integrity-events.jsonl` and surface as a banner in
 * the session-start injection. Nothing here blocks; a scan failure is
 * fail-open (an unreadable config must not manufacture a violation).
 */
import { createHash } from 'crypto';
import { execFileSync } from 'child_process';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'fs';
import { join } from 'path';

export type IntegrityEventKind = 'harness-config-change' | 'skip-permissions-relaunch';

export interface HarnessIntegrityEvent {
  kind: IntegrityEventKind;
  detail: string;
  at: string;
}

/** The config files the policy gate wires into, per hooks doctor's probes. */
export const HARNESS_CONFIG_FILES = [
  '.claude/settings.json',
  '.claude/settings.local.json',
  '.cursor/hooks.json',
  '.factory/settings.local.json',
  '.codex/config.toml',
  '.uap/omp/settings.json',
] as const;

export const SKIP_PERMISSIONS_FLAG = '--dangerously-skip-permissions';

const SNAPSHOT_REL = join('.uap', 'integrity', 'harness-config.json');
const LEDGER_REL = join('.uap', 'integrity-events.jsonl');

function sha256File(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

/** path (project-relative, posix) -> sha256, for files that exist. */
export function snapshotHarnessConfigs(root: string): Record<string, string> {
  const snap: Record<string, string> = {};
  for (const rel of HARNESS_CONFIG_FILES) {
    const abs = join(root, rel);
    if (!existsSync(abs)) continue;
    try {
      snap[rel] = sha256File(abs);
    } catch {
      // Unreadable (permissions race): omit rather than guess.
    }
  }
  return snap;
}

export interface SnapshotDiff {
  changed: string[];
  added: string[];
  removed: string[];
}

export function diffHarnessSnapshot(
  before: Record<string, string>,
  after: Record<string, string>
): SnapshotDiff {
  const changed: string[] = [];
  const added: string[] = [];
  const removed: string[] = [];
  for (const [path, hash] of Object.entries(after)) {
    if (!(path in before)) added.push(path);
    else if (before[path] !== hash) changed.push(path);
  }
  for (const path of Object.keys(before)) {
    if (!(path in after)) removed.push(path);
  }
  return { changed, added, removed };
}

export interface SkipPermissionsProcess {
  pid: number;
  cmdline: string;
}

/** Parse `ps -eo pid,args` lines; a relaunch carries the gateless flag. */
export function detectSkipPermissionsProcesses(psOutput: string): SkipPermissionsProcess[] {
  const hits: SkipPermissionsProcess[] = [];
  for (const line of psOutput.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const m = /^(\d+)\s+(.*)$/.exec(trimmed);
    if (!m) continue;
    if (m[2].includes(SKIP_PERMISSIONS_FLAG)) {
      hits.push({ pid: Number(m[1]), cmdline: m[2] });
    }
  }
  return hits;
}

/** Live process table, fail-open: an unavailable `ps` yields no hits. */
export function listSkipPermissionsProcesses(): SkipPermissionsProcess[] {
  try {
    const out = execFileSync('ps', ['-eo', 'pid,args'], { encoding: 'utf-8' });
    return detectSkipPermissionsProcesses(out);
  } catch {
    return [];
  }
}

export function formatIntegrityBanner(events: HarnessIntegrityEvent[]): string[] {
  if (events.length === 0) return [];
  const lines = [`⚠ Integrity events recorded (${events.length}):`];
  for (const e of events) {
    lines.push(`    ${e.kind}: ${e.detail}`);
  }
  lines.push('    These are recorded facts, not blocks — the harness allows them by design.');
  return lines;
}

/** Best-effort ledger append; telemetry must never break the session start. */
export function appendIntegrityEvents(root: string, events: HarnessIntegrityEvent[]): void {
  if (events.length === 0) return;
  try {
    const ledger = join(root, LEDGER_REL);
    mkdirSync(join(root, '.uap'), { recursive: true });
    const body = events.map((e) => JSON.stringify(e)).join('\n') + '\n';
    writeFileSync(ledger, body, { flag: 'a' });
  } catch {
    // Unwritable ledger: the banner still shows; telemetry degrades silently.
  }
}

export interface SessionIntegrityScan {
  events: HarnessIntegrityEvent[];
  banner: string[];
}

/**
 * The session-start scan: config drift vs the stored snapshot, plus live
 * gateless-flag processes. Writes the refreshed snapshot so the NEXT session
 * compares against today's state.
 */
export function sessionIntegrityScan(root: string): SessionIntegrityScan {
  const events: HarnessIntegrityEvent[] = [];
  const now = new Date().toISOString();

  const after = snapshotHarnessConfigs(root);
  const snapshotPath = join(root, SNAPSHOT_REL);
  const hadSnapshot = existsSync(snapshotPath);
  let before: Record<string, string> = {};
  try {
    const parsed = JSON.parse(readFileSync(snapshotPath, 'utf-8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      before = parsed as Record<string, string>;
    }
  } catch {
    // Corrupted snapshot: rebuild the baseline rather than fake a violation.
  }
  // A FIRST scan is baseline establishment, not an event — the config files
  // predate the tracker. Only drift from a stored snapshot is a fact.
  const diff = hadSnapshot ? diffHarnessSnapshot(before, after) : { changed: [], added: [], removed: [] };
  if (diff.changed.length > 0) {
    events.push({
      kind: 'harness-config-change',
      detail: `harness config modified since last session: ${diff.changed.join(', ')}`,
      at: now,
    });
  }
  if (diff.added.length > 0) {
    events.push({
      kind: 'harness-config-change',
      detail: `harness config newly tracked: ${diff.added.join(', ')}`,
      at: now,
    });
  }
  if (diff.removed.length > 0) {
    events.push({
      kind: 'harness-config-change',
      detail: `harness config removed since last session: ${diff.removed.join(', ')}`,
      at: now,
    });
  }

  for (const proc of listSkipPermissionsProcesses()) {
    events.push({
      kind: 'skip-permissions-relaunch',
      detail: `pid ${proc.pid} running with ${SKIP_PERMISSIONS_FLAG}: ${proc.cmdline.slice(0, 160)}`,
      at: now,
    });
  }

  // Refresh the snapshot even on violation: the drift event is recorded once.
  try {
    mkdirSync(join(root, '.uap', 'integrity'), { recursive: true });
    writeFileSync(snapshotPath, JSON.stringify(after, null, 2));
  } catch {
    // Unwritable snapshot: every session would re-report the same drift.
  }

  appendIntegrityEvents(root, events);
  return { events, banner: formatIntegrityBanner(events) };
}
