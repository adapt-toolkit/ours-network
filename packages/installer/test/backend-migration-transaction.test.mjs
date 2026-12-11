import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, readFileSync, renameSync, writeFileSync, chmodSync, rmSync, fsyncSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import * as coordinator from '../lib/backend-migration.mjs';
import { advanceMigration } from '../lib/migration-record.mjs';
import { serverBuildTransition } from '../lib/build-transition.mjs';
import { runContainer } from '../lib/container-engine.mjs';
import { journalInstallation } from '../lib/removal-plan.mjs';
import { runServerCommand } from '../lib/orchestrate.mjs';
import { runConfigure } from '../lib/configure.mjs';
import { executeSetupPlan, runSetup } from '../lib/setup.mjs';
import { validateInstallation } from '../lib/plan.mjs';

const docker = { engine: 'docker', endpoint: '/var/run/docker.sock', storeId: 'd'.repeat(64) };
const podman = { engine: 'podman', endpoint: '/run/user/1000/podman/podman.sock', storeId: 'e'.repeat(64) };
const retained = { version: 1, uid: 1000, graphRoot: '/home/u/containers', runRoot: '/run/user/1000/containers',
  driver: 'overlay', namespaceDigest: 'a'.repeat(64), socket: podman.endpoint, provider: '/usr/bin/docker-compose' };
const claim = (s, binding) => ({ instanceId: s.instanceId, project: s.project, binding, network: s.project + '_ours',
  volumes: { storage: s.project + '_server-storage', locks: s.project + '_owner-locks' } });

function fixture(t) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'transaction-')), path = join(root, 'installation.json');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = { schema: 2, mode: 'docker', root, workDir: join(root, 'runtime'), sourcesPath: join(root, 'sources.json'),
    configPath: join(root, 'storage/state/daemon/config.json'), instanceId: '11111111-1111-1111-1111-111111111111',
    project: 'ours-workspace', projectNaming: 1, port: 3050, services: ['daemon', 'messenger'] };
  const target = { ...source, containerEngine: 'podman', containerOrchestrator: 'quadlet', containerBinding: retained };
  const save = r => writeFileSync(path, JSON.stringify(r), { mode: 0o600 });
  const read = () => JSON.parse(readFileSync(path));
  save(source);
  const observedIntent = { actual: [], desired: ['daemon'], unknown: ['messenger'] };
  const facts = { intent: observedIntent, sourceBinding: docker, targetBinding: podman, conflicts: [],
    releaseFingerprint: 'b'.repeat(64), estimate: { requiredBytes: 4, freeBytes: 8 } };
  const plan = { ...structuredClone(facts), source, observedIntent: structuredClone(observedIntent),
    intent: { actual: [], desired: ['daemon', 'messenger'], unknown: [] }, storage: 'transfer',
    targetBackend: { engine: 'podman', orchestrator: 'quadlet' } };
  const events = [], writes = [], output = [];
  let locked = false;
  const state = { sourceOn: true, targetOn: false, targetFenced: true, sourceFence: true, fail: '', bytes: 'retained' };
  const log = name => { assert.ok(locked); events.push(name); if (state.fail === name) throw Error('fault ' + name); };
  const effects = {
    home: root, out: s => output.push(s), list: () => [], stat: () => null,
    readText: p => p === path ? JSON.stringify(read()) : null,
    readJson: p => p === path ? read() : null,
    withInstallationLock: async (_r, fn) => { if (locked) throw Error('already active'); locked = true; try { return await fn(); } finally { locked = false; } },
    inspectMigration: async () => { log('inspect'); return structuredClone(facts); },
    planMigrationGeneration: (_p, id) => {
      log('plan');
      const from = claim(source, docker), to = claim(target, podman);
      return { target, staging: { path: join(root, '.migration-' + id), source: from, target: to }, protectedGenerations: [from] };
    },
    prepareMigration: async j => { log('prepare'); assert.deepEqual(read().migration.staging, j.staging); assert.equal(j.phase, 'prepared'); },
    fenceMigrationSource: async () => { log('fence-source'); if (state.sourceFence) state.sourceOn = false; return state.sourceFence; },
    verifyMigrationTarget: async j => { log('verify'); assert.ok(!state.sourceOn && !state.targetOn); assert.ok(['source-fenced', 'target-verified'].includes(j.phase)); return true; },
    activateMigrationTarget: async j => {
      log('activate-target'); assert.ok(!state.sourceOn); assert.equal(read().migration.phase, 'committed');
      assert.deepEqual(j.desired, ['daemon', 'messenger']); state.targetOn = true; state.bytes = 'latest target write'; return true;
    },
    recoverMigrationSource: async j => {
      log('recover'); if (!state.targetFenced) return false;
      assert.ok(!state.targetOn); assert.equal(read().migration.recovery, 'source'); assert.deepEqual(j.desired, ['daemon', 'messenger']);
      events.push('activate-source'); state.sourceOn = true; return true;
    },
    retireMigrationStaging: async () => { log('retire'); },
    migrationIO: { rename: (a, b) => { renameSync(a, b); writes.push(read()); } },
  };
  const run = () => coordinator.runMigration(plan, effects);
  const resume = () => effects.withInstallationLock(root, () => coordinator.resumeMigration(read(), effects));
  return { root, path, source, target, save, read, facts, plan, events, writes, state, effects, output, run, resume };
}

