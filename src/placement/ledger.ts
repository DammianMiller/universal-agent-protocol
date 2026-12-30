/**
 * Placement ledger — `~/.uap/placement.json` (spec §4.2).
 *
 * Live state: devices (probe fact), residents (what is loaded, with state),
 * pending placement requests (what is parked awaiting the operator).
 *
 * The ledger records intent; the probe records fact. Reads refresh device
 * free memory from the live probes — never from the last writer's snapshot —
 * and disagreement between the two is surfaced, not averaged.
 *
 * Writers hold an advisory lock (the mkdirSync-atomic pattern from
 * src/cli/proxy-lifecycle.ts) and re-read before committing, so a stale view
 * cannot clobber. Lock acquisition fails CLOSED (throws): a lost ledger write
 * must be loud.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'fs';
import { homedir } from 'os';
import { dirname, join } from 'path';
import { z } from 'zod';
import { gpuStatsByIndex, hostAvailableMiB } from './probes.js';
import { isMeasuredConfig, type ModelRegistry } from './registry.js';

export const LEDGER_VERSION = 1;

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

export const LedgerDeviceStateSchema = z.object({
  kind: z.enum(['gpu', 'cpu']),
  total_mib: z.number().int().positive().optional(),
  free_mib: z.number().int().nonnegative().optional(),
  reserved_mib: z.number().int().nonnegative().optional(),
  source: z.string().optional(),
});
export type LedgerDeviceState = z.infer<typeof LedgerDeviceStateSchema>;

export const ResidentStateSchema = z.enum(['hot', 'warming', 'paused', 'draining']);
export type ResidentState = z.infer<typeof ResidentStateSchema>;

export const LedgerResidentSchema = z.object({
  model: z.string(),
  config: z.string(),
  device: z.string(),
  engine: z.string().optional(),
  endpoint: z.string().optional(),
  unit: z.string().optional(),
  state: ResidentStateSchema,
  gpu_mib: z.number().int().positive().optional(),
  host_rss_mib: z.number().int().positive().optional(),
  holders: z.array(z.string()).default([]),
  since: z.string(),
});
export type LedgerResident = z.infer<typeof LedgerResidentSchema>;

export const LedgerPendingSchema = z.object({
  id: z.string(),
  requested_model: z.string(),
  client: z.string().optional(),
  session: z.string().optional(),
  pid: z.number().int().positive().optional(),
  created_at: z.string(),
  expires_at: z.string(),
  reason: z.string().optional(),
  /** The request's context need in cells (tokens + generation headroom),
   * as estimated by the proxy when it parked the request. Option math is
   * per-request (spec §4.4): cost(config, cells) — without this, the
   * operator's `apply` and the pending list would recompute options
   * against the 32k default instead of what the parked client needs.
   * Absent on entries parked by older proxies → the default applies. */
  cells: z.number().int().positive().optional(),
  /** The capability class the parked request needs satisfied. Two classes:
   * 'vision' — an encoder-OOM park resolves by SWITCHING across the
   * registry to a vision-capable arm, excluding reuse of the failed arm;
   * 'image' — an image-bearing request parked against a text-only resident
   * (reason vision_text_only_arm) or parked not-resident (a cold image
   * load) resolves WITHIN the requested family to its image-capable
   * configs, never to a text-only arm that would silently drop the image.
   * Absent = a model-identity park (the §4.3 admission case). Closed
   * literal, additive later. Absent on entries parked by older proxies →
   * the plain identity candidates apply. */
  capability: z.enum(['vision', 'image']).optional(),
  /** Set when the auto policy's failed load triggered the reload of the
   * previously unloaded model (the operator directive that a failed load
   * must never leave the machine darker than it was). `model/config` of
   * the arm brought back. Absent on entries from before the directive or
   * when there was nothing to reload. */
  rolled_back_to: z.string().optional(),
  /** Free-text diagnostic the park wants the operator to see next to the
   * reason — e.g. registry_unavailable parks carry the repo registry path
   * the serving process looked for plus its loader errors, so a mis-rooted
   * dashboard is diagnosable from `uap models pending` alone. Absent on
   * entries from before the field or when the reason is self-explanatory. */
  detail: z.string().optional(),
});
export type LedgerPending = z.infer<typeof LedgerPendingSchema>;

