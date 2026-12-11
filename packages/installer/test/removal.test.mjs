// Removal execution against inert fake effects: nothing on this computer is touched.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { executeRemoval, runRemoval, discoverFootprint } from '../lib/removal.mjs';
import { planRemoval, projectForRoot, tombstoneFor } from '../lib/removal-plan.mjs';
import { changedImages } from '../lib/ownership.mjs';
import { prepareNativeMcp, nativeMcpRecordPath } from '../lib/native-mcp.mjs';
import { networkEffects, __testables } from '../lib/effects.mjs';
import { createServer } from 'node:http';

const home = '/home/u';
const A = '11111111-1111-1111-1111-111111111111';

test('native MCP ownership is discovered and cleanup preserves ordinary MCP entries', async () => {
  const files = { [`${home}/.claude.json`]: { type: 'file', text: '{"mcpServers":{"ours":{"command":"ours-mcp"}},"theme":"keep"}' } };
  const f = fakeEffects(files);
  prepareNativeMcp(f.effects, { selected: ['claude', 'codex'], fleetEntry: `${home}/.ours-client-install/${'a'.repeat(16)}/node_modules/@ours.network/fleet/dist/cli.js`, configPath: `${home}/.ours-client/profile.json` })();
  const found = await discoverFootprint(f.effects);
  assert.equal(found.nativeMcp.length, 2); assert.equal(found.nativeMcpRecord, nativeMcpRecordPath(home));
  const plan = planRemoval(found, { home });
  const nativeSteps = plan.steps.filter(s => s.type === 'native-mcp');
  assert.equal(nativeSteps.length, 2);
  const result = await executeRemoval({ steps: nativeSteps }, f.effects);
  assert.ok([...result.values()].every(r => r.state === 'done'));
  assert.deepEqual(JSON.parse(files[`${home}/.claude.json`].text), { mcpServers: { ours: { command: 'ours-mcp' } }, theme: 'keep' });
  files[`${home}/.codex/config.toml`].text = '[mcp_servers.ours-fleet]\ncommand="custom"';
  const changed = await discoverFootprint(f.effects);
  assert.equal(changed.nativeMcpBlocked, true);
  assert.equal(changed.nativeMcpRecord, undefined);
});

/** A fake filesystem of { path: { type, uid, mode, text } } and a log of every mutation. */
function fakeEffects(files, extra = {}) {
  const log = [];
  const effects = {
    home, uid: 1, env: {}, interactive: true, out: () => {},
    stat: path => files[path] ? { type: files[path].type, uid: files[path].uid ?? 1, mode: files[path].mode ?? 0o700, id: files[path].id ?? `1:${path}` } : null,
    realpath: path => path,
    readText: path => files[path]?.text ?? null,
    list: dir => Object.keys(files).filter(p => p.startsWith(dir + '/') && !p.slice(dir.length + 1).includes('/')).map(p => p.slice(dir.length + 1)),
    removeDir: path => { log.push(['removeDir', path]); for (const p of Object.keys(files)) if (p === path || p.startsWith(path + '/')) delete files[p]; },
    removeFile: path => { log.push(['removeFile', path]); delete files[path]; },
    // A rename keeps the folder's identity, as on a real filesystem.
    renamePath: (from, to) => { log.push(['rename', from, to]); const id = files[from]?.id ?? `1:${from}`; for (const p of Object.keys(files)) if (p === from || p.startsWith(from + '/')) { files[to + p.slice(from.length)] = p === from ? { ...files[p], id } : files[p]; delete files[p]; } },
    writeText: (path, text) => { log.push(['write', path]); files[path] = { ...files[path], type: 'file', text }; },
    writeJson: (path, text) => { log.push(['journal', path]); files[path] = { type: 'file', text, mode: 0o600 }; },
    run: async (command, args) => { log.push(['run', command, ...args]); if (command === 'npm') return { stdout: '/home/u/.local\n' }; throw new Error(`${command} unavailable`); },
    holdInstallationLocks: async () => () => {},
    sleep: async () => {},
    portState: async () => 'refused',
    ...extra,
  };
  return { effects, log };
}

