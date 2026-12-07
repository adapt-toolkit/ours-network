import test from 'node:test';
import assert from 'node:assert/strict';
import { parseConfigureArgs, runConfigure } from '../lib/configure.mjs';
import { runSetup } from '../lib/setup.mjs';

const root = '/home/u/ours', home = '/home/u';
const docker = { engine: 'docker', orchestrator: 'compose' };
const compose = { engine: 'podman', orchestrator: 'compose' };
const quadlet = { engine: 'podman', orchestrator: 'quadlet' };
const retainedBinding = { version: 1, uid: 1000, graphRoot: '/home/u/.local/share/containers/storage', runRoot: '/run/user/1000/containers', driver: 'overlay', namespaceDigest: 'a'.repeat(64), socket: '/run/user/1000/podman/podman.sock', provider: '/usr/bin/docker-compose' };
const record = (backend = docker) => ({
  schema: 2, root, mode: 'docker', project: 'ours-workspace', projectNaming: 1,
  instanceId: '11111111-1111-1111-1111-111111111111',
  workDir: root + '/runtime', sourcesPath: root + '/sources.json', configPath: root + '/storage/state/daemon/config.json',
  services: ['daemon', 'cowork', 'messenger', 'gateway'], gateway: { version: 1, serverUrl: 'https://workspace.example.test/ours' }, port: 3050, coworkPort: 3052, messengerPort: 8420,
  ...(backend.engine === 'podman' ? { containerEngine: 'podman', containerOrchestrator: backend.orchestrator, containerBinding: retainedBinding } : {}),
});
const args = backend => ['--state-dir', root, '--container-engine', backend.engine, ...(backend.engine === 'podman' ? ['--container-orchestrator', backend.orchestrator] : [])];
const releaseFingerprint = 'b'.repeat(64);
const intent = { desired: ['daemon'], actual: ['daemon'], unknown: ['messenger'] };
const fixture = (initial = record(), facts = {}) => {
  const mutatingCalls = [], output = [], inspections = [], coordinated = [];
  const effects = {
    home, interactive: false, out: message => output.push(message),
    readJson: path => path === root + '/installation.json' ? structuredClone(initial) : null,
    inspectMigration: async (source, target) => {
      inspections.push([source, target]);
      return structuredClone({ sourceBinding: { engine: source.containerEngine ?? 'docker' }, targetBinding: { engine: target.engine }, intent, releaseFingerprint,
        estimate: { requiredBytes: 1048576, freeBytes: 2097152, downtimeSeconds: 12 }, conflicts: [], ...facts });
    },
    runMigration: async plan => { coordinated.push(plan); mutatingCalls.push('coordinator'); return 0; },
    ...Object.fromEntries(['withInstallationLock', 'writeJson', 'removeFile', 'serverPreflight', 'serverLifecycle', 'serverRemoveServices', 'prepareInstallation', 'prepareServerVolumes', 'serverAccess', 'verifyGateway', 'stop', 'build', 'create', 'activate'].map(key => [key, async () => { mutatingCalls.push(key); throw new Error('unexpected ' + key); }])),
  };
  return { effects, mutatingCalls, output, inspections, coordinated };
};

test('all six directed choices', async () => {
  for (const [source, target, storage] of [
    [docker, compose, 'transfer'], [compose, docker, 'transfer'], [docker, quadlet, 'transfer'],
    [quadlet, docker, 'transfer'], [compose, quadlet, 'reuse'], [quadlet, compose, 'reuse'],
    [docker, compose, 'transfer'],
  ]) {
    const f = fixture(record(source));
    assert.equal(await runConfigure([...args(target), '--dry-run'], f.effects), 0);
    assert.deepEqual(f.inspections, [[record(source), target]]);
    const { migrationBackend, previewMigration } = await import('../lib/backend-migration.mjs');
    const options = parseConfigureArgs(args(target), home);
    assert.equal(options.containerEngine, target.engine);
    assert.deepEqual(migrationBackend(record(source), options), target);
    const plan = await previewMigration(record(source), options, f.effects);
    assert.deepEqual(plan.source, record(source));
    assert.deepEqual(plan.targetBackend, target);
    assert.equal(plan.storage, storage);
    assert.deepEqual(f.mutatingCalls, []);
  }
  const { migrationBackend } = await import('../lib/backend-migration.mjs');
  const options = parseConfigureArgs(['--container-engine=podman', '--confirm'], home);
  assert.equal(options.confirm, true);
  assert.deepEqual(migrationBackend(record(docker), options), compose);
  assert.deepEqual(migrationBackend(record(quadlet), options), quadlet);
});