/** A resident that disappeared: the unit is no longer active. Recorded by
 * syncLedger at the moment of the disappearance — an external stop, a
 * crash, or an enforcement whose own rollback failed — so the auto
 * policy's failure path can default to reloading what was unloaded
 * (operator directive 2026-12-28) instead of leaving the machine dark. */
export const LedgerRecentlyUnloadedSchema = z.object({
  model: z.string(),
  config: z.string(),
  device: z.string(),
  engine: z.string().optional(),
  endpoint: z.string().optional(),
  unit: z.string().optional(),
  gpu_mib: z.number().int().positive().optional(),
  host_rss_mib: z.number().int().positive().optional(),
  at: z.string(),
});
export type LedgerRecentlyUnloaded = z.infer<typeof LedgerRecentlyUnloadedSchema>;

/** Canonical placement TARGET identity for a resident: `device:endpoint`
 * (spec §5.1 — the placement identity, never the model name). One composer,
 * one spelling: the dashboard's admit answer, the proxy's per-target
 * semaphore budget, and (phase 3) coordination leases must key off the
 * identical string, so it is exported rather than re-derived per caller. */
export function residentTargetId(resident: LedgerResident): string {
  return `${resident.device}:${resident.endpoint ?? 'default'}`;
}

export const PlacementLedgerSchema = z.object({
  version: z.literal(LEDGER_VERSION),
  updated_at: z.string().optional(),
  devices: z.record(z.string(), LedgerDeviceStateSchema),
  residents: z.array(LedgerResidentSchema),
  pending: z.array(LedgerPendingSchema),
  /** Last-served clock for the idle sweep (§4.4.2): model key → epoch ms
   * of the most recent gated request forwarded to a live resident of
   * that model. Survives syncLedger's wholesale resident rebuild by
   * living at the top level; entries for models with no live resident
   * are harmless residue. Absent on pre-§4.4.2 ledgers → the default. */
  usage: z.record(z.string(), z.number()).default({}),
  /** Most recent resident disappearances, newest LAST (syncLedger appends
   * and caps the list). Top-level so it survives the wholesale resident
   * rebuild: the auto policy's failure path reloads the most recent entry
   * whose unit is still down (operator directive 2026-12-28 — a failed
   * load must never leave the machine darker than it was). Absent on
   * pre-directive ledgers → the default. */
  recently_unloaded: z.array(LedgerRecentlyUnloadedSchema).default([]),
});
export type PlacementLedger = z.infer<typeof PlacementLedgerSchema>;

// ---------------------------------------------------------------------------
// Paths, load, save
// ---------------------------------------------------------------------------

export function placementLedgerPath(): string {
  return process.env.UAP_PLACEMENT_LEDGER ?? join(homedir(), '.uap', 'placement.json');
}

export function emptyLedger(): PlacementLedger {
  return {
    version: LEDGER_VERSION,
    devices: {},
    residents: [],
    pending: [],
    usage: {},
    recently_unloaded: [],
  };
}

export function loadLedger(path: string = placementLedgerPath()): PlacementLedger {
  if (!existsSync(path)) return emptyLedger();
  try {
    const parsed = PlacementLedgerSchema.safeParse(JSON.parse(readFileSync(path, 'utf-8')));
    return parsed.success ? parsed.data : emptyLedger(); // corrupt → empty, fail closed
  } catch {
    return emptyLedger(); // unparseable → empty, never a partial read
  }
}

