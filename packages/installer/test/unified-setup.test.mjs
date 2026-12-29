import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runSetup, prepareSetupPlan, executeSetupPlan, completeReleasePolicy } from '../lib/setup.mjs';
import { runServerCommand } from '../lib/orchestrate.mjs';
import { UNSUPPORTED_LAYOUT } from '../lib/plan.mjs';

const root = '/private/install';
const record = { schema: 2, mode: 'packages', root, workDir: `${root}/runtime`, sourcesPath: `${root}/sources.json`, configPath: `${root}/storage/state/daemon/config.json`, instanceId: '12345678-1234-1234-1234-123456789abc', project: 'ours-test', services: ['daemon', 'telegram', 'cowork', 'messenger'], port: 3050, coworkPort: 3052, messengerPort: 8420, uid: 1000, gid: 1000 };
const policy = { packages: Object.fromEntries(['sdk', 'cli', 'daemon', 'mcp', 'tg-connector', 'cowork', 'messenger-server', 'codex', 'claude-code', 'fleet'].map(n => [`@ours.network/${n}`, { type: 'npm', version: '1.0.0' }])) };
const options = { scope: 'all', operation: 'install', mode: 'docker', stateDir: root, integrations: ['codex'], port: 3050, coworkPort: 3052, messengerPort: 8420, interactive: false };
function fixture(existing = false, { messengerIdentity, identities = [] } = {}) {
  const events = [], lines = [];
  const files = new Map(existing ? [[`${root}/installation.json`, { ...record, ...(messengerIdentity ? { messengerIdentity } : {}) }], [record.sourcesPath, policy]] : []);
  const effects = {
    home: '/private', env: {}, platform: { platform: 'linux', arch: 'x64' }, interactive: false,
    out: line => lines.push(line), readJson: path => files.get(path) ?? null,
    readText: () => null, packagedSourcePolicy: () => policy, readManagedClientProfile: () => null,
    resolveSourcePolicy: async p => p,
    ask: () => assert.fail('CLI must never ask'), askLine: () => assert.fail('CLI must never ask'),
    withInstallationLock: async (_root, action) => { events.push('lock'); return action(); },
    newInstallation: () => ({ ...record }), serverPreflight: async () => { events.push('preflight'); },
    initializeSelection: async () => { events.push('initialize'); files.set(record.sourcesPath, policy); },
    writeJson: (path, text) => files.set(path, JSON.parse(text)), prepareInstallation: async () => { events.push('prepare'); },
    serverAccess: async (_record, operation) => { events.push(operation); }, recordInstallationBuild: async () => { events.push('record'); },
    serverLifecycle: async (_record, operation, services) => { events.push([operation, services]); },
    serverEnsureMessengerIdentity: async (_record, name) => { events.push(['messenger-identity', name]); return { name, cid: 'C'.repeat(64), agentId: 'c'.repeat(32), created: true }; },
    serverPrincipalName: async () => 'vitaly@macbook',
    serverListIdentities: async () => { events.push('list-identities'); return identities; },
    serverEnsureHumanProfile: async (_record, profile) => { events.push(['human-profile', profile]); },
    prepareLocalClient: async () => { events.push('handoff'); return { configPath: '/private/client/profile.json' }; },
  };
  return { effects, events, lines, files };
}

