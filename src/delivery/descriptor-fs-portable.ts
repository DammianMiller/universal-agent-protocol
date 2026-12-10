import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import type { SecureIdentity, SecureTarget } from './descriptor-fs.js';
import {
  portableDescriptorAtomicReplaceFaultForTests,
  portableDescriptorRemoveBarrierPhaseForTests, portableDescriptorRemoveFaultForTests,
} from './descriptor-fs-test-hooks.js';

interface PortableLocation { root: string; rel: string }
interface PortableResult { metadata: Record<string, unknown>; payload: Buffer }

const locations = new WeakMap<SecureTarget, PortableLocation>();

/*
 * macOS fdesc entries duplicate an already-open descriptor; they are not Linux
 * /proc/self/fd symlinks suitable for trailing-component traversal. Keep every
 * path walk in native *at calls instead. One synchronous helper performs each
 * complete operation so its directory and leaf descriptors remain anchored.
 */
const PORTABLE_PROGRAM = String.raw`
import ctypes
import errno
import json
import os
import re
import stat
import struct
import sys
import time

DIR_FLAGS = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0)
FILE_FLAGS = os.O_RDWR | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)

class SecureFailure(Exception):
    pass

def emit(metadata, payload=b""):
    encoded = json.dumps(metadata, separators=(",", ":")).encode("utf-8")
    sys.stdout.buffer.write(struct.pack(">I", len(encoded)) + encoded + payload)

def components(rel, allow_empty=False):
    if os.path.isabs(rel) or "\0" in rel:
        raise SecureFailure("unsafe relative path: " + rel)
    if rel == "" and allow_empty:
        return []
    parts = re.split(r"[\\/]", rel)
    if (not allow_empty and rel == "") or any(p in ("", ".", "..") for p in parts):
        raise SecureFailure("unsafe relative path: " + rel)
    return [] if rel == "" else parts

def identity(fd):
    value = os.fstat(fd)
    if not stat.S_ISREG(value.st_mode):
        raise SecureFailure("non-regular file refused")
    return {"dev": value.st_dev, "ino": value.st_ino}

def open_directory(root, parts, create):
    fd = os.open(root, DIR_FLAGS)
    try:
        for part in parts:
            try:
                next_fd = os.open(part, DIR_FLAGS, dir_fd=fd)
            except OSError as error:
                if not create or error.errno != errno.ENOENT:
                    raise
                os.mkdir(part, dir_fd=fd)
                next_fd = os.open(part, DIR_FLAGS, dir_fd=fd)
            os.close(fd)
            fd = next_fd
        return fd
    except Exception:
        os.close(fd)
        raise

def open_leaf(parent, name, create, mode=0o666):
    for _ in range(2):
        try:
            fd = os.open(name, FILE_FLAGS, dir_fd=parent)
            try:
                ident = identity(fd)
            except Exception:
                os.close(fd)
                raise
            return fd, False, ident
        except OSError as error:
            if not create or error.errno != errno.ENOENT:
                raise
            try:
                fd = os.open(name, FILE_FLAGS | os.O_CREAT | os.O_EXCL, mode, dir_fd=parent)
                return fd, True, identity(fd)
            except OSError as creation_error:
                if creation_error.errno != errno.EEXIST:
                    raise
    raise SecureFailure("could not open regular file safely: " + name)

def read_all(fd):
    chunks = []
    while True:
        chunk = os.read(fd, 1024 * 1024)
        if not chunk:
            return b"".join(chunks)
        chunks.append(chunk)

def write_all(fd, data):
    os.ftruncate(fd, 0)
    os.lseek(fd, 0, os.SEEK_SET)
    view = memoryview(data)
    offset = 0
    while offset < len(view):
        offset += os.write(fd, view[offset:])
    os.fsync(fd)

def exchange_names(parent, left, right):
    libc = ctypes.CDLL(None, use_errno=True)
    symbol = "renameatx_np" if sys.platform == "darwin" else "renameat2"
    try:
        exchange = getattr(libc, symbol)
    except AttributeError:
        raise SecureFailure("atomic inode exchange is unavailable: " + symbol)
    exchange.argtypes = [
        ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint,
    ]
    exchange.restype = ctypes.c_int
    if exchange(parent, os.fsencode(left), parent, os.fsencode(right), 2) != 0:
        error = ctypes.get_errno()
        raise OSError(error, os.strerror(error), left + " <-> " + right)

def parent_parts(rel):
    parts = components(rel)
    return parts[:-1], parts[-1]

def expected_argument(index):
    raw = sys.argv[index]
    return json.loads(raw) if raw else None

def remove_test_barrier(phase, directory, owner):
    if not directory:
        return
    prefix = os.path.join(directory, phase + "-" + owner)
    with open(prefix + ".ready", "w", encoding="utf-8") as out:
        out.write("ready")
    deadline = time.monotonic() + 10
    while not os.path.exists(prefix + ".resume"):
        if time.monotonic() >= deadline:
            raise SecureFailure("timed out at descriptor remove test barrier: " + phase)
        time.sleep(0.005)

def restore_quarantine(parent, name, quarantine, moved_identity):
    current, _, current_identity = open_leaf(parent, quarantine, False)
    try:
        if current_identity != moved_identity:
            raise SecureFailure("quarantine identity changed: " + quarantine)
        # A hard link restores without replacing a newer target; EEXIST is safe.
        os.link(
            quarantine, name, src_dir_fd=parent, dst_dir_fd=parent,
            follow_symlinks=False,
        )
        os.fsync(parent)
        restored, _, restored_identity = open_leaf(parent, name, False)
        try:
            if restored_identity != moved_identity:
                raise SecureFailure("restored target identity changed: " + name)
        finally:
            os.close(restored)
    finally:
        os.close(current)
    os.unlink(quarantine, dir_fd=parent)
    os.fsync(parent)

def attach_restoration_failure(error, root, parent_rel, quarantine, restoration_error):
    error.quarantinePath = os.path.join(root, *parent_rel, quarantine)
    error.restorationError = str(restoration_error)

def remove_file(root, rel, expected, quarantine, barriers, owner, fault_options, expected_bytes):
    parent_rel, name = parent_parts(rel)
    try:
        parent = open_directory(root, parent_rel, False)
    except OSError as error:
        if error.errno == errno.ENOENT:
            return {"ok": True}
        raise
    moved = False
    unlinked = False
    moved_identity = None
    try:
        try:
            initial, _, initial_identity = open_leaf(parent, name, False)
        except OSError as error:
            if error.errno == errno.ENOENT:
                return {"ok": True}
            raise
        os.close(initial)
        if expected is not None and initial_identity != expected:
            raise SecureFailure("file identity changed: " + rel)

        remove_test_barrier("before-move", barriers["before-move"], owner)
        os.rename(name, quarantine, src_dir_fd=parent, dst_dir_fd=parent)
        moved = True
        moved_leaf, _, validated_moved_identity = open_leaf(parent, quarantine, False)
        os.close(moved_leaf)
        moved_identity = validated_moved_identity
        if validated_moved_identity != initial_identity or (
            expected is not None and validated_moved_identity != expected
        ):
            raise SecureFailure("file identity changed: " + rel)

        remove_test_barrier("before-unlink", barriers["before-unlink"], owner)
        if fault_options.get("fault", "") == "unlink-failure":
            raise OSError(errno.EIO, "injected remove unlink failure")
        if expected_bytes is not None:
            check_fd, _, _ = open_leaf(parent, quarantine, False)
            try:
                actual_bytes = read_all(check_fd)
            finally:
                os.close(check_fd)
            if actual_bytes != expected_bytes:
                error = SecureFailure("queue generation changed during cleanup: " + rel)
                error.queue_generation_changed = True
                raise error
        os.unlink(quarantine, dir_fd=parent)
        unlinked = True
        os.fsync(parent)
        return {"ok": True}
    except Exception as error:
        if moved and not unlinked:
            if moved_identity is None:
                attach_restoration_failure(
                    error, root, parent_rel, quarantine,
                    "restoration refused: moved identity unavailable",
                )
            else:
                try:
                    remove_test_barrier("before-restore", barriers["before-restore"], owner)
                    restore_quarantine(parent, name, quarantine, moved_identity)
                except Exception as restoration_error:
                    attach_restoration_failure(
                        error, root, parent_rel, quarantine, restoration_error,
                    )
        raise
    finally:
        os.close(parent)

try:
    operation, root, rel = sys.argv[1:4]
    root = os.path.abspath(root)
    if operation == "open":
        create = sys.argv[4] == "1"
        parent_rel, name = parent_parts(rel)
        parent = open_directory(root, parent_rel, create)
        try:
            leaf, created, ident = open_leaf(parent, name, create)
        finally:
            os.close(parent)
        try:
            payload = read_all(leaf)
        finally:
            os.close(leaf)
        emit({"ok": True, "created": created, "identity": ident}, payload)
    elif operation == "create":
        parent_rel, name = parent_parts(rel)
        parent = open_directory(root, parent_rel, True)
        try:
            leaf = os.open(name, FILE_FLAGS | os.O_CREAT | os.O_EXCL, 0o600, dir_fd=parent)
        finally:
            os.close(parent)
        try:
            ident = identity(leaf)
        finally:
            os.close(leaf)
        emit({"ok": True, "identity": ident})
    elif operation == "write":
        expected = expected_argument(4)
        data = sys.stdin.buffer.read()
        parent_rel, name = parent_parts(rel)
        parent = open_directory(root, parent_rel, False)
        try:
            leaf, _, ident = open_leaf(parent, name, False)
        finally:
            os.close(parent)
        try:
            if expected is not None and ident != expected:
                raise SecureFailure("file identity changed: " + rel)
            write_all(leaf, data)
            if identity(leaf) != ident:
                raise SecureFailure("target identity changed during write")
        finally:
            os.close(leaf)
        emit({"ok": True, "identity": ident})
    elif operation == "atomic":
        temp = sys.argv[4]
        expected = expected_argument(5)
        data = sys.stdin.buffer.read()
        parent_rel, name = parent_parts(rel)
        parent = open_directory(root, parent_rel, True)
        temp_fd = None
        replacement = None
        try:
            try:
                current, _, current_identity = open_leaf(parent, name, False)
                try:
                    if expected is not None and current_identity != expected:
                        raise SecureFailure("file identity changed: " + rel)
                finally:
                    os.close(current)
            except OSError as error:
                if error.errno != errno.ENOENT or expected is not None:
                    raise
            temp_fd, created, written_identity = open_leaf(parent, temp, True, 0o600)
            if not created:
                raise SecureFailure("temporary file already existed")
            write_all(temp_fd, data)
            os.close(temp_fd)
            temp_fd = None
            os.rename(temp, name, src_dir_fd=parent, dst_dir_fd=parent)
            replacement = written_identity
            os.fsync(parent)
            emit({"ok": True, "identity": replacement})
        except Exception as error:
            if replacement is not None:
                error.secureReplacement = replacement
            raise
        finally:
            if temp_fd is not None:
                os.close(temp_fd)
            try:
                os.unlink(temp, dir_fd=parent)
            except OSError:
                pass
            os.close(parent)
    elif operation == "atomic-preserve":
        temp = sys.argv[4]
        quarantine = sys.argv[5]
        expected = expected_argument(6)
        flush_parent = sys.argv[7] == "1"
        atomic_fault_options = json.loads(sys.argv[8]) if sys.argv[8] else {}
        atomic_fault = atomic_fault_options.get("fault", "")
        data = sys.stdin.buffer.read()
        parent_rel, name = parent_parts(rel)
        quarantine_parent, quarantine_name = parent_parts(quarantine) if quarantine else (parent_rel, "")
        if expected is not None and quarantine_parent != parent_rel:
            raise SecureFailure("preserved inode must share the target directory")
        parent = open_directory(root, parent_rel, True)
        temp_fd = None
        moved = False
        replacement = None
        exchanged = False
        preserved = False
        temp_is_new = True
        try:
            temp_fd, created, written_identity = open_leaf(parent, temp, True, 0o600)
            if not created:
                raise SecureFailure("temporary file already existed")
            write_all(temp_fd, data)
            os.close(temp_fd)
            temp_fd = None
            if expected is not None:
                # RENAME_EXCHANGE installs the new inode without an absent-path
                # window and leaves the actual previous inode at the temp name.
                exchange_names(parent, temp, name)
                exchanged = True
                temp_is_new = False
                moved = True
                replacement = written_identity
                moved_leaf, _, moved_identity = open_leaf(parent, temp, False)
                os.close(moved_leaf)
                if moved_identity != expected:
                    raise SecureFailure("file identity changed: " + rel)
                if atomic_fault in (
                    "quarantine-link-rollback-failure",
                    "quarantine-link-missing-target",
                    "quarantine-link-rollback-substitution",
                ):
                    raise OSError(errno.EIO, "injected quarantine link failure")
                os.link(temp, quarantine_name, src_dir_fd=parent, dst_dir_fd=parent,
                        follow_symlinks=False)
                preserved = True
                os.unlink(temp, dir_fd=parent)
            else:
                # link(2) provides no-clobber creation for an originally absent file.
                os.link(temp, name, src_dir_fd=parent, dst_dir_fd=parent,
                        follow_symlinks=False)
                replacement = written_identity
                moved = True
                os.unlink(temp, dir_fd=parent)
            if flush_parent:
                os.fsync(parent)
            emit({"ok": True, "identity": replacement})
        except Exception as error:
            if exchanged and not preserved:
                try:
                    # Validation or preservation failed before a durable backup;
                    # swap the actual inode back instead of overwriting evidence.
                    if atomic_fault == "quarantine-link-rollback-failure":
                        raise OSError(errno.EIO, "injected rollback exchange failure")
                    if atomic_fault == "quarantine-link-missing-target":
                        os.unlink(name, dir_fd=parent)
                    if atomic_fault == "quarantine-link-rollback-substitution":
                        substitute = temp + ".substitute"
                        substitute_fd = os.open(
                            substitute, FILE_FLAGS | os.O_CREAT | os.O_EXCL, 0o600, dir_fd=parent,
                        )
                        try:
                            write_all(substitute_fd, atomic_fault_options["substituteContent"].encode("utf-8"))
                        finally:
                            os.close(substitute_fd)
                        os.rename(substitute, name, src_dir_fd=parent, dst_dir_fd=parent)
                    exchange_names(parent, temp, name)
                except Exception as restoration_error:
                    error.restorationError = str(restoration_error)
                    # The old inode is still at temp. Return its root-relative
                    # location so generation recovery does not strand it.
                    error.securePreservedPath = "/".join(parent_rel + [temp])
                else:
                    exchanged = False
                    moved = False
                    replacement = None
                    rollback_path = "/".join(parent_rel + [temp])
                    try:
                        rollback_leaf, _, rollback_identity = open_leaf(parent, temp, False)
                        os.close(rollback_leaf)
                    except Exception as validation_error:
                        temp_is_new = False
                        error.restorationError = (
                            "rollback temp validation failed: " + str(validation_error)
                            + "; inode evidence retained at " + rollback_path
                        )
                    else:
                        if rollback_identity != written_identity:
                            # A newer target was exchanged to temp. Never unlink it;
                            # return it as a later generation for reconciliation.
                            temp_is_new = False
                            error.secureDisplacedPath = rollback_path
                            error.secureDisplacedIdentity = rollback_identity
                            error.restorationError = "newer queue inode retained at " + rollback_path
                        else:
                            temp_is_new = True
            error.secureMoved = moved
            if replacement is not None:
                error.secureReplacement = replacement
            raise
        finally:
            if temp_fd is not None:
                os.close(temp_fd)
            if temp_is_new or preserved:
                try:
                    os.unlink(temp, dir_fd=parent)
                except OSError:
                    pass
            os.close(parent)
    elif operation == "link":
        expected = expected_argument(4)
        quarantine = sys.argv[5]
        parent_rel, name = parent_parts(rel)
        quarantine_parent, quarantine_name = parent_parts(quarantine)
        if quarantine_parent != parent_rel:
            raise SecureFailure("preserved inode must share the target directory")
        parent = open_directory(root, parent_rel, False)
        try:
            leaf, _, ident = open_leaf(parent, name, False)
            os.close(leaf)
            if expected is not None and ident != expected:
                raise SecureFailure("file identity changed: " + rel)
            os.link(name, quarantine_name, src_dir_fd=parent, dst_dir_fd=parent,
                    follow_symlinks=False)
            linked, _, linked_identity = open_leaf(parent, quarantine_name, False)
            os.close(linked)
            if linked_identity != ident:
                raise SecureFailure("preserved inode identity changed: " + quarantine)
            os.fsync(parent)
            emit({"ok": True, "identity": linked_identity})
        finally:
            os.close(parent)
    elif operation == "remove":
        expected = expected_argument(4)
        quarantine = sys.argv[5]
        barriers = {
            "before-move": sys.argv[6],
            "before-restore": sys.argv[7],
            "before-unlink": sys.argv[8],
        }
        remove_fault_options = json.loads(sys.argv[10]) if sys.argv[10] else {}
        expected_bytes = sys.stdin.buffer.read() if sys.argv[11] == "1" else None
        emit(remove_file(
            root, rel, expected, quarantine, barriers, sys.argv[9], remove_fault_options, expected_bytes,
        ))
    else:
        raise SecureFailure("unknown portable descriptor operation: " + operation)
except Exception as error:
    code = errno.errorcode.get(error.errno) if isinstance(error, OSError) else None
    emit({
        "ok": False,
        "error": {"code": code, "message": str(error)},
        "secureReplacement": getattr(error, "secureReplacement", None),
        "secureMoved": getattr(error, "secureMoved", False),
        "securePreservedPath": getattr(error, "securePreservedPath", None),
        "secureDisplacedPath": getattr(error, "secureDisplacedPath", None),
        "secureDisplacedIdentity": getattr(error, "secureDisplacedIdentity", None),
        "quarantinePath": getattr(error, "quarantinePath", None),
        "restorationError": getattr(error, "restorationError", None),
        "queueGenerationChanged": getattr(error, "queue_generation_changed", False),
    })
`;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function requiredIdentity(value: unknown): SecureIdentity {
  if (isRecord(value) && typeof value.dev === 'number' && typeof value.ino === 'number') {
    return { dev: value.dev, ino: value.ino };
  }
  throw new Error('portable descriptor helper returned an invalid identity');
}

