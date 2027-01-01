import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { runFleetPhase } from '../lib/orchestrate.mjs';
import { fx, said, HOME } from './fake-effects.mjs';

const FLEET = '/new/release/node_modules/.bin/ours-fleet';
const CONFIG = join(HOME, 'fleet.yaml');
const PROFILE = join(HOME, '.ours-client/profile.json');
const ARGS = { acquiredFleet: FLEET, disableFleetAgentsSetup: true };
const TARGET = { mode: 'host-profile', configPath: PROFILE, profile: {}, endpoint: 'http://127.0.0.1:8787' };
const UNITS = {
  supervisor: 'ours-fleet.service',
  web: 'ours-fleet-web.service',
  watchdogs: 'ours-fleet-watchdogs.service',
};
const SERVICES = Object.keys(UNITS);
const LEGACY_UNIT = 'ours-fleet-task-provision-task-1-8123abcd.service';
const LEGACY_LABEL = 'network.ours.fleet.task-provision-task-1.8123abcd';
const LEGACY_BIN = '/old/release/node_modules/@ours.network/fleet/dist/cli.js';
const LEGACY_ARGV = ['/usr/bin/node', LEGACY_BIN, 'task', '_provision', 'task-1', '-c', CONFIG];
const ENTRY = { supervisor: '_run-fleet', web: 'web', watchdogs: '_run-watchdogs' };
const LABELS = { supervisor: 'network.ours.fleet', web: 'network.ours.fleet.web', watchdogs: 'network.ours.fleet.watchdogs' };
const RECOVERY = join(HOME, '.ours-fleet/installer-update/assistant.json');
const GO = (e, args = ARGS) => runFleetPhase(args, e, { target: TARGET, isDefaultStateDir: false });

