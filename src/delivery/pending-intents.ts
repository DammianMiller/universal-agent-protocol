/**
 * Pending edit intents (plan D1, 2026-07-13)
 *
 * When the delivery-enforcement gate blocks a direct source edit, the
 * autoroute hook records the edit\'s ACTUAL content (old/new strings or full
 * file content) to `.uap/pending-deliver.jsonl`. `uap deliver --pending
 * <file>` replays those intents DETERMINISTICALLY — exact-anchor replacement,
 * no model involved — then the caller runs the project gates as usual. A
 * mismatched anchor fails loudly (the tree moved since the intent was
 * recorded); nothing is ever fuzzily applied.
 *
 * Replay is REPLAY-ONCE (2026-07-18): an intent that applies (or is detected
 * as already applied) is CONSUMED — removed from the pending log and archived
 * to `.uap/pending-deliver.applied.jsonl`. Before this, every replay run
 * re-scanned the full log and re-applied any intent whose anchor still
 * matched; for insertion-style edits (old_string surviving as a prefix of
 * new_string) that duplicated the inserted hunk on EVERY run — observed
 * 2026-07-18 as a 4x-duplicated block from one intent replayed by
 * hook-detached + manual runs. Stale-anchor skips stay in the log so they
 * remain loudly visible.
 */

import { existsSync, lstatSync, readFileSync } from 'fs';
import { randomUUID } from 'crypto';
import { join, resolve, relative, isAbsolute, dirname, basename } from 'path';
import { detectRungs, tierOf } from './verifier-ladder.js';
import { protectedWritePathReason } from './applier.js';
import { pendingWebFallbackCoverage } from './pending-web-verification.js';
import {
  acquirePendingQueueLock, PendingQueueLockHealthError, type PendingQueueLockRelease,
} from './pending-queue-lock.js';
import {
  atomicWriteSecure, atomicWriteSecurePreserved, closeSecureTarget, linkSecureFile, openSecureTarget,
  readSecureFile, removeSecureFile,
  sameIdentity, secureErrorIdentity, secureWriteReplacement, writeSecureTarget, type SecureIdentity, type SecureTarget,
} from './descriptor-fs.js';

export interface PendingIntent {
  ts: number;
  tool: string;
  file_path: string;
  hint?: string;
  edit?: { old_string?: string; new_string?: string; content?: string };
}

export interface PendingApplyResult {
  applied: Array<{ file: string; ts: number; kind: 'replace' | 'write' }>;
  skipped: Array<{ file: string; ts: number; reason: string }>;
  /** Existing-file intents the refusal policy declined (2026-12-09): the
   * target already exists and no required fast gate can verify the result,
   * so the replay applied NOTHING and kept every original — the shape that
   * would otherwise destroy a working artifact the way run
   * 20261208T121550-1f4954 destroyed a working index.html. */
  refusedUnverified: Array<{ file: string; ts: number; reason: string }>;
  /** In-memory revert set: the original bytes of every EXISTING file an
   * applied intent overwrote or edited, plus the absolute paths of files
   * this replay created. Process-lifetime only — the caller must run its
   * post-apply gates and call revertAppliedFiles on failure, or the failed
   * writes stay in the tree (the exact destruction mechanism of the run
   * above). */
  revert: {
    modified: Array<{ abs: string; rel: string; root: string; bytes: Buffer; identity: SecureIdentity; producedBytes: Buffer | null }>;
    created: string[];
    createdIdentities: Array<{ abs: string; rel: string; root: string; identity: SecureIdentity; producedBytes: Buffer | null }>;
  };
  /** When opts.deferConsumption: the intents this replay would consume, per
   * pending log, NOT yet removed from the logs. Commit with
   * commitPendingIntents once the post-apply gates PASS; on failure drop
   * them — the intents stay pending and re-runnable. */
  deferredCommit?: Array<{ logRoot: string; intents: PendingIntent[] }>;
}

const PENDING_LOG = '.uap/pending-deliver.jsonl';
const APPLIED_LOG = '.uap/pending-deliver.applied.jsonl';

/**
 * An intent plus the log it was read from. The pending log lives at the repo
 * level the DELIVERY GATE was enforcing, while a deliver mission's projectRoot
 * can sit deeper (a crate inside a monorepo). Observed live (run
 * 20261006T042017): the mission prescribed replaying
 * `.uap/pending-deliver.jsonl`, the intents lived at the MONOREPO root's
 * `.uap/`, and a crate-rooted lookup found nothing — the executor then
 * hand-wrote a broken 19KB replacement for content that was already recorded.
 */
export interface RootedIntent {
  root: string;
  intent: PendingIntent;
}

/**
 * When `.git` is a file (a linked git worktree containing `gitdir: ...`),
 * resolve the main repository root that owns the worktree. Returns null for
 * regular `.git` directories or malformed files.
 */
export function resolveWorktreeMainRoot(gitPath: string): string | null {
  try {
    if (!existsSync(gitPath) || !lstatSync(gitPath).isFile()) return null;
    const raw = readFileSync(gitPath, 'utf-8').trim();
    const m = /^gitdir:\s*(.+)$/im.exec(raw);
    if (!m) return null;
    const gitdir = resolve(dirname(gitPath), m[1].trim());
    const commondirPath = join(gitdir, 'commondir');
    if (existsSync(commondirPath)) {
      const commonRel = readFileSync(commondirPath, 'utf-8').trim();
      if (commonRel) {
        const commonGitDir = resolve(gitdir, commonRel);
        return dirname(commonGitDir);
      }
    }
    const wtMatch = /^(.*)[/\\]\.git[/\\]worktrees[/\\][^/\\]+$/.exec(gitdir);
    return wtMatch ? resolve(wtMatch[1]) : null;
  } catch {
    return null;
  }
}

/**
 * Directories from projectRoot up to (and including) the git root whose
 * `.uap/pending-deliver.jsonl` exists. Closest first. For linked git worktrees
 * (`.git` file), also includes the owning main repository root so intents
 * recorded at the hook's repo root remain discoverable from inside a worktree.
 */