test('phase commits authority exactly once, with exact owned claims recorded before reservation', async t => {
  const f = fixture(t);
  assert.equal(await f.run(), 0);
  assert.deepEqual(f.writes.map(r => [r.migration?.phase, r.containerEngine ?? 'docker']), [
    ['prepared', 'docker'], ['source-fenced', 'docker'], ['target-verified', 'docker'], ['committed', 'podman'], ['activated', 'podman'], [undefined, 'podman'] ]);
  assert.deepEqual(f.events, ['inspect', 'plan', 'prepare', 'fence-source', 'verify', 'activate-target', 'retire']);
  assert.deepEqual(f.read().protectedGenerations, [claim(f.source, docker)]);
  assert.equal(f.state.bytes, 'latest target write');
});

for (const phase of ['prepare', 'fence-source', 'verify']) test('precommit exception recovers only source at ' + phase, async t => {
  const f = fixture(t); f.state.fail = phase;
  await assert.rejects(f.run(), /fault/);
  assert.deepEqual(f.read(), f.source);
  assert.equal(f.events.includes('activate-target'), false);
  assert.ok(f.events.indexOf('activate-source') > f.events.indexOf('recover'));
  assert.equal(f.state.bytes, 'retained');
});

test('postcommit exception never starts source and recovery is idempotent', async t => {
  const f = fixture(t); f.state.fail = 'activate-target';
  await assert.rejects(f.run(), /fault/);
  const committed = f.read();
  assert.equal(committed.containerEngine, f.target.containerEngine);
  assert.equal(committed.migration.phase, 'committed');
  assert.equal(f.events.filter(e => e === 'activate-source').length, 0);
  f.state.fail = 'retire'; await assert.rejects(f.resume(), /fault/);
  assert.equal(f.state.bytes, 'latest target write'); assert.equal(f.read().migration.phase, 'activated');
  f.state.fail = ''; await f.resume(); await f.resume();
  assert.equal(f.events.filter(e => e === 'activate-target').length, 2);
  assert.equal(f.events.includes('activate-source'), false);
});

test('cannot prove either fence refuses activation and persists rollback direction', async t => {
  const f = fixture(t); f.state.sourceFence = false; f.state.targetFenced = false;
  await assert.rejects(f.run(), /fenc|recover/i);
  assert.equal(f.read().migration.recovery, 'source');
  assert.equal(f.events.some(e => e.startsWith('activate')), false);
  f.state.targetFenced = true; await f.resume(); assert.deepEqual(f.read(), f.source);
  assert.equal(f.events.includes('activate-target'), false);
});

