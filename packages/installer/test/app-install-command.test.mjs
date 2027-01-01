// The command the Ours App shows for a workspace on this computer (permanentInstallCommand
// in ours-app), driven through the public runSetup entry with a terminal.
import test from 'node:test';
import assert from 'node:assert/strict';
import { runSetup, executeSetupPlan } from '../lib/setup.mjs';

const home = '/home/fixture';
const appArgv = ['--scope', 'all', '--name', 'Alex', '--surname', 'Taylor', '--disable-fleet-agents-setup'];
const policy = { packages: Object.fromEntries(['sdk', 'cli', 'daemon', 'mcp', 'tg-connector', 'cowork', 'messenger-server', 'codex', 'claude-code', 'fleet'].map(n => [`@ours.network/${n}`, { type: 'npm', version: '1.0.0' }])) };
const instanceId = '12345678-1234-1234-1234-123456789abc';
const installation = (root, extra = {}) => ({ schema: 2, mode: 'docker', root, workDir: `${root}/runtime`, sourcesPath: `${root}/sources.json`, configPath: `${root}/storage/state/daemon/config.json`,
  instanceId, project: 'ours-test', services: ['daemon', 'telegram', 'cowork', 'messenger'], port: 4050, coworkPort: 4052, messengerPort: 9420, uid: 1000, gid: 1000, messengerIdentity: 'Retained Person', ...extra });

function terminal({ roots = {}, saved = null, answers = {}, lines = {}, selections = {}, containers = {}, paths = [] } = {}) {
  const files = new Map(Object.entries(roots).flatMap(([root, record]) => [[`${root}/installation.json`, record], [`${root}/sources.json`, policy]]));
  const asked = [], output = [], events = [];
  const effects = {
    home, env: {}, interactive: true, platform: { platform: 'linux', arch: 'x64', release: '6.8' }, username: () => 'alex',
    out: line => output.push(line),
    list: path => path === home ? Object.keys(roots).map(root => root.slice(home.length + 1)) : [],
    readJson: path => files.get(path) ?? null, readText: () => null,
    readManagedClientProfile: () => saved, packagedSourcePolicy: () => policy,
    detectHarnesses: async () => [{ name: 'codex', status: 'ok' }, { name: 'claude-code', status: 'absent' }],
    select: async (question, choices, fallback) => { asked.push(question); const value = selections[question] ?? fallback; assert(choices.some(c => c.value === value)); return value; },
    multiselect: async (question, _choices, fallback) => { asked.push(question); return fallback; },
    askLine: async (question, fallback) => { asked.push(question); return Object.hasOwn(lines, question) ? lines[question].shift() : fallback; },
    ask: async (question, fallback) => { asked.push(question); return answers[question] ?? fallback; },
    // Read-only engine listing of Compose labels; an absent engine fails like a missing CLI.
    run: async (engine, args) => {
      assert.deepEqual(args.slice(0, 3), ['ps', '-a', '--format']);
      if (!Object.hasOwn(containers, engine)) throw Object.assign(new Error(`${engine}: not found`), { code: 'ENOENT' });
      if (containers[engine] === 'unreachable') throw Object.assign(new Error(`${engine} exited 125`), { code: undefined });
      return { code: 0, stdout: containers[engine].map(row => row.join('\t')).join('\n') };
    },
    exists: path => paths.includes(path),
    resolveSourcePolicy: async () => { events.push('resolve'); },
    serverLifecycle: async () => ['daemon'],
  };
  return { effects, asked, output, events, transcript: () => output.join('\n') };
}

// Read-only plan of what the App command would do: --dry-run stops before any package, lock or service work.
const plan = async t => {
  const code = await runSetup([...appArgv, '--dry-run'], t.effects);
  return { code, text: t.transcript() };
};

