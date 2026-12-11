import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, statSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateImagesManifest, readPackagedImages, selectServerImages, generationEntry, readGenerations, rememberGeneration, pruneGenerations,
  pullServerImages, retainedMigrationImages, readableImageTag, installedImage, retireProjectImageTags, policyBytes, policyHash, imagesRoot, IMAGE_REPOSITORIES } from '../lib/image-acquisition.mjs';

const d = c => 'sha256:' + c.repeat(64);
const h = c => c.repeat(64);
const target = (name, c) => ({ repository: IMAGE_REPOSITORIES[name], index: d(c), manifest: d(String.fromCharCode(c.charCodeAt(0) + 1)), config: d(String.fromCharCode(c.charCodeAt(0) + 2)) });
const release = { schema: 1, channel: 'stable', installerVersion: '2.2.0', packages: {} };
const manifest = (over = {}) => ({ schema: 1, channel: 'stable', installerVersion: '2.2.0', commit: 'a'.repeat(40), platform: 'linux/amd64',
  variants: { server: { policySha256: h('1'), runtime: target('runtime', '2'), maintenance: target('maintenance', '5') },
    daemon: { policySha256: h('8'), runtime: target('runtime', 'a'), maintenance: target('maintenance', 'c') } }, ...over });
const fixture = t => { const root = mkdtempSync(join(tmpdir(), 'ours-images-')); t.after(() => rmSync(root, { recursive: true, force: true })); return root; };

test('descriptor accepts only the fixed repositories, platform, release binding and digests', () => {
  assert.equal(validateImagesManifest(manifest(), release).installerVersion, '2.2.0');
  const bad = [
    manifest({ platform: 'linux/arm64' }), manifest({ channel: 'nightly' }), manifest({ installerVersion: '2.1.9' }), manifest({ extra: 1 }),
    manifest({ commit: 'abc' }), manifest({ variants: { server: manifest().variants.server } }),
  ];
  for (const value of bad) assert.throws(() => validateImagesManifest(value, release));
  const foreign = manifest(); foreign.variants.server.runtime = { ...foreign.variants.server.runtime, repository: 'docker.io/evil/ours-runtime' };
  assert.throws(() => validateImagesManifest(foreign, release));
  const swapped = manifest(); swapped.variants.daemon.maintenance = { ...swapped.variants.daemon.maintenance, repository: IMAGE_REPOSITORIES.runtime };
  assert.throws(() => validateImagesManifest(swapped, release));
  const tagged = manifest(); tagged.variants.server.runtime = { ...tagged.variants.server.runtime, index: 'latest' };
  assert.throws(() => validateImagesManifest(tagged, release));
  const unknown = manifest(); unknown.variants.server.runtime = { ...unknown.variants.server.runtime, tag: '2.2.0-server' };
  assert.throws(() => validateImagesManifest(unknown, release));
});

test('a development checkout has no packaged descriptor', t => {
  assert.equal(readPackagedImages(release, join(fixture(t), 'images.json')), null);
});

test('selection: retained generation, then packaged release, else explicit build; released mismatch refuses', t => {
  const root = fixture(t), sourcesPath = join(root, 'sources.json');
  const selected = { packages: { a: 1 } }, bytes = policyBytes(selected), hash = policyHash(bytes);
  writeFileSync(sourcesPath, bytes);
  const packaged = manifest(); packaged.variants.server.policySha256 = hash;
  // Fresh install of the packaged release: pull and remember.
  const fresh = selectServerImages({ root, sourcesPath, role: 'server', packaged, releasedHash: hash });
  assert.deepEqual([fresh.kind, fresh.remember, fresh.entry.runtime.index], ['pull', true, packaged.variants.server.runtime.index]);
  // Released selection, but the descriptor lacks it: never a silent build.
  assert.throws(() => selectServerImages({ root, sourcesPath, role: 'server', packaged: manifest(), releasedHash: hash }), /published image descriptor does not match/);
  // Custom or earlier selection with a published installer, and a development installer: explicit build.
  assert.throws(() => selectServerImages({ root, sourcesPath, role: 'server', packaged: manifest(), releasedHash: h('f') }), /OURS_BUILD_LOCALLY=1/);
  assert.throws(() => selectServerImages({ root, sourcesPath, role: 'server', packaged: null, releasedHash: hash, published: false }), /OURS_BUILD_LOCALLY=1/);
  // A published package that lost its descriptor refuses its own release selection.
  assert.throws(() => selectServerImages({ root, sourcesPath, role: 'server', packaged: null, releasedHash: hash, published: true }), /lacks its published image descriptor/);
  assert.throws(() => selectServerImages({ root, sourcesPath, role: 'server', packaged: null, releasedHash: h('f'), published: true }), /OURS_BUILD_LOCALLY=1/);
  assert.equal(selectServerImages({ root, sourcesPath, role: 'server', packaged, releasedHash: hash, buildLocally: true }).kind, 'build');
  // A plugin-only selection never takes the workspace variant.
  assert.throws(() => selectServerImages({ root, sourcesPath, role: 'daemon', packaged: manifest(), releasedHash: h('f') }), /OURS_BUILD_LOCALLY=1/);
});