for (const phase of ['prepared', 'source-fenced', 'target-verified', 'committed', 'activated', 'complete']) {
  for (const timing of ['before', 'after']) test('durable authority readback on ' + timing + ' rename of ' + phase, async t => {
    const f = fixture(t), rename = f.effects.migrationIO.rename;
    let fault = true;
    f.effects.migrationIO.rename = (a, b) => {
      const proposed = JSON.parse(readFileSync(a)), at = proposed.migration?.phase ?? 'complete';
      if (fault && at === phase && !proposed.migration?.recovery) {
        fault = false;
        if (timing === 'after') rename(a, b);
        throw Error('injected rename');
      }
      rename(a, b);
    };
    if (timing === 'before') {
      await assert.rejects(f.run(), /injected rename/);
      if (['activated', 'complete'].includes(phase)) {
        assert.equal(f.read().containerEngine, 'podman'); await f.resume();
      } else assert.deepEqual(f.read(), f.source);
    } else { await f.run(); assert.equal(f.read().containerEngine, 'podman'); }
    assert.ok(!(f.state.sourceOn && f.state.targetOn));
    if (f.read().containerEngine === 'podman') assert.equal(f.events.includes('activate-source'), false);
  });
}

test('commit may be visible after directory sync failure but no activation until durable readback', async t => {
  const f = fixture(t); let fail = true;
  f.effects.migrationIO.syncDirectory = fd => { if (f.read().migration?.phase === 'committed' && fail) throw Error('sync failure'); fsyncSync(fd); };
  await assert.rejects(f.run(), /durab|uncertain/i);
  assert.equal(f.read().migration.phase, 'committed');
  await assert.rejects(f.resume(), /durab|uncertain/i);
  assert.equal(f.events.some(e => e.startsWith('activate')), false);
  fail = false; await f.resume(); assert.equal(f.state.targetOn, true);
});

test('confirmed plan is revalidated under lock', async t => {
  for (const change of ['binding', 'facts', 'selection', 'gateway', 'interrupted update', 'concurrent', 'unavailable']) {
    const f = fixture(t);
    if (change === 'binding') f.facts.targetBinding = { ...podman, storeId: 'c'.repeat(64) };
    if (change === 'facts') f.facts.intent = { actual: ['daemon'], desired: ['daemon'], unknown: ['messenger'] };
    if (change === 'selection') f.save({ ...f.source, port: 5000 });
    if (change === 'interrupted update') f.save({ ...f.source, buildTransition: {} });
    if (change === 'gateway') f.effects.readJson = () => ({ phase: 'prepared' });
    if (change === 'concurrent') f.effects.withInstallationLock = () => { throw Error('already active'); };
    if (change === 'unavailable') delete f.effects.activateMigrationTarget;
    await assert.rejects(f.run());
    assert.equal(f.events.includes('prepare'), false); assert.deepEqual(f.writes, []);
  }
});

test('readable 0644/0664 selection files are not refused under lock (Owner M1)', async t => {
  for (const mode of [0o644, 0o664]) {
    const f = fixture(t); chmodSync(f.path, mode);
    await f.run();
    assert.equal(f.read().containerEngine, 'podman');
  }
});

test('foreign generation, altered target identity and nested secrets fail before reservation', async t => {
  for (const mutate of [g => { g.target = { ...g.target, instanceId: '22222222-2222-2222-2222-222222222222' }; },
    g => { g.staging.path += '/outside'; }, g => { g.protectedGenerations = []; },
    g => { g.staging.target.volumes.storage = 'foreign'; }, g => { g.target = { ...g.target, credential: 'secret' }; },
    g => { g.target = { ...g.target, containerOrchestrator: 'compose' }; }]) {
    const f = fixture(t), plan = f.effects.planMigrationGeneration;
    f.effects.planMigrationGeneration = (...args) => { const g = plan(...args); mutate(g); return g; };
    await assert.rejects(f.run()); assert.deepEqual(f.writes, []); assert.ok(!f.events.includes('prepare'));
  }
});

