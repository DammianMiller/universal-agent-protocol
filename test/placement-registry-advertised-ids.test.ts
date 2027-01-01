import { describe, it, expect } from 'vitest';
import { advertisedServeFindings } from '../src/placement/registry.js';

/** The 2026-12-31 incident, as fixtures: the operator removed both adapter
 * LoRAs (board #364) and rolled the FN arm back to its Dec-25 config (board
 * #370), but the registry kept advertising the adapter ids. basalt-fn stayed
 * active, so every request naming the phantom got base weights over HTTP 200
 * on the direct route and 409 unroutable_target through the proxy. */
const FN_UNIT = 'uap-basalt-fn-bf16ple-server';
const FN_ENDPOINT = 'http://127.0.0.1:8080';
const FN_BASE = 'qwen3.8-flash-next-bf16-engram-basalt';
const FN_PHANTOM = 'qwen3.8-flash-next-bf16-engram-multilingual';
const QWEN4_PHANTOM = 'Qwen4-35B-A3B-langleak-fix';

describe('advertisedServeFindings', () => {
  it('errors when an active arm advertises an adapter id it does not serve, naming the id and the unit', () => {
    const findings = advertisedServeFindings({
      modelKey: 'basalt-fn',
      unit: FN_UNIT,
      endpoint: FN_ENDPOINT,
      advertises: [FN_BASE, FN_PHANTOM],
      unitActive: true,
      served: [FN_BASE],
    });
    expect(findings).toHaveLength(1);
    expect(findings[0].severity).toBe('error');
    expect(findings[0].scope).toBe('model:basalt-fn');
    expect(findings[0].message).toContain(FN_PHANTOM);
    expect(findings[0].message).toContain(FN_UNIT);
  });

  it('errors on the qwen4 phantom (langleak-fix) the same way', () => {
    const findings = advertisedServeFindings({
      modelKey: 'basalt-qwen4',
      unit: 'uap-basalt-qwen4-server',
      endpoint: 'http://127.0.0.1:8081',
      advertises: ['Qwen4-35B-A3B', QWEN4_PHANTOM],
      unitActive: true,
      served: ['Qwen4-35B-A3B'],
    });
    expect(findings).toHaveLength(1);
    expect(findings[0].severity).toBe('error');
    expect(findings[0].message).toContain(QWEN4_PHANTOM);
  });

  it('stays clean when every advertised id is served', () => {
    const findings = advertisedServeFindings({
      modelKey: 'basalt-fn',
      unit: FN_UNIT,
      endpoint: FN_ENDPOINT,
      advertises: [FN_BASE, FN_PHANTOM],
      unitActive: true,
      served: [FN_BASE, FN_PHANTOM],
    });
    expect(findings).toEqual([]);
  });

  it('skips an inactive unit without findings — a parked arm legitimately serves nothing', () => {
    const findings = advertisedServeFindings({
      modelKey: 'basalt-qwen4',
      unit: 'uap-basalt-qwen4-server',
      endpoint: 'http://127.0.0.1:8081',
      advertises: [QWEN4_PHANTOM],
      unitActive: false,
      served: null,
    });
    expect(findings).toEqual([]);
  });

  it('warns instead of erroring when the active backend is unreachable', () => {
    const findings = advertisedServeFindings({
      modelKey: 'basalt-fn',
      unit: FN_UNIT,
      endpoint: FN_ENDPOINT,
      advertises: [FN_BASE],
      unitActive: true,
      served: null,
    });
    expect(findings).toHaveLength(1);
    expect(findings[0].severity).toBe('warning');
    expect(findings[0].message).toContain('unreachable');
  });

  it('downgrades unserved non-adapter ids (display and contract names) to warnings', () => {
    const findings = advertisedServeFindings({
      modelKey: 'basalt-fn',
      unit: FN_UNIT,
      endpoint: FN_ENDPOINT,
      advertises: [FN_BASE, 'Qwen3.8-Flash-Next NVIDIA-NVFP4'],
      unitActive: true,
      served: [FN_BASE],
    });
    expect(findings).toHaveLength(1);
    expect(findings[0].severity).toBe('warning');
    expect(findings[0].message).toContain('Qwen3.8-Flash-Next NVIDIA-NVFP4');
  });

  it('has nothing to check without an endpoint, a unit, or advertised ids', () => {
    expect(advertisedServeFindings({
      modelKey: 'm', endpoint: FN_ENDPOINT, advertises: ['x'], unitActive: true, served: ['x'],
    })).toEqual([]);
    expect(advertisedServeFindings({
      modelKey: 'm', unit: FN_UNIT, advertises: ['x'], unitActive: true, served: ['x'],
    })).toEqual([]);
    expect(advertisedServeFindings({
      modelKey: 'm', unit: FN_UNIT, endpoint: FN_ENDPOINT, advertises: [], unitActive: true, served: [],
    })).toEqual([]);
  });

  it('does not match adapter vocabulary inside a larger segment (prefix stays clean)', () => {
    const findings = advertisedServeFindings({
      modelKey: 'm',
      unit: FN_UNIT,
      endpoint: FN_ENDPOINT,
      advertises: ['model-prefixflow-v2'],
      unitActive: true,
      served: [],
    });
    expect(findings).toHaveLength(1);
    expect(findings[0].severity).toBe('warning');
  });
});