test('native and mixed optional request refused', async () => {
  const native = { ...record(), mode: 'packages', projectNaming: undefined, gateway: undefined, services: ['daemon', 'cowork', 'messenger'] };
  const f = fixture(native);
  await assert.rejects(runConfigure([...args(compose), '--dry-run'], f.effects), /native|package/i);
  for (const request of [
    ['--container-engine=native'],
    ['--container-engine=docker', '--container-orchestrator=quadlet'],
    ['--container-engine=podman', '--enable=telegram'],
    ['--container-engine=podman', '--optional-components=none'],
    ['--container-engine=podman', '--disable=telegram'],
    ['--confirm', '--enable=telegram'],
  ]) assert.throws(() => parseConfigureArgs(request, home), /engine|orchestrator|component|confirm/i);
  assert.deepEqual(f.inspections, []);
  assert.deepEqual(f.mutatingCalls, []);
});

test('dry-run never writes', async () => {
  const source = { ...record(), messengerIdentity: 'retained-secret-do-not-print' };
  const f = fixture(source, { conflicts: ['destination port 3050 occupied', 'destination name ours-workspace occupied'] });
  assert.equal(await runConfigure([...args(compose), '--dry-run'], f.effects), 0);
  const lines = f.output.join('\n');
  for (const expected of [/Docker/i, /Podman.*Compose/i, /actual.*daemon/i, /desired.*daemon/i, /unknown.*messenger/i, /desired stopped.*cowork/i, /https:\/\/workspace\.example\.test\/ours/, /release/i, new RegExp(releaseFingerprint), /required.*1048576/i, /free.*2097152/i, /downtime.*12/, /rollback/i, /transfer/i, /port 3050 occupied/, /name ours-workspace occupied/]) assert.match(lines, expected);
  assert.doesNotMatch(lines, /retained-secret-do-not-print/);
  assert.deepEqual(f.mutatingCalls, []);
  const { previewMigration } = await import('../lib/backend-migration.mjs');
  const plan = await previewMigration(source, parseConfigureArgs(args(compose), home), f.effects);
  assert.deepEqual(plan.intent.actual, ["daemon"]);
  assert.deepEqual(plan.conflicts, ['destination port 3050 occupied', 'destination name ours-workspace occupied']);
  await assert.rejects(runConfigure([...args(compose), '--confirm'], f.effects), /conflict/i);
  assert.deepEqual(f.mutatingCalls, []);
});

test('same backend no-op unless journal pending', async () => {
  const f = fixture(record(compose));
  assert.equal(await runConfigure(args(compose), f.effects), 0);
  assert.match(f.output.join('\n'), /already|nothing changed/i);
  assert.deepEqual(f.inspections, []);
  assert.deepEqual(f.mutatingCalls, []);

  const source = record(docker), target = record(compose);
  const id = '33333333-3333-3333-3333-333333333333';
  const sourceBinding = { engine: 'docker', endpoint: '/var/run/docker.sock', storeId: 'd'.repeat(64) };
  const targetBinding = { engine: 'podman', endpoint: retainedBinding.socket, storeId: 'e'.repeat(64) };
  target.engineBinding = targetBinding;
  const generation = (r, binding) => ({ project: r.project, instanceId: r.instanceId, binding,
    network: r.project + '_ours', volumes: { storage: r.project + '_server-storage', locks: r.project + '_owner-locks' } });
  const from = generation(source, sourceBinding), to = generation(target, targetBinding);
  const migration = { version: 1, id, phase: 'committed', source, target,
    desired: ['daemon'], actual: ['daemon'], sourceBinding, targetBinding, releaseFingerprint,
    staging: { path: root + '/.migration-' + id, source: from, target: to }, protectedGenerations: [from] };
  const pending = fixture({ ...target, migration });
  assert.equal(await runConfigure([...args(compose), '--confirm'], pending.effects), 0);
  assert.equal(pending.coordinated[0].source.migration.id, migration.id);
  assert.deepEqual(pending.coordinated[0].targetBackend, compose);
  assert.deepEqual(pending.inspections, []);
  assert.match(pending.output.join('\n'), /committed/);
  await assert.rejects(runConfigure([...args(docker), '--confirm'], pending.effects), /pending|finish|resume/i);
  assert.equal(pending.coordinated.length, 1);

  const precommit = fixture({ ...source, migration: { ...migration, phase: 'source-fenced' } });
  assert.equal(await runConfigure([...args(compose), '--dry-run'], precommit.effects), 0);
  assert.match(precommit.output.join('\n'), /source-fenced/);
  assert.match(precommit.output.join('\n'), /actual running \(recorded\)/i);
  assert.deepEqual(precommit.inspections, []);
  assert.deepEqual(precommit.mutatingCalls, []);
  await assert.rejects(runConfigure([...args(docker), '--confirm'], precommit.effects), /pending|finish|resume/i);
  await assert.rejects(runConfigure(['--state-dir', root, '--enable=telegram'], precommit.effects), /pending|finish|resume/i);
  assert.deepEqual(precommit.mutatingCalls, []);

  const completed = { ...target, project: 'ours-workspace-2', protectedGenerations: [from] };
  const reversed = fixture(completed, { intent: { desired: ['daemon'], actual: [], unknown: [] } });
  await runConfigure([...args(docker), '--confirm'], reversed.effects);
  assert.deepEqual(reversed.coordinated[0].source, completed);
  assert.equal(reversed.coordinated[0].storage, 'transfer');
});