test('ordinary operations cannot bypass a migration fence and status reports authoritative backend', async t => {
  const f = fixture(t); f.state.fail = 'activate-target'; await assert.rejects(f.run(), /fault/);
  const pending = f.read();
  for (const operation of ['install', 'update', 'rebuild', 'start', 'stop', 'restart', 'backup', 'restore', 'reset', 'gateway-enable', 'access-issue', 'access-replace', 'uninstall']) {
    await assert.rejects(runServerCommand({ stateDir: f.root, operation }, f.effects), /pending.*migration/i);
  }
  await assert.rejects(runConfigure(['--state-dir', f.root, '--enable=telegram'], f.effects), /pending.*migration/i);
  assert.equal(await runSetup(['remove', '--state-dir', f.root], f.effects), 2);
  assert.match(f.output.join('\n'), /pending.*migration/i);
  assert.equal(await runServerCommand({ stateDir: f.root, operation: 'status' }, f.effects), 0);
  const status = JSON.parse(f.output.at(-1));
  assert.equal(status.containerEngine, 'podman'); assert.equal(status.migration.phase, 'committed');
  assert.deepEqual(status.migration.retry, ['configure', '--state-dir', f.root, '--container-engine', 'podman', '--container-orchestrator', 'quadlet']);
  assert.deepEqual(f.read(), pending);
  assert.throws(() => validateInstallation({ ...pending, port: 5000 }, f.root));
});


test('setup cannot verify identities or issue a local handoff after migration starts', async t => {
  const f = fixture(t);
  const plan = { stateDir: f.root, operation: 'update', mode: 'docker', scope: 'server' };
  const server = async () => { f.state.fail = 'activate-target'; await assert.rejects(f.run(), /fault/); return 0; };
  await assert.rejects(executeSetupPlan(plan, f.effects, {server}), /pending.*migration/i);
});

test('pending daemon reset excludes competing operations before inspection or mutation', async t => {
  const f = fixture(t);
  const pending = { ...f.source, daemonResetRecovery: { version: 1, phase: 'pending', originalPrincipalCid: 'former', bindings: { messenger: null } } };
  const recover = /server recover/i;
  const startReset = () => f.save(pending);
  const plan = { stateDir: f.root, operation: 'update', mode: 'docker', scope: 'server' };
  await assert.rejects(executeSetupPlan(plan, f.effects, {server: async () => { startReset(); return 0; }}), recover);
  for (const operation of ['install','update','rebuild','gateway-enable','access-replace'])
    await assert.rejects(runServerCommand({ stateDir:f.root, operation }, f.effects), recover);
  for (const args of [['--enable=telegram'], ['--container-engine','podman','--dry-run'], ['--container-engine','podman','--confirm']])
    await assert.rejects(runConfigure(['--state-dir',f.root,...args],f.effects), recover);
  assert.equal(await runConfigure(['--state-dir',f.root,'--container-engine','docker'],f.effects),0);
  await assert.rejects(f.run(), recover);
  assert.deepEqual(f.events, []);
  assert.deepEqual(f.writes, []);
  assert.deepEqual(f.read(), pending);
  f.save(f.source);
  assert.equal(await f.run(),0);
});

test('unexpected readback leaves both writers fenced', async t => {
  const f = fixture(t), rename = f.effects.migrationIO.rename;
  f.effects.migrationIO.rename = (a, b) => {
    rename(a, b);
    if (f.read().migration?.phase === 'committed') {
      f.save({ ...f.source, port: 6999 });
      throw Error('replaced');
    }
  };
  await assert.rejects(f.run(), /unexpected durable selection/i);
  assert.equal(f.state.targetOn || f.state.sourceOn, false);
  assert.equal(f.events.includes('recover'), false);
});

