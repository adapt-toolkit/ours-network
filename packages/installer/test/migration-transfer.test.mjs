import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { createArchive, scanSource } from '../assets/scripts/maintenance/state-archive.mjs';
import { readBuildRecords } from '../assets/scripts/maintenance/build-context.mjs';
import { notificationConfig } from '../assets/scripts/runtime/notification-config.mjs';
import { exportMigration, importMigration } from '../assets/scripts/maintenance/migration-transfer.mjs';

const uid = process.getuid(), gid = process.getgid();
const instanceId = '12345678-1234-4234-8234-123456789abc';
const workspace = ['daemon', 'cowork', 'messenger', 'telegram'];

async function fixture(t, components) {
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'migration-transfer-')));
  // macOS inherits the enclosing directory's group when creating files.
  fs.chownSync(root, uid, gid);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path => fs.mkdirSync(path, { mode: 0o700, recursive: true });
  const put = (path, data) => fs.writeFileSync(path, data, { mode: 0o600 });
  const build = join(root, 'build'), source = join(root, 'source'), state = join(source, 'state');
  const target = join(root, 'target'), archive = join(root, 'archive');
  for (const path of [build, target, join(source, '.maintenance'), join(source, 'backups'), join(state, 'mcp'), join(state, 'credentials')]) dir(path);
  const records = {'package-lock.json': Buffer.from('{"version":"current"}'), 'dependency-tree.json': Buffer.from('{}')};
  for (const [name, data] of Object.entries(records)) put(join(build, name), data);
  const options = { uid, gid, instanceId, components, provenance: readBuildRecords(build) };
  for (const component of [...components, ...(components.includes('messenger') ? ['notifications'] : [])]) {
    const marker = join(state, component, '.ours-provenance'); dir(marker);
    for (const [name, data] of Object.entries(records)) put(join(marker, name), data);
    put(join(state, component, 'payload'), Buffer.from([255, 0, component.length]));
    if (!['daemon','notifications'].includes(component)) {
      dir(join(state, 'credentials', component));
      put(join(state, 'credentials', component, 'daemon-token'), 'synthetic-' + component);
    }
  }
  put(join(state, 'daemon/config.json'), JSON.stringify({stateDir:'/var/lib/ours',port:3050}));
  put(join(state, 'mcp/profile.json'), JSON.stringify({endpoint:'http://127.0.0.1:3050',expectedInstanceId:instanceId,credentialPath:'/var/lib/ours/daemon-token'}));
  put(join(state, 'daemon/api-master.key'), Buffer.from([0, 255, 7]));
  put(join(state, 'daemon/daemon-token'), 'synthetic-daemon');
  put(join(state, 'daemon/identities.json'), '{"cid":"synthetic-cid"}');
  if (components.includes('cowork')) put(join(state, 'cowork/config.json'), '{"stateDir":"/var/lib/ours-cowork"}');
  if (components.includes('messenger')) {
    const config = notificationConfig();
    put(join(state,'notifications/config.json'), JSON.stringify(config));
    put(join(state,'credentials/messenger/notifications-producer'), config.producers.find(p => p.source === 'messenger').token);
    put(join(state,'notifications/fleet-producer'), config.producers.find(p => p.source === 'fleet').token);
  }
  const old = join(root, 'old'); dir(old); put(join(old, 'before'), Buffer.from([254, 0, 197]));
  await createArchive(old, join(source, 'backups/release-1'), {domain:'daemon',uid,gid,provenance:{...records,'package-lock.json':Buffer.from('{"version":"old"}')}});
  return {root, source, target, archive, options};
}

function contents(path) {
  return scanSource(path, {uid,gid}).map(({name, path, st}) => [
    name, Number(st.uid), Number(st.gid), Number(st.mode), st.mtimeNs,
    st.isFile() ? createHash('sha256').update(fs.readFileSync(path)).digest('hex') : null,
  ]);
}

for (const components of [workspace, ['daemon']]) test('source-authoritative transfer for ' + components.join(','), async t => {
  const {root, source, target, archive, options} = await fixture(t, components);
  const before = contents(source);
  const locks = join(root, 'owner-locks'); fs.mkdirSync(locks, {mode:0o700});
  const exported = await exportMigration(source, archive, options);
  const imported = await importMigration(archive, target, {...options, expectedDigest:exported.digest});
  assert.equal(imported.digest, exported.digest);
  assert.deepEqual(contents(target), before);
  assert.deepEqual(contents(source), before);
  assert.deepEqual(fs.readdirSync(locks), []);
  await assert.rejects(importMigration(archive, target, {...options, expectedDigest:exported.digest}));
});

test('export refuses unfinished maintenance, linked state, missing credentials and incomplete provenance', async t => {
  const {source, archive, options} = await fixture(t, workspace);
  const pending = join(source, '.maintenance/in-progress'), link = join(source, 'state/link');
  fs.mkdirSync(pending);
  await assert.rejects(exportMigration(source, archive, options)); fs.rmdirSync(pending);
  fs.symlinkSync('/outside', link);
  await assert.rejects(exportMigration(source, archive, options)); fs.unlinkSync(link);
  const token = join(source, 'state/credentials/telegram/daemon-token'); fs.unlinkSync(token);
  await assert.rejects(exportMigration(source, archive, options)); fs.writeFileSync(token, 'restored', {mode:0o600});
  const producer = join(source,'state/credentials/messenger/notifications-producer');
  const delivered = fs.readFileSync(producer); fs.unlinkSync(producer);
  await assert.rejects(exportMigration(source, archive, options)); fs.writeFileSync(producer,delivered,{mode:0o600});
  const configPath = join(source,'state/notifications/config.json');
  const retained = fs.readFileSync(configPath), config = JSON.parse(retained);
  delete config.vapid.publicKey;
  fs.writeFileSync(configPath, JSON.stringify(config));
  await assert.rejects(exportMigration(source, archive, options), /Notifications authority/);
  fs.writeFileSync(configPath, retained);
  fs.unlinkSync(join(source, 'state/notifications/.ours-provenance/package-lock.json'));
  await assert.rejects(exportMigration(source, archive, options));
  assert.equal(fs.existsSync(archive), false);
});