test('fresh App command: one recommended choice installs the complete local setup with Docker and Fleet', async () => {
  const t = terminal();
  const { code, text } = await plan(t);
  assert.equal(code, 0, text);
  assert.deepEqual(t.asked, ['How would you like to continue?'], 'no topology, folder, runtime, profile, Telegram or confirmation questions');
  assert.match(text, /Optional components: telegram/, 'Telegram is enabled by default without a question');
  assert.match(text, /Install Ours on this computer/);
  assert.match(text, /Scope: all; mode: docker; directory: \/home\/fixture\/\.ours-install/);
  assert.match(text, /Client integrations: codex, fleet/);
  assert.doesNotMatch(text, /alex|Alex|Taylor/, 'valid supplied profile values are used silently');
  assert.deepEqual(t.events, [], 'dry run resolves nothing');
});

test('Customize exposes the existing questions but never topology, and Fleet stays included', async () => {
  const t = terminal({ selections: { 'How would you like to continue?': 'customize', 'How should the server run?': 'podman' } });
  const { code, text } = await plan(t);
  assert.equal(code, 0, text);
  assert.deepEqual(t.asked, ['How would you like to continue?', 'Where should server programs and data be stored?', 'How should the server run?', 'How should Podman manage the services?',
    'Which integrations should be configured?', 'Installation settings', 'Continue with this setup?']);
  assert.doesNotMatch(text, /client-only|What would you like to set up/);
  assert.match(text, /Client integrations: codex, fleet/);
});

test('a valid supplied profile is used without profile questions', async () => {
  const t = terminal();
  const code = await runSetup(['--scope', 'all', '--name', 'Alex', '--surname', 'Taylor', '--disable-fleet-agents-setup', '--dry-run'], t.effects);
  assert.equal(code, 0, t.transcript());
  assert.deepEqual(t.asked, ['How would you like to continue?']);
  assert.doesNotMatch(t.transcript(), /Not valid/);
});

test('Name and Surname are repaired under the joined-name rule', async () => {
  for (const [name, surname, answers] of [['A/B', 'Taylor', { 'Name: ': ['Alex'] }], ['A'.repeat(40), 'B'.repeat(40), { 'Name: ': ['Alex'], 'Surname: ': ['Taylor'] }]]) {
    const t = terminal({ lines: answers });
    const code = await runSetup(['--scope', 'all', '--name', name, '--surname', surname, '--disable-fleet-agents-setup', '--dry-run'], t.effects);
    assert.equal(code, 0, t.transcript());
    assert.deepEqual(t.asked, ['How would you like to continue?', ...Object.keys(answers)]);
    assert.match(t.transcript(), /Not valid: Name/);
  }
});

test('re-running on the retained default installation updates it with its runtime, ports and apps', async () => {
  const root = `${home}/.ours-install`;
  const containerBinding = { version: 1, uid: 1000, graphRoot: '/podman/graph', runRoot: '/podman/run', socket: '/podman/podman.sock', provider: '/usr/bin/podman-compose', driver: 'overlay', namespaceDigest: 'a'.repeat(64) };
  const t = terminal({ roots: { [root]: installation(root, { containerEngine: 'podman', containerBinding }) },
    saved: { expectedInstanceId: instanceId, endpoint: 'http://127.0.0.1:4050', installer: { integrations: ['claude-code', 'fleet'] } } });
  const { code, text } = await plan(t);
  assert.equal(code, 0, text);
  assert.deepEqual(t.asked, ['How would you like to continue?', 'Update now and keep a recovery backup?']);
  assert.match(text, /Update Ours on this computer/);
  assert.match(text, /\(Podman\)/);
  assert.match(text, /Scope: all; mode: docker; directory: \/home\/fixture\/\.ours-install/);
  assert.match(text, /Client integrations: claude-code, fleet/, 'the apps it already connected are kept');
});