test('an explicit reverse transfers latest authoritative data to a new generation and keeps both former snapshots', async t => {
  const f = fixture(t); await f.run();
  const current = f.read(), old = current.protectedGenerations[0];
  const intent = { actual: ['daemon'], desired: ['daemon'], unknown: [] };
  const reverse = { ...f.plan, source: current, targetBackend: {engine: 'docker', orchestrator: 'compose'},
    sourceBinding: podman, targetBinding: docker, intent, observedIntent: intent };
  f.effects.inspectMigration = async () => ({ ...f.facts, sourceBinding: podman, targetBinding: docker, intent });
  const former = claim(current, podman);
  let name = old.project, transferred;
  f.effects.planMigrationGeneration = (_plan, id) => {
    const target = { ...f.source, project: name, protectedGenerations: [old] };
    return { target, staging: { path: join(f.root, '.migration-' + id), source: former, target: claim(target, docker) }, protectedGenerations: [old, former] };
  };
  await assert.rejects(coordinator.runMigration(reverse, f.effects), /protected.*(generation|collision)/i);
  assert.deepEqual(f.read(), current);
  name = 'ours-workspace-2';
  f.effects.fenceMigrationSource = async () => { f.state.targetOn = false; return true; };
  f.effects.verifyMigrationTarget = async () => { transferred = f.state.bytes; return true; };
  f.effects.activateMigrationTarget = async j => { assert.equal(j.target.project, name); return true; };
  await coordinator.runMigration(reverse, f.effects);
  assert.equal(transferred, 'latest target write'); assert.equal(f.read().project, name);
  assert.deepEqual(f.read().protectedGenerations, [old, former]);
});

test('locked recovery after rollback activation cannot commit on stale source fence evidence', async t => {
  const f = fixture(t); f.state.fail = 'verify';
  const retire = f.effects.retireMigrationStaging;
  f.effects.retireMigrationStaging = () => { throw Error('cleanup interrupted'); };
  await assert.rejects(f.run(), /cleanup interrupted/);
  assert.equal(f.read().migration.recovery, 'source'); assert.equal(f.state.sourceOn, true);
  f.effects.retireMigrationStaging = retire; f.state.fail = '';
  await f.resume(); assert.deepEqual(f.read(), f.source); assert.ok(!f.events.includes('activate-target'));
});


test('completed authority pins the exact store for future migration, lifecycle and removal', async t => {
  const f = fixture(t); await f.run();
  const completed = f.read();
  assert.deepEqual(completed.engineBinding, podman);
  assert.deepEqual(journalInstallation(completed).engineBinding, podman);
  const target = { ...f.source, engineBinding: docker };
  const ambient = [];
  const effects = { run: async (...args) => { ambient.push(args); return {code: 0}; } };
  await assert.rejects(runContainer(effects, target, ['ps']), /bound|binding/i);
  assert.deepEqual(ambient, []);
  effects.runBoundContainer = async (binding, command, args) => ({ binding, command, args });
  assert.deepEqual(await runContainer(effects, target, ['ps']), { binding: docker, command: 'docker', args: ['ps'] });
  const changed = { ...podman, storeId: '9'.repeat(64) };
  const reverse = { ...f.plan, source: completed, sourceBinding: changed, targetBinding: docker, targetBackend: { engine: 'docker', orchestrator: 'compose' } };
  f.effects.inspectMigration = async () => ({ ...f.facts, sourceBinding: changed, targetBinding: docker });
  await assert.rejects(coordinator.runMigration(reverse, f.effects), /retained.*binding|bound.*store/i);
  assert.deepEqual(f.read(), completed);
});


test('advanceMigration can record irreversible rollback intent but cannot rewrite claims or skip commit', async t => {
  const f = fixture(t); await f.run();
  const prepared = f.writes[0];
  const rollback = advanceMigration(prepared, 'prepared', { recovery: 'source' });
  assert.equal(rollback.migration.recovery, 'source');
  assert.throws(() => advanceMigration(rollback, 'source-fenced'));
  assert.throws(() => advanceMigration(prepared, 'committed'));
  assert.throws(() => advanceMigration(prepared, 'source-fenced', { id: f.source.instanceId }));
  assert.throws(() => advanceMigration(f.writes[3], 'committed', { recovery: 'source' }));
});

