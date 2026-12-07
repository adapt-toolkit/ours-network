import {
  chmodSync, closeSync, constants, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync,
  readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';

export function snapshotConfig(path) {
  if (!existsSync(path)) return { exists: false, text: '', mode: 0o600 };
  return {
    exists: true,
    text: readFileSync(path, 'utf8'),
    mode: statSync(path).mode & 0o777,
  };
}

// Write beside the destination and rename only after a complete write. A failure
// leaves the old config byte-for-byte intact. The injectable rename seam is for failure tests.
export function atomicWriteConfig(path, text, { rename = renameSync } = {}) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
  try {
    writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    chmodSync(tmp, 0o600);
    rename(tmp, path);
    chmodSync(path, 0o600);
  } catch (error) {
    try { unlinkSync(tmp); } catch { /* absent or already renamed */ }
    throw error;
  }
  return path;
}

export function restoreConfig(path, snapshot) {
  if (snapshot.exists) {
    atomicWriteConfig(path, snapshot.text);
    // Restore the pre-transaction permissions. Normal successful secret writes always use 0600.
    chmodSync(path, snapshot.mode);
  } else {
    try { unlinkSync(path); } catch { /* already absent */ }
  }
}

// Apply a config and validate/reload it as one transaction. If the apply callback fails, restore
// the exact previous bytes and invoke it once more to reload the old configuration.
export function transactionalConfigUpdate(path, text, apply) {
  const before = snapshotConfig(path);
  try {
    atomicWriteConfig(path, text);
  } catch (error) {
    return { ok: false, stage: 'write', rolledBack: true, error };
  }
  let applied;
  try {
    applied = apply();
  } catch (error) {
    applied = { ok: false, error };
  }
  if (applied?.ok) return { ok: true, stage: 'apply', rolledBack: false };
  try {
    restoreConfig(path, before);
    apply();
    return { ok: false, stage: 'apply', rolledBack: true, error: applied?.error };
  } catch (error) {
    return { ok: false, stage: 'rollback', rolledBack: false, error };
  }
}

function privateNode(fd, path, directory) {
  const stat = fstatSync(fd), named = lstatSync(path);
  if (!(directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1) || stat.uid !== process.getuid()
    || (stat.mode & 0o077) || stat.dev !== named.dev || stat.ino !== named.ino) throw new Error('Unsafe private migration selection');
}

function withSelectionDirectory(root, operation) {
  if (realpathSync(root) !== root) throw new Error('Migration requires a canonical private root');
  const fd = openSync(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    privateNode(fd, root, true);
    return operation(fd, join(root, 'installation.json'));
  } finally { closeSync(fd); }
}

export function readDurableSelection(root, { syncFile = fsyncSync, syncDirectory = fsyncSync } = {}) {
  return withSelectionDirectory(root, (dir, path) => {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      privateNode(fd, path, false);
      const selection = JSON.parse(readFileSync(fd, 'utf8'));
      syncFile(fd);
      syncDirectory(dir);
      privateNode(fd, path, false);
      privateNode(dir, root, true);
      return selection;
    } finally { closeSync(fd); }
  });
}

export function replaceDurableSelection(root, record, { rename = renameSync, syncFile = fsyncSync, syncDirectory = fsyncSync } = {}) {
  withSelectionDirectory(root, (dir, path) => {
    const temporary = join(root, '.installation-' + randomUUID());
    const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      writeFileSync(fd, JSON.stringify(record, null, 2) + '\n');
      syncFile(fd);
      rename(temporary, path);
      syncDirectory(dir);
    } finally {
      closeSync(fd);
      try { unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
  });
}
