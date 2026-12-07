/** Offline transfer of one stopped installation, including its original authority and backup catalog. */
import * as fs from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { pipeline } from 'node:stream/promises';
import { dirname, join, resolve } from 'node:path';
import { createArchive, extractArchive, scanSource, validateArchive } from './state-archive.mjs';
import { publishNoReplace, setMtimeNs, tryLock } from './state-native.mjs';
import { readBuildRecords, recordNames } from './build-context.mjs';
import { validateDockerLayout, runDockerLayoutCommand, selectedComponents } from './docker-layout-conversion.mjs';

const roots = ['.maintenance', 'backups', 'state'];
const requireProof = (proof, reason) => { if (!proof) throw new Error(reason); };
const sameNames = (names, expected) => names.sort().join('\0') === [...expected].sort().join('\0');

function codec(options) {
  requireProof(options.uid === process.getuid() && options.gid === process.getgid() && options.uid > 0 && options.gid > 0,
    'Migration requires the retained non-root storage owner');
  requireProof(typeof options.instanceId === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(options.instanceId), 'Missing migration instance');
  return {...options, domain:'migration-' + options.instanceId};
}

function privateDirectory(path, options) {
  const stat = fs.lstatSync(path);
  requireProof(stat.isDirectory() && fs.realpathSync(path) === path && stat.uid === options.uid && stat.gid === options.gid
    && (stat.mode & 0o7777) === 0o700, 'Unsafe migration directory');
}

function outside(staging, root) {
  requireProof(resolve(staging) === staging && fs.realpathSync(dirname(staging)) === dirname(staging)
    && staging !== root && !staging.startsWith(root + '/') && !root.startsWith(staging + '/'), 'Unsafe migration staging location');
}

async function validateStorage(root, options) {
  privateDirectory(root, options);
  requireProof(sameNames(fs.readdirSync(root), roots), 'Unexpected or incomplete storage layout');
  for (const name of roots) privateDirectory(join(root, name), options);
  requireProof(!fs.readdirSync(join(root, '.maintenance')).length, 'Unfinished state maintenance');
  const state = join(root, 'state');
  // Scan before opening any member by name, including historical build records.
  const entries = scanSource(root, options);
  if (options.verifyImportedMetadata) {
    // The archive codec normalizes permissions and UID/GID. Check the actual target first.
    for (const {st} of entries) {
      requireProof(Number(st.uid) === options.uid && Number(st.gid) === options.gid && !(Number(st.mode) & 0o7077),
        'Imported storage ownership or permissions differ');
    }
  }
  const components = options.components ?? (['cowork','telegram','messenger'].some(name => fs.existsSync(join(state,name)))
    ? ['daemon','telegram','cowork','messenger'] : ['daemon']);
  validateDockerLayout(state, {...options, components});
  privateDirectory(join(state, 'credentials'), options);
  const master = fs.lstatSync(join(state, 'daemon/api-master.key'));
  requireProof(master.isFile() && master.size > 0, 'Missing daemon authority');
  const notifications = join(state, 'notifications');
  if (options.notificationsRequired || (fs.existsSync(notifications) && fs.readdirSync(notifications).length)) {
    const records = readBuildRecords(join(notifications, '.ours-provenance'), {marker:true, privateFiles:true});
    requireProof(sameNames(Object.keys(records), recordNames(options.provenance))
      && Object.keys(records).every(name => records[name].equals(options.provenance[name])), 'Notifications provenance differs');
    const config = JSON.parse(fs.readFileSync(join(notifications,'config.json')));
    requireProof(config.users?.some(user => user.userId === 'owner' && typeof user.token === 'string' && user.token.length)
      && typeof config.vapid?.publicKey === 'string' && /^[A-Za-z0-9_-]{87}$/.test(config.vapid.publicKey)
      && typeof config.vapid?.privateKey === 'string' && /^[A-Za-z0-9_-]{43}$/.test(config.vapid.privateKey),
      'Missing or invalid Notifications authority');
    for (const [producer,file] of [['messenger','credentials/messenger/notifications-producer'],['fleet','notifications/fleet-producer']]) {
      const token = config.producers?.find(value => value.source === producer)?.token;
      requireProof(typeof token === 'string' && token.length && fs.readFileSync(join(state,file)).equals(Buffer.from(token)),
        'Missing or inconsistent Notifications producer credential');
    }
  }
  for (const label of fs.readdirSync(join(root, 'backups'))) {
    requireProof(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}(?![\s\S])/.test(label), 'Unfinished or invalid backup label');
    const archive = join(root, 'backups', label);
    const metadata = JSON.parse(fs.readFileSync(join(archive, 'metadata.json')));
    requireProof(['server','daemon','telegram','cowork','messenger','notifications'].includes(metadata.domain), 'Invalid historical backup domain');
    // Historical records are admitted against their own build, never rewritten to today's build.
    await validateArchive(archive, {domain:metadata.domain,uid:metadata.uid,gid:metadata.gid,provenance:readBuildRecords(archive)});
  }
  return entries;
}

