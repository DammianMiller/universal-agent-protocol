import { describe, expect, it } from 'vitest';
import { epicAcceptanceSpec } from '../../src/delivery/epic-acceptance-view.js';

describe('epicAcceptanceSpec', () => {
  it('strips the criteria-lint evidence clause but keeps the behavioral assertion', () => {
    const spec = [
      'EPIC — Game shell and bird physics:',
      'Create the page shell.',
      'Acceptance criteria:',
      '- window.__flappyY is a number updated each frame and window.__flapCount increments on Space or click' +
        ' — ACCEPTANCE EVIDENCE REQUIRED: prove this with an executable check — a .uap/user-paths.json journey' +
        ' that PERFORMS the interaction (click/fill/press/request/run) and then ASSERTS its observable effect,' +
        ' or a test/script that exercises it. "Page loads without console errors" or code inspection alone do' +
        ' NOT satisfy this criterion.',
      '- window.__gameOver is boolean false on load',
    ].join('\n');
    const out = epicAcceptanceSpec(spec);
    expect(out).not.toContain('ACCEPTANCE EVIDENCE REQUIRED');
    expect(out).not.toContain('user-paths.json');
    expect(out).toContain('window.__flappyY is a number updated each frame');
    expect(out).toContain('(verify from the implementation and its runtime test hooks)');
    expect(out).toContain('- window.__gameOver is boolean false on load');
  });

  it('drops build-time "Do not add" scope steering from goals and criteria', () => {
    const spec = [
      'EPIC — Game shell:',
      'Create the page shell with bird physics. Do not add pipes, collision, scoring, or restart yet.',
      'Acceptance criteria:',
      '- Do not add pipes yet',
      '- index.html contains a canvas',
      '- collision, game over, and restart are not implemented yet',
    ].join('\n');
    const out = epicAcceptanceSpec(spec);
    expect(out).not.toMatch(/Do not add/i);
    expect(out).toContain('Create the page shell with bird physics.');
    expect(out).toContain('- index.html contains a canvas');
  });

  it('leaves an already-clean spec byte-identical apart from whitespace', () => {
    const spec = 'EPIC — Pipes:\nScroll pipes with random gaps.\nAcceptance criteria:\n- pipes spawn within 1s of load';
    expect(epicAcceptanceSpec(spec)).toBe(spec);
  });
});