/** Atomic write: tmp file + rename, so a reader never sees a torn document. */
function saveLedgerAtomically(path: string, ledger: PlacementLedger): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(ledger, null, 2)}\n`);
  renameSync(tmp, path);
}

// ---------------------------------------------------------------------------
// Advisory lock (mkdirSync-atomic, stale-steal — proxy-lifecycle pattern,
// but fail-CLOSED: a ledger writer that cannot take the lock must not write)
// ---------------------------------------------------------------------------

const LOCK_STALE_MS = 30_000;

export function acquireLedgerLock(path: string, timeoutMs = 5000): boolean {
  const lock = `${path}.lock`;
  mkdirSync(dirname(lock), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      mkdirSync(lock); // atomic: succeeds only if it did not exist
      return true;
    } catch {
      try {
        const st = statSync(lock);
        if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
          rmSync(lock, { recursive: true, force: true }); // steal a crashed holder
          continue;
        }
      } catch {
        continue; // vanished between attempts — retry
      }
      if (Date.now() >= deadline) return false;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100); // sleep 100ms, sync context
    }
  }
}

export function releaseLedgerLock(path: string): void {
  rmSync(`${path}.lock`, { recursive: true, force: true });
}

/** Mutate the ledger under the advisory lock: re-read, apply, stamp
 * updated_at, write atomically. Throws (fails closed) when the lock cannot
 * be taken — two writers must never interleave. `lockTimeoutMs` bounds the
 * wait (default 5000ms); hot-path callers that only ADVANCE a clock use a
 * short fuse so contention costs them a lost update, never a stalled
 * request (see the admit forward touch, placement-routes.ts). */
export function withLedger(
  path: string = placementLedgerPath(),
  mutate: (ledger: PlacementLedger) => void,
  opts: { lockTimeoutMs?: number } = {},
): PlacementLedger {
  if (!acquireLedgerLock(path, opts.lockTimeoutMs)) {
    throw new Error(`placement ledger lock held longer than expected: ${path}.lock`);
  }
  try {
    const ledger = loadLedger(path);
    mutate(ledger);
    ledger.updated_at = new Date().toISOString();
    saveLedgerAtomically(path, ledger);
    return ledger;
  } finally {
    releaseLedgerLock(path);
  }
}

// ---------------------------------------------------------------------------
// Device fact: probe live, overlay onto registry shape
// ---------------------------------------------------------------------------

/** Live free memory for every registry device, from the probes. gpuN keys map
 * to nvidia-smi index N; cpu keys read MemAvailable. Unprobeable devices
 * carry no free_mib — unknown, never guessed. */
export function probeDeviceStates(
  registry: ModelRegistry,
  opts?: { gpu?: Map<number, { total_mib?: number; free_mib?: number }>; hostAvailable?: number | null },
): Record<string, LedgerDeviceState> {
  const gpu = opts?.gpu ?? gpuStatsByIndex();
  const hostAvailable = opts?.hostAvailable !== undefined ? opts.hostAvailable : hostAvailableMiB();
  const out: Record<string, LedgerDeviceState> = {};
  for (const [key, dev] of Object.entries(registry.devices)) {
    const state: LedgerDeviceState = { kind: dev.kind, total_mib: dev.total_mib, reserved_mib: dev.reserved_mib };
    if (dev.kind === 'gpu') {
      const idx = /^gpu(\d+)$/.exec(key);
      const stats = idx ? gpu.get(Number(idx[1])) : undefined;
      if (stats?.free_mib !== undefined) {
        state.free_mib = stats.free_mib;
        state.source = 'nvidia-smi';
      } else {
        state.source = 'unprobed';
      }
    } else {
      if (typeof hostAvailable === 'number') {
        state.free_mib = hostAvailable;
        state.source = 'MemAvailable';
      } else {
        state.source = 'unprobed';
      }
    }
    out[key] = state;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Reconcile: align ledger residents with what is actually running
// ---------------------------------------------------------------------------

/** Derive residents from live unit activity. A registry config whose unit
 * is active IS a resident (fact), regardless of measurement — the ledger
 * records what runs; measurement gates what may be LOADED. Measured
 * residents carry their declared cost so the admission budget sum has real
 * numbers; unmeasured ones carry none and admission fails closed on them.
 * The `active` predicate is injectable for tests. */
export function deriveLiveResidents(
  registry: ModelRegistry,
  isActive: (unit: string) => boolean = () => false,
): LedgerResident[] {
  const residents: LedgerResident[] = [];
  for (const [mKey, model] of Object.entries(registry.models)) {
    for (const [cKey, cfg] of Object.entries(model.configs)) {
      const unit = cfg.unit ?? model.unit;
      if (!unit || !isActive(unit)) continue;
      residents.push({
        model: mKey,
        config: cKey,
        device: model.affinity?.device[0] ?? 'gpu0',
        engine: cfg.engine ?? model.engine,
        endpoint: model.endpoint,
        unit,
        state: 'hot',
        gpu_mib: isMeasuredConfig(cfg) ? cfg.resident_gpu_mib : undefined,
        host_rss_mib: isMeasuredConfig(cfg) ? cfg.host_rss_mib : undefined,
        holders: [],
        since: new Date().toISOString(),
      });
    }
  }
  return residents;
}

/** Refresh device facts + reconcile residents in one locked write. Returns
 * the resulting ledger. Measured gpu/host figures on reconciled residents
 * come from the registry measurement when present (display), from the live
 * process when possible — Phase 1 keeps registry values and leaves live
 * attribution to `measure`. */
export function syncLedger(
  registry: ModelRegistry,
  path: string = placementLedgerPath(),
  isActive: (unit: string) => boolean = () => false,
  opts?: { gpuFree?: Map<number, number>; hostAvailable?: number | null; deviceProbe?: typeof probeDeviceStates },
): PlacementLedger {
  const devices = opts?.deviceProbe
    ? opts.deviceProbe(registry, opts)
    : probeDeviceStates(registry, opts);
  const residents = deriveLiveResidents(registry, isActive);
  return withLedger(path, (ledger) => {
    ledger.devices = devices;
    // Record every previous resident whose unit is no longer active
    // BEFORE the wholesale rebuild erases it (operator directive
    // 2026-12-28): an external stop, a crash, or an enforcement whose own
    // rollback failed must be REMEMBERED, or the auto policy's failure
    // path has nothing to reload and the machine stays darker than it
    // was. Draining entries are captured too — an enforcement's rollback
    // consults live units, not this list, and an entry whose unit comes
    // back is never picked (the pick requires the unit to be inactive).
    const gone = ledger.residents.filter((r) => r.unit && !isActive(r.unit));
    if (gone.length > 0) {
      const at = new Date().toISOString();
      const carried = ledger.recently_unloaded.filter(
        (e) => !gone.some((g) => g.unit === e.unit),
      );
      const fresh = gone.map((r) => ({
        model: r.model,
        config: r.config,
        device: r.device,
        engine: r.engine,
        endpoint: r.endpoint,
        unit: r.unit,
        gpu_mib: r.gpu_mib,
        host_rss_mib: r.host_rss_mib,
        at,
      }));
      ledger.recently_unloaded = [...carried, ...fresh].slice(-8);
    }
    // `draining` markers survive the wholesale resident rebuild: an
    // enforcement's drain window can outlast a concurrent `models status`
    // or dashboard auto-refresh, and resetting victims to hot would
    // re-open admission to a unit being stopped (spec §4.6 step 1's
    // "refuse new requests" must hold for the whole sequence).
    const draining = new Set(
      ledger.residents
        .filter((r) => r.state === 'draining')
        .map((r) => `${r.model}/${r.config}`),
    );
    ledger.residents = residents.map((r) =>
      draining.has(`${r.model}/${r.config}`) ? { ...r, state: 'draining' as const } : r,
    );
    // Pending entries survive the sync: they are requests awaiting the
    // operator, not backend state. Expired ones are pruned.
    const now = new Date().toISOString();
    ledger.pending = ledger.pending.filter((p) => p.expires_at > now);
  });
}