function lockDirectory(path) {
  const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try {
    requireProof(tryLock(fd), 'Migration storage is in use');
    return fd;
  } catch (error) { fs.closeSync(fd); throw error; }
}

export async function exportMigration(storageRoot, staging, options) {
  const archiveOptions = codec(options);
  privateDirectory(storageRoot, options);
  outside(staging, storageRoot);
  privateDirectory(dirname(staging), options);
  const fd = lockDirectory(join(storageRoot, 'state'));
  try {
    const entries = await validateStorage(storageRoot, options);
    if (options.limitBytes !== undefined) {
      // PAX headers, padding, a long path and end markers bound this uncompressed tar.
      const estimate = entries.reduce((sum, entry) => sum + 4096 + 4 * Buffer.byteLength(entry.name)
        + (entry.st.isFile() ? Number(entry.st.size) : 0), 1024);
      const disk = fs.statfsSync(dirname(staging));
      requireProof(Number.isSafeInteger(estimate) && estimate <= options.limitBytes && estimate <= disk.bavail * disk.bsize,
        'Insufficient space for measured stopped storage');
    }
    const manifest = await createArchive(storageRoot, staging, archiveOptions);
    return {manifest, digest:manifest.sha256['state.tar']};
  } finally { fs.closeSync(fd); }
}