function fixture({ existing = true, active = ['supervisor', 'web'], collision = false, failWrite = false,
  migration = 'planned', environment = '0::/user.slice/app.slice/terminal.scope\n', platform = 'linux',
  stuck = null, disabled = [], ineffectiveFence = false, refreshFailure = false, staleLaunchAfterRefresh = false,
  capabilities = ['assistant-migration-v1', 'service.refresh-v1'] } = {}) {
  const text = { '/proc/self/cgroup': environment };
  if (existing) text[CONFIG] = 'api_version: ours.network/fleet/v2\n';
  const json = {};
  const e = fx({ text, json, fleetCapabilities: capabilities, platform });
  e.uid = 1000;
  e.legacy = null;
  e.detached = [];
  e.ps = '';
  e.fleetWorkerProcesses = () => e.detached;
  const running = new Set(active);
  const disabledJobs = new Set(disabled);
  const names = platform === 'darwin' ? LABELS : UNITS;
  const generated = new Map(SERVICES.map(service => [names[service], platform === 'darwin'
    ? join(HOME, 'Library/LaunchAgents', `${names[service]}.plist`)
    : join(HOME, '.config/systemd/user', names[service])]));
  let newDefinition = false;
  const events = [];
  e.events = events;
  e.running = running;
  e.disabledJobs = disabledJobs;
  e.json = json;
  e.text = text;
  e.failWrite = failWrite;
  e.refreshFailure = refreshFailure;
  e.migration = migration;
  e.binPath = '/new/release/node_modules/@ours.network/fleet/dist/cli.js';

  const run = e.run;
  e.exists = path => Object.hasOwn(text, path) || Object.hasOwn(json, path) || [...generated.values()].includes(path);
  e.writeJson = (path, body) => { json[path] = JSON.parse(body); };
  e.writeText = (path, body) => { text[path] = body; };
  e.removeFile = path => { delete json[path]; delete text[path]; };
  e.restore = (path, snapshot) => { if (snapshot.exists) text[path] = snapshot.text; else delete text[path]; };
  e.syncFleetUpdatePath = () => {};
  e.run = async (command, args, options) => {
    const result = await run(command, args, options);
    const jsonResult = value => ({ ...result, stdout: JSON.stringify(value) });
    if (command === 'ps') return { ...result, stdout: e.ps };
    if (command === 'busctl') {
      if (args.includes('ListUnitsByPatterns')) {
        const workers = e.legacy ? [[LEGACY_UNIT, '', 'loaded', e.legacy.state ?? 'active', 'running',
          '', '/org/freedesktop/systemd1/unit/ours_2dfleet_2dtask_2dprovision_2dtask_2d1_2d8123abcd_2eservice', e.legacy.job ?? 0, 'start', '/']] : [];
        return jsonResult({ type: 'a(ssssssouso)', data: [workers] });
      }
      const id = args[4];
      if (e.legacy && id.includes('task_2dprovision')) {
        const property = args.at(-1);
        if (property === 'Transient') return jsonResult({ type: 'b', data: true });
        if (property === 'Environment') return jsonResult({ type: 'as', data: e.legacy.environment ?? [`HOME=${HOME}`, `OURS_CONFIG=${PROFILE}`] });
        if (property === 'ExecStart') return jsonResult({
          type: 'a(sasbttttuii)', data: [['/usr/bin/node', e.legacy.argv ?? LEGACY_ARGV, false, 0, 0, 0, 0, 0, 0, 0]],
        });
      }
      const unit = [...generated.keys()].find(name => id.endsWith(name.replace(/[^a-zA-Z0-9]/g, char => '_' + char.charCodeAt(0).toString(16))));
      if (args.at(-1) === 'ExecStart') {
        const service = SERVICES.find(key => UNITS[key] === unit);
        const root = newDefinition && !staleLaunchAfterRefresh ? '/new/release' : '/old/release';
        const node = '/usr/bin/node';
        const script = `${root}/node_modules/@ours.network/fleet/dist/cli.js`;
        return jsonResult({ type: 'a(sasbttttuii)', data: [[node, [node, script, ENTRY[service]], false, 0, 0, 0, 0, 0, 0, 0]] });
      }
      const path = join(`${generated.get(unit)}.d`, '90-ours-install-assistant.conf');
      const data = !ineffectiveFence && text[path]?.includes('ConditionPathExists=!/') ? [['ConditionPathExists', false, true, '/', 0]] : [];
      return jsonResult({ type: 'a(sbbsi)', data });
    }
    if (command === 'systemctl') {
      const [, action, ...rest] = args;
      const unit = rest.find(arg => generated.has(arg));
      const service = SERVICES.find(key => UNITS[key] === unit);
      if (action === 'stop' || action === 'start') {
        events.push(`${action} ${service}`);
        if (action === 'stop' && service !== stuck) running.delete(service);
        if (action === 'start') {
          assert.equal(newDefinition, true, 'the prior service cannot start against migrated state');
          assert.equal(text[join(`${generated.get(unit)}.d`, '90-ours-install-assistant.conf')], undefined);
          running.add(service);
        }
      }
      if (action === 'show') {
        return { ...result, stdout: [
          'LoadState=loaded',
          `FragmentPath=${generated.get(unit)}`,
          `MainPID=${running.has(service) ? '45' : '0'}`,
          'ControlPID=0',
          `ActiveState=${running.has(service) ? 'active' : 'inactive'}`,
          `SubState=${running.has(service) ? 'running' : 'dead'}`,
          'NeedDaemonReload=no',
          'ControlGroup=',
          'KillMode=control-group',
        ].join('\n') + '\n' };
      }
      if (action === 'try-restart') events.push(`unexpected old restart ${service}`);
      return result;
    }
    if (command === 'launchctl') {
      const [action, target, file] = args;
      if (action === 'print' && target === 'gui/1000') {
        return { ...result, stdout: `gui/1000 = {\nservices = {\n${e.legacy ? `912 0 ${LEGACY_LABEL}\n` : ''}}\n}\n` };
      }
      if (action === 'print' && target === `gui/1000/${LEGACY_LABEL}`) {
        return { ...result, stdout: `state = running\npid = 912\narguments = {\n/usr/bin/env\nHOME=${HOME}\nOURS_CONFIG=${PROFILE}\n${LEGACY_ARGV.join('\n')}\n}\n` };
      }
      const service = SERVICES.find(key => target === `gui/1000/${LABELS[key]}` || file === generated.get(LABELS[key]));
      if (action === 'print-disabled') return { ...result, stdout: `disabled services = {\n${SERVICES.map(key =>
        `"${LABELS[key]}" => ${disabledJobs.has(key) ? 'disabled' : 'enabled'}`).join('\n')}\n}\n` };
      if (action === 'print') return running.has(service)
        ? { ...result, stdout: `state = running\npath = ${generated.get(LABELS[service])}\n` }
        : { ...result, code: 113 };
      if (action === 'disable') disabledJobs.add(service);
      if (action === 'enable') disabledJobs.delete(service);
      if (action === 'bootout') { events.push(`stop ${service}`); running.delete(service); }
      if (action === 'bootstrap') {
        assert.equal(newDefinition, true);
        assert.equal(disabledJobs.has(service), false);
        events.push(`start ${service}`);
        running.add(service);
      }
      return result;
    }

    if (args[0] === 'migrate-assistant') {
      const write = args.includes('--write');
      events.push(write ? 'Assistant write' : 'Assistant preview');
      if (collision) throw new Error('ASSISTANT_COLLISION: Assistant already exists');
      if (write) {
        assert.deepEqual([...running], [], 'all formerly active services must be stopped before the write');
        if (platform === 'darwin') assert.deepEqual([...disabledJobs].sort(), [...SERVICES].sort());
        else assert.equal(Object.keys(text).filter(path => path.endsWith('90-ours-install-assistant.conf')).length, SERVICES.length);
        if (e.failWrite) throw new Error('interrupted after identity write; recover from /recovery/assistant/');
        e.migration = 'current';
        return jsonResult({ version: 1, state: 'migrated', write: true, actions: [], backupPath: '/recovery/assistant/', address: `Assistant@${'a'.repeat(64)}` });
      }
      return jsonResult({ version: 1, state: e.migration, write: false, actions: [] });
    }
    if (args[0] === 'init') {
      events.push('init');
      text[CONFIG] = 'api_version: ours.network/fleet/v2\n';
    }
    if (args[0] === 'migrate-role-defaults') {
      events.push('role defaults');
      return { ...result, stdout: 'Dry run only; no files were changed.\n' };
    }
    if (args[0] === 'service') {
      if (args[1] === 'refresh') {
        events.push('refresh definitions');
        if (e.refreshFailure) throw new Error('manager reload failed');
        newDefinition = true;
      }
      return jsonResult({ binPath: e.binPath,
        services: SERVICES.map(service => ({ service, path: generated.get(names[service]),
          state: newDefinition ? 'current' : 'stale',
          running: running.has(service) ? (newDefinition ? 'current' : 'stale') : 'stopped',
          from: newDefinition ? '/new/release' : '/old/release', to: '/new/release' })) });
    }
    return result;
  };
  return e;
}