test('repair uses the retained generation even when the current installer publishes a newer one', t => {
  const root = fixture(t), sourcesPath = join(root, 'sources.json');
  const bytes = policyBytes({ packages: { old: 1 } }), hash = policyHash(bytes);
  writeFileSync(sourcesPath, bytes);
  const older = manifest({ installerVersion: '2.1.9' });
  rememberGeneration(root, hash, generationEntry(older, 'server'));
  const newer = manifest(); // different policy hash, newer version
  const plan = selectServerImages({ root, sourcesPath, role: 'server', packaged: newer, releasedHash: newer.variants.server.policySha256 });
  assert.deepEqual([plan.kind, plan.remember, plan.entry.installerVersion], ['pull', undefined, '2.1.9']);
  assert.throws(() => selectServerImages({ root, sourcesPath, role: 'daemon', packaged: newer }), /different installation role/);
});

test('generations are private, conflict-checked, stored at the installation root and pruned to active and previous', t => {
  const root = fixture(t), candidate = join(root, '.build-x');
  mkdirSync(candidate);
  assert.equal(imagesRoot(candidate), root);
  rememberGeneration(candidate, h('1'), generationEntry(manifest(), 'server'));
  assert.equal(statSync(join(root, 'images.json')).mode & 0o777, 0o600);
  assert.ok(!existsSync(join(candidate, 'images.json')));
  rememberGeneration(root, h('1'), generationEntry(manifest(), 'server'));
  assert.throws(() => rememberGeneration(root, h('1'), generationEntry(manifest({ installerVersion: '2.2.1' }), 'server')), /different image generation/);
  rememberGeneration(root, h('2'), generationEntry(manifest({ installerVersion: '2.2.1' }), 'server'));
  rememberGeneration(root, h('3'), generationEntry(manifest({ installerVersion: '2.2.2' }), 'server'));
  pruneGenerations(root, [h('3'), h('2')]);
  assert.deepEqual(Object.keys(readGenerations(root)).sort(), [h('2'), h('3')]);
  // Owner M1: a readable 0644/0664 descriptor is not refused for its mode.
  for (const mode of [0o644, 0o664]) { chmodSync(join(root, 'images.json'), mode); assert.deepEqual(Object.keys(readGenerations(root)).sort(), [h('2'), h('3')]); }
  chmodSync(join(root, 'images.json'), 0o600);
  // Retained migration image evidence is read regardless of 0644/0664 mode; only its content is judged.
  for (const mode of [0o644, 0o664]) {
    writeFileSync(join(root, 'migration-images.json'), '{}'); chmodSync(join(root, 'migration-images.json'), mode);
    let message = 'accepted';
    try { retainedMigrationImages({ engineBinding: {}, workDir: root }); } catch (error) { message = error.message; }
    assert.doesNotMatch(message, /Unsafe retained migration image file/);
  }
  writeFileSync(join(root, 'images.json'), JSON.stringify({ schema: 1, generations: { [h('4')]: { role: 'server' } } }));
  assert.throws(() => readGenerations(root), /Invalid image descriptor/);
});