function syncEntry(path) {
  const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

export async function importMigration(staging, targetStorageRoot, options) {
  const archiveOptions = codec(options);
  const {expectedDigest} = options;
  requireProof(typeof expectedDigest === 'string' && /^[a-f0-9]{64}$/.test(expectedDigest), 'Missing source archive digest');
  privateDirectory(targetStorageRoot, options);
  outside(staging, targetStorageRoot);
  privateDirectory(staging, options);
  const fd = lockDirectory(targetStorageRoot);
  try {
    requireProof(!fs.readdirSync(targetStorageRoot).length, 'Migration destination is not empty');
    const manifest = await validateArchive(staging, archiveOptions);
    requireProof(manifest.sha256['state.tar'] === expectedDigest, 'Source archive digest changed');
    const temporary = fs.mkdtempSync(join(targetStorageRoot, '.import-'));
    const tree = join(temporary, 'generation');
    let rootTime;
    try {
      await extractArchive(staging, tree, archiveOptions);
      const entries = await validateStorage(tree, {...options, verifyImportedMetadata:true});
      rootTime = fs.statSync(tree, {bigint:true}).mtimeNs;
      for (const entry of entries.reverse()) syncEntry(entry.path);
      requireProof(sameNames(fs.readdirSync(targetStorageRoot), [temporary.slice(targetStorageRoot.length + 1)]), 'Destination changed during import');
      // Keep state unavailable until the complete validated catalog is in place.
      for (const name of roots) publishNoReplace(join(tree, name), join(targetStorageRoot, name));
    } finally { fs.rmSync(temporary, {recursive:true, force:true}); }
    setMtimeNs(targetStorageRoot, rootTime);
    fs.fsyncSync(fd);
    return {manifest, digest:expectedDigest};
  } finally { fs.closeSync(fd); }
}

// An immutable maintenance image supplies its own build records. The only wire payload
// is the native state.tar, preceded by its exporter-validated SHA-256 and a newline.
export async function runMigrationHelper(operation, {storageRoot='/storage', lockRoot='/owner-locks', buildRoot='/opt/ours',
  instanceId, components=selectedComponents(), expectedDigest, limitBytes, retry=false, input=process.stdin, output=process.stdout}) {
  const options = {uid:process.getuid(), gid:process.getgid(), instanceId, components, provenance:readBuildRecords(buildRoot),
    notificationsRequired:components.includes('messenger') && fs.existsSync(join(buildRoot,'node_modules/@ours.network/notifications/package.json'))};
  const archiveOptions = codec(options);
  if (operation === 'prepare-source') {
    privateDirectory(storageRoot, options);
    privateDirectory(join(storageRoot,'state'), options);
    privateDirectory(join(storageRoot,'.maintenance'), options);
    if (components.includes('cowork')) {
      privateDirectory(join(storageRoot,'state/cowork'), options);
      requireProof(fs.lstatSync(join(storageRoot,'state/cowork/config.json')).isFile(), 'Invalid Cowork configuration');
    }
    requireProof(!fs.readdirSync(join(storageRoot, '.maintenance')).length, 'Unfinished state maintenance');
    await runDockerLayoutCommand(['validate'], {...process.env, OURS_DAEMON_ID:instanceId, OURS_SERVER_APPLICATIONS:components.join(','),
      OURS_BUILD_ROOT:buildRoot, OURS_STATE_ROOT:storageRoot});
    return;
  }
  if (operation === 'validate') { await validateStorage(storageRoot, options); return; }
  requireProof(['export','import'].includes(operation) && Number.isSafeInteger(limitBytes) && limitBytes > 0, 'Invalid migration transfer bounds');
  const scratch = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), 'ours-migration-'));
  const archive = join(scratch, 'archive'), payload = join(archive, 'state.tar');
  try {
    if (operation === 'export') {
      const {digest} = await exportMigration(storageRoot, archive, {...options, limitBytes});
      requireProof(fs.statSync(payload).size <= limitBytes, 'Insufficient space for measured source archive');
      output.write(digest + '\n');
      await pipeline(fs.createReadStream(payload), output);
      return;
    }
    privateDirectory(lockRoot, options);
    requireProof(!fs.readdirSync(lockRoot).length, 'Destination runtime locks are not fresh');
    privateDirectory(storageRoot, options);
    requireProof(typeof expectedDigest === 'string' && /^[a-f0-9]{64}$/.test(expectedDigest), 'Missing source archive digest');
    const existing = fs.readdirSync(storageRoot).length > 0;
    requireProof(!existing || retry, 'Migration destination already contains data');
    const disk = fs.statfsSync(scratch);
    requireProof(disk.bavail * disk.bsize >= 2 * limitBytes, 'Insufficient archive verification scratch space');
    fs.mkdirSync(archive, {mode:0o700});
    let received = 0;
    await pipeline(input, async function* (stream) {
      for await (const bytes of stream) {
        received += bytes.length;
        requireProof(received <= limitBytes, 'Migration payload exceeds measured size');
        yield bytes;
      }
    }, fs.createWriteStream(payload, {flags:'wx', mode:0o600}));
    requireProof(received === limitBytes, 'Incomplete migration payload');
    const sha256 = {'state.tar':expectedDigest};
    for (const [name, bytes] of Object.entries(options.provenance)) {
      sha256[name] = createHash('sha256').update(bytes).digest('hex');
      fs.writeFileSync(join(archive, name), bytes, {flag:'wx', mode:0o600});
    }
    const manifest = {format:Object.hasOwn(options.provenance,'build-context.json') ? 2 : 1,
      domain:archiveOptions.domain, created_at:new Date().toISOString(), uid:options.uid, gid:options.gid, sha256};
    fs.writeFileSync(join(archive,'metadata.json'), JSON.stringify(manifest), {flag:'wx', mode:0o600});
    if (existing) await validateArchive(archive, archiveOptions);
    else await importMigration(archive, storageRoot, {...options, expectedDigest});
    // Verify actual published files on every retry, including their modes, timestamps and all credential bytes.
    const verified = await exportMigration(storageRoot, join(scratch,'verified'), {...options, verifyImportedMetadata:true});
    requireProof(verified.digest === expectedDigest, 'Destination data differs from the fenced source');
    output.write(verified.digest + '\n');
  } finally { fs.rmSync(scratch, {recursive:true, force:true}); }
}
