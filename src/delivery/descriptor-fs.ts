import {
  closeSync, constants, fstatSync, fsyncSync, ftruncateSync, linkSync, mkdirSync,
  openSync, readFileSync, renameSync, unlinkSync, writeFileSync, writeSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { isAbsolute, resolve, sep } from 'node:path';
import { usingPortableDescriptorFs } from './descriptor-fs-platform.js';
import {
  atomicWritePortable, atomicWritePortablePreserved, closePortableTarget, createPortableTarget, linkPortableFile, openPortableTarget,
  removePortableFile, writePortableTarget,
} from './descriptor-fs-portable.js';
import {
  runDescriptorAtomicReplaceBarrierForTests, runDescriptorRemoveBarrierForTests,
  runDescriptorRemoveFaultForTests,
} from './descriptor-fs-test-hooks.js';

const DIR_FLAGS = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const FILE_FLAGS = constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const at = (fd: number, name: string): string => `/proc/self/fd/${fd}/${name}`;

export interface SecureIdentity { dev: number; ino: number }
export interface SecureTarget {
  abs: string;
  /** Live Linux descriptor, or -1 for a helper-backed portable target. */
  fd: number;
  created: boolean;
  identity: SecureIdentity;
  bytes: Buffer;
}

function components(rel: string, allowEmpty = false): string[] {
  if (isAbsolute(rel) || rel.includes('\0')) throw new Error(`unsafe relative path: ${rel}`);
  if (rel === '' && allowEmpty) return [];
  const parts = rel.split(/[\\/]/);
  if ((!allowEmpty && rel === '') || parts.some((p) => !p || p === '.' || p === '..')) {
    throw new Error(`unsafe relative path: ${rel}`);
  }
  return rel === '' ? [] : parts;
}

function identity(fd: number): SecureIdentity {
  const stat = fstatSync(fd);
  if (!stat.isFile()) throw new Error('non-regular file refused');
  return { dev: stat.dev, ino: stat.ino };
}

export function sameIdentity(a: SecureIdentity, b: SecureIdentity): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

function openLeaf(parent: number, name: string, create: boolean, mode = 0o666): { fd: number; created: boolean } {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(at(parent, name), FILE_FLAGS);
      try { identity(fd); } catch (error) { closeSync(fd); throw error; }
      return { fd, created: false };
    } catch (error) {
      if (!create || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      try {
        const fd = openSync(at(parent, name), FILE_FLAGS | constants.O_CREAT | constants.O_EXCL, mode);
        return { fd, created: true };
      } catch (creationError) {
        if ((creationError as NodeJS.ErrnoException).code !== 'EEXIST') throw creationError;
      }
    }
  }
  throw new Error(`could not open regular file safely: ${name}`);
}

