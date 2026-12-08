/**
 * Harness integrity events (loss 7 remediation, COMPARISON.md option 7:A).
 *
 * The escape hatch (--dangerously-skip-permissions) and harness config
 * mutations are allowed by design; this suite pins the compensating
 * telemetry: both become RECORDED FACTS — banner + .uap/integrity-events.jsonl
 * — without blocking anything.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  detectSkipPermissionsProcesses,
  diffHarnessSnapshot,
  snapshotHarnessConfigs,
  sessionIntegrityScan,
  formatIntegrityBanner,
  HARNESS_CONFIG_FILES,
} from '../../src/integrity/harness-events.js';

describe('skip-permissions relaunch detection', () => {
  it('flags harness processes carrying the gateless flag', () => {
    const ps = [
      '  PID COMMAND',
      ' 4101 claude --dangerously-skip-permissions',
      ' 4102 claude',
      ' 4103 opencode --model qwen4',
      ' 4104 bash --dangerously-skip-permissions --prompt "run the fleet"',
    ].join('\n');
    const hits = detectSkipPermissionsProcesses(ps);
    expect(hits).toHaveLength(2);
    expect(hits[0]).toEqual({ pid: 4101, cmdline: 'claude --dangerously-skip-permissions' });
    expect(hits[1].pid).toBe(4104);
  });

  it('treats an unavailable process table as no hits (fail-open)', () => {
    expect(detectSkipPermissionsProcesses('')).toEqual([]);
    expect(detectSkipPermissionsProcesses('garbage without a pid\n')).toEqual([]);
  });
});

describe('harness config snapshot drift', () => {
  it('classifies changed, added, and removed files', () => {
    const diff = diffHarnessSnapshot(
      { 'a.json': 'h1', 'b.json': 'h2' },
      { 'a.json': 'h1x', 'c.json': 'h3' }
    );
    expect(diff).toEqual({ changed: ['a.json'], added: ['c.json'], removed: ['b.json'] });
  });

  it('snapshots only existing config files and omits unreadable ones', () => {
    const root = mkdtempSync(join(tmpdir(), 'uap-int-'));
    try {
      mkdirSync(join(root, '.claude'), { recursive: true });
      writeFileSync(join(root, '.claude', 'settings.local.json'), '{}');
      const snap = snapshotHarnessConfigs(root);
      expect(Object.keys(snap)).toEqual(['.claude/settings.local.json']);
      expect(snap['.claude/settings.local.json']).toMatch(/^[0-9a-f]{64}$/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('sessionIntegrityScan (the session-start seam)', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
    dirs.length = 0;
  });

  const project = () => {
    const root = mkdtempSync(join(tmpdir(), 'uap-scan-'));
    dirs.push(root);
    return root;
  };

  it('a first scan establishes the baseline without inventing events', () => {
    const root = project();
    mkdirSync(join(root, '.claude'), { recursive: true });
    writeFileSync(join(root, '.claude', 'settings.local.json'), '{}');
    const scan = sessionIntegrityScan(root);
    expect(scan.events).toEqual([]);
    expect(scan.banner).toEqual([]);
    expect(existsSync(join(root, '.uap', 'integrity', 'harness-config.json'))).toBe(true);
  });

  it('a config mutation after the baseline becomes a recorded fact', () => {
    const root = project();
    mkdirSync(join(root, '.factory'), { recursive: true });
    const cfg = join(root, '.factory', 'settings.local.json');
    writeFileSync(cfg, '{"a":1}');
    sessionIntegrityScan(root);
    writeFileSync(cfg, '{"a":2}');
    const scan = sessionIntegrityScan(root);
    expect(scan.events).toHaveLength(1);
    expect(scan.events[0].kind).toBe('harness-config-change');
    expect(scan.events[0].detail).toContain('.factory/settings.local.json');
    // Ledger got the event, and the banner is honest about its own limits.
    const ledger = readFileSync(join(root, '.uap', 'integrity-events.jsonl'), 'utf-8');
    expect(ledger).toContain('harness-config-change');
    expect(scan.banner.join('\n')).toContain('recorded facts, not blocks');
  });

  it('a removed config file is an event, not a silent shrink', () => {
    const root = project();
    mkdirSync(join(root, '.cursor'), { recursive: true });
    writeFileSync(join(root, '.cursor', 'hooks.json'), '{}');
    sessionIntegrityScan(root);
    rmSync(join(root, '.cursor', 'hooks.json'));
    const scan = sessionIntegrityScan(root);
    expect(scan.events.some((e) => e.detail.includes('removed'))).toBe(true);
  });

  it('the session-start template consumes the scan as a fail-open banner block', () => {
    const tpl = readFileSync(
      join(process.cwd(), 'templates', 'hooks', 'session-start.sh'),
      'utf-8'
    );
    expect(tpl).toContain('uap integrity session-scan --quiet');
    expect(tpl).toContain('[INTEGRITY]');
    expect(tpl).toMatch(/\|\| true/);
  });

  it('the tracker covers exactly the files the policy gate wires into', () => {
    // hooks doctor probes these same paths; the snapshot must not drift from
    // that list without someone noticing.
    expect(HARNESS_CONFIG_FILES).toContain('.claude/settings.local.json');
    expect(HARNESS_CONFIG_FILES).toContain('.codex/config.toml');
    expect(HARNESS_CONFIG_FILES).toContain('.uap/omp/settings.json');
  });

  it('the banner stays empty for an empty event list', () => {
    expect(formatIntegrityBanner([])).toEqual([]);
  });
});