test('public executable invokes the unified setup entry', () => {
  const entry = readFileSync(new URL('../install.mjs', import.meta.url), 'utf8');
  assert.match(entry, /import \{ runSetup \} from '\.\/lib\/setup\.mjs'/);
  assert.match(entry, /const execute=workspace \? .* : runSetup/);
  assert.match(entry, /await execute\(args, \(effects = realEffects/);
  assert.match(entry, /effects\?\.closeReporter\?\.\(\)/, 'the live line is cleared on every exit path');
});

test('incomplete CLI presets refuse before reads, locks or prompts', async () => {
  const { effects, events, lines } = fixture();
  effects.packagedSourcePolicy = () => assert.fail('missing CLI inputs must precede policy reads');
  assert.equal(await runSetup(['server', '--mode', 'docker'], effects), 2);
  assert.deepEqual(events, []);
  assert.match(lines.join('\n'), /state-dir/);
});

test('no-argument headless invocation refuses instead of silently choosing defaults', async () => {
  const { effects, events } = fixture();
  assert.equal(await runSetup([], effects), 2);
  assert.deepEqual(events, []);
});

test('dry-run uses the complete plan without executing server or client actions', async () => {
  const { effects, events } = fixture();
  const plan = await prepareSetupPlan({ ...options, dryRun: true }, effects);
  assert.equal(await executeSetupPlan(plan, effects, { server: () => assert.fail('server mutation'), client: () => assert.fail('client mutation') }), 0);
  assert.deepEqual(events, []);
});

test('missing Fleet settings file refuses before server preparation', async () => {
  const { effects, events } = fixture();
  await assert.rejects(prepareSetupPlan({ ...options, integrations: ['fleet'], fleetSettingsPath: '/missing.json' }, effects), /Fleet settings/);
  assert.deepEqual(events, []);
});

for (const operation of ['install', 'update']) test(`${operation} of an installation with another name keeps it and says so in the closing summary`, async () => {
  const { effects, lines, events, files } = fixture();
  const run = async principalName => {
    lines.length = 0; files.clear();
    assert.equal(await executeSetupPlan({ ...options, operation, principalName, sourcePolicy: policy }, { ...effects, readJson: path => path.endsWith('installation.json') ? record : policy,
      serverLifecycle: async (_record, op) => op === 'status' ? ['daemon'] : [] }, { server: async () => 0, client: async () => 0 }), 0);
    return lines.join('\n').split('Your installation summary')[1];
  };
  const kept = await run('alex@laptop');
  assert.match(kept, /completed, except the following/);
  assert.match(kept, /already named vitaly@macbook, so the chosen name alex@laptop was not used/);
  assert.equal(files.get(`${root}/installation.json`).principalName, 'vitaly@macbook', 'the record keeps the name in use');
  assert.doesNotMatch(await run('vitaly@macbook'), /except|already named/);
  assert.doesNotMatch(await run(undefined), /except|already named/);
});

test('full installation starts daemon, ensures the Messenger identity, starts consumers, then connects clients', async () => {
  const { effects, events, files } = fixture();
  const result = await executeSetupPlan({ ...options, sourcePolicy: policy }, effects, { server: runServerCommand, client: async command => { events.push(['clients', command]); return 0; } });
  assert.equal(result, 0);
  const daemon = events.findIndex(e => Array.isArray(e) && e[0] === 'start' && e[1]?.length === 1);
  const identity = events.findIndex(e => Array.isArray(e) && e[0] === 'messenger-identity');
  const consumers = events.findIndex(e => Array.isArray(e) && e[0] === 'start' && e[1]?.includes('messenger'));
  assert.ok(daemon < identity && identity < consumers && consumers < events.indexOf('handoff'));
  assert.deepEqual(events[identity], ['messenger-identity', 'messenger']);
  assert.equal(files.get(`${root}/installation.json`).messengerIdentity, 'messenger');
  const command = events.find(e => Array.isArray(e) && e[0] === 'clients')[1];
  assert.equal(command.preset, true); assert.equal(command.nonInteractive, true);
  assert.deepEqual(command.integrations, ['codex']);
});

const person = { name: 'Ada', surname: 'Lovelace' };
const selectedMessenger = async (setup, extra = {}) => {
  const { effects, events, files } = setup;
  // A retained installation keeps its recorded runtime mode; this fixture's record runs natively, server only.
  const retained = files.has(`${root}/installation.json`) ? { mode: record.mode, scope: 'server', integrations: undefined } : {};
  assert.equal(await executeSetupPlan({ ...options, ...retained, ...extra, sourcePolicy: policy }, effects, { server: runServerCommand, client: async () => 0 }), 0);
  return { events, selected: files.get(`${root}/installation.json`).messengerIdentity };
};
test('Name and Surname name a new Messenger identity and set its profile', async () => {
  const { events, selected } = await selectedMessenger(fixture(), person);
  assert.deepEqual(events.filter(e => Array.isArray(e) && e[0] === 'messenger-identity'), [['messenger-identity', 'Ada Lovelace']]);
  assert.equal(selected, 'Ada Lovelace');
  assert.ok(!events.some(e => e === 'list-identities'), 'no identity hierarchy is inspected');
});
test('an installation keeps the identity its Messenger already runs as, with or without Name and Surname', async () => {
  for (const extra of [person, {}]) {
    const { events, selected } = await selectedMessenger(fixture(true, { messengerIdentity: 'Earlier Person' }), extra);
    assert.deepEqual(events.filter(e => Array.isArray(e) && e[0] === 'messenger-identity'), [['messenger-identity', 'Earlier Person']]);
    assert.equal(selected, 'Earlier Person');
  }
});
test('an installation without Messenger starts its services without any identity operation', async () => {
  const setup = fixture();
  setup.effects.newInstallation = () => ({ ...record, services: ['daemon'] });
  setup.effects.serverEnsureMessengerIdentity = () => assert.fail('no Messenger, no identity');
  const { selected } = await selectedMessenger(setup);
  assert.equal(selected, undefined);
  assert.ok(setup.events.some(e => Array.isArray(e) && e[0] === 'start' && e[1] === undefined));
});

test('server failure prevents client handoff and a false completion message', async () => {
  const { effects, events, lines } = fixture();
  assert.equal(await executeSetupPlan({ ...options, sourcePolicy: policy }, effects, { server: async () => 2, client: () => assert.fail('must not configure clients') }), 2);
  assert.ok(!events.includes('handoff'));
  assert.doesNotMatch(lines.join('\n'), /Requested install completed/);
});

test('retained release reconstructs client selection without changing component versions', () => {
  const release = { packages: { '@ours.network/fleet': { version: '4.2.0', integrity: 'same' } } };
  const full = completeReleasePolicy({ release, packages: {} }, policy);
  assert.equal(full.release, release);
  assert.deepEqual(full.packages['@ours.network/fleet'], { type: 'npm', version: '4.2.0' });
  assert.throws(() => completeReleasePolicy({ packages: {} }), /full --sources/);
});

test('client-only repair retains its pinned source policy while explicit update selects the new release', async () => {
  const { effects, files } = fixture();
  const profile = { serverUrl: 'http://127.0.0.1:3050', endpoint: 'http://127.0.0.1:3050/daemon', expectedInstanceId: record.instanceId, credentialPath: '/private/token', installer: { sourcesPath: '/private/retained.json' } };
  const retained = { packages: { '@ours.network/codex': { type: 'npm', version: '0.9.0' } } };
  files.set('/private/profile.json', profile); files.set('/private/retained.json', retained);
  effects.readText = () => 'credential'; effects.readManagedClientProfile = () => profile;
  const client = { scope: 'client', operation: 'install', config: '/private/profile.json', integrations: ['codex'], interactive: false };
  assert.equal((await prepareSetupPlan(client, effects)).sourcePolicy, retained);
  assert.equal((await prepareSetupPlan({ ...client, operation: 'update' }, effects)).sourcePolicy, policy);
});

test('server-only update preserves a stopped daemon without probing or creating identities', async () => {
  const { effects, events, lines } = fixture(true);
  effects.serverLifecycle = async () => [];
  effects.serverListIdentities = () => assert.fail('stopped daemon must not receive identity requests');
  assert.equal(await executeSetupPlan({ ...options, scope: 'server', operation: 'update', integrations: undefined }, effects, { server: async () => 0 }), 0);
  assert.match(lines.join('\n'), /Daemon remains stopped/);
  assert.ok(!events.includes('handoff'));
});

test('a running daemon is listed after a server-only update; no identity is created', async () => {
  const { effects, events } = fixture(true);
  effects.serverLifecycle = async (_record, operation) => operation === 'status' ? ['daemon'] : undefined;
  effects.serverEnsureMessengerIdentity = () => assert.fail('update creates no identity');
  assert.equal(await executeSetupPlan({ ...options, scope: 'server', operation: 'update', integrations: undefined }, effects, { server: async () => 0 }), 0);
  assert.ok(events.includes('list-identities'));
});


test('incomplete Fleet JSON rejects the complete preset before server or client changes', async () => {
  const { effects, files, events } = fixture();
  files.set('/private/fleet.json', {});
  effects.resolveSourcePolicy = () => assert.fail('Fleet answers must validate before package resolution');
  await assert.rejects(prepareSetupPlan({ ...options, integrations: ['fleet'], fleetSettingsPath: '/private/fleet.json' }, effects), /Fleet|subscriptions|required/i);
  assert.deepEqual(events, []);
});


test('legacy assume-yes environment cannot silently answer the interactive form', async () => {
  const { effects, events } = fixture();
  effects.interactive = true; effects.env.OURS_ASSUME_YES = '1';
  assert.equal(await runSetup([], effects), 2);
  assert.deepEqual(events, []);
});

test('interactive answers and equivalent CLI presets execute the same server workflow', async () => {
  const manual = fixture();
  manual.effects.interactive = true;
  manual.effects.askLine = async (question, fallback) => {
    if (/folder/i.test(question)) return root;
    if (question === 'Name: ') return 'Test';
    if (question === 'Surname: ') return 'Human';
    return fallback;
  };
  manual.effects.select = async (_question, choices, fallback) => {
    // The goal-first welcome screen offers the original scope form under "Other setups".
    if (choices.some(choice => choice.value === 'advanced')) return 'advanced';
    if (choices.some(choice => choice.value === 'server')) return 'server';
    if (choices.some(choice => choice.value === 'custom')) return 'custom';
    return fallback;
  };
  manual.effects.multiselect = async (_question, _choices, fallback) => fallback;
  manual.effects.ask = async () => true;
  assert.equal(await runSetup([], manual.effects), 0);
  const preset = fixture();
  assert.equal(await runSetup(['server', '--mode', 'native', '--state-dir', root, '--name', 'Test', '--surname', 'Human'], preset.effects), 0);
  assert.deepEqual(preset.events, manual.events);
  const stageNames = lines => lines.filter(line => /%/.test(line));
  assert.deepEqual(stageNames(preset.lines), stageNames(manual.lines));
});


test('client environment conflicts fail before server changes or package resolution', async () => {
  for (const scope of ['all', 'client']) for (const name of ['OURS_API_TOKEN', 'OURS_PORT', 'OURS_STATE_DIR', 'OURS_DAEMON_ID']) {
    const { effects, events } = fixture();
    effects.env[name] = 'existing-override';
    effects.packagedSourcePolicy = () => assert.fail('conflicting profile overrides must precede any setup work');
    const input = scope === 'all' ? options : { scope, operation: 'install', config: '/private/profile.json', integrations: ['codex'], interactive: false };
    await assert.rejects(prepareSetupPlan(input, effects), new RegExp(`${name} conflicts`));
    assert.deepEqual(events, []);
  }
});

const legacyHome = new Map([['/private/.ours/config.json', { stateDir: '/private/.ours', port: 3050 }], ['/private/.ours/root.json', { v: 1, name: 'Old Human' }]]);
const observe = setup => {
  const reads = [], writes = [];
  const { readJson, writeJson } = setup.effects;
  setup.effects.readJson = path => (reads.push(path), legacyHome.get(path) ?? readJson(path));
  setup.effects.writeJson = (path, text) => (writes.push(path), writeJson(path, text));
  return { reads, writes };
};

test('a fresh schema-2 install beside a leftover ~/.ours succeeds without reading or changing the old files', async () => {
  for (const runtime of [['--mode', 'docker'], ['--mode', 'native']]) {
    const setup = fixture(), seen = observe(setup);
    assert.equal(await runSetup(['server', ...runtime, '--state-dir', root], setup.effects), 0, setup.lines.join('\n'));
    assert.ok(setup.events.includes('initialize') && setup.events.some(e => Array.isArray(e) && e[0] === 'messenger-identity' && e[1] === 'messenger'));
    assert.equal(setup.files.get(`${root}/installation.json`).schema, 2);
    assert.ok(!seen.reads.some(path => path.startsWith('/private/.ours/')), 'old files are not read');
    assert.deepEqual(seen.writes, [`${root}/installation.json`, `${root}/installation.json`]);
  }
});

test('--migrate-from fails as an unsupported usage error before any read, lock or write', async () => {
  const setup = fixture(), seen = observe(setup);
  assert.equal(await runSetup(['server', '--mode', 'docker', '--state-dir', root, '--migrate-from', '/private/.ours/config.json', '--compatible'], setup.effects), 2);
  assert.match(setup.lines.join('\n'), /--migrate-from is no longer supported: migration from old installation layouts \(schema 1 \/ legacy ~\/\.ours\) was removed/);
  assert.deepEqual([setup.events, seen.reads, seen.writes], [[], [], []]);
  await assert.rejects(runServerCommand({ role: 'server', operation: 'install', stateDir: root, mode: 'docker', migrateFrom: '/private/.ours/config.json' }, setup.effects), /--migrate-from is no longer supported/);
  assert.deepEqual(setup.events, []);
});

test('a schema-1 or unfinished-import selection is refused before any lock, state or identity write and left unchanged', async () => {
  const old = { schema: 1, mode: 'packages', root, workDir: `${root}/runtime`, sourcesPath: `${root}/sources.json`, configPath: `${root}/config.json`, instanceId: record.instanceId, project: 'ours-test', services: ['daemon'] };
  for (const [selection, journal] of [[old, null], [{ ...record, layoutConversion: { version: 1, sourceRecord: old } }, null], [{ ...record, legacyMigrationSource: '/private/.ours/config.json' }, { phase: 'stopped' }]]) {
    for (const argv of [['server', '--mode', selection.mode === 'packages' ? 'native' : 'docker', '--state-dir', root],
      ['server', 'update', '--mode', selection.mode === 'packages' ? 'native' : 'docker', '--state-dir', root, '--compatible'],
      ['server', 'start', '--state-dir', root], ['server', 'status', '--state-dir', root], ['server', 'backup', 'server', 'before', '--state-dir', root]]) {
      const setup = fixture(), seen = observe(setup);
      setup.files.set(`${root}/installation.json`, selection);
      if (journal) setup.files.set(`${root}/legacy-migration.json`, journal);
      assert.equal(await runSetup(argv, setup.effects), 2, argv.join(' '));
      assert.ok(setup.lines.join('\n').includes(UNSUPPORTED_LAYOUT), argv.join(' '));
      assert.deepEqual([setup.events, seen.writes], [[], []], argv.join(' '));
      assert.equal(setup.files.get(`${root}/installation.json`), selection);
    }
  }
});