test('quiesces an existing Fleet, then previews and writes Assistant before defaults and resumption', async () => {
  const e = fixture();
  const row = await GO(e);
  assert.equal(row.state, 'installed');
  assert.deepEqual(e.events, [
    'Assistant preview', 'stop web', 'stop supervisor', 'Assistant preview', 'Assistant write',
    'role defaults', 'refresh definitions', 'start web', 'start supervisor',
  ]);
  const assistant = e.recorder.ran.filter(call => call[1] === 'migrate-assistant');
  assert.deepEqual(assistant, [
    [FLEET, 'migrate-assistant', '--configuration', CONFIG, '--json'],
    [FLEET, 'migrate-assistant', '--configuration', CONFIG, '--json'],
    [FLEET, 'migrate-assistant', '--configuration', CONFIG, '--write', '--json'],
  ]);
  for (const [i, call] of e.recorder.ran.entries()) {
    if (call[1] === 'migrate-assistant') assert.deepEqual(e.recorder.ranEnv[i], { OURS_CONFIG: PROFILE });
  }
  assert.match(said(e), /\/recovery\/assistant\//);
  assert.equal(e.json[RECOVERY], undefined);
  assert.equal(Object.keys(e.text).filter(path => path.endsWith('90-ours-install-assistant.conf')).length, 0);
});

test('a live legacy systemd transient blocks Assistant write and retries after the worker completes', async () => {
  const e = fixture();
  e.legacy = {};
  assert.equal((await GO(e)).state, 'failed');
  assert.equal(e.events.includes('Assistant write'), false);
  assert.equal(e.events.includes('role defaults'), false);
  assert.match(said(e), /ours-fleet-task-provision-task-1-8123abcd\.service/);
  assert.deepEqual([...e.running], []);
  assert.equal(e.json[RECOVERY].phase, 'prepared');
  assert.equal(e.recorder.ran.some(argv => argv.includes(LEGACY_UNIT) && argv.includes('stop')), false);
  e.legacy = null;
  assert.equal((await GO(e)).state, 'installed');
  assert.deepEqual([...e.running].sort(), ['supervisor', 'web']);
});

test('a queued legacy start must clear before Assistant write', async () => {
  const e = fixture();
  e.legacy = { state: 'inactive', job: 14 };
  assert.equal((await GO(e)).state, 'failed');
  assert.equal(e.events.includes('Assistant write'), false);
  assert.match(said(e), /wait for it to finish/i);
});

test('a legacy worker bound to a disjoint Fleet home, configuration and profile is left alone', async () => {
  const e = fixture();
  e.legacy = { environment: ['HOME=/another', 'OURS_CONFIG=/another/profile.json'],
    argv: [...LEGACY_ARGV.slice(0, -1), '/another/fleet.yaml'] };
  assert.equal((await GO(e)).state, 'installed');
  assert.equal(e.events.includes('Assistant write'), true);
  assert.equal(e.recorder.ran.some(argv => argv.includes(LEGACY_UNIT) && argv.includes('stop')), false);
});

test('same-name systemd services with an unrelated executable are untouched by the worker check', async () => {
  const e = fixture();
  e.legacy = { argv: ['/usr/bin/node', '/another/program.js', ...LEGACY_ARGV.slice(2)] };
  assert.equal((await GO(e)).state, 'installed');
  assert.equal(e.events.includes('Assistant write'), true);
});

test('a live legacy launchd job is reported without a bootout or Assistant write', async () => {
  const e = fixture({ platform: 'darwin' });
  e.legacy = {};
  assert.equal((await GO(e)).state, 'failed');
  assert.equal(e.events.includes('Assistant write'), false);
  assert.match(said(e), /network\.ours\.fleet\.task-provision-task-1\.8123abcd/);
  assert.equal(e.recorder.ran.some(argv => argv.at(-1)?.endsWith(LEGACY_LABEL) && argv.includes('bootout')), false);
});

test('a detached old Fleet worker with the selected configuration blocks Assistant write', async () => {
  const e = fixture();
  e.detached = [{ pid: 765, argv: LEGACY_ARGV, environment: [`HOME=${HOME}`, `OURS_CONFIG=${PROFILE}`], cwd: HOME }];
  assert.equal((await GO(e)).state, 'failed');
  assert.equal(e.events.includes('Assistant write'), false);
  assert.match(said(e), /PID 765/);
});

test('a Darwin legacy standalone worker blocks the write when its profile cannot be verified', async () => {
  const e = fixture({ platform: 'darwin' });
  e.ps = `321 ${LEGACY_ARGV.join(' ')}\n`;
  assert.equal((await GO(e)).state, 'failed');
  assert.equal(e.events.includes('Assistant write'), false);
  assert.match(said(e), /PID 321 \(standalone Fleet profile could not be verified\)/);
});

test('an interrupted Assistant write leaves old services stopped and a retry resumes only the former runners', async () => {
  const e = fixture({ failWrite: true });
  assert.equal((await GO(e)).state, 'failed');
  assert.deepEqual(e.events, [
    'Assistant preview', 'stop web', 'stop supervisor', 'Assistant preview', 'Assistant write',
  ]);
  assert.match(said(e), /\/recovery\/assistant\//);
  assert.deepEqual([...e.running], []);
  assert.equal(e.json[RECOVERY].phase, 'writing');
  assert.deepEqual(e.json[RECOVERY].running, ['web', 'supervisor']);
  assert.equal(Object.keys(e.text).filter(path => path.endsWith('90-ours-install-assistant.conf')).length, 3);
  e.failWrite = false;
  e.events.length = 0;
  assert.equal((await GO(e)).state, 'installed');
  assert.deepEqual(e.events.slice(-4), ['role defaults', 'refresh definitions', 'start web', 'start supervisor']);
  assert.deepEqual([...e.running].sort(), ['supervisor', 'web']);
  assert.equal(e.json[RECOVERY], undefined);
});

test('a configuration collision leaves the previous services and role defaults alone', async () => {
  const e = fixture({ collision: true });
  assert.equal((await GO(e)).state, 'failed');
  assert.deepEqual(e.events, ['Assistant preview']);
  assert.match(said(e), /ASSISTANT_COLLISION/);
  assert.deepEqual([...e.running].sort(), ['supervisor', 'web']);
});

test('a fresh deferred setup publishes no defaults, migration or service changes', async () => {
  const e = fixture({ existing: false, active: [] });
  assert.equal((await GO(e)).state, 'installed');
  assert.deepEqual(e.events, []);
});

test('a configured Fleet migrates its default coordinator before prepared init can add the new default', async () => {
  const e = fixture({ active: [] });
  assert.equal((await GO(e, { ...ARGS, disableFleetAgentsSetup: false, fleetSettingsPath: '/prepared/settings.json' })).state, 'installed');
  assert.deepEqual(e.events, [
    'Assistant preview', 'Assistant preview', 'Assistant write', 'init', 'role defaults', 'refresh definitions',
  ]);
});

test('a fresh prepared installation reaches init without attempting a rename or starting services', async () => {
  const e = fixture({ existing: false, active: [] });
  assert.equal((await GO(e, { ...ARGS, disableFleetAgentsSetup: false, fleetSettingsPath: '/prepared/settings.json' })).state, 'installed');
  assert.deepEqual(e.events, ['init', 'role defaults', 'refresh definitions']);
});

test('a process still active after stop blocks both Assistant write and role defaults', async () => {
  const e = fixture({ stuck: 'supervisor' });
  assert.equal((await GO(e)).state, 'failed');
  assert.deepEqual(e.events, ['Assistant preview', 'stop web', 'stop supervisor']);
  assert.equal(e.json[RECOVERY].phase, 'prepared');
  assert.match(said(e), /still running after the stop/);
});

test('a manager that failed to load the persistent gate leaves services and migration data alone', async () => {
  const e = fixture({ ineffectiveFence: true });
  assert.equal((await GO(e)).state, 'failed');
  assert.deepEqual(e.events, ['Assistant preview']);
  assert.equal(e.json[RECOVERY].phase, 'prepared');
  assert.match(said(e), /start gate did not load/);
});

test('an installer launched inside the supervisor can retry from a terminal without changing any service gates', async () => {
  const e = fixture({ environment: '0::/user.slice/ours-fleet.service\n' });
  assert.equal((await GO(e)).state, 'failed');
  assert.deepEqual(e.events, ['Assistant preview']);
  assert.equal(Object.keys(e.text).filter(path => path.endsWith('90-ours-install-assistant.conf')).length, 0);
  assert.deepEqual([...e.running].sort(), ['supervisor', 'web']);
  assert.match(said(e), /terminal outside the unit/);
});

test('refresh failure keeps migrated services fenced and retry skips a duplicate Assistant write', async () => {
  const e = fixture({ refreshFailure: true });
  assert.equal((await GO(e)).state, 'failed');
  assert.equal(e.migration, 'current');
  assert.deepEqual([...e.running], []);
  assert.equal(e.json[RECOVERY].phase, 'writing');
  e.refreshFailure = false;
  e.events.length = 0;
  assert.equal((await GO(e)).state, 'installed');
  assert.deepEqual(e.events, ['Assistant preview', 'Assistant preview', 'role defaults', 'refresh definitions', 'start web', 'start supervisor']);
});

test('a stale effective launch command keeps the services fenced after their files refresh', async () => {
  const e = fixture({ staleLaunchAfterRefresh: true });
  assert.equal((await GO(e)).state, 'failed');
  assert.equal(e.events.at(-1), 'refresh definitions');
  assert.deepEqual([...e.running], []);
  assert.equal(e.json[RECOVERY].phase, 'writing');
  assert.equal(Object.keys(e.text).filter(path => path.endsWith('90-ours-install-assistant.conf')).length, 3);
  assert.match(said(e), /effective Fleet launch command differs/);
});

test('an already named Assistant needs no service stop or extra write', async () => {
  const e = fixture({ migration: 'current', active: [] });
  assert.equal((await GO(e)).state, 'installed');
  assert.deepEqual(e.events, ['Assistant preview', 'role defaults', 'refresh definitions']);
  assert.equal(e.json[RECOVERY], undefined);
});

test('the selected new nightly cannot silently fall back to an older Fleet executable', async () => {
  const e = fixture({ capabilities: ['service.refresh-v1'] });
  assert.equal((await GO(e, { ...ARGS, requiresAssistantMigration: true })).state, 'failed');
  assert.deepEqual(e.events, []);
  assert.match(said(e), /did not report Assistant migration support/);
});

test('an older custom client selection cannot bypass a pending Assistant write', async () => {
  const e = fixture({ failWrite: true });
  assert.equal((await GO(e)).state, 'failed');
  e.fleetCapabilities = async () => ['service.refresh-v1'];
  e.events.length = 0;
  assert.equal((await GO(e)).state, 'failed');
  assert.deepEqual(e.events, []);
  assert.deepEqual([...e.running], []);
  assert.match(said(e), /recovery requires the selected Fleet/);
});

test('a recovery refuses a different Fleet tree even when both builds advertise migration', async () => {
  const e = fixture({ failWrite: true });
  assert.equal((await GO(e)).state, 'failed');
  e.binPath = '/another/release/node_modules/@ours.network/fleet/dist/cli.js';
  e.events.length = 0;
  assert.equal((await GO(e)).state, 'failed');
  assert.deepEqual(e.events, ['Assistant preview']);
  assert.deepEqual([...e.running], []);
  assert.match(said(e), /requires Fleet from \/new\/release/);
});

test('the launchd update preserves startup settings and reloads only formerly loaded jobs', async () => {
  const e = fixture({ platform: 'darwin', disabled: ['watchdogs'] });
  assert.equal((await GO(e)).state, 'installed');
  assert.deepEqual(e.events, [
    'Assistant preview', 'stop web', 'stop supervisor', 'Assistant preview', 'Assistant write',
    'role defaults', 'refresh definitions', 'start web', 'start supervisor',
  ]);
  assert.deepEqual([...e.disabledJobs], ['watchdogs']);
  assert.equal(e.json[RECOVERY], undefined);
});
