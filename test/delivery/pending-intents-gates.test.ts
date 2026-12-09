/**
 * P9 incident follow-up (2026-12-09, voxel-pagoda-ds4.1-10): the --pending
 * replay applied a failed run's boot shim over the operator's WORKING
 * index.html under "no required fast gates detected — applied without
 * verification", consuming the intents before any gate ran. These tests pin
 * the corrected semantics: consumption is DEFERRED until the caller's
 * post-apply verification passes, a failed verification rolls the tree back
 * to the exact pre-apply bytes, and replacing an EXISTING file when no gate
 * can verify the result is refused atomically.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  readPendingIntents,
  applyPendingIntents,
  commitPendingIntents,
  revertAppliedFiles,
} from '../../src/delivery/pending-intents.js';

describe('pending-intents apply-path verification (P9 incident fix)', () => {
  let dir: string;

  const record = (intents: object[]) => {
    mkdirSync(join(dir, '.uap'), { recursive: true });
    writeFileSync(join(dir, '.uap', 'pending-deliver.jsonl'),
      intents.map((i) => JSON.stringify(i)).join('\n') + '\n');
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'pend-gates-'));
    writeFileSync(join(dir, 'index.html'), '<html><body>working artifact</body></html>\n');
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('refuses ATOMICALLY when a mixed queue has an unsupported existing replacement', () => {
    const original = readFileSync(join(dir, 'index.html'), 'utf-8');
    writeFileSync(join(dir, 'notes.py'), 'original = True\n');
    record([
      { ts: 1, tool: 'Write', file_path: 'index.html', edit: { content: '<html>valid static candidate</html>' } },
      { ts: 2, tool: 'Write', file_path: 'notes.py', edit: { content: 'original = False\n' } },
    ]);
    const res = applyPendingIntents(dir, undefined, { refuseUnverifiedReplace: true });
    expect(res.applied).toHaveLength(0);
    expect(res.refusedUnverified).toHaveLength(2);
    expect(res.refusedUnverified[0].reason).toMatch(/unverified replacement refused/);
    expect(res.refusedUnverified[0].reason).toContain('notes.py');
    expect(readFileSync(join(dir, 'index.html'), 'utf-8')).toBe(original);
    expect(readFileSync(join(dir, 'notes.py'), 'utf-8')).toBe('original = True\n');
    expect(readPendingIntents(dir)).toHaveLength(2);
  });

  it('still creates NEW files when no gates are present (scaffolding has no original to destroy)', () => {
    record([{ ts: 1, tool: 'Write', file_path: 'src/new.ts', edit: { content: 'export const n = 1;\n' } }]);
    const res = applyPendingIntents(dir, undefined, { refuseUnverifiedReplace: true });
    expect(res.applied).toHaveLength(1);
    expect(res.refusedUnverified).toHaveLength(0);
    expect(readFileSync(join(dir, 'src', 'new.ts'), 'utf-8')).toContain('n = 1');
  });

  it('defers consumption and rolls the tree back to the exact pre-apply bytes on failure', () => {
    const original = readFileSync(join(dir, 'index.html'), 'utf-8');
    record([
      { ts: 1, tool: 'Write', file_path: 'index.html', edit: { content: '<html>overwritten</html>' } },
      { ts: 2, tool: 'Write', file_path: 'fresh.ts', edit: { content: 'export const f = true;\n' } },
    ]);
    const res = applyPendingIntents(dir, undefined, { deferConsumption: true });
    expect(res.applied).toHaveLength(2);
    // nothing consumed yet — the queue is untouched until the caller commits
    expect(readPendingIntents(dir)).toHaveLength(2);
    // simulate a FAILED post-apply verification: roll back, drop the commit
    const rb = revertAppliedFiles(res.revert);
    expect(rb.restored).toBe(1);
    expect(rb.removed).toBe(1);
    expect(readFileSync(join(dir, 'index.html'), 'utf-8')).toBe(original);
    expect(existsSync(join(dir, 'fresh.ts'))).toBe(false);
    expect(readPendingIntents(dir)).toHaveLength(2); // still re-runnable
    expect(res.deferredCommit).toHaveLength(1); // dropped by the caller, never committed
  });

  it('commits deferred consumption once the post-apply verification passes', () => {
    record([{ ts: 1, tool: 'Write', file_path: 'index.html', edit: { content: '<html>verified</html>' } }]);
    const res = applyPendingIntents(dir, undefined, { deferConsumption: true });
    expect(res.applied).toHaveLength(1);
    expect(readPendingIntents(dir)).toHaveLength(1);
    commitPendingIntents(res.deferredCommit ?? []);
    expect(readPendingIntents(dir)).toHaveLength(0);
  });
});
