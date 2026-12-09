import { describe, expect, it } from 'vitest';
import { selectTemporalEvidence, selectTemporalScreenshots } from '../../src/delivery/visual-evidence.js';

describe('temporal visual evidence', () => {
  it('keeps menu, first, intermediate, and final frames within the cap', () => {
    const shots = ['/tmp/scene-menu.png', ...Array.from({ length: 12 }, (_, i) => `/tmp/scene-t${i}.png`)];
    const selected = selectTemporalScreenshots(shots, 6);
    expect(selected).toHaveLength(6);
    expect(selected[0]).toBe('/tmp/scene-menu.png');
    expect(selected).toContain('/tmp/scene-t0.png');
    expect(selected).toContain('/tmp/scene-t11.png');
    expect(selected.some((path) => /scene-t[1-9]\.png/.test(path))).toBe(true);
  });

  it('round-robins pages and honors the vision judge image cap', () => {
    const pages = [
      ['/tmp/a-menu.png', '/tmp/a-t0.png', '/tmp/a-t1.png', '/tmp/a-t2.png', '/tmp/a-t3.png'],
      ['/tmp/b-menu.png', '/tmp/b-t0.png', '/tmp/b-t1.png', '/tmp/b-t2.png', '/tmp/b-t3.png'],
    ];
    const selected = selectTemporalEvidence(pages, 4, 4);
    expect(selected).toEqual(['/tmp/a-t3.png', '/tmp/b-t3.png', '/tmp/a-menu.png', '/tmp/b-menu.png']);
    expect(selectTemporalScreenshots(['a', 'a', 'b'], 1)).toEqual(['b']);
  });

  const page = (name: string) => [
    `/tmp/${name}-menu.png`,
    ...Array.from({ length: 5 }, (_, i) => `/tmp/${name}-t${i}.png`),
  ];

  it('reserves every page final under a tight three-page budget', () => {
    const selected = selectTemporalEvidence([page('a'), page('b'), page('c')], 4, 4);
    expect(selected).toHaveLength(4);
    for (const name of ['a', 'b', 'c']) expect(selected).toContain(`/tmp/${name}-t4.png`);
  });

  it('prefers playing finals over menu-only evidence on four pages', () => {
    const selected = selectTemporalEvidence(['a', 'b', 'c', 'd'].map(page), 4, 4);
    expect(selected).toEqual(['/tmp/a-t4.png', '/tmp/b-t4.png', '/tmp/c-t4.png', '/tmp/d-t4.png']);
  });

  it('retains all five page finals and defines caps smaller than the page count', () => {
    const pages = ['a', 'b', 'c', 'd', 'e'].map(page);
    const selected = selectTemporalEvidence(pages, 4, 12);
    expect(selected).toHaveLength(12);
    for (const name of ['a', 'b', 'c', 'd', 'e']) expect(selected).toContain(`/tmp/${name}-t4.png`);
    expect(selectTemporalEvidence(pages, 4, 4)).toEqual([
      '/tmp/a-t4.png', '/tmp/b-t4.png', '/tmp/c-t4.png', '/tmp/d-t4.png',
    ]);
  });
});