test('an interrupted switch always leaves a generation for the retained selection', t => {
  // Order: remember new generation -> replace sources.json -> prune. Every prefix is consistent.
  const root = fixture(t), sourcesPath = join(root, 'sources.json');
  const before = policyBytes({ packages: { v: 1 } }), after = policyBytes({ packages: { v: 2 } });
  writeFileSync(sourcesPath, before);
  rememberGeneration(root, policyHash(before), generationEntry(manifest({ installerVersion: '2.2.0' }), 'server'));
  const resolve = () => selectServerImages({ root, sourcesPath, role: 'server', packaged: null, published: false });
  rememberGeneration(root, policyHash(after), generationEntry(manifest({ installerVersion: '2.2.1' }), 'server'));
  assert.equal(resolve().entry.installerVersion, '2.2.0');
  writeFileSync(sourcesPath, after);
  assert.equal(resolve().entry.installerVersion, '2.2.1');
  pruneGenerations(root, [policyHash(after), policyHash(before)]);
  assert.equal(resolve().entry.installerVersion, '2.2.1');
});

const engine = (overrides = {}) => {
  const calls = [];
  const effects = { out() {}, env: {}, run: async (command, args) => {
    calls.push(args);
    if (args[0] === 'image' && args[1] === 'inspect') {
      const ref = args[2], entry = generationEntry(manifest(), 'server'), name = ref.includes('maintenance') ? 'maintenance' : 'runtime';
      const value = overrides.inspect?.(ref) ?? { Id: entry[name].config, RepoDigests: [`ghcr.io/adapt-toolkit/ours-${name}@${entry[name].index}`], Config: { Labels: { 'network.ours.build-context': '1' } } };
      return { code: 0, stdout: JSON.stringify([value]) };
    }
    if (args[0] === 'run') return { code: 0, stdout: overrides.pair?.(args) ?? '{"package-lock.json":"x"}' };
    return { code: 0, stdout: '' };
  } };
  return { effects, calls };
};
const record = { mode: 'docker', containerEngine: 'docker', project: 'ours-abc', root: '/r', uid: 1000, gid: 1000 };

test('pull is digest-bound, platform-pinned, verified, tagged for the project and pair-checked', async () => {
  const { effects, calls } = engine();
  const entry = generationEntry(manifest(), 'server');
  await pullServerImages(effects, record, entry);
  assert.deepEqual(calls.filter(a => a[0] === 'pull'), [
    ['pull', '--platform', 'linux/amd64', `${IMAGE_REPOSITORIES.runtime}@${entry.runtime.index}`],
    ['pull', '--platform', 'linux/amd64', `${IMAGE_REPOSITORIES.maintenance}@${entry.maintenance.index}`]]);
  assert.deepEqual(calls.filter(a => a[0] === 'tag').map(a => a.at(-1)), ['ours-abc:runtime', 'ours-abc:maintenance', 'ours-runtime:2.2.0-server', 'ours-maintenance:2.2.0-server']);
  assert.ok(calls.findIndex(a => a[0] === 'tag' && a.at(-1) === 'ours-runtime:2.2.0-server') > calls.findLastIndex(a => a[0] === 'run'));
  const runs = calls.filter(a => a[0] === 'run');
  assert.deepEqual(runs.map(a => a[a.indexOf('--entrypoint') + 2]), ['ours-abc:runtime', 'ours-abc:maintenance']);
  for (const run of runs) for (const flag of ['--read-only', '--cap-drop']) assert.ok(run.includes(flag));
  assert.ok(runs.every(a => a[a.indexOf('--network') + 1] === 'none'));
});

test('pull refuses a mismatched digest, missing build label or a split runtime/maintenance pair', async () => {
  const entry = generationEntry(manifest(), 'server');
  for (const inspect of [() => ({ Id: d('9'), RepoDigests: [`adaptframework/ours-runtime@${entry.runtime.index}`], Config: { Labels: { 'network.ours.build-context': '1' } } }),
    () => ({ Id: entry.runtime.config, RepoDigests: [`adaptframework/ours-runtime@${d('9')}`], Config: { Labels: { 'network.ours.build-context': '1' } } }),
    () => ({ Id: entry.runtime.config, RepoDigests: [`adaptframework/ours-runtime@${entry.runtime.index}`], Config: { Labels: {} } })]) {
    const { effects, calls } = engine({ inspect });
    await assert.rejects(pullServerImages(effects, record, entry), /does not match its published digest/);
    assert.equal(calls.some(a => a[0] === 'tag'), false);
  }
  let n = 0;
  const { effects, calls } = engine({ pair: () => JSON.stringify({ 'package-lock.json': String(n++) }) });
  await assert.rejects(pullServerImages(effects, record, entry), /do not share one build/);
  assert.ok(!calls.some(a => a[0] === 'tag' && a.at(-1).startsWith('ours-runtime:')));
});

