import test from 'node:test';
import assert from 'node:assert/strict';
import { selectProjectName, projectLabels, readableProject } from '../lib/project-names.mjs';
import { recoveryCompose } from '../lib/docker-recovery.mjs';
import { journalInstallation, validateJournal } from '../lib/removal-plan.mjs';
const record = { root: '/home/u/ours', instanceId: '11111111-1111-1111-1111-111111111111', mode: 'docker', projectNaming: 1, services: ['daemon'] };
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
    return { stdout: args[1] === 'inspect' ? JSON.stringify(values) : values.map((_, i) => String(i)).join('\n'), code: 0 };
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
