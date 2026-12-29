import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { selectProjectName, projectLabels, readableProject } from '../lib/project-names.mjs';
import { inspectObjects } from '../lib/container-engine.mjs';
import { realEffects } from '../lib/effects.mjs';
import { recoveryCompose } from '../lib/docker-recovery.mjs';
import { journalInstallation, validateJournal } from '../lib/removal-plan.mjs';
const record = { root: '/home/u/ours', instanceId: '11111111-1111-1111-1111-111111111111', mode: 'docker', projectNaming: 1, services: ['daemon'] };
/** What the engine prints for one object: a JSON list of its name and the labels the format asks for. */
function answer(format, value) {
  const labels = value.Config?.Labels ?? value.Labels ?? {};
  return JSON.stringify([value.Name, ...[...format.matchAll(/index [.\w]+ "([^"]+)"/g)].map(([, name]) => labels[name] ?? '')]);
}
function fixture(rows = []) {
  const inventory = [...rows], calls = [];
  return { inventory, calls, run: async (_command, args) => {
    calls.push(args);
    if (args[1] === 'create') {
      const labels = {};
      args.forEach((v, i) => { if (v === '--label') { const text = args[i + 1], n = text.indexOf('='); labels[text.slice(0, n)] = text.slice(n + 1); } });
      inventory.push({ kind: 'network', Name: args.at(-1), Labels: labels });
      return { stdout: 'created', code: 0 };
    }
    const kind = args[0] === 'ps' ? 'container' : args[0];
    const values = inventory.filter(v => v.kind === kind);
    if (args[1] !== 'inspect') return { stdout: values.map((_, i) => String(i)).join('\n'), code: 0 };
    return { stdout: args.slice(4).map(id => answer(args[3], values[id])).join('\n') + '\n', code: 0 };
  } };
}
test('empty engine gets readable name and owned network; repeating retains it', async () => {
  const effects = fixture();
  assert.equal(await selectProjectName(effects, record), 'ours-workspace');
  assert.equal(await selectProjectName(effects, record), 'ours-workspace');
  assert.equal(effects.calls.filter(a => a[1] === 'create').length, 1);
});
for (const [kind, Name] of [['container', '/ours-workspace-daemon-1'], ['container', '/ours-workspace'], ['volume', 'ours-workspace_server-storage'], ['network', 'ours-workspace_ours']]) {
  test(`foreign ${kind} ${Name} stays untouched and selects index`, async () => {
    const foreign = { kind, Name }, effects = fixture([foreign]);
    assert.equal(await selectProjectName(effects, record), 'ours-workspace-2');
    assert.deepEqual(effects.inventory[0], foreign);
    assert.equal(await selectProjectName(effects, record), 'ours-workspace-2');
    effects.inventory.shift();
    assert.equal(await selectProjectName(effects, record), 'ours-workspace-2');
  });
}
test('multiple foreign namespaces advance index, including another Ours instance', async () => {
  const effects = fixture([
    { kind: 'network', Name: 'ours-workspace_ours', Labels: { ...projectLabels({ ...record, instanceId: 'other' }), 'com.docker.compose.project': 'ours-workspace' } },
    { kind: 'volume', Name: 'ours-workspace-2_server-storage' },
  ]);
  assert.equal(await selectProjectName(effects, record), 'ours-workspace-3');
});
test('ownership requires both instance and root, never inherited image labels alone', async () => {
  const effects = fixture([{ kind: 'container', Name: '/foreign', Config: { Labels: { ...projectLabels({ ...record, root: '/other' }), 'com.docker.compose.project': 'ours-workspace' } } }]);
  assert.equal(await selectProjectName(effects, record), 'ours-workspace-2');
});
test('plugin-only namespace and Compose ownership labels', async () => {
  assert.equal(await selectProjectName(fixture(), { ...record, product: 'plugin-only' }), 'ours-tools');
  const overlay = recoveryCompose(record);
  assert.deepEqual(overlay.volumes['server-storage'].labels, projectLabels(record));
  assert.deepEqual(overlay.services.daemon.labels, projectLabels(record));
});
test('indexed projects survive removal journal validation; arbitrary names do not', () => {
  const value = { schema: 1, installations: [journalInstallation({ ...record, project: 'ours-workspace-12' })], clientInstanceIds: [], generations: [], fleet: false, legacy: false, installer: false };
  assert.equal(validateJournal(value, { home: '/home/u' }), value);
  value.installations[0].project = 'ours-unrelated';
  assert.throws(() => validateJournal(value, { home: '/home/u' }));
  for (const name of ['ours-workspace-1', 'ours-workspace-02', 'ours-workspace;bad']) assert.equal(readableProject(name), false);
});
test('engine failures abort without treating unknown inventory as empty', async () => {
  await assert.rejects(selectProjectName({ run: async () => { throw new Error('offline'); } }, record), /offline/);
});

test('removal of indexed projects requires matching owner labels on volumes and networks', async () => {
  const { executeRemoval } = await import('../lib/removal.mjs');
  for (const type of ['volumes', 'networks']) {
    for (const foreign of [false, true]) {
      const installation = { ...record, project: 'ours-workspace-2' }, removed = [];
      const step = { id: type, type, project: installation.project, installation };
      const effects = { home: '/home/u', out() {}, run: async (_command, args) => {
        if (args[1] === 'ls') return { stdout: 'resource\n' };
        if (args[1] === 'inspect') return { stdout: JSON.stringify([{ Labels: { ...projectLabels({ ...installation, ...(foreign ? { instanceId: 'other' } : {}) }), 'com.docker.compose.project': installation.project } }]) };
        if (args[1] === 'rm') removed.push(args); return { stdout: '' };
      } };
      const results = await executeRemoval({ steps: [step] }, effects);
      assert.equal(results.get(type).state, foreign ? 'failed' : 'done');
      assert.equal(removed.length, foreign ? 0 : 1);
    }
  }
});

test('hundreds of large unrelated objects do not stop the installation, and the last one still counts', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ours-many-objects-'));
  try {
    // A stand-in engine with full descriptions of about 11 KB each, as Docker prints them without a format.
    const docker = join(root, 'docker'), calls = join(root, 'calls');
    writeFileSync(docker, `#!${process.execPath}
const fs = require('node:fs'), args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + '\\n');
const all = Array.from({ length: 612 }, (_, i) => i === 611
  ? { Name: '/stopped', State: { Status: 'exited' }, Config: { Labels: { 'com.docker.compose.project': 'ours-workspace' } } }
  : { Name: '/unrelated-' + i, State: { Status: 'running' }, Config: { Labels: null, Env: ['x'.repeat(11000)] } });
if (args[0] === 'ps') console.log(all.map((_, i) => i).join('\\n'));
else if (args[0] === 'container' && args[2] === '--format') for (const id of args.slice(4)) {
  const labels = all[id].Config.Labels ?? {};
  console.log(JSON.stringify([all[id].Name, ...[...args[3].matchAll(/index [.\\w]+ "([^"]+)"/g)].map(m => labels[m[1]] ?? '')]));
} else if (args[0] === 'container') console.log(JSON.stringify(args.slice(2).map(id => all[id])));
`);
    chmodSync(docker, 0o755);
    const effects = realEffects({ env: { PATH: root }, write() {} });
    assert.equal(await selectProjectName(effects, record), 'ours-workspace-2', 'a stopped foreign container keeps its name');
    const inspected = readFileSync(calls, 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter(args => args[1] === 'inspect');
    assert.ok(inspected.every(args => args[2] === '--format'), 'only names and ownership labels are read');
    assert.deepEqual(inspected.flatMap(args => args.slice(4)), Array.from({ length: 612 }, (_, i) => String(i)));
    // Moving between engines needs the full descriptions, here almost 7 MB.
    const full = await inspectObjects(effects, record, 'container', Array.from({ length: 612 }, (_, i) => String(i)));
    assert.equal(full.length, 612);
    assert.equal(full.at(-1).State.Status, 'exited');
    // One command may also print more than Node's own limit of 1 MiB.
    assert.ok((await effects.run('docker', ['container', 'inspect', ...Array.from({ length: 200 }, (_, i) => String(i))])).stdout.length > 2 * 1024 * 1024);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test('an object the engine does not answer for is an error, not an absent object', async () => {
  const effects = fixture(Array.from({ length: 120 }, (_, i) => ({ kind: 'container', Name: `/other-${i}` })));
  const run = effects.run;
  effects.run = async (command, args) => {
    const result = await run(command, args);
    return args[1] === 'inspect' && args.includes('119') ? { ...result, stdout: result.stdout.split('\n').slice(1).join('\n') } : result;
  };
  await assert.rejects(selectProjectName(effects, record), /inventory changed/);
  effects.run = async (command, args) => {
    if (args[1] === 'inspect' && args.includes('119')) throw new Error('permission denied');
    return run(command, args);
  };
  await assert.rejects(selectProjectName(effects, record), /permission denied/);
  assert.equal(effects.calls.some(args => args[1] === 'create'), false, 'nothing is reserved from an incomplete answer');
});