test('a containerd image store naming the image by its index digest is accepted; Podman names are normalized', async () => {
  const entry = generationEntry(manifest(), 'server');
  const { effects } = engine({ inspect: ref => {
    const name = ref.includes('maintenance') ? 'maintenance' : 'runtime';
    return { Id: entry[name].index, RepoDigests: [`ghcr.io/adapt-toolkit/ours-${name}@${entry[name].index}`], Config: { Labels: { 'network.ours.build-context': '1' } } };
  } });
  await pullServerImages(effects, record, entry);
});

test('registry failure names docker login and the explicit local-build opt-in', async () => {
  const entry = generationEntry(manifest(), 'server');
  const effects = { out() {}, env: {}, run: async (command, args) => { if (args[0] === 'pull') { const e = new Error('toomanyrequests'); e.code = 1; throw e; } return { code: 0, stdout: '' }; } };
  await assert.rejects(pullServerImages(effects, record, entry), /registry.*OURS_BUILD_LOCALLY=1/s);
});

test('retained policy bytes match the installer serializer', () => {
  const policy = { packages: { '@ours.network/sdk': { type: 'npm', version: '5.2.0' } } };
  assert.equal(policyBytes(policy).toString(), JSON.stringify(policy, null, 2) + '\n');
  assert.equal(readFileSync(new URL('../lib/image-acquisition.mjs', import.meta.url), 'utf8').includes('--build-locally'), false);
});

test('GHCR is the publication default; exact legacy repositories remain valid for rollback', () => {
  assert.equal(IMAGE_REPOSITORIES.runtime, 'ghcr.io/adapt-toolkit/ours-runtime');
  const old = manifest();
  for (const role of ['server','daemon']) for (const target of ['runtime','maintenance'])
    old.variants[role][target].repository = `docker.io/adaptframework/ours-${target}`;
  assert.equal(validateImagesManifest(old, release), old);
  old.variants.server.runtime.repository = 'ghcr.io/untrusted/ours-runtime';
  assert.throws(() => validateImagesManifest(old, release), /Invalid image descriptor/);
});

test('readable local aliases distinguish releases, channels and deployment roles', () => {
  assert.equal(readableImageTag(generationEntry(manifest(), 'server'), 'runtime'), 'ours-runtime:2.2.0-server');
  assert.equal(readableImageTag(generationEntry(manifest({channel:'nightly', installerVersion:'2.3.2-nightly.4'}), 'daemon'), 'maintenance'), 'ours-maintenance:2.3.2-nightly.4-daemon');
  assert.throws(() => readableImageTag(generationEntry(manifest({installerVersion:'../../bad'}), 'server'), 'runtime'));
  assert.throws(() => readableImageTag(generationEntry(manifest(), 'server'), 'unknown'));
});


test('published execution references follow the retained selection; local and legacy builds keep their tags', t => {
  const root = fixture(t), sourcesPath = join(root, 'sources.json'), workDir = join(root, 'runtime');
  mkdirSync(workDir);
  writeFileSync(sourcesPath, policyBytes({packages:{v:1}}));
  const record = {root, sourcesPath, workDir, project:'ours-abc'};
  assert.equal(installedImage(record,'runtime'),'ours-abc:runtime');
  rememberGeneration(root,policyHash(readFileSync(sourcesPath)),generationEntry(manifest(),'server'));
  assert.equal(installedImage(record,'runtime'),'ours-runtime:2.2.0-server');
  assert.equal(installedImage(record,'maintenance'),'ours-maintenance:2.2.0-server');
  writeFileSync(join(workDir,'.local-image-build'),'local\n');
  assert.equal(installedImage(record,'runtime'),'ours-abc:runtime');
  rmSync(join(workDir,'.local-image-build'));
  writeFileSync(sourcesPath,policyBytes({packages:{v:2}}));
  rememberGeneration(root,policyHash(readFileSync(sourcesPath)),generationEntry(manifest({installerVersion:'2.3.1'}),'server'));
  assert.equal(installedImage(record,'runtime'),'ours-runtime:2.3.1-server');
});