function optionalIdentity(value: unknown): SecureIdentity | undefined {
  return value === undefined || value === null ? undefined : requiredIdentity(value);
}

function runPortable(
  operation: 'open' | 'create' | 'write' | 'atomic' | 'atomic-preserve' | 'link' | 'remove',
  root: string,
  rel: string,
  extra: readonly string[] = [],
  input: Buffer = Buffer.alloc(0),
): PortableResult {
  const result = spawnSync(
    'python3',
    ['-I', '-c', PORTABLE_PROGRAM, operation, resolve(root), rel, ...extra],
    {
      input,
      encoding: 'buffer',
      maxBuffer: Number.MAX_SAFE_INTEGER,
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
    },
  );
  if (result.error) {
    throw new Error(`portable descriptor helper failed: ${result.error.message}`, { cause: result.error });
  }
  if (result.status !== 0) {
    const detail = result.stderr.toString('utf8').trim().slice(0, 500);
    throw new Error(`portable descriptor helper exited ${String(result.status)}${detail ? `: ${detail}` : ''}`);
  }
  const stdout = result.stdout;
  if (stdout.length < 4) throw new Error('portable descriptor helper returned no response');
  const metadataLength = stdout.readUInt32BE(0);
  if (metadataLength > stdout.length - 4) throw new Error('portable descriptor helper returned a truncated response');
  const parsed: unknown = JSON.parse(stdout.subarray(4, 4 + metadataLength).toString('utf8'));
  if (!isRecord(parsed)) throw new Error('portable descriptor helper returned invalid metadata');
  if (parsed.ok === false) {
    const detail = isRecord(parsed.error) ? parsed.error : {};
    const message = typeof detail.message === 'string' ? detail.message : 'portable descriptor operation failed';
    const error = new Error(message) as NodeJS.ErrnoException;
    if (typeof detail.code === 'string') error.code = detail.code;
    const replacement = optionalIdentity(parsed.secureReplacement);
    if (replacement) Object.assign(error, { secureReplacement: replacement });
    if (parsed.secureMoved === true) Object.assign(error, { secureMoved: true });
    if (typeof parsed.securePreservedPath === 'string') {
      Object.assign(error, { securePreservedPath: parsed.securePreservedPath });
    }
    const displacedIdentity = optionalIdentity(parsed.secureDisplacedIdentity);
    if (typeof parsed.secureDisplacedPath === 'string' && displacedIdentity) {
      Object.assign(error, { secureDisplacedPath: parsed.secureDisplacedPath, secureDisplacedIdentity: displacedIdentity });
    }
    if (parsed.queueGenerationChanged === true) Object.assign(error, { queueGenerationChanged: true });
    if (typeof parsed.quarantinePath === 'string' || typeof parsed.restorationError === 'string') {
      Object.assign(error, {
        quarantinePath: parsed.quarantinePath,
        restorationError: parsed.restorationError,
      });
    }
    throw error;
  }
  if (parsed.ok !== true) throw new Error('portable descriptor helper returned an invalid status');
  return { metadata: parsed, payload: stdout.subarray(4 + metadataLength) };
}