test('re-running on a retained installation in a custom folder reuses that folder instead of creating another root', async () => {
  const root = `${home}/.ours-custom`;
  const t = terminal({ roots: { [root]: installation(root) } });
  const { code, text } = await plan(t);
  assert.equal(code, 0, text);
  assert.deepEqual(t.asked, ['How would you like to continue?', 'Update now and keep a recovery backup?']);
  assert.match(text, /Update Ours/);
  assert.match(text, /directory: \/home\/fixture\/\.ours-custom/);
  assert.match(text, /Client integrations: codex, fleet/);
});

test('declining the update backup consent changes nothing', async () => {
  const root = `${home}/.ours-custom`;
  const t = terminal({ roots: { [root]: installation(root) }, answers: { 'Update now and keep a recovery backup?': false } });
  const { code, text } = await plan(t);
  assert.equal(code, 2);
  assert.match(text, /Update cancelled; nothing was changed/);
  assert.deepEqual(t.events, []);
});

test('several installations, an unreadable one, or a native one are refused before any question or change', async () => {
  const cases = [
    [{ [`${home}/.ours-install`]: installation(`${home}/.ours-install`), [`${home}/.ours-b`]: installation(`${home}/.ours-b`) }, /Several Ours installations.*--state-dir/, []],
    [{ [`${home}/.ours-b`]: { schema: 2, mode: 'nonsense' } }, /could not be read/, []],
    [{ [`${home}/.ours-install`]: installation(`${home}/.ours-install`, { mode: 'packages' }) }, /runs natively/, []],
  ];
  for (const [roots, message, asked] of cases) {
    const t = terminal({ roots });
    const { code, text } = await plan(t);
    assert.equal(code, 2, text);
    assert.match(text, message);
    assert.deepEqual(t.asked, asked);
    assert.deepEqual(t.events, []);
  }
});

test('an installation in a folder outside ~/.ours* is found from its containers and updated, not duplicated', async () => {
  const root = '/srv/ours-custom';
  // A stopped installation lists one row per container (ps -a); an image-inherited label has no folder.
  const t = terminal({ containers: { docker: [['ours-test', `${root}/runtime`], ['ours-test', `${root}/runtime`], ['ours-test', ''], ['unrelated', '/srv/other']], podman: [] } });
  t.effects.readJson = path => path === `${root}/installation.json` ? installation(root) : path === `${root}/sources.json` ? policy : null;
  const { code, text } = await plan(t);
  assert.equal(code, 0, text);
  assert.deepEqual(t.asked, ['How would you like to continue?', 'Update now and keep a recovery backup?']);
  assert.match(text, /directory: \/srv\/ours-custom/);
  assert.doesNotMatch(text, /\.ours-install/);
});

// #181: the ours- prefix alone is not ownership.
const unrelated = [['ours-example-0100', '/srv/example/.stack', '', ''], ['ours-reports', '/srv/reports/runtime', '', ''], ['ours-workspace', '/home/fixture/src/ours-workspace', '', '']];

test('unrelated Compose projects named ours-* do not block a fresh setup', async () => {
  for (const engine of ['docker', 'podman']) {
    const t = terminal({ containers: { [engine]: unrelated } });
    const { code, text } = await plan(t);
    assert.equal(code, 0, text);
    assert.match(text, /Install Ours on this computer/);
    assert.match(text, /directory: \/home\/fixture\/\.ours-install/);
    assert.doesNotMatch(text, /ours-example-0100|ours-reports/);
    assert.deepEqual(t.events, []);
  }
});

test('unrelated Compose projects named ours-* do not hide an installation in another folder', async () => {
  const root = '/srv/ours-custom';
  const t = terminal({ containers: { docker: [...unrelated, ['ours-test', `${root}/runtime`, root, instanceId]] } });
  t.effects.readJson = path => path === `${root}/installation.json` ? installation(root) : path === `${root}/sources.json` ? policy : null;
  const { code, text } = await plan(t);
  assert.equal(code, 0, text);
  assert.match(text, /Update Ours/);
  assert.match(text, /directory: \/srv\/ours-custom/);
});