test('retiring old project aliases requires an identical surviving named image and never forces deletion', async t => {
  const root=fixture(t),sourcesPath=join(root,'sources.json');writeFileSync(sourcesPath,'{}');
  rememberGeneration(root,policyHash(readFileSync(sourcesPath)),generationEntry(manifest(),'server'));
  const record={root,sourcesPath,project:'ours-abc'};
  const calls=[];
  const effects={env:{},run:async(bin,args)=>{
    calls.push(args);
    if(args[1]==='inspect')return {code:0,stdout:JSON.stringify([{Id:args[2]==='ours-abc:maintenance'?d('9'):d('2')}])};
    return {code:0,stdout:''};
  }};
  await retireProjectImageTags(effects,record);
  assert.deepEqual(calls.filter(a=>a[1]==='rm'),[['image','rm','ours-abc:runtime']]);
});


test('an activated local candidate does not switch back to a published alias during recovery', t => {
  const root=fixture(t),candidateRoot=join(root,'.build-test'),workDir=join(candidateRoot,'runtime');
  mkdirSync(candidateRoot);mkdirSync(join(root,'runtime'));
  const sourcesPath=join(candidateRoot,'sources.json');writeFileSync(sourcesPath,'{}');
  rememberGeneration(candidateRoot,policyHash(readFileSync(sourcesPath)),generationEntry(manifest(),'server'));
  writeFileSync(join(root,'runtime','.local-image-build'),'local\n');
  assert.equal(installedImage({root:candidateRoot,workDir,sourcesPath,project:'ours-buildtest'},'maintenance'),'ours-buildtest:maintenance');
});
test('published migration pins stay bound to the committed per-role configs and retained index references',t=>{
  const root=fixture(t), workDir=join(root,'runtime'), sourcesPath=join(root,'sources.json');
  mkdirSync(workDir,{mode:0o700});const bytes=policyBytes({packages:{release:1}});writeFileSync(sourcesPath,bytes);
  const policy=policyHash(bytes), entry=generationEntry(manifest(),'server');
  rememberGeneration(root,policy,entry);
  const record={root,workDir,sourcesPath,instanceId:'installation',project:'ours-workspace',engineBinding:{storeId:h('a')},sourcePolicyHash:h('c')};
  record.migrationImageFingerprint=policyHash(JSON.stringify([h('c'),policy,
    ['runtime',d('4'),IMAGE_REPOSITORIES.runtime+'@'+d('2')],['maintenance',d('7'),IMAGE_REPOSITORIES.maintenance+'@'+d('5')]]));
  const evidence={version:1,policy,project:record.project,instanceId:record.instanceId,storeId:h('a'),releaseFingerprint:record.migrationImageFingerprint,
    runtime:d('4'),maintenance:d('7'),gateway:null,gatewayReference:null};
  const write=value=>writeFileSync(join(workDir,'migration-images.json'),JSON.stringify(value),{mode:0o600});
  write(evidence);
  assert.equal(installedImage(record,'maintenance'),d('7'));
  write({...evidence,maintenance:d('8')});
  assert.throws(()=>installedImage(record,'maintenance'),/fingerprint/);
});

