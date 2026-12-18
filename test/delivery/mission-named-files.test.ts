import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync, utimesSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { missionNamedFiles } from '../../src/delivery/mission-files.js';

describe('missionNamedFiles', () => {
  let dir: string;
  afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

  it('returns existing mission-named files as absolute paths, skipping internal dirs', () => {
    dir = mkdtempSync(join(tmpdir(), 'mnf-'));
    writeFileSync(join(dir, 'index.html'), '<html></html>');
    writeFileSync(join(dir, 'game.js'), 'export {};');
    writeFileSync(join(dir, 'notes.md'), 'x');
    const found = missionNamedFiles(dir, 'Create index.html with game.js helpers. See docs/missing.css for ideas.');
    const bases = found.map((f) => f.split('/').pop());
    expect(bases).toContain('index.html');
    expect(bases).toContain('game.js');
    expect(bases).not.toContain('notes.md'); // not mission-named
  });

  it('returns empty when the tree holds none of the named files', () => {
    dir = mkdtempSync(join(tmpdir(), 'mnf2-'));
    writeFileSync(join(dir, 'other.py'), 'x');
    expect(missionNamedFiles(dir, 'Deliver app.html and style.css')).toEqual([]);
  });
});
