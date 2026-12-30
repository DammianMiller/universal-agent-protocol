/**
 * gpuComputeMiBByIndex (src/placement/probes.ts) — the per-device split of a
 * backend's GPU footprint. A CUDA_VISIBLE_DEVICES=0,1 backend holds part of
 * its memory on each card; the whole-sum probe (gpuComputeMiB) cannot say
 * which, and the measure path that fed on it attributed everything to the
 * measured_on card. These tests never touch the GPU: child_process is
 * mocked at the boundary and the fixtures are verbatim nvidia-smi shapes.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

const execState = vi.hoisted(() => ({
  impl: null as null | ((file: string, args: string[]) => string),
}));
vi.mock('child_process', () => ({
  execFileSync: (file: string, args: string[]): string => {
    if (!execState.impl) throw new Error('nvidia-smi: not found');
    return execState.impl(file, args);
  },
}));

import { gpuComputeMiBByIndex } from '../../src/placement/probes.js';

afterEach(() => {
  execState.impl = null;
});

describe('gpuComputeMiBByIndex — per-device attribution', () => {
  it('maps compute-app rows onto card indices by uuid and sums per card', () => {
    execState.impl = (file, args) => {
      expect(file).toBe('nvidia-smi');
      if (args[0] === '--query-gpu=index,uuid') {
        // Verbatim shape: uuid carries the GPU- prefix nvidia-smi prints.
        return '0, GPU-cd0402f1\n1, GPU-5413eb79\n';
      }
      if (args[0] === '--query-compute-apps=pid,used_memory,gpu_uuid') {
        return [
          '100, 12750, GPU-cd0402f1', // the backend, gpu0 share
          '100, 26656, GPU-5413eb79', // the same backend, gpu1 share
          '100, 1.5, GPU-5413eb79',   // fractional MiB rounds per card
          '999, 5000, GPU-cd0402f1',  // a foreign pid — never attributed
          '100, 777, GPU-deadbeef',   // a uuid this box does not have — skipped
          '',                          // trailing newline must not parse as pid 0
        ].join('\n');
      }
      throw new Error(`unexpected probe: ${args.join(' ')}`);
    };
    const shares = gpuComputeMiBByIndex([100]);
    expect(shares.get(0)).toBe(12750);
    expect(shares.get(1)).toBe(26656 + 2); // Math.round(1.5) === 2
    expect(shares.size).toBe(2);
  });

  it('returns an empty map when none of the pids hold GPU memory', () => {
    execState.impl = (file, args) => {
      if (args[0] === '--query-gpu=index,uuid') return '0, GPU-cd0402f1\n';
      if (args[0] === '--query-compute-apps=pid,used_memory,gpu_uuid') {
        return '999, 31444, GPU-cd0402f1\n';
      }
      throw new Error(`unexpected probe: ${args.join(' ')}`);
    };
    expect(gpuComputeMiBByIndex([100]).size).toBe(0);
  });

  it('fails soft to an empty map when nvidia-smi is missing — never throws', () => {
    execState.impl = null;
    expect(gpuComputeMiBByIndex([100]).size).toBe(0);
  });
});