export function openSecureDirectory(root: string, rel = '', create = false): number {
  if (usingPortableDescriptorFs()) {
    throw new Error('raw directory descriptors are unavailable with portable descriptor I/O');
  }
  let fd = openSync(resolve(root), DIR_FLAGS);
  try {
    for (const part of components(rel, true)) {
      let next: number;
      try {
        next = openSync(at(fd, part), DIR_FLAGS);
      } catch (error) {
        if (!create || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        mkdirSync(at(fd, part));
        next = openSync(at(fd, part), DIR_FLAGS);
      }
      closeSync(fd);
      fd = next;
    }
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

export function openSecureTarget(root: string, rel: string, create = false): SecureTarget | null {
  if (usingPortableDescriptorFs()) {
    components(rel);
    return openPortableTarget(root, rel, create);
  }
  const parts = components(rel);
  const name = parts.pop() as string;
  let parent: number;
  try { parent = openSecureDirectory(root, parts.join(sep), create); }
  catch (error) {
    if (!create && (error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  try {
    let leaf: { fd: number; created: boolean };
    try { leaf = openLeaf(parent, name, create); } catch (error) {
      if (!create && (error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
    try {
      return {
        abs: resolve(root, rel), fd: leaf.fd, created: leaf.created,
        identity: identity(leaf.fd), bytes: readFileSync(leaf.fd),
      };
    } catch (error) {
      closeSync(leaf.fd);
      throw error;
    }
  } finally {
    closeSync(parent);
  }
}

export function createSecureTarget(root: string, rel: string): SecureTarget {
  if (usingPortableDescriptorFs()) {
    components(rel);
    return createPortableTarget(root, rel);
  }
  const parts = components(rel);
  const name = parts.pop() as string;
  const parent = openSecureDirectory(root, parts.join(sep), true);
  try {
    const fd = openSync(at(parent, name), FILE_FLAGS | constants.O_CREAT | constants.O_EXCL, 0o600);
    return {
      abs: resolve(root, rel), fd, created: true,
      identity: identity(fd), bytes: Buffer.alloc(0),
    };
  } finally {
    closeSync(parent);
  }
}

export function secureErrorIdentity(
  error: unknown, key: 'secureReplacement' | 'secureDisplacedIdentity',
): SecureIdentity | null {
  if (!error || typeof error !== 'object') return null;
  const value = Reflect.get(error, key) as unknown;
  if (!value || typeof value !== 'object') return null;
  const candidate = value as { dev?: unknown; ino?: unknown };
  return typeof candidate.dev === 'number' && typeof candidate.ino === 'number'
    ? { dev: candidate.dev, ino: candidate.ino }
    : null;
}

export function secureWriteReplacement(error: unknown): SecureIdentity | null {
  return secureErrorIdentity(error, 'secureReplacement');
}

export function closeSecureTarget(target: SecureTarget): void {
  if (target.fd === -1) {
    closePortableTarget(target);
    return;
  }
  closeSync(target.fd);
}

export function writeSecureTarget(target: SecureTarget, bytes: Buffer | string): void {
  const data = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  if (target.fd === -1) {
    writePortableTarget(target, data);
    return;
  }
  ftruncateSync(target.fd, 0);
  for (let offset = 0; offset < data.length;) {
    offset += writeSync(target.fd, data, offset, data.length - offset, offset);
  }
  fsyncSync(target.fd);
  if (!sameIdentity(identity(target.fd), target.identity)) throw new Error('target identity changed during write');
  // Linux-only TOCTOU: the captured fd can be an orphaned inode after another
  // writer atomically renames a replacement over the pathname. Reopen the
  // pathname and require its identity to still match before reporting success;
  // the portable backend already rejects this case through its own protocol.
  // O_NONBLOCK keeps a substituted FIFO from blocking openSync forever; the
  // regular-file identity check still rejects the substituted pathname.
  const pathnameFd = openSync(target.abs, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!sameIdentity(identity(pathnameFd), target.identity)) {
      throw new Error(`target pathname was substituted during write: ${target.abs}`);
    }
  } finally { closeSync(pathnameFd); }
  target.bytes = Buffer.from(data);
}

export function readSecureFile(root: string, rel: string): Buffer | null {
  const target = openSecureTarget(root, rel);
  if (!target) return null;
  try { return target.bytes; } finally { closeSecureTarget(target); }
}

export function atomicWriteSecure(
  root: string, rel: string, bytes: Buffer | string, expected?: SecureIdentity,
): SecureIdentity {
  if (usingPortableDescriptorFs()) {
    const name = components(rel).pop() as string;
    const temp = `.${name}.tmp-${process.pid}-${randomUUID()}`;
    const data = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
    return atomicWritePortable(root, rel, data, expected, temp);
  }
  const parts = components(rel);
  const name = parts.pop() as string;
  const parent = openSecureDirectory(root, parts.join(sep), true);
  const temp = `.${name}.tmp-${process.pid}-${randomUUID()}`;
  let tempFd: number | null = null;
  let replacement: SecureIdentity | null = null;
  try {
    try {
      const current = openLeaf(parent, name, false);
      try {
        if (expected && !sameIdentity(identity(current.fd), expected)) throw new Error(`file identity changed: ${rel}`);
      } finally { closeSync(current.fd); }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || expected) throw error;
    }
    const leaf = openLeaf(parent, temp, true, 0o600);
    if (!leaf.created) throw new Error('temporary file already existed');
    tempFd = leaf.fd;
    writeFileSync(tempFd, bytes);
    const writtenIdentity = identity(tempFd);
    fsyncSync(tempFd);
    closeSync(tempFd);
    tempFd = null;
    renameSync(at(parent, temp), at(parent, name));
    replacement = writtenIdentity;
    fsyncSync(parent);
    return replacement;
  } catch (error) {
    if (replacement) {
      Object.assign(error instanceof Error ? error : new Error(String(error)), { secureReplacement: replacement });
    }
    throw error;
  } finally {
    if (tempFd !== null) closeSync(tempFd);
    try { unlinkSync(at(parent, temp)); } catch { /* renamed or never created */ }
    closeSync(parent);
  }
}

function restoreQuarantinedFile(
  parent: number, name: string, quarantine: string, movedIdentity: SecureIdentity,
): void {
  const current = openLeaf(parent, quarantine, false);
  try {
    if (!sameIdentity(identity(current.fd), movedIdentity)) {
      throw new Error(`quarantine identity changed: ${quarantine}`);
    }
    // link(2) fails on EEXIST instead of clobbering a newer target.
    linkSync(at(parent, quarantine), at(parent, name));
    fsyncSync(parent);
    const restored = openLeaf(parent, name, false);
    try {
      if (!sameIdentity(identity(restored.fd), movedIdentity)) {
        throw new Error(`restored target identity changed: ${name}`);
      }
    } finally { closeSync(restored.fd); }
  } finally { closeSync(current.fd); }
  unlinkSync(at(parent, quarantine));
  fsyncSync(parent);
}

function quarantineFailure(
  error: unknown, root: string, parentParts: readonly string[], quarantine: string,
  restorationError: unknown,
): Error {
  const failure = error instanceof Error ? error : new Error(String(error));
  Object.assign(failure, {
    quarantinePath: resolve(root, ...parentParts, quarantine),
    restorationError: restorationError instanceof Error ? restorationError.message : String(restorationError),
  });
  return failure;
}

/** Atomically exchange queue inodes and preserve the actual previous generation. */
export function atomicWriteSecurePreserved(
  root: string, rel: string, bytes: Buffer, expected: SecureIdentity | null, quarantine: string,
): SecureIdentity {
  const parts = components(rel);
  const name = parts.pop() as string;
  const temp = `.${name}.tmp-${process.pid}-${randomUUID()}`;
  runDescriptorAtomicReplaceBarrierForTests('before-rename', rel);
  const portable = usingPortableDescriptorFs();
  const parent = portable ? null : openSecureDirectory(root, parts.join(sep), true);
  let replacement: SecureIdentity | null = null;
  try {
    // The queue lock already requires the isolated Python helper. Use its
    // descriptor-anchored exchange on every backend so the pathname never
    // becomes absent and the actual previous inode is retained for validation.
    replacement = atomicWritePortablePreserved(
      root, rel, bytes, expected, temp, quarantine, portable,
    );
    runDescriptorAtomicReplaceBarrierForTests('after-rename', rel);
    if (parent !== null) fsyncSync(parent);
    return replacement;
  } catch (error) {
    if (replacement) {
      const failure = error instanceof Error ? error : new Error(String(error));
      Object.assign(failure, { secureMoved: true, secureReplacement: replacement });
      throw failure;
    }
    throw error;
  } finally {
    if (parent !== null) closeSync(parent);
  }
}

/** Preserve a validated inode under a random same-directory hard link. */
export function linkSecureFile(
  root: string, rel: string, quarantine: string, expected: SecureIdentity,
): SecureIdentity {
  const parts = components(rel);
  const quarantineParts = components(quarantine);
  const name = parts.pop() as string;
  const quarantineName = quarantineParts.pop() as string;
  if (parts.join(sep) !== quarantineParts.join(sep)) {
    throw new Error('preserved inode must share the target directory');
  }
  if (usingPortableDescriptorFs()) return linkPortableFile(root, rel, quarantine, expected);
  const parent = openSecureDirectory(root, parts.join(sep));
  try {
    const current = openLeaf(parent, name, false);
    let initial: SecureIdentity;
    try {
      initial = identity(current.fd);
      if (!sameIdentity(initial, expected)) throw new Error(`file identity changed: ${rel}`);
    } finally { closeSync(current.fd); }
    linkSync(at(parent, name), at(parent, quarantineName));
    const preserved = openLeaf(parent, quarantineName, false);
    try {
      if (!sameIdentity(identity(preserved.fd), initial)) {
        throw new Error(`preserved inode identity changed: ${quarantine}`);
      }
    } finally { closeSync(preserved.fd); }
    fsyncSync(parent);
    return initial;
  } finally { closeSync(parent); }
}

/** Move a target aside, validate that inode, and unlink only its quarantine name. */
export function removeSecureFile(
  root: string, rel: string, expected?: SecureIdentity, options?: { expectedBytes?: Buffer },
): void {
  runDescriptorRemoveBarrierForTests('before-open', rel);
  if (usingPortableDescriptorFs()) {
    components(rel);
    removePortableFile(root, rel, expected, options);
    return;
  }
  const parts = components(rel);
  const name = parts.pop() as string;
  let parent: number;
  try { parent = openSecureDirectory(root, parts.join(sep)); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  const quarantine = `.${name}.remove-${process.pid}-${randomUUID()}`;
  let moved = false;
  let unlinked = false;
  let movedIdentity: SecureIdentity | null = null;
  try {
    let initial: { fd: number; created: boolean };
    try { initial = openLeaf(parent, name, false); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    let initialIdentity: SecureIdentity;
    try { initialIdentity = identity(initial.fd); } finally { closeSync(initial.fd); }
    if (expected && !sameIdentity(initialIdentity, expected)) throw new Error(`file identity changed: ${rel}`);

    runDescriptorRemoveBarrierForTests('before-move', rel);
    renameSync(at(parent, name), at(parent, quarantine));
    moved = true;
    const movedTarget = openLeaf(parent, quarantine, false);
    let validatedMovedIdentity: SecureIdentity;
    try {
      validatedMovedIdentity = identity(movedTarget.fd);
      movedIdentity = validatedMovedIdentity;
    } finally { closeSync(movedTarget.fd); }
    if (
      !sameIdentity(validatedMovedIdentity, initialIdentity)
      || (expected && !sameIdentity(validatedMovedIdentity, expected))
    ) throw new Error(`file identity changed: ${rel}`);

    runDescriptorRemoveBarrierForTests('before-unlink', rel);
    runDescriptorRemoveFaultForTests(rel);
    if (options?.expectedBytes) {
      const target = openLeaf(parent, quarantine, false);
      let actual: Buffer;
      try { actual = readFileSync(target.fd); } finally { closeSync(target.fd); }
      if (!actual.equals(options.expectedBytes)) {
        throw Object.assign(new Error(`queue generation changed during cleanup: ${rel}`), {
          queueGenerationChanged: true,
        });
      }
    }
    unlinkSync(at(parent, quarantine));
    unlinked = true;
    fsyncSync(parent);
  } catch (error) {
    if (moved && !unlinked) {
      if (!movedIdentity) {
        throw quarantineFailure(
          error, root, parts, quarantine, new Error('restoration refused: moved identity unavailable'),
        );
      }
      try {
        runDescriptorRemoveBarrierForTests('before-restore', rel);
        restoreQuarantinedFile(parent, name, quarantine, movedIdentity);
      } catch (restorationError) {
        throw quarantineFailure(error, root, parts, quarantine, restorationError);
      }
    }
    throw error;
  } finally {
    closeSync(parent);
  }
}