export function pendingLogRoots(projectRoot: string): string[] {
  const start = resolve(projectRoot);
  const roots: string[] = [];
  let dir = start;
  let foundGit = false;
  for (let hops = 0; hops < 16; hops++) {
    if (existsSync(join(dir, PENDING_LOG))) roots.push(dir);
    const gitPath = join(dir, '.git');
    if (existsSync(gitPath)) {
      foundGit = true;
      const mainRoot = resolveWorktreeMainRoot(gitPath);
      if (mainRoot && !roots.includes(mainRoot) && existsSync(join(mainRoot, PENDING_LOG))) {
        roots.push(mainRoot);
      }
      break; // the git root is the boundary
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  // No git boundary anywhere in reach (review X5/arch F5): the climb was about
  // to walk straight out of the project into unrelated ancestors — $HOME/.uap
  // pending logs from OTHER projects would merge into this run's replay set.
  // Keep only the project root's own log; crossing repos is the git boundary's
  // job, and there is none.
  if (!foundGit) return roots.filter((r) => r === start);
  return roots;
}

interface QueueRecord {
  /** Original bytes, including a present newline and any carriage return. */
  raw: Buffer;
  intent?: PendingIntent;
}

/** Scan JSONL without a Latin-1 round trip; malformed records retain raw bytes. */
function* queueRecords(raw: Buffer): Generator<QueueRecord> {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  for (let start = 0; start < raw.length;) {
    const newline = raw.indexOf(0x0a, start);
    const end = newline < 0 ? raw.length : newline;
    const next = newline < 0 ? raw.length : newline + 1;
    let intent: PendingIntent | undefined;
    try {
      const parsed = JSON.parse(decoder.decode(raw.subarray(start, end)).trim()) as PendingIntent;
      if (parsed && typeof parsed.file_path === 'string') intent = parsed;
    } catch { /* malformed and non-UTF-8 records remain byte-exact */ }
    yield { raw: raw.subarray(start, next), ...(intent ? { intent } : {}) };
    start = next;
  }
}

/** Parse one log file into intents (tolerating garbage lines). */
function parseIntentsFile(root: string, rel: string): PendingIntent[] {
  const raw = readSecureFile(root, rel);
  if (!raw) return [];
  const intents: PendingIntent[] = [];
  for (const record of queueRecords(raw)) {
    if (record.intent) intents.push(record.intent);
  }
  return intents;
}

/**
 * Read all recorded intents, oldest first, merging every pending log from
 * projectRoot up to the git root and deduping identical intents recorded at
 * more than one level. Unparseable lines are ignored.
 */
export function readPendingIntents(projectRoot: string): PendingIntent[] {
  const seen = new Set<string>();
  const merged: PendingIntent[] = [];
  const rooted: RootedIntent[] = [];
  for (const root of pendingLogRoots(projectRoot)) {
    for (const intent of parseIntentsFile(root, PENDING_LOG)) {
      const key = intentKey(intent);
      if (seen.has(key)) continue;
      seen.add(key);
      rooted.push({ root, intent });
    }
  }
  rooted.sort((a, b) => a.intent.ts - b.intent.ts);
  for (const r of rooted) merged.push(r.intent);
  return merged;
}

/**
 * The archived (already-applied) intents, newest last, from every log level —
 * the restore source for a mission that prescribes recorded content the tree
 * has since clobbered (see prescribed-replay.ts).
 */
export function readAppliedIntents(projectRoot: string): RootedIntent[] {
  const seen = new Set<string>();
  const out: RootedIntent[] = [];
  let dir = resolve(projectRoot);
  const visited = new Set<string>();
  const collectFrom = (d: string): void => {
    if (visited.has(d)) return;
    visited.add(d);
    if (!existsSync(join(d, APPLIED_LOG))) return;
    for (const intent of parseIntentsFile(d, APPLIED_LOG)) {
      const key = intentKey(intent);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ root: d, intent });
    }
  };
  for (let hops = 0; hops < 16; hops++) {
    collectFrom(dir);
    const gitPath = join(dir, '.git');
    if (existsSync(gitPath)) {
      const mainRoot = resolveWorktreeMainRoot(gitPath);
      if (mainRoot) collectFrom(mainRoot);
      break;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return out;
}

/** Stable identity for consume-filtering (ts + file + exact edit content). */
function intentKey(i: PendingIntent): string {
  return JSON.stringify({ ts: i.ts, file_path: i.file_path, edit: i.edit ?? null });
}

interface QueueSuffixOrder {
  /** Offset within the suffix after QueueCurrent/QueueGeneration.bytes. */
  offset: number;
  order: number;
}

interface QueueCurrent {
  /** Null means the transaction removed the pathname. */
  identity: SecureIdentity | null;
  bytes: Buffer;
  /** Chronological position among inode generations; the original is zero. */
  order: number;
  suffixOrders?: QueueSuffixOrder[];
}

interface QueueGeneration {
  identity: SecureIdentity;
  bytes: Buffer;
  quarantine: string;
  order: number;
  suffixOrders?: QueueSuffixOrder[];
  /** Validated suffix retained after its quarantine pathname is removed. */
  suffix?: Buffer;
  validatedBytes?: Buffer;
  cleaned?: boolean;
  /** Possible bases for a displaced complete file, longest prefix first. */
  displacedPrefixes?: Buffer[];
}

interface QueueFileSnapshot {
  before: Buffer | null;
  identity: SecureIdentity | null;
  /** Present after the first replacement/removal, including partial failures. */
  current?: QueueCurrent;
  generations: QueueGeneration[];
  nextOrder: number;
}

interface PendingConsumptionSnapshot {
  root: string;
  pending: QueueFileSnapshot;
  applied: QueueFileSnapshot;
}

function compareRootPaths(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function captureQueueFile(root: string, rel: string): QueueFileSnapshot {
  const target = openSecureTarget(root, rel);
  if (!target) return { before: null, identity: null, generations: [], nextOrder: 1 };
  try {
    return {
      before: target.bytes, identity: target.identity, generations: [], nextOrder: 1,
    };
  } finally { closeSecureTarget(target); }
}

function currentQueueFile(snapshot: QueueFileSnapshot): QueueCurrent {
  return snapshot.current ?? {
    identity: snapshot.identity,
    bytes: snapshot.before ?? Buffer.alloc(0),
    order: 0,
  };
}

function preservedQueueName(rel: string): string {
  return join(dirname(rel), `.${basename(rel)}.replaced-${process.pid}-${randomUUID()}`);
}

function recordQueueGeneration(
  snapshot: QueueFileSnapshot, current: QueueCurrent, rel: string,
  release: PendingQueueLockRelease,
): QueueGeneration | null {
  release.assertHealthy();
  if (!current.identity) return null;
  const bytes = Buffer.from(current.bytes);
  const generation: QueueGeneration = {
    identity: current.identity,
    bytes,
    quarantine: preservedQueueName(rel),
    order: current.order,
    suffixOrders: current.suffixOrders?.map((marker) => ({ ...marker })),
    validatedBytes: bytes,
  };
  snapshot.generations.push(generation);
  return generation;
}

function preserveQueueGeneration(
  root: string, rel: string, snapshot: QueueFileSnapshot, current: QueueCurrent,
  release: PendingQueueLockRelease,
): void {
  const generation = recordQueueGeneration(snapshot, current, rel, release);
  if (!generation) return;
  try {
    linkSecureFile(root, rel, generation.quarantine, generation.identity);
  } catch (error) {
    snapshot.generations.pop();
    throw error;
  }
}

/** Replace one queue generation while retaining the actual inode moved aside. */
function writeQueueFile(
  root: string, rel: string, snapshot: QueueFileSnapshot, bytes: Buffer,
  release: PendingQueueLockRelease, current = currentQueueFile(snapshot),
): void {
  const generation = recordQueueGeneration(snapshot, current, rel, release);
  let installed = false;
  try {
    const replacement = atomicWriteSecurePreserved(
      root, rel, bytes, current.identity, generation?.quarantine ?? '',
    );
    snapshot.current = { identity: replacement, bytes: Buffer.from(bytes), order: snapshot.nextOrder };
    snapshot.nextOrder += 1;
    installed = true;
    release.assertHealthy();
  } catch (error) {
    const replacement = secureWriteReplacement(error);
    const moved = (error as { secureMoved?: unknown }).secureMoved === true;
    const preservedPath = (error as { securePreservedPath?: unknown }).securePreservedPath;
    const displacedPath = (error as { secureDisplacedPath?: unknown }).secureDisplacedPath;
    const displacedIdentity = secureErrorIdentity(error, 'secureDisplacedIdentity');
    if (generation && displacedIdentity && typeof displacedPath === 'string' && displacedPath) {
      // Rollback restored the current inode, which may already contain an older
      // append. The displaced writer is a later generation, not a replacement
      // for that current inode's position in the chronology.
      snapshot.generations.pop();
      const restored = captureQueueFile(root, rel);
      const restoredBytes = restored.before ?? Buffer.alloc(0);
      const candidates = [restoredBytes, current.bytes, snapshot.before ?? Buffer.alloc(0)]
        .filter((candidate, index, all) => all.findIndex((other) => other.equals(candidate)) === index)
        .sort((a, b) => b.length - a.length);
      const displacedOrder = snapshot.nextOrder;
      const postDisplacedOrder = displacedOrder + 1;
      snapshot.nextOrder += 2;
      snapshot.generations.push({
        identity: displacedIdentity,
        bytes: restoredBytes,
        quarantine: displacedPath,
        order: displacedOrder,
        displacedPrefixes: candidates,
      });
      snapshot.current = {
        ...current,
        suffixOrders: [
          ...current.suffixOrders ?? [],
          {
            offset: Math.max(0, restoredBytes.length - current.bytes.length),
            order: postDisplacedOrder,
          },
        ],
      };
    } else {
      if (generation && moved && typeof preservedPath === 'string' && preservedPath) {
        generation.quarantine = preservedPath;
      }
      if (generation && !moved && !installed) snapshot.generations.pop();
      if (replacement) {
        snapshot.current = { identity: replacement, bytes: Buffer.from(bytes), order: snapshot.nextOrder };
        snapshot.nextOrder += 1;
      } else if (generation && moved) {
        snapshot.current = { identity: null, bytes: Buffer.alloc(0), order: snapshot.nextOrder };
        snapshot.nextOrder += 1;
      } else if (!installed) {
        // Pre-replacement failure or a completed rollback leaves the current
        // inode at its original chronological position.
        snapshot.current = current;
      }
    }
    throw error;
  }
}

/** Remove one queue generation while retaining its inode until ownership settles. */
function removeQueueFile(
  root: string, rel: string, snapshot: QueueFileSnapshot,
  release: PendingQueueLockRelease, current = currentQueueFile(snapshot),
): void {
  if (!current.identity) {
    snapshot.current = { identity: null, bytes: Buffer.alloc(0), order: current.order };
    return;
  }
  preserveQueueGeneration(root, rel, snapshot, current, release);
  removeSecureFile(root, rel, current.identity);
  snapshot.current = { identity: null, bytes: Buffer.alloc(0), order: snapshot.nextOrder };
  snapshot.nextOrder += 1;
  release.assertHealthy();
}

class QueueGenerationChangedError extends Error {}

function cleanupQueueGenerations(
  snapshot: QueueFileSnapshot, root: string, retainForRecovery = true,
): string[] {
  const errors: string[] = [];
  for (const generation of snapshot.generations) {
    if (generation.cleaned) continue;
    try {
      removeSecureFile(root, generation.quarantine, generation.identity, {
        expectedBytes: generation.validatedBytes ?? generation.bytes,
      });
      // Recovery retains the validated suffix, not a reference to a deleted
      // pathname. Failed unlinks stay readable and are retried from disk.
      generation.cleaned = true;
    } catch (error) {
      if ((error as { queueGenerationChanged?: unknown }).queueGenerationChanged === true) {
        throw new QueueGenerationChangedError(
          `queue generation changed during cleanup: ${generation.quarantine}`,
          { cause: error },
        );
      }
      errors.push(`${generation.quarantine} cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (!retainForRecovery && errors.length === 0) snapshot.generations = [];
  return errors;
}

function discardConsumptionPreservation(snapshots: readonly PendingConsumptionSnapshot[]): void {
  for (const snapshot of snapshots) {
    // Ordinary cleanup failures leave extra evidence and do not roll back a
    // committed queue. Growth is different: never unlink a late intent after
    // reporting success; QueueGenerationChangedError retains it and fails loud.
    cleanupQueueGenerations(snapshot.pending, snapshot.root, false);
    cleanupQueueGenerations(snapshot.applied, snapshot.root, false);
  }
}

function validateUnchangedQueueFile(root: string, rel: string, snapshot: QueueFileSnapshot): void {
  const expected = currentQueueFile(snapshot);
  if (!expected.identity) return;
  const current = captureQueueFile(root, rel);
  const bytes = current.before ?? Buffer.alloc(0);
  if (!current.identity || !sameIdentity(current.identity, expected.identity)) {
    throw new Error('identity changed before queue rollback');
  }
  if (!bytes.subarray(0, expected.bytes.length).equals(expected.bytes)) {
    throw new Error('content changed before queue rollback');
  }
}

function appendOrderedSuffix(
  target: Array<{ order: number; bytes: Buffer }>, baseOrder: number, bytes: Buffer,
  markers: readonly QueueSuffixOrder[] | undefined,
): void {
  let cursor = 0;
  let order = baseOrder;
  for (const marker of [...markers ?? []].sort((a, b) => a.offset - b.offset)) {
    const offset = Math.max(cursor, Math.min(marker.offset, bytes.length));
    if (offset > cursor) {
      target.push({ order, bytes: bytes.subarray(cursor, offset) });
      cursor = offset;
    }
    order = marker.order;
  }
  if (cursor < bytes.length) target.push({ order, bytes: bytes.subarray(cursor) });
}

/** Reconcile all inode generations, retaining every later append exactly once. */
function reconcileQueueFile(
  root: string, rel: string, snapshot: QueueFileSnapshot, release: PendingQueueLockRelease,
): void {
  if (!snapshot.current && snapshot.generations.length === 0) {
    validateUnchangedQueueFile(root, rel, snapshot);
    return;
  }
  const cleanupOrRetry = (): boolean => {
    try {
      const cleanupErrors = cleanupQueueGenerations(snapshot, root);
      if (cleanupErrors.length > 0) throw new Error(cleanupErrors.join('; '));
    } catch (error) {
      if (error instanceof QueueGenerationChangedError) return true;
      throw error;
    }
    return false;
  };
  const maxPasses = 8;
  for (let pass = 0; pass < maxPasses; pass += 1) {
    release.assertHealthy();
    const expected = currentQueueFile(snapshot);
    const current = captureQueueFile(root, rel);
    const currentBytes = current.before ?? Buffer.alloc(0);
    if (expected.identity) {
      if (current.identity ? !sameIdentity(current.identity, expected.identity) : snapshot.generations.length === 0) {
        throw new Error('identity changed after lock ownership loss');
      }
    }
    if (!expected.identity && snapshot.before !== null && current.identity) {
      throw new Error('identity changed after lock ownership loss');
    }
    // An originally absent generation may be recreated by a later appender.
    // Its complete contents are a later suffix, not a prefix.
    const currentBase = expected.identity ? expected.bytes : Buffer.alloc(0);
    if (current.identity && !currentBytes.subarray(0, currentBase.length).equals(currentBase)) {
      throw new Error('content changed after lock ownership loss');
    }

    const suffixes: Array<{ order: number; bytes: Buffer }> = [];
    for (const generation of snapshot.generations) {
      // A failed pre-rename attempt leaves the pathname and quarantine on the
      // same inode and chronological position. Read that suffix only once.
      if (
        current.identity && generation.order === expected.order
        && sameIdentity(current.identity, generation.identity)
      ) continue;
      let suffix: Buffer;
      if (generation.cleaned) {
        if (!generation.suffix) throw new Error('cleaned queue generation has no validated suffix');
        suffix = generation.suffix;
      } else {
        const preserved = captureQueueFile(root, generation.quarantine);
        const preservedBytes = preserved.before ?? Buffer.alloc(0);
        if (!preserved.identity || !sameIdentity(preserved.identity, generation.identity)) {
          throw new Error(`preserved queue identity unavailable: ${generation.quarantine}`);
        }
        if (generation.displacedPrefixes) {
          const prefix = generation.displacedPrefixes.find((candidate) =>
            preservedBytes.subarray(0, candidate.length).equals(candidate),
          );
          suffix = prefix ? preservedBytes.subarray(prefix.length) : preservedBytes;
        } else {
          if (!preservedBytes.subarray(0, generation.bytes.length).equals(generation.bytes)) {
            throw new Error(`preserved queue content changed: ${generation.quarantine}`);
          }
          suffix = preservedBytes.subarray(generation.bytes.length);
        }
        // Cache only the validated suffix. Until cleanup succeeds, later passes
        // reread the inode so an old-descriptor append is never discarded.
        generation.suffix = suffix;
        generation.validatedBytes = preservedBytes;
      }
      appendOrderedSuffix(suffixes, generation.order, suffix, generation.suffixOrders);
    }
    if (current.identity) {
      appendOrderedSuffix(
        suffixes, expected.order, currentBytes.subarray(currentBase.length), expected.suffixOrders,
      );
    }
    suffixes.sort((a, b) => a.order - b.order);
    const restored = Buffer.concat([
      snapshot.before ?? Buffer.alloc(0), ...suffixes.map((suffix) => suffix.bytes),
    ]);
    const desiredAbsent = snapshot.before === null && restored.length === 0;
    if (desiredAbsent && !current.identity) {
      if (cleanupOrRetry()) continue;
      return;
    }
    if (!desiredAbsent && current.identity && currentBytes.equals(restored)) {
      if (cleanupOrRetry()) continue;
      return;
    }
    const actualCurrent: QueueCurrent = {
      identity: current.identity, bytes: currentBase, order: expected.order,
      suffixOrders: expected.suffixOrders,
    };
    if (desiredAbsent) removeQueueFile(root, rel, snapshot, release, actualCurrent);
    else writeQueueFile(root, rel, snapshot, restored, release, actualCurrent);
    // A successful write can still be followed by ownership loss. Loop after
    // each mutation so a later generation is reconciled before returning.
  }
  const retained = snapshot.generations.filter((generation) => !generation.cleaned)
    .map((generation) => generation.quarantine);
  throw new Error(
    `queue reconciliation exceeded ${maxPasses} passes; preserved generations retained: ${retained.join(', ') || 'none'}`,
  );
}

/** Restore one log pair; health failures transfer control to reacquired recovery. */
function restoreConsumption(
  snapshot: PendingConsumptionSnapshot, release: PendingQueueLockRelease,
): string[] {
  const errors: string[] = [];
  for (const [name, rel, file] of [
    ['pending', PENDING_LOG, snapshot.pending],
    ['applied archive', APPLIED_LOG, snapshot.applied],
  ] as const) {
    try { reconcileQueueFile(snapshot.root, rel, file, release); }
    catch (error) {
      if (error instanceof PendingQueueLockHealthError) throw error;
      errors.push(`${name} restore failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return errors;
}

const consumptionFailureSnapshots = new WeakMap<Error, PendingConsumptionSnapshot>();

/** Add recovery context without discarding structured surviving-inode evidence. */
function queueRecoveryFailure(failure: Error, context: string): Error {
  const wrapped = new Error(failure.message + '; ' + context, { cause: failure });
  for (const key of [
    'secureMoved', 'secureReplacement', 'securePreservedPath',
    'secureDisplacedPath', 'secureDisplacedIdentity', 'restorationError',
  ]) {
    const value = Reflect.get(failure, key) as unknown;
    if (value !== undefined) Reflect.set(wrapped, key, value);
  }
  return wrapped;
}

/** Reacquire every root in commit order and retry if recovery itself loses a guard. */
function restoreConsumptionAfterOwnershipLoss(
  snapshots: PendingConsumptionSnapshot[],
): string[] {
  const ordered = [...new Map(snapshots.map((snapshot) => [snapshot.root, snapshot])).values()]
    .sort((a, b) => compareRootPaths(a.root, b.root));
  if (ordered.length === 0) return [];
  let lastErrors: string[] = [];
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const releases: PendingQueueLockRelease[] = [];
    const errors: string[] = [];
    lastErrors = errors;
    try {
      for (const snapshot of ordered) {
        releases.push(acquirePendingQueueLock(join(snapshot.root, PENDING_LOG)));
      }
    } catch (error) {
      errors.push(`recovery lock acquisition failed: ${error instanceof Error ? error.message : String(error)}`);
      for (const release of releases.reverse()) {
        try { release(); } catch { /* retain the acquisition failure */ }
      }
      return errors;
    }

    let retry = false;
    for (const [index, snapshot] of ordered.entries()) {
      try {
        for (const held of releases) held.assertHealthy();
        const restoreErrors = restoreConsumption(snapshot, releases[index]);
        errors.push(...restoreErrors.map((message) => `${snapshot.root}: ${message}`));
      } catch (error) {
        if (error instanceof PendingQueueLockHealthError) {
          retry = true;
          break;
        }
        errors.push(`${snapshot.root} recovery failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    for (const release of releases.reverse()) {
      try { release(); } catch (error) {
        if (error instanceof PendingQueueLockHealthError) retry = true;
        else errors.push(`recovery lock release failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (!retry) return errors;
    if (attempt === 2) errors.push('queue recovery repeatedly lost lock ownership');
  }
  return lastErrors;
}
function retainedPendingBytes(before: Buffer | null, consumed: PendingIntent[]): Buffer {
  if (!before) return Buffer.alloc(0);
  const counts = new Map<string, number>();
  for (const intent of consumed) counts.set(intentKey(intent), (counts.get(intentKey(intent)) ?? 0) + 1);
  const retained: Buffer[] = [];
  for (const record of queueRecords(before)) {
    let consume = false;
    if (record.intent) {
      const key = intentKey(record.intent);
      const count = counts.get(key) ?? 0;
      if (count > 0) { consume = true; counts.set(key, count - 1); }
    }
    if (!consume) retained.push(record.raw);
  }
  return Buffer.concat(retained);
}

function queueOwnershipLost(release: PendingQueueLockRelease): boolean {
  try { release.assertHealthy(); return false; } catch { return true; }
}

/** Archive before atomically removing pending records under the queue lock. */
function consumeIntentsLocked(
  root: string, consumed: PendingIntent[], release: PendingQueueLockRelease,
): PendingConsumptionSnapshot {
  release.assertHealthy();
  const snapshot: PendingConsumptionSnapshot = {
    root,
    pending: captureQueueFile(root, PENDING_LOG),
    applied: captureQueueFile(root, APPLIED_LOG),
  };
  try {
    release.assertHealthy();
    const archive = Buffer.from(consumed.map((i) => JSON.stringify({ ...i, applied_at: Date.now() })).join('\n') + '\n');
    const beforeArchive = snapshot.applied.before ?? Buffer.alloc(0);
    const separator = beforeArchive.length > 0 && beforeArchive[beforeArchive.length - 1] !== 0x0a
      ? Buffer.from('\n')
      : Buffer.alloc(0);
    writeQueueFile(root, APPLIED_LOG, snapshot.applied,
      Buffer.concat([beforeArchive, separator, archive]), release);
    release.assertHealthy();
    writeQueueFile(root, PENDING_LOG, snapshot.pending,
      retainedPendingBytes(snapshot.pending.before, consumed), release);
    release.assertHealthy();
  } catch (error) {
    const failure = error instanceof Error ? error : new Error(String(error));
    consumptionFailureSnapshots.set(failure, snapshot);
    if (!queueOwnershipLost(release)) {
      let recoveryFailure: Error | null = null;
      try {
        const restoreErrors = restoreConsumption(snapshot, release);
        if (restoreErrors.length > 0) {
          if (!queueOwnershipLost(release)) {
            recoveryFailure = queueRecoveryFailure(failure, restoreErrors.join('; '));
          }
        } else {
          consumptionFailureSnapshots.delete(failure);
        }
      } catch (restoreError) {
        if (!queueOwnershipLost(release)) {
          recoveryFailure = queueRecoveryFailure(
            failure, restoreError instanceof Error ? restoreError.message : String(restoreError),
          );
        }
      }
      if (recoveryFailure) {
        // The immediate rollback did not complete. Transfer the same failed
        // snapshot to the wrapped error so the caller can reacquire and retry.
        consumptionFailureSnapshots.set(recoveryFailure, snapshot);
        consumptionFailureSnapshots.delete(failure);
        throw recoveryFailure;
      }
    }
    // A healthy completed rollback deletes this entry. Any remaining entry
    // transfers the full failed-root snapshot to reacquired recovery.
    throw failure;
  }
  return snapshot;
}


/**
 * Deterministically apply the recorded intents for `file` (or every file when
 * omitted). Replace-intents require the old_string to match EXACTLY ONCE in
 * the current content; content-intents overwrite the file whole (that is what
 * the blocked Write would have done). Multiple intents for one file apply in
 * recorded order, so a sequence of blocked Edits replays faithfully.
 *
 * Intents are read from EVERY pending log between projectRoot and the git
 * root (see pendingLogRoots) — the delivery gate records at the level it was
 * enforcing, which may be above a mission's projectRoot.
 *
 * Applied (and detected-already-applied) intents are consumed from the log
 * they were read from — replay is idempotent across runs. Stale-anchor and
 * pre-D1 skips are NOT consumed: they stay visible until an operator resolves
 * or clears them.
 */
export function applyPendingIntents(
  projectRoot: string,
  file?: string,
  opts?: { deferConsumption?: boolean; refuseUnverifiedReplace?: boolean },
): PendingApplyResult {
  const root = resolve(projectRoot);
  const canonicalPath = (value: string): string => value.replace(/\\/g, '/');
  const wanted = file ? resolve(root, canonicalPath(file)) : null;
  const result: PendingApplyResult = {
    applied: [],
    skipped: [],
    refusedUnverified: [],
    revert: { modified: [], created: [], createdIdentities: [] },
  };
  const consumedByRoot = new Map<string, PendingIntent[]>();
  const absoluteIntentPath = (logRoot: string, intent: PendingIntent): string => {
    const recordedPath = canonicalPath(intent.file_path);
    return isAbsolute(recordedPath) ? resolve(recordedPath) : resolve(logRoot, recordedPath);
  };

  // Merged oldest-first across levels, so a lower log cannot reorder history.
  const rooted: RootedIntent[] = [];
  const snapshotOccurrences = new Map<string, RootedIntent[]>();
  for (const logRoot of pendingLogRoots(root)) {
    for (const intent of parseIntentsFile(logRoot, PENDING_LOG)) {
      const key = intentKey(intent);
      const occurrences = snapshotOccurrences.get(key);
      if (occurrences) {
        occurrences.push({ root: logRoot, intent });
        continue;
      }
      snapshotOccurrences.set(key, [{ root: logRoot, intent }]);
      rooted.push({ root: logRoot, intent });
    }
  }
  rooted.sort((a, b) => a.intent.ts - b.intent.ts);

  // Existing targets need either a REAL required fast gate or complete
  // bounded JavaScript/HTML fallback coverage. A mixed queue with even one
  // unverifiable replacement is refused before ANY file is written.
  if (opts?.refuseUnverifiedReplace) {
    const absOf = (ri: RootedIntent): string => absoluteIntentPath(ri.root, ri.intent);
    const replays = rooted.filter((ri) => ri.intent.edit && (!wanted || resolve(absOf(ri)) === wanted));
    const existing = replays.filter((ri) => existsSync(absOf(ri)));
    const gateByDirectory = new Map<string, boolean>();
    const hasFastGate = (abs: string): boolean => {
      const start = dirname(abs);
      const cached = gateByDirectory.get(start);
      if (cached !== undefined) return cached;
      let dir = start;
      for (let hops = 0; hops < 16; hops++) {
        try {
          if (detectRungs(dir).some((r) => r.required && tierOf(r) === 'fast')) {
            gateByDirectory.set(start, true);
            return true;
          }
        } catch {
          /* detection failure at this level = keep walking */
        }
        if (dir === root) break;
        const parent = dirname(dir);
        if (parent === dir) break;
        dir = parent;
      }
      gateByDirectory.set(start, false);
      return false;
    };
    const ungated = existing.filter((ri) => !hasFastGate(absOf(ri)));
    if (ungated.length > 0) {
      const coverage = pendingWebFallbackCoverage(ungated.map(absOf));
      if (!coverage.complete) {
        for (const ri of replays) {
          result.refusedUnverified.push({
            file: relative(root, absOf(ri)),
            ts: ri.intent.ts,
            reason: `unverified replacement refused — ${coverage.reason}; original kept (register a required fast gate, or re-run with --allow-unverified-replace)`,
          });
        }
        return result;
      }
    }
  }

  const markConsumed = (intent: PendingIntent): void => {
    for (const occurrence of snapshotOccurrences.get(intentKey(intent)) ?? []) {
      const bucket = consumedByRoot.get(occurrence.root) ?? [];
      bucket.push(occurrence.intent);
      consumedByRoot.set(occurrence.root, bucket);
    }
  };

  /**
   * Deterministic replay gets the SAME write protections the model's writes
   * get (review X1, CRITICAL): a planted `.uap/pending-deliver.jsonl` line
   * previously landed its content in `.git/hooks/`, `.github/workflows/` or
   * through a symlinked path with zero review, because replay used raw
   * writeFileSync with only a lexical containment bound. Replay is the
   * STRONGER trust case, not a weaker one — nothing looked at these bytes.
   */
  const replayWriteRefusal = (rel: string): string | null => {
    const reason = protectedWritePathReason(rel);
    return reason ? `protected path — ${reason}` : null;
  };

  const targets = new Map<string, SecureTarget>();
  const identityTargets = new Map<string, SecureTarget>();
  const targetFor = (abs: string, rel: string, create: boolean): SecureTarget | null => {
    const existing = targets.get(abs);
    if (existing) return existing;
    const target = openSecureTarget(root, rel, create);
    if (!target) return null;
    const identityKey = `${target.identity.dev}:${target.identity.ino}`;
    const priorIdentity = identityTargets.get(identityKey);
    if (priorIdentity) {
      targets.set(abs, priorIdentity);
      closeSecureTarget(target);
      return priorIdentity;
    }
    identityTargets.set(identityKey, target);
    targets.set(abs, target);
    if (target.created) {
      result.revert.created.push(abs);
      result.revert.createdIdentities.push({ abs, rel, root, identity: target.identity, producedBytes: null });
    } else {
      result.revert.modified.push({ abs, rel, root, bytes: Buffer.from(target.bytes), identity: target.identity, producedBytes: null });
    }
    return target;
  };
  const unsafeTargetReason = (error: unknown): string => {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ELOOP') return 'target is a symlink or symlinked ancestor; outside project root and internal aliases are refused';
    if (code === 'ENOTDIR') return 'target ancestor is not a directory or is a symlinked directory; outside project root and internal aliases are refused';
    return `unsafe target: ${error instanceof Error ? error.message : String(error)}`;
  };
  const closeTargets = (): void => {
    for (const target of new Set(targets.values())) {
      try { closeSecureTarget(target); } catch { /* already closed */ }
    }
  };

  try {
    for (const { root: logRoot, intent } of rooted) {
      const abs = absoluteIntentPath(logRoot, intent);
      if (wanted && resolve(abs) !== wanted) continue;
      const rel = canonicalPath(relative(root, abs));
      if (rel.startsWith('..') || isAbsolute(rel)) {
        result.skipped.push({ file: intent.file_path, ts: intent.ts, reason: 'outside project root' });
        continue;
      }
      const refusal = replayWriteRefusal(rel);
      if (refusal) {
        result.skipped.push({ file: rel, ts: intent.ts, reason: refusal });
        continue;
      }
      const edit = intent.edit;
      if (!edit || (typeof edit.content !== 'string' && typeof edit.old_string !== 'string')) {
        result.skipped.push({ file: rel, ts: intent.ts, reason: 'no replayable content recorded (pre-D1 intent)' });
        continue;
      }
      if (typeof edit.content === 'string') {
        let target: SecureTarget | null;
        try { target = targetFor(abs, rel, true); } catch (error) {
          result.skipped.push({ file: rel, ts: intent.ts, reason: unsafeTargetReason(error) });
          continue;
        }
        if (!target) throw new Error(`could not create replay target: ${rel}`);
        if (!target.created && target.bytes.toString('utf-8') === edit.content) {
          result.skipped.push({ file: rel, ts: intent.ts, reason: 'already applied (content identical)' });
          markConsumed(intent);
          continue;
        }
        writeSecureTarget(target, edit.content);
        result.applied.push({ file: rel, ts: intent.ts, kind: 'write' });
        markConsumed(intent);
        continue;
      }
      let target: SecureTarget | null;
      try { target = targetFor(abs, rel, false); } catch (error) {
        result.skipped.push({ file: rel, ts: intent.ts, reason: unsafeTargetReason(error) });
        continue;
      }
      if (!target) {
        result.skipped.push({ file: rel, ts: intent.ts, reason: 'file does not exist' });
        continue;
      }
      const current = target.bytes.toString('utf-8');
      const oldStr = String(edit.old_string);
      const newStr = String(edit.new_string ?? '');
      if (newStr && newStr.includes(oldStr) && current.includes(newStr)) {
        result.skipped.push({ file: rel, ts: intent.ts, reason: 'already applied (new content present)' });
        markConsumed(intent);
        continue;
      }
      const count = current.split(oldStr).length - 1;
      if (count !== 1) {
        result.skipped.push({
          file: rel,
          ts: intent.ts,
          reason: count === 0 ? 'anchor not found (tree moved since intent was recorded)' : `anchor matches ${count} times (need exactly 1)`,
        });
        continue;
      }
      writeSecureTarget(target, current.replace(oldStr, newStr));
      result.applied.push({ file: rel, ts: intent.ts, kind: 'replace' });
      markConsumed(intent);
    }
    // Capture the final replay-produced bytes before closing targets so a
    // concurrent same-inode edit during verification is never overwritten
    // by rollback and a concurrent write to a created file is never deleted.
    const producedByAbs = new Map<string, Buffer>();
    for (const [abs, target] of targets) producedByAbs.set(abs, target.bytes);
    for (const m of result.revert.modified) {
      const produced = producedByAbs.get(m.abs);
      if (produced !== undefined) m.producedBytes = produced;
    }
    for (const c of result.revert.createdIdentities) {
      const produced = producedByAbs.get(c.abs);
      if (produced !== undefined) c.producedBytes = produced;
    }
  } catch (error) {
    const rolledBack = revertAppliedFiles(result.revert);
    throw new Error(`pending apply failed; rolled back ${rolledBack.restored} modified and ${rolledBack.removed} created file(s): ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    closeTargets();
  }

  if (opts?.deferConsumption) {
    // Hand the caller the intents instead of removing them from the logs:
    // consumption is only correct AFTER the post-apply verification passes
    // (commitPendingIntents). On failure the caller drops them — the intents
    // stay pending and the replay stays re-runnable.
    result.deferredCommit = [...consumedByRoot].map(([logRoot, intents]) => ({ logRoot, intents }));
  } else {
    try {
      commitPendingIntents([...consumedByRoot].map(([logRoot, intents]) => ({ logRoot, intents })));
    } catch (error) {
      if (isPendingQueueCommittedError(error)) throw error;
      const rolledBack = revertAppliedFiles(result.revert);
      const failure = error instanceof Error ? error : new Error(String(error));
      const wrapped = new Error(
        `pending queue commit failed; rolled back ${rolledBack.restored} modified and ${rolledBack.removed} created file(s): ${failure.message}`,
        { cause: error },
      );
      for (const key of [
        'secureMoved', 'secureReplacement', 'securePreservedPath',
        'secureDisplacedPath', 'secureDisplacedIdentity', 'restorationError',
        'quarantinePath', 'queueGenerationChanged',
      ] as const) {
        const value = Reflect.get(error as object, key) as unknown;
        if (value !== undefined) Reflect.set(wrapped, key, value);
      }
      throw wrapped;
    }
  }
  return result;
}

/**
 * Commit every root as one reversible queue transaction. Locks are acquired in
 * path order and retained until all roots commit or every earlier root is
 * restored, so a later failure cannot consume only a prefix of the replay.
 */
export function isPendingQueueCommittedError(error: unknown): boolean {
  return typeof error === 'object' && error !== null
    && Reflect.get(error, 'pendingQueueCommitted') === true;
}

export function commitPendingIntents(
  deferred: NonNullable<PendingApplyResult['deferredCommit']>,
): void {
  const merged = new Map<string, PendingIntent[]>();
  for (const { logRoot, intents } of deferred) {
    if (intents.length === 0) continue;
    merged.set(logRoot, [...(merged.get(logRoot) ?? []), ...intents]);
  }
  const roots = [...merged.keys()].sort(compareRootPaths);
  const releases: PendingQueueLockRelease[] = [];
  try {
    for (const logRoot of roots) releases.push(acquirePendingQueueLock(join(logRoot, PENDING_LOG)));
  } catch (error) {
    for (const release of releases.reverse()) {
      try { release(); } catch { /* preserve the acquisition failure */ }
    }
    throw error;
  }

  const committed: PendingConsumptionSnapshot[] = [];
  let operationFailure: Error | null = null;
  let ownershipLost = false;
  try {
    for (const [index, logRoot] of roots.entries()) {
      // A different root's dead holder invalidates the transaction before this
      // root writes anything, not only when that earlier root is released.
      for (const held of releases) held.assertHealthy();
      const intents = merged.get(logRoot);
      const release = releases[index];
      if (intents && release) committed.push(consumeIntentsLocked(logRoot, intents, release));
    }
  } catch (error) {
    operationFailure = error instanceof Error ? error : new Error(String(error));
    const failedSnapshot = consumptionFailureSnapshots.get(operationFailure);
    if (failedSnapshot) committed.push(failedSnapshot);
    for (const held of releases) {
      try { held.assertHealthy(); } catch { ownershipLost = true; break; }
    }
    if (!ownershipLost) {
      const restoreErrors: string[] = [];
      for (const snapshot of committed.reverse()) {
        const release = releases[roots.indexOf(snapshot.root)];
        try {
          if (release) restoreErrors.push(...restoreConsumption(snapshot, release));
        } catch {
          ownershipLost = true;
          break;
        }
      }
      if (restoreErrors.length > 0) {
        operationFailure = queueRecoveryFailure(operationFailure, restoreErrors.join('; '));
      }
    }
  }

  let releaseFailure: Error | null = null;
  for (const release of releases.reverse()) {
    try { release(); } catch (error) {
      releaseFailure ??= error instanceof Error ? error : new Error(String(error));
    }
  }
  if (operationFailure) {
    if (ownershipLost) {
      const recoveryErrors = restoreConsumptionAfterOwnershipLoss(committed);
      if (recoveryErrors.length > 0) {
        operationFailure = queueRecoveryFailure(operationFailure, recoveryErrors.join('; '));
      }
    }
    if (releaseFailure) {
      operationFailure = queueRecoveryFailure(operationFailure, `lock release: ${releaseFailure.message}`);
    }
    throw operationFailure;
  }
  if (releaseFailure) {
    // All old guards are closed. Reconcile every root under new guards so any
    // intents appended after ownership loss survive the rollback byte-exactly.
    const recoveryErrors = restoreConsumptionAfterOwnershipLoss(committed);
    if (recoveryErrors.length > 0) {
      throw queueRecoveryFailure(releaseFailure, recoveryErrors.join('; '));
    }
    throw releaseFailure;
  }
  try {
    discardConsumptionPreservation(committed);
  } catch (error) {
    const failure = error instanceof Error ? error : new Error(String(error));
    Reflect.set(failure, 'pendingQueueCommitted', true);
    throw failure;
  }
}

/**
 * Restore the exact pre-apply tree state for the files a replay touched:
 * original bytes written back for modified files, replay-created files
 * removed. Used when post-apply verification FAILS — before 2026-12-09 a
 * gate failure left the (possibly destructive) writes in place with the
 * intents already consumed. Best-effort per file: one failed restore must
 * not prevent the others.
 */
export function revertAppliedFiles(
  revert: PendingApplyResult['revert'],
): { restored: number; removed: number } {
  let restored = 0;
  let removed = 0;
  for (const m of revert.modified) {
    const target = (() => { try { return openSecureTarget(m.root, m.rel); } catch { return null; } })();
    if (!target) continue;
    try {
      if (!sameIdentity(target.identity, m.identity)) continue;
      if (m.producedBytes !== null && !target.bytes.equals(m.producedBytes)) continue;
      writeSecureTarget(target, m.bytes);
      restored += 1;
    } catch {
      /* an inode-substituted or unwritable target is never overwritten */
    } finally { closeSecureTarget(target); }
  }
  for (const created of revert.createdIdentities) {
    try {
      removeSecureFile(created.root, created.rel, created.identity,
        created.producedBytes !== null ? { expectedBytes: created.producedBytes } : undefined);
      removed += 1;
    } catch {
      /* a substituted inode is user state and must remain untouched */
    }
  }
  return { restored, removed };
}

const LAST_REPLAY_FILE = 'pending-deliver.last.json';

/** Outcome of the most recent deterministic replay — the write-path's answer to "did my write land?". */
export interface PendingReplayOutcome {
  /** ISO timestamp of the replay. */
  at: string;
  /** Project root the replay ran from. */
  root: string;
  applied: Array<{ file: string; kind: string; ts: number }>;
  skipped: Array<{ file: string; reason: string }>;
  /** Gate verification result; null when no required fast gates were detected. */
  gates: { passed: boolean; rungs: number; feedback: string } | null;
  /** Existing-file intents refused because no gate could verify them
   * (unverified-replacement policy) — the replay applied nothing. */
  refusedUnverified?: Array<{ file: string; reason: string }>;
  /** Rollback after any verification failure. */
  rolledBack?: { restored: number; removed: number };
  /** Per-stage coverage; unavailable and inconclusive checks are never passes. */
  verification?: {
    static: PendingVerificationStage;
    fast: PendingVerificationStage;
    execution: PendingVerificationStage;
    visual: PendingVerificationStage;
  };
  /** Directory containing exact pre-apply originals, retained after a successful replay or a committed-with-cleanup-conflict failure. */
  originalsPreserved?: string;
}

export type PendingVerificationStatus =
  | 'passed'
  | 'failed'
  | 'skipped'
  | 'unavailable'
  | 'not-applicable'
  | 'not-run';

export interface PendingVerificationStage {
  status: PendingVerificationStatus;
  feedback: string;
  files?: number;
  rungs?: number;
  via?: 'browser' | 'vm-dom' | 'child-process' | 'none';
  skipped?: boolean;
}

/**
 * Persist the outcome of a `--pending` replay so a direct-session model has an
 * AUTHORITATIVE, one-command answer to "what happened to my blocked write?"
 * (U-E). Written on every exit path — applied+pass, applied+gate-fail, and
 * skipped-only — because the unseen outcome is the one that costs turns.
 */
export function writePendingReplayOutcome(root: string, outcome: PendingReplayOutcome): void {
  try {
    atomicWriteSecure(root, `.uap/${LAST_REPLAY_FILE}`, JSON.stringify(outcome, null, 2) + '\n');
  } catch {
    /* the state file is an observability aid — never fail a replay over it */
  }
}

/** Read the last replay outcome, or null when no replay has been recorded. */
export function readPendingReplayOutcome(root: string): PendingReplayOutcome | null {
  try {
    const raw = readSecureFile(root, `.uap/${LAST_REPLAY_FILE}`);
    return raw ? JSON.parse(raw.toString('utf-8')) as PendingReplayOutcome : null;
  } catch {
    return null;
  }
}

/**
 * One-page write-path status for `uap deliver --pending-status` (U-E): queue
 * depth, the last deterministic replay's outcome (applied / skipped / gates),
 * and the most recent archived intents. Read-only — it never applies anything.
 */
export function formatPendingStatus(projectRoot: string): string {
  const root = resolve(projectRoot);
  const queued = readPendingIntents(root);
  const last = readPendingReplayOutcome(root);
  const appliedArchive = readAppliedIntents(root);
  const lines: string[] = ['Write-path status (pending deliver intents):'];
  lines.push(
    queued.length === 0
      ? '  queue: empty (no blocked intents waiting for replay)'
      : `  queue: ${queued.length} intent(s) waiting for the next \`uap deliver --pending\` replay`
  );
  if (last) {
    lines.push(`  last replay: ${last.at} — applied ${last.applied.length}, skipped ${last.skipped.length}`);
    for (const a of last.applied.slice(0, 6)) lines.push(`    ✓ applied ${a.kind}: ${a.file}`);
    for (const s of last.skipped.slice(0, 6)) lines.push(`    ⚠ skipped ${s.file}: ${s.reason}`);
    for (const r of last.refusedUnverified ?? []) lines.push(`    ✗ refused ${r.file}: ${r.reason}`);
    if (last.rolledBack) {
      lines.push(`    ⟲ rolled back after verification failure: ${last.rolledBack.restored} file(s) restored, ${last.rolledBack.removed} replay-created file(s) removed`);
    }
    if (last.originalsPreserved) lines.push(`    originals: ${last.originalsPreserved}`);
    if (last.verification) {
      for (const [name, stage] of Object.entries(last.verification)) {
        const coverage = [
          stage.files === undefined ? '' : `${stage.files} file(s)`,
          stage.rungs === undefined ? '' : `${stage.rungs} rung(s)`,
          stage.via ? `via:${stage.via}` : '',
          stage.skipped ? 'skipped:true' : '',
        ].filter(Boolean).join(', ');
        const feedback = stage.feedback ? ` — ${stage.feedback.slice(0, 300)}` : '';
        lines.push(`    ${name}: ${stage.status.toUpperCase()}${coverage ? ` (${coverage})` : ''}${feedback}`);
      }
      // A failed gate after all stages passed (committed cleanup conflict)
      // would otherwise be invisible: render it even when stages are green.
      if (last.gates && !last.gates.passed) {
        lines.push(`    gates: FAIL — ${last.gates.feedback.slice(0, 300)}`);
      }
    } else if (last.gates) {
      lines.push(
        last.gates.passed
          ? `    gates: PASS (${last.gates.rungs} required fast gate(s))`
          : `    gates: FAIL (${last.gates.rungs} required fast gate(s)) — ${last.gates.feedback.slice(0, 300)}`
      );
    } else if ((last.refusedUnverified?.length ?? 0) > 0) {
      lines.push('    gates: none detected — existing-file replacement(s) REFUSED, originals kept');
    } else {
      lines.push('    verification: no stage coverage recorded (legacy outcome)');
    }
  } else {
    lines.push('  last replay: none recorded yet');
  }
  const recent = appliedArchive.slice(-5).reverse();
  if (recent.length > 0) {
    lines.push('  recently applied (archived):');
    for (const r of recent) lines.push(`    ${new Date(r.intent.ts * 1000).toISOString().slice(11, 19)} ${r.intent.file_path.split('/').pop()}`);
  }
  return lines.join('\n');
}
