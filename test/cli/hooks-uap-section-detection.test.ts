import { describe, it, expect } from 'vitest';
import { hasUapSection } from '../../src/cli/hooks.js';

describe('hasUapSection — AGENTS.md idempotence across the name rename', () => {
  it('detects the section written under the current expansion', () => {
    expect(hasUapSection('## Universal Agent Policy (UAP)\n\nbody')).toBe(true);
  });

  it('still detects sections written under the pre-rename expansion', () => {
    // Projects scaffolded before the rename must not get a second copy appended.
    expect(hasUapSection('## Universal Agent Protocol (UAP)\n\nbody')).toBe(true);
  });

  it('reports absent for a file that never had the section', () => {
    expect(hasUapSection('# AGENTS.md\n\nhandwritten notes only')).toBe(false);
  });

  it('is false for an empty file', () => {
    expect(hasUapSection('')).toBe(false);
  });
});
