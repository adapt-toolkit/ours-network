import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateImagesManifest, readPackagedImages, selectServerImages, generationEntry, readGenerations, rememberGeneration, pruneGenerations,
  pullServerImages, readableImageTag, installedImage, retireProjectImageTags, policyBytes, policyHash, imagesRoot, IMAGE_REPOSITORIES } from '../lib/image-acquisition.mjs';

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
