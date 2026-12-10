import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync,
  statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  atomicWriteSecure, atomicWriteSecurePreserved, closeSecureTarget, createSecureTarget, openSecureTarget,
  readSecureFile, removeSecureFile, writeSecureTarget,
} from '../../src/delivery/descriptor-fs.js';
import { setDescriptorFsPlatformForTests } from '../../src/delivery/descriptor-fs-platform.js';
import { acquirePendingQueueLock } from '../../src/delivery/pending-queue-lock.js';
import {
  applyPendingIntents, readAppliedIntents, readPendingIntents, type PendingIntent,
} from '../../src/delivery/pending-intents.js';

describe('macOS native dir_fd descriptor backend', () => {
  let root: string;
  let outside: string;
  let originalPath: string | undefined;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'portable-descriptor-root-'));
    outside = mkdtempSync(join(tmpdir(), 'portable-descriptor-outside-'));
    originalPath = process.env.PATH;
    setDescriptorFsPlatformForTests('darwin');
  });

  afterEach(() => {
    setDescriptorFsPlatformForTests(null);
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  it('preserves binary atomic replacement, private modes, and expected-inode removal', () => {
    const original = Buffer.from([0xff, 0x0d, 0x0a, 0x20, 0x00, 0x41]);
    const first = atomicWriteSecure(root, 'nested/queue.jsonl', original);
    expect(readSecureFile(root, 'nested/queue.jsonl')).toEqual(original);
    expect(statSync(join(root, 'nested', 'queue.jsonl')).mode & 0o777).toBe(0o600);
    const replacement = Buffer.from('retained\r\n\nlast-without-newline');
    const second = atomicWriteSecure(root, 'nested/queue.jsonl', replacement, first);
    expect(second).not.toEqual(first);
    expect(readSecureFile(root, 'nested/queue.jsonl')).toEqual(replacement);
    removeSecureFile(root, 'nested/queue.jsonl', second);
    expect(readSecureFile(root, 'nested/queue.jsonl')).toBeNull();
  });

  it('creates and writes a private lock-shaped target', () => {
    const target = createSecureTarget(root, '.uap/deliver.lock');
    try {
      writeSecureTarget(target, `${process.pid}|started`);
      expect(target.bytes.toString('utf8')).toBe(`${process.pid}|started`);
    } finally {
      closeSecureTarget(target);
    }
    expect(readFileSync(join(root, '.uap', 'deliver.lock'), 'utf8')).toBe(`${process.pid}|started`);
    expect(statSync(join(root, '.uap', 'deliver.lock')).mode & 0o777).toBe(0o600);
  });

  it('refuses ancestor and final-component symlinks without touching outside state', () => {
    symlinkSync(outside, join(root, 'alias'), 'dir');
    expect(() => openSecureTarget(root, 'alias/escaped.js', true)).toThrow();
    expect(existsSync(join(outside, 'escaped.js'))).toBe(false);
    const target = join(outside, 'target.js');
    symlinkSync(target, join(root, 'dangling.js'));
    expect(() => openSecureTarget(root, 'dangling.js', true)).toThrow();
    writeFileSync(target, 'outside');
    symlinkSync(target, join(root, 'existing.js'));
    expect(() => openSecureTarget(root, 'existing.js', true)).toThrow();
    expect(readFileSync(target, 'utf8')).toBe('outside');
  });

  it('refuses non-regular leaves without blocking', () => {
    expect(spawnSync('mkfifo', [join(root, 'fifo')]).status).toBe(0);
    expect(() => openSecureTarget(root, 'fifo')).toThrow(/non-regular|ENXIO/);
    expect(() => openSecureTarget('/', 'dev/null')).toThrow(/non-regular/);
  });

  it('never writes through a path substituted after target capture', () => {
    const path = join(root, 'direct.js');
    writeFileSync(path, 'before');
    const target = openSecureTarget(root, 'direct.js');
    expect(target).not.toBeNull();
    if (!target) return;
    try {
      writeFileSync(join(root, 'replacement'), 'substituted');
      renameSync(join(root, 'replacement'), path);
      expect(() => writeSecureTarget(target, 'unsafe')).toThrow(/identity changed/);
      expect(readFileSync(path, 'utf8')).toBe('substituted');
    } finally {
      closeSecureTarget(target);
    }
  });

  it('refuses atomic replacement and removal after inode substitution', () => {
    const expected = atomicWriteSecure(root, 'atomic.js', 'original');
    writeFileSync(join(root, 'substitute'), 'substituted');
    renameSync(join(root, 'substitute'), join(root, 'atomic.js'));
    expect(() => atomicWriteSecure(root, 'atomic.js', 'rollback', expected)).toThrow(/identity changed/);
    expect(() => removeSecureFile(root, 'atomic.js', expected)).toThrow(/identity changed/);
    expect(readFileSync(join(root, 'atomic.js'), 'utf8')).toBe('substituted');
  });

  it('preserves the actual old inode and exchanges back a pathname substitute', () => {
    const expected = atomicWriteSecure(root, 'queue.jsonl', 'original');
    const quarantine = '.queue.jsonl.replaced-test';
    const replacement = atomicWriteSecurePreserved(root, 'queue.jsonl', Buffer.from('replacement'), expected, quarantine);
    expect(readSecureFile(root, 'queue.jsonl')).toEqual(Buffer.from('replacement'));
    expect(readSecureFile(root, quarantine)).toEqual(Buffer.from('original'));
    expect(replacement).not.toEqual(expected);

    writeFileSync(join(root, 'substitute'), 'substituted');
    renameSync(join(root, 'substitute'), join(root, 'queue.jsonl'));
    expect(() => atomicWriteSecurePreserved(
      root, 'queue.jsonl', Buffer.from('unsafe'), replacement, '.queue.jsonl.replaced-second',
    )).toThrow(/identity changed/);
    expect(readFileSync(join(root, 'queue.jsonl'), 'utf8')).toBe('substituted');
    expect(existsSync(join(root, '.queue.jsonl.replaced-second'))).toBe(false);
    expect(readdirSync(root).filter((name) => name.includes('.tmp-'))).toEqual([]);
  });

  it('does not clobber a file created during originally absent replacement', () => {
    writeFileSync(join(root, 'late.jsonl'), 'late-writer');
    expect(() => atomicWriteSecurePreserved(root, 'late.jsonl', Buffer.from('transaction'), null, ''))
      .toThrow(/EEXIST|already exists|file exists/i);
    expect(readFileSync(join(root, 'late.jsonl'), 'utf8')).toBe('late-writer');
    expect(readdirSync(root).filter((name) => name.includes('.tmp-'))).toEqual([]);
  });

  it('reads, replays, archives, and consumes a pending intent through the portable queue lock', () => {
    const intent: PendingIntent = {
      ts: 1, tool: 'Write', file_path: 'created.js', edit: { content: 'export const created = true;\n' },
    };
    mkdirSync(join(root, '.uap'));
    const log = join(root, '.uap', 'pending-deliver.jsonl');
    writeFileSync(log, JSON.stringify(intent) + '\n', { mode: 0o600 });
    expect(readPendingIntents(root)).toEqual([intent]);

    const result = applyPendingIntents(root);
    expect(result.applied).toHaveLength(1);
    expect(readFileSync(join(root, 'created.js'), 'utf8')).toBe('export const created = true;\n');
    expect(readPendingIntents(root)).toEqual([]);
    expect(readAppliedIntents(root)).toHaveLength(1);
    expect(readFileSync(log, 'utf8')).toBe('');
    expect(statSync(log).mode & 0o777).toBe(0o600);
    expect(statSync(join(root, '.uap', 'pending-deliver.applied.jsonl')).mode & 0o777).toBe(0o600);
    expect(readdirSync(join(root, '.uap')).filter((name) => name.includes('.ready-'))).toEqual([]);
    expect(statSync(log + '.lock').isFile()).toBe(true);
    const release = acquirePendingQueueLock(log, 100);
    release();
  });

  it('ignores malicious cwd and PYTHONPATH modules in both Python helpers', () => {
    const cwdSentinel = join(root, 'cwd-module-executed');
    const pathSentinel = join(outside, 'pythonpath-module-executed');
    writeFileSync(join(root, 'stat.py'),
      `open(${JSON.stringify(cwdSentinel)}, 'w').write('executed')\n`);
    for (const name of ['json.py', 're.py', 'stat.py']) {
      writeFileSync(join(outside, name),
        `open(${JSON.stringify(pathSentinel)}, 'w').write('executed')\n`);
    }
    writeFileSync(join(root, 'target'), 'payload');
    const result = join(root, 'helper-result');
    const moduleUrl = (rel: string): string => pathToFileURL(resolve(process.cwd(), rel)).href;
    const worker = [
      `import { readSecureFile } from ${JSON.stringify(moduleUrl('src/delivery/descriptor-fs.ts'))};`,
      `import { setDescriptorFsPlatformForTests } from ${JSON.stringify(moduleUrl('src/delivery/descriptor-fs-platform.ts'))};`,
      `import { acquirePendingQueueLock } from ${JSON.stringify(moduleUrl('src/delivery/pending-queue-lock.ts'))};`,
      "import { writeFileSync } from 'node:fs';",
      "import { join } from 'node:path';",
      'try {',
      '  setDescriptorFsPlatformForTests(\'darwin\');',
      '  const bytes = readSecureFile(process.argv[1], \'target\');',
      '  if (bytes?.toString() !== \'payload\') throw new Error(\'descriptor read failed\');',
      '  const release = acquirePendingQueueLock(join(process.argv[1], \'.uap\', \'pending-deliver.jsonl\'), 100);',
      '  release();',
      '  writeFileSync(process.argv[2], \'ok\');',
      '} catch (error) {',
      '  writeFileSync(process.argv[2], String(error));',
      '  process.exitCode = 1;',
      '}',
    ].join('\n');
    const completed = spawnSync(process.execPath, [
      '--import', moduleUrl('node_modules/tsx/dist/loader.mjs'),
      '--input-type=module', '--eval', worker, root, result,
    ], {
      cwd: root,
      env: { ...process.env, PYTHONPATH: outside },
      encoding: 'utf8',
      timeout: 10_000,
    });
    expect({ cwdShadow: existsSync(cwdSentinel), pathShadow: existsSync(pathSentinel) })
      .toEqual({ cwdShadow: false, pathShadow: false });
    expect(completed.status, completed.stderr).toBe(0);
    expect(readFileSync(result, 'utf8')).toBe('ok');
  });
  it('does not misreport a helper-launch failure as an empty pending queue', () => {
    mkdirSync(join(root, '.uap'));
    writeFileSync(join(root, '.uap', 'pending-deliver.jsonl'), JSON.stringify({
      ts: 1, tool: 'Write', file_path: 'file.js', edit: { content: 'x' },
    }) + '\n');
    process.env.PATH = join(root, 'missing-bin');
    expect(() => readPendingIntents(root)).toThrow(/portable descriptor helper failed/);
  });

  it.each(['../escape', '/absolute', './dot', 'a/../escape'])('rejects unsafe path %s', (path) => {
    expect(() => openSecureTarget(root, path, true)).toThrow(/unsafe relative path/);
  });
});