test('unknown intent must be selected', async () => {
  const f = fixture();
  await assert.rejects(runConfigure([...args(quadlet), '--confirm'], f.effects), /intent.*interactive|interactive.*intent/i);
  assert.deepEqual(f.mutatingCalls, []);
  f.effects.interactive = true;
  f.effects.multiselect = async (_question, choices, defaults) => {
    assert.deepEqual(choices.map(c => c.value), ['messenger']);
    assert.deepEqual(defaults, []);
    return ['messenger'];
  };
  f.effects.ask = async (_question, defaultValue) => { assert.equal(defaultValue, false); return true; };
  assert.equal(await runConfigure(args(quadlet), f.effects), 0);
  const resolvedDesired = f.coordinated[0].intent.desired;
  assert.deepEqual(resolvedDesired.sort(), ["daemon","messenger"]);
  assert.deepEqual(f.coordinated[0].intent.actual, ['daemon']);
  assert.deepEqual(f.coordinated[0].intent.unknown, []);
  assert.deepEqual(f.coordinated[0].observedIntent, intent);
  assert.deepEqual(f.mutatingCalls, ['coordinator']);
});

test('confirmation and a real migration adapter are required', async () => {
  const f = fixture(record(), { intent: { desired: ['daemon'], actual: [], unknown: [] } });
  await assert.rejects(runConfigure(args(quadlet), f.effects), /confirm/i);
  assert.deepEqual(f.mutatingCalls, []);
  f.effects.interactive = true;
  f.effects.ask = async () => false;
  assert.equal(await runConfigure(args(quadlet), f.effects), 0);
  assert.deepEqual(f.mutatingCalls, []);
  f.effects.interactive = false;
  delete f.effects.runMigration;
  await assert.rejects(runConfigure([...args(quadlet), '--confirm'], f.effects), /migration.*unavailable|migration.*not.*available/i);
  delete f.effects.inspectMigration;
  await assert.rejects(runConfigure([...args(quadlet), '--dry-run'], f.effects), /migration.*unavailable|migration.*not.*available/i);
  assert.deepEqual(f.mutatingCalls, []);
});

test('interactive configuration offers backend selection separate from optional components', async () => {
  const f = fixture(record(), { intent: { desired: ['daemon'], actual: [], unknown: [] } });
  f.effects.interactive = true;
  let questions = 0;
  f.effects.select = async (_question, choices, defaultValue) => {
    questions++;
    if (questions === 1) { assert.equal(defaultValue, 'components'); assert.deepEqual(choices.map(c => c.value), ['components', 'backend']); return 'backend'; }
    return choices.find(c => c.value === 'podman-quadlet').value;
  };
  assert.equal(await runConfigure(['--state-dir', root, '--dry-run'], f.effects), 0);
  assert.equal(questions, 2);
  assert.deepEqual(f.inspections[0][1], quadlet);
  assert.deepEqual(f.mutatingCalls, []);
});

test('tools-only migration is supported without offering optional components', async () => {
  const initial = { ...record(), product: 'plugin-only', services: ['daemon'], gateway: undefined };
  const f = fixture(initial, { intent: { desired: ['daemon'], actual: ['daemon'], unknown: [] } });
  assert.equal(await runSetup(['configure', ...args(quadlet), '--dry-run'], f.effects), 0);
  assert.deepEqual(f.inspections[0][0], initial);
  await assert.rejects(runConfigure(['--state-dir', root, '--enable=telegram'], f.effects), /tools-only/);
  assert.deepEqual(f.mutatingCalls, []);
});