test('F3: a root is deleted only while it still holds its own record, through a tombstone', async () => {
  const root = '/synthetic/home/unrelated-private-project';
  const step = { id: `root:${root}`, group: 'data', label: 'root', type: 'retire', path: root, recordFile: 'installation.json', recordField: 'instanceId', expectInstance: A, tombstone: tombstoneFor(root, A) };
  // Absent record: never reaches removeDir.
  const absent = fakeEffects({ [root]: { type: 'dir' }, [`${root}/precious`]: { type: 'file', text: 'x' } });
  const results = await executeRemoval({ steps: [step] }, absent.effects);
  assert.equal(results.get(step.id).state, 'failed');
  assert.deepEqual(absent.log.filter(([kind]) => kind !== 'run'), []);
  // A different or damaged record: also refused.
  for (const text of [JSON.stringify({ instanceId: '22222222-2222-2222-2222-222222222222' }), '{not json']) {
    const other = fakeEffects({ [root]: { type: 'dir' }, [`${root}/installation.json`]: { type: 'file', text } });
    assert.equal((await executeRemoval({ steps: [step] }, other.effects)).get(step.id).state, 'failed');
    assert.ok(!other.log.some(([kind]) => kind === 'removeDir' || kind === 'rename'));
  }
  // The matching record: renamed aside first, then deleted.
  const own = fakeEffects({ [root]: { type: 'dir' }, [`${root}/installation.json`]: { type: 'file', text: JSON.stringify({ instanceId: A }) } });
  assert.equal((await executeRemoval({ steps: [{ ...step, kind: 'root' }] }, own.effects)).get(step.id).state, 'done');
  assert.deepEqual(own.log.filter(([kind]) => kind !== 'run'), [['rename', root, step.tombstone], ['removeDir', step.tombstone]]);
});

test('F3: a retry record naming an unrelated private folder is refused before anything happens', async () => {
  const journal = { schema: 1, startedAt: 'x', installations: [{ root: '/synthetic/home/unrelated-private-project', instanceId: A, project: 'ours-123', mode: 'docker', candidateProjects: [] }], clientInstanceIds: [], generations: [], fleet: false, legacy: false, installer: false };
  const { effects, log } = fakeEffects({ [`${home}/.ours-removal.json`]: { type: 'file', mode: 0o600, text: JSON.stringify(journal) }, '/synthetic/home/unrelated-private-project': { type: 'dir' } });
  assert.equal(await runRemoval([], effects), 2);
  assert.deepEqual(log, []);
});

test('F3: a retried root that lost its record is a residual, never a deletion', async () => {
  const root = '/home/u/.ours-install';
  const journal = { schema: 1, startedAt: 'x', installations: [{ root, instanceId: A, project: projectForRoot(root), mode: 'packages', candidateProjects: [] }], clientInstanceIds: [], generations: [], fleet: false, legacy: false, installer: false };
  const files = { [`${home}/.ours-removal.json`]: { type: 'file', mode: 0o600, text: JSON.stringify(journal) }, [root]: { type: 'dir' }, [`${root}/someone-elses`]: { type: 'file', text: 'x' } };
  const { effects, log } = fakeEffects(files, { askLine: async () => 'remove ours' });
  const code = await runRemoval([], effects);
  assert.ok(!log.some(([kind, path]) => (kind === 'removeDir' || kind === 'rename') && path.startsWith(root)), JSON.stringify(log));
  assert.ok(files[`${root}/someone-elses`]);
  assert.equal(code, 1, 'the run stays unfinished and says why');
});

test('Owner M1: a 0644/0664 unfinished removal record is resumed, not refused for its mode', async () => {
  for (const mode of [0o644, 0o664]) {
    const root = '/home/u/.ours-install';
    const journal = { schema: 1, startedAt: 'x', installations: [{ root, instanceId: A, project: projectForRoot(root), mode: 'packages', candidateProjects: [] }], clientInstanceIds: [], generations: [], fleet: false, legacy: false, installer: false };
    const files = { [`${home}/.ours-removal.json`]: { type: 'file', mode, text: JSON.stringify(journal) }, [root]: { type: 'dir' }, [`${root}/someone-elses`]: { type: 'file', text: 'x' } };
    const { effects } = fakeEffects(files, { askLine: async () => 'remove ours' });
    assert.equal(await runRemoval([], effects), 1, `mode ${mode.toString(8)} resumes (same outcome as a 0600 record)`);
  }
});