test('a native service or unreadable Ours containers from another folder are refused before any question', async () => {
  for (const [options, message] of [
    [{ paths: [`${home}/.config/systemd/user/ours-daemon.service`] }, /Ours service from another folder.*ours-daemon\.service.*--state-dir/],
    // Current containers carry ownership labels; either one is enough, whatever the name or folder.
    [{ containers: { podman: [['ours-old', '/srv/gone/runtime', '/srv/gone', instanceId]] } }, /Ours containers without a readable installation.*ours-old/],
    [{ containers: { docker: [['ours-old', '/srv/gone/custom', '/srv/gone', '']] } }, /without a readable installation.*ours-old/],
    [{ containers: { docker: [['ours-old', '/srv/gone/custom', '', instanceId]] } }, /without a readable installation.*ours-old/],
    // Older containers, one-off helpers and update candidates have no labels, only names the installer generates.
    [{ containers: { docker: [['ours-0123456789abcdef', '/srv/gone/runtime']] } }, /without a readable installation.*ours-0123456789abcdef/],
    [{ containers: { docker: [['ours-workspace-2', '/srv/gone/runtime']] } }, /without a readable installation.*ours-workspace-2/],
    [{ containers: { docker: [['ours-tools', '/srv/gone/runtime']] } }, /without a readable installation.*ours-tools/],
    [{ containers: { docker: [[`ours-build${'0a'.repeat(16)}`, '/srv/gone/.build-Ab12Cd/runtime']] } }, /without a readable installation.*ours-build0a0a/],
    // A record that exists but cannot be parsed (readJson gives null) still marks an installation.
    [{ containers: { docker: [['ours-old', '/srv/broken/runtime']] }, paths: ['/srv/broken/installation.json'] }, /without a readable installation.*ours-old/],
    // An unrelated project next to a damaged installation does not hide it.
    [{ containers: { docker: [['ours-example-0100', '/srv/example/.stack'], ['ours-workspace', '/srv/gone/runtime', '/srv/gone', instanceId]] } }, /without a readable installation[^(]*\(ours-workspace\)/],
    [{ containers: { docker: [['ours-other', '/srv/ours-custom/runtime']] }, records: ['/srv/ours-custom'] }, /without a readable installation.*ours-other/],
    [{ containers: { docker: [], podman: 'unreachable' } }, /Could not check Podman.*--state-dir/],
    [{ containers: { docker: 'unreachable', podman: [] } }, /Could not check Docker/],
    [{ containers: { docker: [['ours-test', '/srv/a/runtime']], podman: [['ours-test', '/srv/b/runtime']] }, records: ['/srv/a', '/srv/b'] }, /Several Ours installations.*\/srv\/a.*\/srv\/b/],
  ]) {
    const t = terminal(options);
    if (options.records) t.effects.readJson = path => options.records.some(root => path === `${root}/installation.json`) ? installation(path.slice(0, -'/installation.json'.length)) : null;
    const { code, text } = await plan(t);
    assert.equal(code, 2, text);
    assert.match(text, message);
    assert.deepEqual(t.asked, []);
    assert.deepEqual(t.events, []);
  }
});

test('a client bound to another server is refused before any change', async () => {
  const t = terminal({ saved: { expectedInstanceId: 'ffffffff-1234-1234-1234-123456789abc', endpoint: 'https://elsewhere.invalid/daemon', installer: { integrations: [] } } });
  const { code, text } = await plan(t);
  assert.equal(code, 2);
  assert.match(text, /already has clients attached to a different server/);
  assert.deepEqual(t.events, []);
});

test('the installation summary states the result and the next App step', async () => {
  const t = terminal();
  const done = { scope: 'all', operation: 'install', mode: 'docker', stateDir: `${home}/.ours-install`, integrations: ['codex', 'fleet'], disableFleetAgentsSetup: true, sourcePolicy: policy, interactive: true };
  const root = `${home}/.ours-install`;
  t.effects.readJson = path => path === `${root}/sources.json` ? policy : installation(root);
  t.effects.withInstallationLock = async (directory, run) => {
    assert.equal(directory, root);
    return run();
  };
  t.effects.prepareLocalClient = async () => ({ configPath: `${home}/.ours-client/profile.json` });
  assert.equal(await executeSetupPlan(done, t.effects, { server: async () => 0, client: async () => 0 }), 0);
  const text = t.transcript();
  assert.match(text, /Your installation summary/);
  assert.match(text, /Requested install completed/);
  assert.match(text, /Ours: \/home\/fixture\/\.ours-install, running in Docker/);
  assert.match(text, /Connected: Codex, Fleet/);
  assert.match(text, /BACK TO THE APP/);
  assert.match(text, /Next: go back to the Ours App tab where you copied/, 'no address was supplied, so none is invented');
  assert.doesNotMatch(text, /https?:\/\//);
  assert.doesNotMatch(text, /setup-tunnel/);
  assert(t.output.at(-1).includes('BACK TO THE APP'), 'the App handoff is the last thing on screen');
});

const appDone = (extra = {}) => ({ scope: 'all', operation: 'install', mode: 'docker', stateDir: `${home}/.ours-install`, integrations: ['codex', 'fleet'], disableFleetAgentsSetup: true, sourcePolicy: policy, interactive: true, ...extra });
const appTerminal = () => {
  const t = terminal();
  const root = `${home}/.ours-install`;
  t.effects.readJson = path => path === `${root}/sources.json` ? policy : installation(root);
  t.effects.withInstallationLock = async (_directory, run) => run();
  t.effects.prepareLocalClient = async () => ({ configPath: `${home}/.ours-client/profile.json` });
  return t;
};

test('--return-to-app shows the App address in the final handoff, only after success', async () => {
  const t = appTerminal();
  assert.equal(await executeSetupPlan(appDone({ returnToApp: 'https://app.example/nightly/' }), t.effects, { server: async () => 0, client: async () => 0 }), 0);
  const last = t.output.at(-1);
  assert.match(last, /BACK TO THE APP/);
  assert.match(last, /Ours is installed on this computer/);
  assert.match(last, /Ours App tab where you started/);
  assert.match(last, /choose Finish setup/);
  assert.match(last, /https:\/\/app\.example\/nightly\//);
  for (const failing of [{ server: async () => 1, client: async () => 0 }, { server: async () => 0, client: async () => 1 }]) {
    const f = appTerminal();
    assert.notEqual(await executeSetupPlan(appDone({ returnToApp: 'https://app.example/' }), f.effects, failing), 0);
    assert.doesNotMatch(f.transcript(), /BACK TO THE APP|app\.example|Requested install completed/, 'a failed run never hands back as if it had succeeded');
  }
});

test('a standalone run keeps its own next steps and no App handoff', async () => {
  const t = appTerminal();
  assert.equal(await executeSetupPlan(appDone({ disableFleetAgentsSetup: false, fleetSettingsPath: '/private/fleet.json' }), t.effects, { server: async () => 0, client: async () => 0 }), 0);
  assert.doesNotMatch(t.transcript(), /BACK TO THE APP/);
  assert.match(t.transcript(), /ours-fleet doctor/);
});

test('the App command with --return-to-app and an explicit Telegram choice parses and previews without a question', async () => {
  for (const [choice, shown] of [['telegram', 'telegram'], ['none', 'none']]) {
    const t = terminal();
    const code = await runSetup([...appArgv, '--optional-components', choice, '--return-to-app', 'https://app.example/', '--dry-run'], t.effects);
    assert.equal(code, 0, t.transcript());
    assert.deepEqual(t.asked, ['How would you like to continue?']);
    assert.match(t.transcript(), new RegExp(`Optional components: ${shown}`));
    assert.doesNotMatch(t.transcript(), /BACK TO THE APP/, 'a preview changes nothing and hands nothing back');
  }
});


test('retained Quadlet is not reselected or silently converted', async () => {
  const root = `${home}/.ours-install`;
  const containerBinding = { version: 1, uid: 1000, graphRoot: '/podman/graph', runRoot: '/podman/run', socket: '/podman/podman.sock', provider: '/usr/bin/podman-compose', driver: 'overlay', namespaceDigest: 'a'.repeat(64) };
  const t = terminal({ roots: { [root]: installation(root, { containerEngine: 'podman', containerOrchestrator: 'quadlet', containerBinding }) } });
  const result = await plan(t);
  assert.equal(result.code, 0, result.text);
  assert.match(result.text, /Podman orchestrator: quadlet/);
  assert.ok(!t.asked.includes('How should Podman manage the services?'));
  const mismatch = terminal({ roots: { [root]: installation(root, { containerEngine: 'podman', containerOrchestrator: 'quadlet', containerBinding }) } });
  const code = await runSetup([...appArgv, '--mode', 'docker', '--container-engine', 'podman', '--container-orchestrator', 'compose', '--dry-run'], mismatch.effects);
  assert.notEqual(code, 0);
  assert.match(mismatch.transcript(), /orchestrator conflicts/i);
  assert.deepEqual(mismatch.events, []);
});

test('--return-to-app accepts only the App entry address and only on the App-guided setup', async () => {
  const { parseSetupArgs } = await import('../lib/setup-options.mjs');
  const { USAGE } = await import('../lib/usage.mjs');
  const base = ['--scope', 'all', '--mode', 'docker', '--state-dir', '/private/ours', '--integrations', 'codex,fleet', '--disable-fleet-agents-setup'];
  for (const url of ['https://app.example/', 'https://app.example/nightly/', 'http://127.0.0.1:5173/', 'http://localhost:8080/nightly/'])
    assert.equal(parseSetupArgs([...base, `--return-to-app=${url}`]).returnToApp, url);
  for (const [url, message] of [
    ['http://app.example/', /https/], ['https://user:pw@app.example/', /credentials/], ['https://app.example/?grant=secret', /query/],
    ['https://app.example/#code', /fragment/], ['https://app.example/nightly', /ending in \//], ['javascript:alert(1)', /https/], ['not a url', /App URL/],
  ]) assert.throws(() => parseSetupArgs([...base, '--return-to-app', url]), message, url);
  assert.throws(() => parseSetupArgs(base.filter(arg => arg !== '--disable-fleet-agents-setup').concat('--fleet-settings', '/private/fleet.json', '--return-to-app', 'https://app.example/')), /App-guided setup/);
  assert.throws(() => parseSetupArgs(['client', '--config', '/x', '--integrations', 'fleet', '--disable-fleet-agents-setup', '--return-to-app', 'https://app.example/']), /App-guided setup/);
  assert.match(USAGE, /--return-to-app URL/);
  assert.match(USAGE, /--optional-components LIST {2}telegram or none; fresh installs enable telegram/);
  assert.doesNotMatch(USAGE, /--enable-tg/);
});

test('an unattended fresh preset shows and installs the Telegram default; none opts out', async () => {
  for (const [extra, shown] of [[[], 'telegram'], [['--optional-components', 'none'], 'none'], [['--optional-components', 'telegram'], 'telegram']]) {
    const t = terminal();
    t.effects.interactive = false;
    const code = await runSetup(['--scope', 'all', '--mode', 'docker', '--state-dir', '/private/ours', '--integrations', 'codex,fleet', '--disable-fleet-agents-setup', ...extra, '--dry-run'], t.effects);
    assert.equal(code, 0, t.transcript());
    assert.deepEqual(t.asked, []);
    assert.match(t.transcript(), new RegExp(`Optional components: ${shown}\\n`));
  }
});
