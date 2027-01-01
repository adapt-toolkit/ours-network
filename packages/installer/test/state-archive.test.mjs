import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';

test('private copy preserves contents and timestamps under restrictive umask accepts hardlinks without accepting symlinks or overwriting', async () => {
  const { copyPrivateTree } = await import('../assets/scripts/maintenance/state-archive.mjs');
  const { setMtimeNs } = await import('../assets/scripts/maintenance/state-native.mjs');
  const root = fs.mkdtempSync(join(tmpdir(), 'ours-private-copy-'));
  const source = join(root, 'source'), destination = join(root, 'copy');
  const ownership = { uid: process.getuid(), gid: process.getgid() };
  try {
    fs.mkdirSync(source, { mode: 0o700 });
    fs.mkdirSync(join(source, 'nested'), { mode: 0o700 });
    fs.mkdirSync(join(source, 'empty'), { mode: 0o700 });
    const file = join(source, 'nested', 'data');
    fs.writeFileSync(file, 'retained state', { mode: 0o600 });
    fs.chmodSync(file, 0o644);
    setMtimeNs(file, 1712345678123456789n);
    fs.linkSync(file, join(source, 'alias'));
    fs.linkSync(file, join(root, 'external-alias'));
    const original = fs.statSync(file, { bigint: true });
    const mask = process.umask(0o200);
    try { copyPrivateTree(source, destination, ownership); }
    finally { process.umask(mask); }
    assert.equal(fs.readFileSync(join(destination, 'nested/data'), 'utf8'), 'retained state');
    assert.equal(fs.statSync(join(destination, 'nested/data')).mode & 0o777, 0o600);
    assert.equal(fs.statSync(join(destination, 'nested/data'), { bigint: true }).mtimeNs, original.mtimeNs);
    assert.equal(fs.readFileSync(join(destination, 'alias'), 'utf8'), 'retained state');
    assert.notEqual(fs.statSync(join(destination, 'alias')).ino, fs.statSync(join(destination, 'nested/data')).ino);
    assert.equal(fs.statSync(join(destination, 'empty')).mode & 0o777, 0o700);
    assert.equal(fs.statSync(file).mode & 0o777, 0o644);
    assert.equal(fs.statSync(file, { bigint: true }).mtimeNs, original.mtimeNs);
    assert.throws(() => copyPrivateTree(source, destination, ownership), /already exists/);
    fs.symlinkSync(file, join(source, 'link'));
    assert.throws(() => copyPrivateTree(source, join(root, 'bad'), ownership), /not a directory or regular file/);
    assert.equal(fs.existsSync(join(root, 'bad')), false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('state archive restores bytes, private modes and nanosecond timestamps and refuses corruption', async () => {
  const { createArchive, extractArchive, validateArchive } = await import('../assets/scripts/maintenance/state-archive.mjs');
  const { setMtimeNs } = await import('../assets/scripts/maintenance/state-native.mjs');
  const root = fs.mkdtempSync(join(tmpdir(), 'ours-archive-js-'));
  const options = { domain: 'server', uid: process.getuid(), gid: process.getgid(), provenance: {
    'package-lock.json': Buffer.from('{"fixture":1}'), 'dependency-tree.json': Buffer.from('{}'),
  } };
  try {
    const source = join(root, 'source'), archive = join(root, 'backup'), output = join(root, 'restored');
    fs.mkdirSync(source, { mode: 0o700 });
    fs.mkdirSync(join(source, 'mcp'), { mode: 0o700 });
    fs.writeFileSync(join(source, 'mcp/preferences.json'), '{"visible":true}', { mode: 0o600 });
    fs.mkdirSync(join(source, 'contact-book'), { mode: 0o755 });
    fs.chmodSync(join(source, 'contact-book'), 0o755);
    fs.writeFileSync(join(source, 'contact-book/book.json'), '{}', { mode: 0o644 });
    fs.chmodSync(join(source, 'contact-book/book.json'), 0o644);
    setMtimeNs(join(source, 'mcp/preferences.json'), 1712345678123456789n);
    fs.linkSync(join(source, 'mcp/preferences.json'), join(source, 'preferences-alias'));
    fs.linkSync(join(source, 'mcp/preferences.json'), join(root, 'external-alias'));
    fs.chmodSync(source, 0o775);
    fs.chmodSync(join(source, 'mcp/preferences.json'), 0o664);
    const mtime = fs.lstatSync(join(source, 'mcp/preferences.json'), { bigint: true }).mtimeNs;
    const previousMask = process.umask(0o200);
    try { await createArchive(source, archive, options); }
    finally { process.umask(previousMask); }
    await extractArchive(archive, output, options);
    assert.equal(fs.statSync(join(root, 'external-alias')).mode & 0o777, 0o664);
    assert.equal(fs.readFileSync(join(root, 'external-alias'), 'utf8'), '{"visible":true}');
    assert.equal(fs.readFileSync(join(output, 'preferences-alias'), 'utf8'), '{"visible":true}');
    assert.notEqual(fs.statSync(join(output, 'preferences-alias')).ino, fs.statSync(join(output, 'mcp/preferences.json')).ino);
    assert.equal(fs.statSync(join(output, 'contact-book')).mode & 0o7777, 0o700);
    assert.equal(fs.statSync(join(output, 'contact-book/book.json')).mode & 0o7777, 0o600);
    assert.equal(fs.statSync(join(source, 'contact-book')).mode & 0o7777, 0o755);
    assert.equal(fs.statSync(join(source, 'contact-book/book.json')).mode & 0o7777, 0o644);
    fs.chmodSync(join(source, 'contact-book/book.json'), 0o666);
    await createArchive(source, join(root, 'writable-backup'), options);
    fs.chmodSync(join(source, 'contact-book/book.json'), 0o644);
    assert.equal(fs.readFileSync(join(output, 'mcp/preferences.json'), 'utf8'), '{"visible":true}');
    assert.equal(fs.statSync(join(output, 'mcp/preferences.json')).mode & 0o7777, 0o600);
    assert.equal(fs.statSync(join(output, 'mcp/preferences.json'), { bigint: true }).mtimeNs, mtime);
    await assert.rejects(createArchive(source, archive, options), { code: 'EEXIST' });
    const metadata = fs.readFileSync(join(archive, 'metadata.json'), 'utf8');
    fs.writeFileSync(join(archive, 'metadata.json'), '{"format":1,' + metadata.slice(1));
    await assert.rejects(validateArchive(archive, options), /duplicate key/);
    fs.writeFileSync(join(archive, 'metadata.json'), metadata);
    const originalTar = fs.readFileSync(join(archive, 'state.tar'));
    const uid = String(options.uid), foreign = uid.slice(0, -1) + ((Number(uid.at(-1)) + 1) % 10);
    const forgedTar = Buffer.from(originalTar.toString('latin1').replace(` uid=${uid}\n`, ` uid=${foreign}\n`), 'latin1');
    assert.notDeepEqual(forgedTar, originalTar);
    fs.writeFileSync(join(archive, 'state.tar'), forgedTar);
    const forgedMetadata = JSON.parse(metadata);
    forgedMetadata.sha256['state.tar'] = createHash('sha256').update(forgedTar).digest('hex');
    fs.writeFileSync(join(archive, 'metadata.json'), JSON.stringify(forgedMetadata));
    await assert.rejects(validateArchive(archive, options), /foreign ownership/);
    // Owner M1: archived 0644/0664 files and 0755/0775 directories are not refused for their mode.
    for (const [fileMode, dirMode] of [[0o644, 0o755], [0o664, 0o775]]) {
      const moded = Buffer.from(originalTar);
      for (let at = 0; at + 512 <= moded.length; at += 512) {
        const block = moded.subarray(at, at + 512), type = String.fromCharCode(block[156]);
        if (block.every(b => b === 0) || !['0', '5'].includes(type) || block.subarray(257, 262).toString('latin1') !== 'ustar') continue;
        block.write((type === '5' ? dirMode : fileMode).toString(8).padStart(7, '0') + '\0', 100, 8, 'latin1');
        block.fill(0x20, 148, 156);
        const sum = block.reduce((a, b) => a + b, 0);
        block.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'latin1');
      }
      assert.notDeepEqual(moded, originalTar);
      fs.writeFileSync(join(archive, 'state.tar'), moded);
      fs.writeFileSync(join(archive, 'metadata.json'), JSON.stringify({ ...JSON.parse(metadata), sha256: { ...JSON.parse(metadata).sha256, 'state.tar': createHash('sha256').update(moded).digest('hex') } }));
      await validateArchive(archive, options);
    }
    fs.writeFileSync(join(archive, 'state.tar'), originalTar);
    fs.writeFileSync(join(archive, 'metadata.json'), metadata);
    fs.symlinkSync('/outside-state', join(source, 'link'));
    await assert.rejects(createArchive(source, join(root, 'linked-backup'), options), /not a directory or regular file/);
    assert.equal(fs.existsSync(join(root, 'linked-backup')), false);
    fs.appendFileSync(join(archive, 'state.tar'), 'corrupt');
    await assert.rejects(validateArchive(archive, options), /digest/);
    await assert.rejects(extractArchive(archive, join(root, 'bad'), options), /digest/);
    assert.equal(fs.existsSync(join(root, 'bad')), false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