test('F5: a legacy daemon that is still running blocks its data and packages; a verified stop does not', async () => {
  const dir = `${home}/.ours`;
  const service = { kind: 'daemon', label: 'stop', dir, port: 3050, cliStartedIt: true, unitPath: `${home}/.config/systemd/user/ours.service` };
  const found = { installations: [], otherInstallations: [], generations: [], legacy: { remove: true, services: [service], dirs: [dir], blocks: [], skillDirs: [] },
    npm: { bins: [], packages: [{ name: '@ours.network/daemon', link: false }] } };
  const plan = planRemoval(found, { home });
  const ids = plan.steps.map(s => s.id);
  assert.ok(ids.indexOf(`legacy-service:${dir}`) < ids.indexOf('npm:@ours.network/daemon'), 'stops come before the packages that provide them');
  const files = { [dir]: { type: 'dir', mode: 0o755 }, [service.unitPath]: { type: 'file' } };
  const running = fakeEffects({ ...files }, { portState: async () => 'open', probe: async () => ({ ok: true, stateDir: dir }), run: async (command, args) => { if (command === 'npm' && args[0] === 'root') return { stdout: '/x' }; throw new Error('stop failed'); } });
  const results = await executeRemoval(plan, running.effects);
  assert.equal(results.get(`legacy-service:${dir}`).state, 'failed');
  assert.match(results.get(`legacy-service:${dir}`).reason, /still running/);
  assert.equal(results.get(`legacy:${dir}`).state, 'failed', 'its data is kept');
  assert.equal(results.get('npm:@ours.network/daemon').state, 'failed', 'its package is kept');
  assert.ok(!running.log.some(([kind]) => kind === 'removeDir'));
  // Command errors with a verified stopped daemon and removed unit are not failures.
  const stoppedFiles = { [dir]: { type: 'dir', mode: 0o755 } };
  const stopped = fakeEffects(stoppedFiles, { probe: async () => ({ ok: false, reason: 'refused' }), run: async (command, args) => { if (command === 'npm') return { stdout: '/x' }; throw new Error('not running'); } });
  const done = await executeRemoval(plan, stopped.effects);
  assert.equal(done.get(`legacy-service:${dir}`).state, 'done');
  assert.equal(done.get(`legacy:${dir}`).state, 'done');
});