function makeTarget(
  root: string, rel: string, created: boolean, identity: SecureIdentity, bytes: Buffer,
): SecureTarget {
  const target: SecureTarget = { abs: resolve(root, rel), fd: -1, created, identity, bytes };
  locations.set(target, { root: resolve(root), rel });
  return target;
}

/** Open and read a target through native descriptor-relative operations. */
export function openPortableTarget(root: string, rel: string, create: boolean): SecureTarget | null {
  try {
    const result = runPortable('open', root, rel, [create ? '1' : '0']);
    return makeTarget(
      root, rel, result.metadata.created === true,
      requiredIdentity(result.metadata.identity), result.payload,
    );
  } catch (error) {
    if (!create && (error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/** Create a private target through native descriptor-relative operations. */
export function createPortableTarget(root: string, rel: string): SecureTarget {
  const result = runPortable('create', root, rel);
  return makeTarget(root, rel, true, requiredIdentity(result.metadata.identity), Buffer.alloc(0));
}

/** Release portable target bookkeeping; helper descriptors are already closed. */
export function closePortableTarget(target: SecureTarget): void {
  locations.delete(target);
}

/** Write only the inode captured by openPortableTarget/createPortableTarget. */
export function writePortableTarget(target: SecureTarget, bytes: Buffer): void {
  const location = locations.get(target);
  if (!location) throw new Error('portable secure target is closed');
  const result = runPortable(
    'write', location.root, location.rel, [JSON.stringify(target.identity)], bytes,
  );
  const written = requiredIdentity(result.metadata.identity);
  if (written.dev !== target.identity.dev || written.ino !== target.identity.ino) {
    throw new Error('target identity changed during write');
  }
  target.bytes = Buffer.from(bytes);
}

/** Atomically replace a target using dir_fd-anchored temp creation and rename. */
export function atomicWritePortable(
  root: string, rel: string, bytes: Buffer, expected: SecureIdentity | undefined, temp: string,
): SecureIdentity {
  const result = runPortable(
    'atomic', root, rel, [temp, expected ? JSON.stringify(expected) : ''], bytes,
  );
  return requiredIdentity(result.metadata.identity);
}

/** Atomically exchange inodes and retain the actual previous generation. */
export function atomicWritePortablePreserved(
  root: string, rel: string, bytes: Buffer, expected: SecureIdentity | null,
  temp: string, quarantine: string, flushParent: boolean,
): SecureIdentity {
  const result = runPortable(
    'atomic-preserve', root, rel,
    [
      temp, quarantine, expected ? JSON.stringify(expected) : '', flushParent ? '1' : '0',
      portableDescriptorAtomicReplaceFaultForTests(rel),
    ], bytes,
  );
  return requiredIdentity(result.metadata.identity);
}

/** Preserve the validated inode under a random same-directory hard link. */
export function linkPortableFile(
  root: string, rel: string, quarantine: string, expected: SecureIdentity,
): SecureIdentity {
  const result = runPortable('link', root, rel, [JSON.stringify(expected), quarantine]);
  return requiredIdentity(result.metadata.identity);
}

/** Move, validate, and unlink only the quarantined inode through native operations. */
export function removePortableFile(
  root: string, rel: string, expected?: SecureIdentity, options?: { expectedBytes?: Buffer },
): void {
  const name = rel.split(/[\\/]/).pop();
  if (!name) throw new Error(`unsafe relative path: ${rel}`);
  const quarantine = `.${name}.remove-${process.pid}-${randomUUID()}`;
  runPortable('remove', root, rel, [
    expected ? JSON.stringify(expected) : '', quarantine,
    portableDescriptorRemoveBarrierPhaseForTests('before-move', rel),
    portableDescriptorRemoveBarrierPhaseForTests('before-restore', rel),
    portableDescriptorRemoveBarrierPhaseForTests('before-unlink', rel), String(process.pid),
    portableDescriptorRemoveFaultForTests(rel), options?.expectedBytes !== undefined ? '1' : '0',
  ], options?.expectedBytes);
}
