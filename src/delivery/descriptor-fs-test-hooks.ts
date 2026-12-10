import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export type DescriptorRemoveBarrierPhase = 'before-open' | 'before-move' | 'before-restore' | 'before-unlink';

export interface DescriptorRemoveBarrier {
  directory: string;
  relativePath: string;
  phase: DescriptorRemoveBarrierPhase;
}

const waitArray = new Int32Array(new SharedArrayBuffer(4));
let barriers: readonly DescriptorRemoveBarrier[] = [];

/** Install multiple phase barriers for deterministic restoration tests. */
export function setDescriptorRemoveBarriersForTests(values: readonly DescriptorRemoveBarrier[]): void {
  barriers = [...values];
}

function matches(phase: DescriptorRemoveBarrierPhase, rel: string): DescriptorRemoveBarrier | null {
  return barriers.find((barrier) => barrier.phase === phase && barrier.relativePath === rel) ?? null;
}

/** Pause a native Node removal at the requested phase when a test barrier matches. */
export function runDescriptorRemoveBarrierForTests(phase: DescriptorRemoveBarrierPhase, rel: string): void {
  const current = matches(phase, rel);
  if (!current) return;
  mkdirSync(current.directory, { recursive: true });
  const prefix = join(current.directory, `${phase}-${process.pid}`);
  writeFileSync(prefix + '.ready', rel);
  const deadline = Date.now() + 10_000;
  while (!existsSync(prefix + '.resume') && Date.now() < deadline) {
    Atomics.wait(waitArray, 0, 0, 5);
  }
  if (!existsSync(prefix + '.resume')) {
    throw new Error(`timed out at descriptor remove test barrier: ${phase}`);
  }
}

/** Return a matching portable barrier directory for any removal phase. */
export function portableDescriptorRemoveBarrierPhaseForTests(
  phase: DescriptorRemoveBarrierPhase, rel: string,
): string {
  return matches(phase, rel)?.directory ?? '';
}

export interface DescriptorRemoveFault {
  pathIncludes: string;
  fault: 'unlink-failure';
  /** Number of matching removals to allow before injecting the fault. */
  skip?: number;
}
let removeFault: DescriptorRemoveFault | null = null;

export function setDescriptorRemoveFaultForTests(value: DescriptorRemoveFault | null): void {
  removeFault = value ? { ...value } : null;
}

export function descriptorRemoveFaultActiveForTests(): boolean {
  return removeFault !== null;
}

function consumeRemoveFault(rel: string): DescriptorRemoveFault | null {
  if (!removeFault || !rel.includes(removeFault.pathIncludes)) return null;
  if ((removeFault.skip ?? 0) > 0) {
    removeFault.skip = (removeFault.skip ?? 0) - 1;
    return null;
  }
  const fault = removeFault;
  removeFault = null;
  return fault;
}

export function runDescriptorRemoveFaultForTests(rel: string): void {
  if (consumeRemoveFault(rel)) {
    throw Object.assign(new Error('injected remove unlink failure'), { code: 'EIO' });
  }
}

export function portableDescriptorRemoveFaultForTests(rel: string): string {
  const fault = consumeRemoveFault(rel);
  return fault ? JSON.stringify(fault) : '';
}

export type DescriptorAtomicReplacePhase = 'before-rename' | 'after-rename';
let atomicReplaceBarrier: ((phase: DescriptorAtomicReplacePhase, rel: string) => void) | null = null;

/** Install an atomic-replacement interleaving for a focused regression. */
export function setDescriptorAtomicReplaceBarrierForTests(
  value: ((phase: DescriptorAtomicReplacePhase, rel: string) => void) | null,
): void {
  atomicReplaceBarrier = value;
}

/** Run an installed atomic-replacement interleaving, or do nothing. */
export function runDescriptorAtomicReplaceBarrierForTests(
  phase: DescriptorAtomicReplacePhase, rel: string,
): void {
  atomicReplaceBarrier?.(phase, rel);
}

export interface DescriptorAtomicReplaceFault {
  relativePath: string;
  fault: 'quarantine-link-rollback-failure'
    | 'quarantine-link-missing-target'
    | 'quarantine-link-rollback-substitution';
  substituteContent?: string;
}
let atomicReplaceFault: DescriptorAtomicReplaceFault | null = null;

/** Inject one helper-internal replacement fault on the next matching operation. */
export function setDescriptorAtomicReplaceFaultForTests(
  value: DescriptorAtomicReplaceFault | null,
): void {
  atomicReplaceFault = value;
}

/** Consume a matching replacement fault, or return an empty production value. */
export function portableDescriptorAtomicReplaceFaultForTests(rel: string): string {
  if (atomicReplaceFault?.relativePath !== rel) return '';
  const fault = atomicReplaceFault;
  atomicReplaceFault = null;
  return JSON.stringify(fault);
}
