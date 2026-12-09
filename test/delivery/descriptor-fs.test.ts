import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  atomicWriteSecure, closeSecureTarget, openSecureTarget, readSecureFile,
  removeSecureFile, writeSecureTarget,
} from '../../src/delivery/descriptor-fs.js';

describe('descriptor-anchored filesystem writes', () => {
  let root: string;
  let outside: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'descriptor-root-'));
    outside = mkdtempSync(join(tmpdir(), 'descriptor-outside-'));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  it('atomically replaces root-level bytes and removes only the expected inode', () => {
    const original = Buffer.from([0xff, 0x0d, 0x0a, 0x20, 0x00, 0x41]);
    const first = atomicWriteSecure(root, 'queue.jsonl', original);
    expect(readSecureFile(root, 'queue.jsonl')).toEqual(original);
    const replacement = Buffer.from('retained\r\n\nlast-without-newline');
    const second = atomicWriteSecure(root, 'queue.jsonl', replacement, first);
    expect(second).not.toEqual(first);
    expect(readSecureFile(root, 'queue.jsonl')).toEqual(replacement);
    removeSecureFile(root, 'queue.jsonl', second);
    expect(readSecureFile(root, 'queue.jsonl')).toBeNull();
  });

  it('rejects an ancestor-directory symlink without creating an outside file', () => {
    symlinkSync(outside, join(root, 'alias'), 'dir');
    expect(() => openSecureTarget(root, 'alias/escaped.js', true)).toThrow();
    expect(existsSync(join(outside, 'escaped.js'))).toBe(false);
  });

  it('rejects dangling and existing final-component symlinks', () => {
    const target = join(outside, 'target.js');
    symlinkSync(target, join(root, 'dangling.js'));
    expect(() => openSecureTarget(root, 'dangling.js', true)).toThrow();
    writeFileSync(target, 'outside');
    symlinkSync(target, join(root, 'existing.js'));
    expect(() => openSecureTarget(root, 'existing.js', true)).toThrow();
    expect(readFileSync(target, 'utf8')).toBe('outside');
  });

  it('rejects directory, FIFO, socket, and device leaves without blocking', () => {
    mkdirSync(join(root, 'directory'));
    expect(() => openSecureTarget(root, 'directory')).toThrow();
    const fifo = spawnSync('mkfifo', [join(root, 'fifo')]);
    expect(fifo.status).toBe(0);
    expect(() => openSecureTarget(root, 'fifo')).toThrow(/non-regular|ENXIO/);
    const socket = spawnSync('python3', [
      '-c', 'import socket,sys; s=socket.socket(socket.AF_UNIX); s.bind(sys.argv[1]); s.close()',
      join(root, 'socket'),
    ]);
    expect(socket.status).toBe(0);
    expect(() => openSecureTarget(root, 'socket')).toThrow(/non-regular|ENXIO/);
    expect(() => openSecureTarget('/', 'dev/null')).toThrow(/non-regular/);
  });

  it('refuses to overwrite a substituted inode during atomic restoration', () => {
    const expected = atomicWriteSecure(root, 'target.js', 'original');
    writeFileSync(join(root, 'replacement'), 'substituted');
    renameSync(join(root, 'replacement'), join(root, 'target.js'));
    expect(() => atomicWriteSecure(root, 'target.js', 'rollback', expected)).toThrow(/identity changed/);
    expect(readFileSync(join(root, 'target.js'), 'utf8')).toBe('substituted');
    expect(() => removeSecureFile(root, 'target.js', expected)).toThrow(/identity changed/);
    expect(readFileSync(join(root, 'target.js'), 'utf8')).toBe('substituted');
  });

  it('captures and writes through the same descriptor identity', () => {
    writeFileSync(join(root, 'direct.js'), 'before');
    const target = openSecureTarget(root, 'direct.js');
    expect(target).not.toBeNull();
    try {
      const identity = target?.identity;
      writeSecureTarget(target!, 'after');
      expect(target?.identity).toEqual(identity);
      expect(target?.bytes.toString('utf8')).toBe('after');
    } finally {
      if (target) closeSecureTarget(target);
    }
    expect(readFileSync(join(root, 'direct.js'), 'utf8')).toBe('after');
  });

  it.each(['../escape', '/absolute', './dot', 'a/../escape'])('rejects unsafe path %s', (path) => {
    expect(() => openSecureTarget(root, path, true)).toThrow(/unsafe relative path/);
  });
});