test('missing publication space or damaged gateway marker at locked revalidation leaves both generations untouched', async t => {
  for (const change of ['space', 'gateway']) {
    const f = fixture(t);
    if (change === 'space') f.facts.estimate.freeBytes = 1;
    else f.effects.exists = path => path === join(f.root, 'gateway-transition.json');
    await assert.rejects(f.run(), /space|transition/i);
    assert.deepEqual(f.writes, []); assert.deepEqual(f.read(), f.source);
  }
});

test('recovery from durable intermediate phases rechecks writer and data fences', async t => {
  for (const phase of ['source-fenced', 'target-verified']) {
    const f = fixture(t); let fail = true;
    f.effects.migrationIO.syncDirectory = fd => { if (f.read().migration?.phase === phase && fail) throw Error('crash'); fsyncSync(fd); };
    await assert.rejects(f.run(), /durable/);
    const before = f.events.length;
    fail = false; f.state.sourceFence = false; f.state.targetFenced = false;
    await assert.rejects(f.resume(), /fencing/);
    assert.deepEqual(f.events.slice(before), ['fence-source', 'recover']);
    assert.equal(f.state.targetOn, false);
  }
});


test('same-store transition retains project, volumes and existing protected catalog', async t => {
  const f = fixture(t);
  const former = claim(f.source, docker);
  const source = { ...f.target, engineBinding: podman, protectedGenerations: [former] };
  f.save(source);
  const target = { ...source, containerOrchestrator: 'compose' };
  const shared = claim(source, podman);
  const plan = { ...f.plan, source, sourceBinding: podman, targetBinding: podman, storage: 'reuse',
    targetBackend: {engine: 'podman', orchestrator: 'compose'} };
  f.effects.inspectMigration = async () => ({ ...f.facts, sourceBinding: podman, targetBinding: podman });
  f.effects.planMigrationGeneration = (_plan, id) => ({ target,
    staging: { path: join(f.root, '.migration-' + id), source: shared, target: shared }, protectedGenerations: [former] });
  await coordinator.runMigration(plan, f.effects);
  assert.deepEqual(f.read(), target);
  assert.deepEqual(f.writes[0].migration.staging.source, f.writes[0].migration.staging.target);
});

test('a replaced selector during offline verification is preserved without activating either generation', async t => {
  const f = fixture(t), foreign = { ...f.source, instanceId: '99999999-9999-9999-9999-999999999999' };
  f.effects.verifyMigrationTarget = async () => { f.save(foreign); return true; };
  await assert.rejects(f.run(), /authority|selection/i);
  assert.deepEqual(f.read(), foreign);
  assert.equal(f.state.targetOn || f.state.sourceOn, false);
  assert.equal(f.events.includes('recover'), false);
});

test('protected and active claims cannot alias a store through array digest coercion', t => {
  const f = fixture(t);
  const binding = { ...docker, storeId: [docker.storeId] };
  const collision = JSON.parse(JSON.stringify({ ...f.source, engineBinding: binding, protectedGenerations: [claim(f.source, binding)] }));
  assert.notEqual(collision.engineBinding.storeId, collision.protectedGenerations[0].binding.storeId);
  assert.throws(() => validateInstallation(collision, f.root), /binding/i);
  const validBindingCollision = { ...f.source, engineBinding: docker, protectedGenerations: [claim(f.source, docker)] };
  assert.throws(() => validateInstallation(validBindingCollision, f.root), /protected active generation/i);
});

test('schema-2 selection with a protected catalog requires its current store binding', t => {
  const f = fixture(t);
  for (const protectedGenerations of [[], [claim(f.target, podman)]]) {
    assert.throws(() => validateInstallation({ ...f.source, protectedGenerations }, f.root), /binding/i);
  }
  assert.equal(validateInstallation(f.source, f.root), f.source);
});