test('import verifies every byte, instance and build before publishing into empty storage', async t => {
  const {source,target,archive,options} = await fixture(t, ['daemon']);
  const {digest} = await exportMigration(source, archive, options);
  const selected = {...options, expectedDigest:digest};
  await assert.rejects(importMigration(archive, target, {...selected, instanceId:'23456789-1234-4234-8234-123456789abc'}));
  await assert.rejects(importMigration(archive, target, {...selected, provenance:{...options.provenance,'package-lock.json':Buffer.from('{}')}}));
  await assert.rejects(importMigration(archive, target, {...selected, expectedDigest:'0'.repeat(64)}));
  const other = join(target, 'state'); fs.mkdirSync(other); fs.writeFileSync(join(other, 'sentinel'), 'foreign');
  await assert.rejects(importMigration(archive, target, selected));
  assert.equal(fs.readFileSync(join(other, 'sentinel'), 'utf8'), 'foreign');
  fs.rmSync(other, {recursive:true});
  fs.truncateSync(join(archive,'state.tar'), 256);
  await assert.rejects(importMigration(archive, target, selected));
  assert.deepEqual(fs.readdirSync(target), []);
  // Give the malformed tar a matching checksum so member validation itself must refuse it.
  const tar = (await import('tar-stream')).default.pack();
  tar.entry({name:'state/../escape',uid,gid,mode:0o600,pax:{mtime:'0'}},Buffer.from('foreign')); tar.finalize();
  const {pipeline} = await import('node:stream/promises');
  await pipeline(tar, fs.createWriteStream(join(archive,'state.tar')));
  const forged = createHash('sha256').update(fs.readFileSync(join(archive,'state.tar'))).digest('hex');
  const metadata = JSON.parse(fs.readFileSync(join(archive,'metadata.json')));
  metadata.sha256['state.tar'] = forged;
  fs.writeFileSync(join(archive,'metadata.json'),JSON.stringify(metadata));
  await assert.rejects(importMigration(archive,target,{...selected,expectedDigest:forged}), /Noncanonical/);
  assert.deepEqual(fs.readdirSync(target), []);
});

test('retained helper streams a bounded native archive across process descriptors and rechecks an imported generation', async t => {
  const {realEffects} = await import('../lib/effects.mjs');
  const {root,source,target,options} = await fixture(t, ['daemon']);
  const locks = join(root, 'locks'); fs.mkdirSync(locks, {mode:0o700});
  const run = realEffects({env:{...process.env,TMPDIR:root}}).run;
  const helper = new URL('../assets/scripts/maintenance/migration-transfer.mjs', import.meta.url).href;
  const args = (op, storageRoot, extra) => ['--input-type=module','-e',
    'import {runMigrationHelper} from '+JSON.stringify(helper)+';await runMigrationHelper('+JSON.stringify(op)+','+
    JSON.stringify({storageRoot, lockRoot:locks, buildRoot:join(root,'build'), instanceId, components:options.components, ...extra})+')'];
  const file = join(root,'export'), out = fs.openSync(file,'wx',0o600);
  try { await run(process.execPath,args('export',source,{limitBytes:1e7}),{stdoutFd:out}); }
  finally { fs.closeSync(out); }
  const bytes = fs.readFileSync(file);
  const digest = bytes.subarray(0,64).toString('ascii');
  assert.equal(bytes[64],10);
  assert.equal(createHash('sha256').update(bytes.subarray(65)).digest('hex'),digest);
  const receive = async retry => {
    const fd = fs.openSync(file,'r');
    try {
      fs.readSync(fd,Buffer.alloc(65),0,65,null);
      return await run(process.execPath,args('import',target,{limitBytes:bytes.length-65,expectedDigest:digest,retry}),{stdinFd:fd});
    } finally { fs.closeSync(fd); }
  };
  assert.equal((await receive(false)).stdout,digest+'\n');
  assert.deepEqual(contents(target),contents(source));
  assert.equal((await receive(true)).stdout,digest+'\n');
  const key = join(target,'state/daemon/api-master.key');
  // Owner M1: readable permission bits on imported storage are not refused.
  for (const mode of [0o644,0o664]) {
    fs.chmodSync(key,mode);
    assert.equal((await receive(true)).stdout,digest+'\n');
  }
  fs.chmodSync(key,0o600);
  const otherGroup = process.getgroups().find(group => group !== gid);
  if (otherGroup !== undefined) {
    fs.chownSync(key,uid,otherGroup);
    await assert.rejects(receive(true), /ownership differs/);
    fs.chownSync(key,uid,gid);
  }
  fs.writeFileSync(key,'different');
  await assert.rejects(receive(true), /differs/);
});