test('F4: only images this run created or replaced become proof; a foreign tag found unchanged is not adopted', async t => {
  const before = { 'ours-a:runtime': 'sha256:' + '1'.repeat(64), 'ours-a:gateway': 'sha256:' + 'f'.repeat(64) };
  const after = { 'ours-a:runtime': 'sha256:' + '2'.repeat(64), 'ours-a:gateway': 'sha256:' + 'f'.repeat(64), 'ours-a:maintenance': 'sha256:' + '3'.repeat(64) };
  assert.deepEqual(changedImages(before, after), { 'ours-a:runtime': after['ours-a:runtime'], 'ours-a:maintenance': after['ours-a:maintenance'] });
  // The real recorder writes exactly what it is given, even with a foreign :gateway present.
  const root = mkdtempSync(join(tmpdir(), 'ours-owned-images-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const run = async (command, args) => ({ code: 0, stdout: args.at(-1).endsWith(':gateway') ? 'sha256:' + 'f'.repeat(64) + '\n' : 'sha256:' + '2'.repeat(64) + '\n' });
  const net = networkEffects({ env: {}, home: root, run, out: () => {} });
  const record = { root, project: 'ours-a', mode: 'docker' };
  await net.recordOwnedImages(record, {});
  assert.equal(existsSync(join(root, 'owned-images.json')), false, 'nothing built, nothing recorded');
  await net.recordOwnedImages(record, changedImages(before, await net.imageIds(record, ['runtime', 'gateway'])));
  assert.deepEqual(JSON.parse(readFileSync(join(root, 'owned-images.json'), 'utf8')).images, { 'ours-a:runtime': 'sha256:' + '2'.repeat(64) });
  writeFileSync(join(root, 'owned-images.json'), '{damaged');
  await net.recordOwnedImages(record, { 'ours-a:runtime': 'sha256:' + '4'.repeat(64) });
  assert.equal(readFileSync(join(root, 'owned-images.json'), 'utf8'), '{damaged', 'a damaged record is left for a person to look at');
});

test('F3: an occupied tombstone name is never cleared without this removal\'s own record of it', async () => {
  const root = '/home/u/.ours-install';
  const tomb = tombstoneFor(root, A);
  const step = { id: `root:${root}`, group: 'data', label: 'root', type: 'retire', kind: 'root', path: root, recordFile: 'installation.json', recordField: 'instanceId', expectInstance: A, tombstone: tomb };
  const files = () => ({ [root]: { type: 'dir', id: '7:100' }, [`${root}/installation.json`]: { type: 'file', text: JSON.stringify({ instanceId: A }) }, [tomb]: { type: 'dir', id: '7:999' }, [`${tomb}/sentinel`]: { type: 'file', text: 'not ours' } });
  // Unrecorded occupant: refused, nothing moved or deleted.
  const foreign = fakeEffects(files());
  const result = await executeRemoval({ steps: [step] }, foreign.effects, { journal: { tombstones: [] } });
  assert.equal(result.get(step.id).state, 'failed');
  assert.match(result.get(step.id).reason, /was not put there by this removal/);
  assert.deepEqual(foreign.log.filter(([kind]) => kind !== 'run'), []);
  // Recorded with a different identity (substituted folder): refused.
  const swapped = fakeEffects(files());
  assert.equal((await executeRemoval({ steps: [step] }, swapped.effects, { journal: { tombstones: [{ kind: 'root', instanceId: A, id: '7:555' }] } })).get(step.id).state, 'failed');
  assert.ok(!swapped.log.some(([kind]) => kind === 'removeDir'));
  // The journal records the identity before the move, so an interrupted deletion can be proven later.
  const journal = { tombstones: [] };
  const saved = [];
  const clean = fakeEffects({ [root]: { type: 'dir', id: '7:100' }, [`${root}/installation.json`]: { type: 'file', text: JSON.stringify({ instanceId: A }) } }, { removeDir: path => { throw new Error(`interrupted while deleting ${path}`); } });
  await executeRemoval({ steps: [step] }, clean.effects, { journal, saveJournal: () => saved.push(JSON.stringify(journal.tombstones)) });
  assert.deepEqual(journal.tombstones, [{ kind: 'root', instanceId: A, id: '7:100' }]);
  assert.equal(saved.length, 1, 'saved before the rename');
});

test('F3: a retry finishes a partly deleted tombstone it recorded, and reports an unrecorded one', async () => {
  const root = '/home/u/.ours-install';
  const tomb = tombstoneFor(root, A);
  const journal = { schema: 1, startedAt: 'x', installations: [{ root, instanceId: A, project: projectForRoot(root), mode: 'packages', candidateProjects: [] }], clientInstanceIds: [], generations: [], fleet: false, legacy: false, installer: false,
    tombstones: [{ kind: 'root', instanceId: A, id: '7:100' }] };
  // Partly deleted: the record file inside is already gone, the folder identity remains.
  const proven = { [`${home}/.ours-removal.json`]: { type: 'file', mode: 0o600, text: JSON.stringify(journal) }, [tomb]: { type: 'dir', id: '7:100' }, [`${tomb}/runtime`]: { type: 'dir' } };
  const a = fakeEffects(proven, { askLine: async () => 'remove ours' });
  assert.equal(await runRemoval([], a.effects), 0);
  assert.ok(a.log.some(([kind, path]) => kind === 'removeDir' && path === tomb));
  // Same name, different folder: kept, reported, journal kept, exit 1.
  const swapped = { [`${home}/.ours-removal.json`]: { type: 'file', mode: 0o600, text: JSON.stringify(journal) }, [tomb]: { type: 'dir', id: '7:999' }, [`${tomb}/sentinel`]: { type: 'file', text: 'x' } };
  const b = fakeEffects(swapped, { askLine: async () => 'remove ours' });
  assert.equal(await runRemoval([], b.effects), 1);
  assert.ok(!b.log.some(([kind]) => kind === 'removeDir' || kind === 'removeFile'), JSON.stringify(b.log));
  assert.ok(swapped[`${tomb}/sentinel`] && swapped[`${home}/.ours-removal.json`]);
});

test('F5: an earlier daemon port that answers with an error or times out is not proof that it stopped', async () => {
  const dir = `${home}/.ours`;
  const service = { kind: 'daemon', label: 'stop', dir, port: 3999, cliStartedIt: true, unitPath: null };
  const plan = planRemoval({ installations: [], otherInstallations: [], generations: [], legacy: { remove: true, services: [service], dirs: [dir], blocks: [], skillDirs: [] } }, { home });
  const cases = [
    ['open', { ok: false, reason: 'HTTP 503' }, 'failed'],
    ['open', { ok: false, reason: 'no stateDir in reply' }, 'failed'],
    ['unknown', null, 'failed'],
    ['open', { ok: true, stateDir: `${home}/.other-ours` }, 'done'],
    ['refused', null, 'done'],
  ];
  for (const [port, probe, expected] of cases) {
    const files = { [dir]: { type: 'dir', mode: 0o755 } };
    const f = fakeEffects(files, { portState: async () => port, probe: async () => probe, run: async (command) => { if (command === 'npm') return { stdout: '/x' }; throw new Error('stop failed'); } });
    const results = await executeRemoval(plan, f.effects);
    assert.equal(results.get(`legacy-service:${dir}`).state, expected, `${port} ${JSON.stringify(probe)}`);
    assert.equal(Boolean(files[dir]), expected === 'failed', 'its data is kept unless the stop is proven');
  }
});

test('F6: damaged known Ours records keep the removal unfinished and its retry record', async () => {
  const root = '/home/u/.ours-install';
  const journal = { schema: 1, startedAt: 'x', installations: [{ root, instanceId: A, project: projectForRoot(root), mode: 'packages', candidateProjects: [] }], clientInstanceIds: [], generations: [], fleet: false, legacy: false, installer: false };
  const files = { [`${home}/.ours-removal.json`]: { type: 'file', mode: 0o600, text: JSON.stringify(journal) }, [root]: { type: 'dir' }, [`${root}/installation.json`]: { type: 'file', text: '{damaged' } };
  const f = fakeEffects(files, { askLine: async () => 'remove ours' });
  assert.equal(await runRemoval([], f.effects), 1);
  assert.ok(files[`${home}/.ours-removal.json`], 'the retry record is kept');
  assert.ok(files[`${root}/installation.json`]);
  // A damaged download owner record, without any retry record: also unfinished, nothing deleted.
  const gen = `${home}/.ours-client-install/aaaaaaaaaaaaaaaa`;
  const other = { [`${home}/.ours-client-install`]: { type: 'dir' }, [gen]: { type: 'dir' }, [`${gen}/owners.json`]: { type: 'file', text: 'garbage' } };
  const g = fakeEffects(other, { askLine: async () => 'remove ours' });
  assert.equal(await runRemoval([], g.effects), 1);
  assert.ok(!g.log.some(([kind]) => kind === 'removeDir'));
});

test('F5: with the real port checks, a live listener answering HTTP 503 keeps the earlier daemon\'s data; a closed port does not', async () => {
  const server = createServer((req, res) => { res.writeHead(503); res.end('busy'); });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  const port = server.address().port;
  try {
    assert.equal(await __testables.portState(port), 'open');
    const dir = `${home}/.ours`;
    const plan = planRemoval({ installations: [], otherInstallations: [], generations: [], legacy: { remove: true, services: [{ kind: 'daemon', label: 'stop', dir, port, cliStartedIt: true, unitPath: null }], dirs: [dir], blocks: [], skillDirs: [] } }, { home });
    const files = { [dir]: { type: 'dir', mode: 0o755 } };
    const f = fakeEffects(files, { portState: port_ => __testables.portState(port_), probe: port_ => __testables.probePort(port_), run: async (command) => { if (command === 'npm') return { stdout: '/x' }; throw new Error('stop failed'); } });
    const results = await executeRemoval(plan, f.effects);
    assert.equal(results.get(`legacy-service:${dir}`).state, 'failed');
    assert.match(results.get(`legacy-service:${dir}`).reason, /could not be confirmed/);
    assert.ok(files[dir], 'the data is kept while the listener is alive');
  } finally { server.close(); }
  await new Promise(done => setTimeout(done, 50));
  assert.equal(await __testables.portState(port), 'refused');
});

test('F7: a retired connection stays discoverable through repeated failed retries, and a later retry finishes it', async () => {
  const client = `${home}/.ours-client`;
  const tomb = tombstoneFor(client, A);
  const journal = { schema: 1, startedAt: 'x', installations: [], clientInstanceIds: [A], generations: [], fleet: false, legacy: false, installer: false,
    tombstones: [{ kind: 'client', instanceId: A, id: '7:300' }] };
  const files = { [`${home}/.ours-removal.json`]: { type: 'file', mode: 0o600, text: JSON.stringify(journal) }, [tomb]: { type: 'dir', id: '7:300' }, [`${tomb}/credential`]: { type: 'file', text: 'state' } };
  let busy = 2;
  const f = fakeEffects(files, { askLine: async () => 'remove ours' });
  const removeDir = f.effects.removeDir;
  f.effects.removeDir = path => { if (path === tomb && busy > 0) { busy -= 1; throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' }); } removeDir(path); };
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.equal(await runRemoval([], f.effects), 1, `failed attempt ${attempt + 1} stays unfinished`);
    const kept = JSON.parse(files[`${home}/.ours-removal.json`].text);
    assert.deepEqual(kept.clientInstanceIds, [A]);
    assert.deepEqual(kept.tombstones, journal.tombstones);
    assert.ok(files[tomb]);
  }
  assert.equal(await runRemoval([], f.effects), 0, 'the next retry finishes');
  assert.equal(files[tomb], undefined);
  assert.equal(files[`${home}/.ours-removal.json`], undefined);
});

test('F6: a remaining Ours Codex cache without the codex command keeps the removal unfinished', async () => {
  const journal = { schema: 1, startedAt: 'x', installations: [], clientInstanceIds: [], generations: [], fleet: false, legacy: false, installer: false };
  const cache = `${home}/.codex/plugins/cache/ours-codex-marketplace`;
  const files = { [`${home}/.ours-removal.json`]: { type: 'file', mode: 0o600, text: JSON.stringify(journal) },
    [`${home}/.codex/config.toml`]: { type: 'file', text: '[profiles.mine]\nmodel = "x"\n' }, [cache]: { type: 'dir', mode: 0o755 } };
  const f = fakeEffects(files, { askLine: async () => 'remove ours' });
  assert.equal(await runRemoval([], f.effects), 1);
  assert.ok(files[cache] && files[`${home}/.ours-removal.json`]);
  assert.ok(!f.log.some(([kind]) => kind === 'removeDir'));
  // Once codex is available and lists no foreign source, the cached copy is removed.
  const g = fakeEffects(files, { askLine: async () => 'remove ours', run: async (command, args) => {
    if (command === 'npm') return { stdout: '/x\n' };
    if (command === 'codex') return { stdout: JSON.stringify({ marketplaces: [] }) };
    throw new Error(`${command} unavailable`);
  } });
  assert.equal(await runRemoval([], g.effects), 0);
  assert.equal(files[cache], undefined);
});

test('images of an unfinished update are removed when recorded, and reported when they are not', async () => {
  const root = '/home/u/.ours-install';
  const candidate = 'ours-build' + 'c'.repeat(32);
  const recordedId = 'sha256:' + 'a'.repeat(64), unrecordedId = 'sha256:' + 'b'.repeat(64);
  const journal = { schema: 1, startedAt: 'x', clientInstanceIds: [], generations: [], fleet: false, legacy: false, installer: false,
    installations: [{ root, instanceId: A, project: projectForRoot(root), mode: 'docker', candidateProjects: [candidate], images: { [`${candidate}:runtime`]: recordedId } }] };
  const files = { [`${home}/.ours-removal.json`]: { type: 'file', mode: 0o600, text: JSON.stringify(journal) } };
  const images = { [`${candidate}:runtime`]: recordedId, [`${candidate}:maintenance`]: unrecordedId };
  const removed = [];
  const f = fakeEffects(files, { askLine: async () => 'remove ours', run: async (command, args) => {
    if (command === 'npm') return { stdout: '/x\n' };
    if (command !== 'docker') throw new Error(`${command} unavailable`);
    if (args[0] === 'image' && args[1] === 'inspect') return images[args.at(-1)] ? { code: 0, stdout: JSON.stringify([{ Id: images[args.at(-1)] }]) } : { code: 1, stdout: '' };
    if (args[0] === 'image' && args[1] === 'rm') { removed.push(args[2]); delete images[args[2]]; return { code: 0, stdout: '' }; }
    return { code: 0, stdout: '' };
  } });
  assert.equal(await runRemoval([], f.effects), 1, 'the unrecorded candidate image keeps the removal unfinished');
  assert.deepEqual(removed, [`${candidate}:runtime`]);
  assert.ok(images[`${candidate}:maintenance`], 'never removed without proof');
  assert.ok(files[`${home}/.ours-removal.json`]);
});

test('a pulled published image loses its registry digest name only when no other name uses it', async () => {
  const root = '/home/u/.ours-install', project = projectForRoot(root);
  const id = 'sha256:' + 'a'.repeat(64), shared = 'sha256:' + 'b'.repeat(64);
  const runtimeDigest = 'adaptframework/ours-runtime@sha256:' + 'c'.repeat(64), maintenanceDigest = 'adaptframework/ours-maintenance@sha256:' + 'd'.repeat(64);
  const journal = { schema: 1, startedAt: 'x', clientInstanceIds: [], generations: [], fleet: false, legacy: false, installer: false,
    installations: [{ root, instanceId: A, project, mode: 'docker', images: { [`${project}:runtime`]: id, [`${project}:maintenance`]: shared } }] };
  const files = { [`${home}/.ours-removal.json`]: { type: 'file', mode: 0o600, text: JSON.stringify(journal) } };
  const images = {
    [`${project}:runtime`]: { Id: id, RepoTags: [`${project}:runtime`], RepoDigests: [runtimeDigest] },
    // Another installation still names the same published maintenance image.
    [`${project}:maintenance`]: { Id: shared, RepoTags: [`${project}:maintenance`, 'ours-other:maintenance'], RepoDigests: [maintenanceDigest] },
  };
  const removed = [];
  const f = fakeEffects(files, { askLine: async () => 'remove ours', run: async (command, args) => {
    if (command === 'npm') return { stdout: '/x\n' };
    if (command !== 'docker') throw new Error(`${command} unavailable`);
    if (args[0] === 'image' && args[1] === 'inspect') return images[args.at(-1)] ? { code: 0, stdout: JSON.stringify([images[args.at(-1)]]) } : { code: 1, stdout: '' };
    if (args[0] === 'image' && args[1] === 'rm') { removed.push(args[2]); delete images[args[2]]; return { code: 0, stdout: '' }; }
    return { code: 0, stdout: '' };
  } });
  assert.equal(await runRemoval([], f.effects), 0);
  assert.deepEqual(removed.sort(), [`${project}:maintenance`, `${project}:runtime`, runtimeDigest].sort());
});

test('removal keeps an unfinished ~/.ours import untouched and still removes a completed one', async () => {
  const root = '/synthetic/install';
  const record = { schema: 2, mode: 'packages', root, workDir: `${root}/runtime`, sourcesPath: `${root}/sources.json`, configPath: `${root}/storage/state/daemon/config.json`, instanceId: '12345678-1234-1234-1234-123456789abc', project: 'ours-test', services: ['daemon', 'telegram', 'cowork', 'messenger'], port: 3050, coworkPort: 3052, messengerPort: 8420, uid: 1000, gid: 1000, legacyMigrationSource: '/synthetic/old/config.json' };
  for (const [phase, retired] of [['copied', 0], [null, 0], ['complete', 1]]) {
    const effects = { home: '/synthetic/home', uid: 1000, env: {}, stat: () => null, list: () => [], realpath: path => path, run: async () => { throw new Error('unavailable'); },
      readText: path => path === `${root}/installation.json` ? JSON.stringify(record) : path === `${root}/legacy-migration.json` && phase ? JSON.stringify({ phase }) : null };
    const found = await discoverFootprint(effects, { stateDirs: [root] });
    const plan = planRemoval(found, { home: '/synthetic/home' });
    assert.equal(plan.steps.filter(step => step.type === 'retire' && step.path === root).length, retired, `import phase ${phase}`);
    if (!retired) assert.match(JSON.stringify(found), /old installation layout this installer no longer supports/);
  }
});

test('removal rechecks a pending migration under lock before its retry journal or any deletion', async () => {
  const root = '/synthetic/install', path = root + '/installation.json';
  const record = { schema: 2, mode: 'docker', root, workDir: root + '/runtime', sourcesPath: root + '/sources.json',
    configPath: root + '/storage/state/daemon/config.json', instanceId: A, project: 'ours-workspace', projectNaming: 1,
    services: ['daemon'], port: 3050 };
  const files = { [root]:{type: 'dir'}, [path]:{type: 'file', text: JSON.stringify(record)} };
  const output = [];
  let released = false;
  const { effects, log } = fakeEffects(files, { out: m => output.push(m), askLine: async () => 'remove ours',
    holdInstallationLocks: async () => {
      files[path].text = JSON.stringify({ ...record, migration: {phase: 'prepared'} });
      return () => { released = true; };
    } });
  assert.equal(await runRemoval(['--state-dir', root], effects), 2);
  assert.match(output.join('\n'), /pending.*migration/i);
  assert.equal(released, true);
  assert.deepEqual(log.filter(([op]) => op !== 'run'), []);
});