for (const change of ['missing binding', 'changed binding', 'dropped protected catalog']) test('resumed build refuses a ' + change + ' before runtime effects', async t => {
  const f = fixture(t), root = join(f.root, '.build-Ab1234');
  const bound = { ...f.source, engineBinding: docker };
  if (change === 'dropped protected catalog') bound.protectedGenerations = [claim(f.source,podman)];
  const candidate = { ...bound, root, workDir: join(root, 'runtime'), sourcesPath: join(root, 'sources.json'),
    configPath: join(root, 'storage/state/daemon/config.json'), project: 'ours-build' + 'a'.repeat(32) };
  delete candidate.projectNaming;
  if (change === 'dropped protected catalog') delete candidate.protectedGenerations;
  else if (change === 'missing binding') delete candidate.engineBinding;
  else candidate.engineBinding = { ...docker, storeId: 'c'.repeat(64) };
  const pending = { ...bound, buildTransition: { operation: 'update', phase: 'prepared', compatible: true, runningServices: ['daemon'], candidate } };
  const calls = [];
  await assert.rejects(serverBuildTransition(pending, { operation: 'update' }, {
    retireServerBuildRuntime: async () => { calls.push('stop'); },
  }), /conflicting server build candidate/i);
  assert.deepEqual(calls, []);
});

test('successful target-verified resume proves both fences before the single authority commit', async t => {
  const f = fixture(t); let interrupted = true;
  f.effects.migrationIO.syncDirectory = fd => {
    if (interrupted && f.read().migration?.phase === 'target-verified') throw Error('sync interrupted');
    fsyncSync(fd);
  };
  await assert.rejects(f.run(), /durable/);
  assert.equal(f.read().migration.phase, 'target-verified');
  assert.equal(f.state.sourceOn || f.state.targetOn, false);
  const start = f.events.length;
  interrupted = false;
  assert.equal(await f.resume(), 0);
  assert.deepEqual(f.events.slice(start), ['fence-source', 'verify', 'activate-target', 'retire']);
  assert.equal(f.writes.filter(r => r.migration?.phase === 'committed').length, 1);
  assert.deepEqual(f.read().engineBinding, podman);
});

for (const write of ['rollback decision', 'restored source']) {
  for (const timing of ['before', 'after']) test(timing + ' rename of ' + write + ' preserves source authority', async t => {
    const f = fixture(t), rename = f.effects.migrationIO.rename;
    f.state.fail = 'verify';
    let injected = false;
    f.effects.migrationIO.rename = (from, to) => {
      const proposed = JSON.parse(readFileSync(from));
      const boundary = write === 'rollback decision' ? proposed.migration?.recovery === 'source'
        : !proposed.migration && f.read().migration?.recovery === 'source';
      if (injected || !boundary) return rename(from, to);
      injected = true;
      if (timing === 'after') rename(from, to);
      throw Error('rollback write fault');
    };
    await assert.rejects(f.run(), timing === 'before' ? /rollback write fault/ : /fault verify/);
    assert.ok(injected);
    assert.equal(f.events.includes('activate-target'), false);
    if (timing === 'before' && write === 'rollback decision') {
      assert.equal(f.read().migration.phase, 'source-fenced');
      assert.equal(f.read().migration.recovery, undefined);
      assert.equal(f.events.includes('activate-source'), false);
      assert.equal(f.state.sourceOn, false);
      await assert.rejects(f.resume(), /fault verify/);
    } else if (timing === 'before') {
      assert.equal(f.read().migration.recovery, 'source');
      assert.equal(f.state.sourceOn, true);
      const start = f.events.length;
      await f.resume();
      assert.deepEqual(f.events.slice(start), ['recover', 'activate-source', 'retire']);
    }
    assert.deepEqual(f.read(), f.source);
    assert.equal(f.state.sourceOn, true);
    assert.equal(f.state.targetOn, false);
    assert.equal(f.state.bytes, 'retained');
    assert.equal(f.events.includes('activate-target'), false);
  });
}