test('two interruptions after publishing a new policy preserve the previous pinned runtime until the durable phase advances',async t=>{
  const {realEffects}=await import('../lib/effects.mjs');
  const root=fixture(t), workDir=join(root,'runtime'), sourcesPath=join(root,'sources.json');
  const candidateRoot=mkdtempSync(join(root,'.build-'));
  const original=policyBytes({selection:'original'}), replacement=policyBytes({selection:'replacement'});
  const oldPolicy=policyHash(original), newPolicy=policyHash(replacement);
  const oldEntry=generationEntry(manifest(),'server');
  const newEntry=generationEntry(manifest({installerVersion:'2.2.1'}),'server');
  newEntry.runtime=target('runtime','6');newEntry.maintenance=target('maintenance','a');
  rememberGeneration(root,oldPolicy,oldEntry);
  rememberGeneration(root,newPolicy,newEntry);
  const fingerprint=policyHash(JSON.stringify([null,oldPolicy,
    ['runtime',oldEntry.runtime.config,oldEntry.runtime.repository+'@'+oldEntry.runtime.index],
    ['maintenance',oldEntry.maintenance.config,oldEntry.maintenance.repository+'@'+oldEntry.maintenance.index]]));
  const record={schema:2,mode:'docker',root,workDir,sourcesPath,configPath:join(root,'storage/state/daemon/config.json'),
    instanceId:'11111111-1111-4111-8111-111111111111',project:'ours-workspace',projectNaming:1,services:['daemon'],
    engineBinding:{engine:'docker',endpoint:'/run/docker.sock',storeId:h('a')},migrationImageFingerprint:fingerprint};
  const candidate={...record,root:candidateRoot,workDir:join(candidateRoot,'runtime'),sourcesPath:join(candidateRoot,'sources.json'),
    configPath:join(candidateRoot,'storage/state/daemon/config.json'),project:'ours-build'+'a'.repeat(32)};
  delete candidate.projectNaming;delete candidate.migrationImageFingerprint;
  for(const [selection,bytes] of [[record,original],[candidate,replacement]]) {
    mkdirSync(selection.workDir,{mode:0o700});
    writeFileSync(selection.sourcesPath,bytes,{mode:0o600});
    writeFileSync(join(selection.workDir,'sources.json'),bytes,{mode:0o600});
  }
  writeFileSync(join(workDir,'migration-images.json'),JSON.stringify({version:1,policy:oldPolicy,project:record.project,instanceId:record.instanceId,
    storeId:record.engineBinding.storeId,releaseFingerprint:fingerprint,runtime:oldEntry.runtime.config,maintenance:oldEntry.maintenance.config,
    gateway:null,gatewayReference:null}),{mode:0o600});
  const file=join(root,'installation.json');
  writeFileSync(file,JSON.stringify({...record,buildTransition:{phase:'state-updated',operation:'update',compatible:true,candidate,runningServices:[]}}),{mode:0o600});
  const effects=realEffects({env:{},home:root,out:()=>{}});
  const tags=new Map();
  for(const role of ['runtime','maintenance']) {
    tags.set(oldEntry[role].config,oldEntry[role].config);
    tags.set(readableImageTag(newEntry,role),newEntry[role].config);
  }
  effects.runBoundContainer=async(_binding,cmd,args)=>{
    assert.equal(cmd,'docker');
    if(args[0]==='compose')return {code:0,stdout:''};
    if(args[0]==='image' && args[1]==='inspect') {
      const config=tags.get(args.at(-1));return {code:config?0:1,stdout:config??''};
    }
    if(args[0]==='tag') {assert.ok(tags.has(args[1]));tags.set(args[2],tags.get(args[1]));return {code:0,stdout:''};}
    if(args[0]==='image' && args[1]==='rm') {assert.ok(tags.delete(args[2]));return {code:0,stdout:''};}
    throw Error('Unexpected synthetic engine command '+JSON.stringify(args));
  };
  effects.recoverServerBuildNotifications=async()=>false;
  effects.validateServerBuildState=async()=>{};
  const lifecycle=effects.serverLifecycle;
  effects.serverLifecycle=(r,operation,...rest)=>operation==='start'?Promise.resolve():lifecycle(r,operation,...rest);
  const write=effects.writeJson, owned=effects.recordOwnedImages;
  let attempt=0;
  effects.recordOwnedImages=async(...args)=>{await owned(...args);if(attempt===1)throw Error('interrupt after policy replacement');};
  effects.writeJson=(path,text)=>{
    if(attempt===2 && path===file && JSON.parse(text).buildTransition?.phase==='runtime-activated')throw Error('interrupt before durable phase');
    return write(path,text);
  };
  const retry=()=>{attempt++;return effects.serverBuildTransition(effects.readJson(file),{operation:'update'});};
  const previousDir=join(candidateRoot,'previous-runtime');
  const previous={...record,workDir:previousDir,sourcesPath:join(previousDir,'sources.json')};
  for(const point of [/interrupt after policy replacement/,/interrupt before durable phase/]) {
    await assert.rejects(retry(),point);
    assert.deepEqual(readFileSync(sourcesPath),replacement);
    assert.deepEqual(readFileSync(previous.sourcesPath),original);
    assert.equal(effects.readJson(file).buildTransition.phase,'state-updated');
    assert.equal(effects.readJson(file).migrationImageFingerprint,fingerprint);
    assert.equal(installedImage(previous,'maintenance'),oldEntry.maintenance.config);
  }
  const done=await retry();
  assert.equal(done.buildTransition,undefined);assert.equal(done.migrationImageFingerprint,undefined);
  assert.equal(installedImage(done,'maintenance'),readableImageTag(newEntry,'maintenance'));
  assert.equal(tags.get(record.project+':maintenance'),newEntry.maintenance.config);
  assert.equal(existsSync(candidateRoot),false);
});
