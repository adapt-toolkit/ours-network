import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setupNativeSessions } from '../lib/native-sessions.mjs';
import { NATIVE_CODEX_AGENT, nativeCodexAgentLog, nativeCodexAgentPath, nativeCodexAgentPlist, ownsNativeCodexAgent, discoverNativeCodexAgent } from '../lib/native-codex-agent.mjs';
import { planRemoval } from '../lib/removal-plan.mjs';
import { executeRemoval } from '../lib/removal.mjs';

const home = '/Users/a user', profile = `${home}/.ours-client/profile.json`, path = nativeCodexAgentPath(home);
const job = `gui/501/${NATIVE_CODEX_AGENT}`;
const plan = { fleetBin: '/fleet/bin', configPath: profile, integrations: ['fleet', 'codex', 'claude-code'] };
const hooks = { hooks: { SessionStart: [{ hooks: [{ type: 'command', command: '/node', args: ['/fleet/dist/cli.js', 'participation', 'hook'] }] }] } };
const printed = (at = path, owner = profile) => `${job} = {\n\tpath = ${at}\n\tstate = running\n\tenvironment = {\n\t\tOURS_CONFIG => ${owner}\n\t}\n}\n`;
const conflict = 'Standard error:\nDisable the current native participation grant before replacing it.';

/** A Mac with an in-memory file system and launchd; `loaded` is what launchctl print reports, or null. */
function mac({ files = {}, loaded = null, domain = true, fail = () => null } = {}) {
  const calls = [], out = [];
  const e = { calls, out, files, loaded, home, uid: 501, interactive: false, platform: { platform: 'darwin' },
    env: { PATH: '/opt/homebrew/bin:/usr/bin', CODEX_HOME: `${home}/.codex`, OURS_FLEET_HOME: `${home}/fleet & co` },
    realpath: value => value === '/fleet/bin' ? '/fleet/dist/cli.js' : value, sleep: async () => {},
    stat: file => files[file] === undefined ? null : { type: 'file', uid: 501, mode: 0o600, id: `1:${file}` },
    readText: file => file === '/fleet/contrib/.claude-plugin/marketplace.json' ? '{"name":"ours-fleet"}' : files[file] ?? null,
    writeJson: (file, text) => { files[file] = text; calls.push(`write ${file}`); }, writeText: (file, text) => { files[file] = text; },
    removeFile: file => { delete files[file]; calls.push(`delete ${file}`); },
    run: async (cmd, args, options = {}) => {
      calls.push([cmd, ...args].join(' '));
      const message = fail(cmd, args); if (message) throw new Error(message);
      if (cmd === 'launchctl') {
        if (!domain) throw new Error('Domain does not support specified action');
        if (args[0] === 'print') return e.loaded ? { code: 0, stdout: e.loaded } : { code: 113, stdout: '' };
        if (args[0] === 'bootout') e.loaded = null;
        if (args[0] === 'bootstrap') { assert.equal(e.loaded, null, 'bootstrap needs the old job gone'); e.loaded = printed(); }
      }
      if (cmd === 'claude' && args[2] === 'list') return { code: 0, stdout: '[]' };
      if (args[1] === 'hooks') return { code: 0, stdout: JSON.stringify(hooks) };
      if (args[1] === 'enable') e.env_ = options.env;
      return { code: 0, stdout: '' };
    } };
  e.out = Object.assign(message => out.push(message), { lines: out });
  return e;
}
const claudeDone = e => e.calls.some(call => call.startsWith('claude plugin install')) && /mcpServers/.test(e.files[`${home}/.claude.json`] ?? '');
const definition = (owner = profile, entry = '/old/cli.js') => nativeCodexAgentPlist({ fleetEntry: entry, profile: owner, home, env: {} });

test('macOS setup grants once, completes Claude, then loads one LaunchAgent and starts the daemon', async () => {
  const e = mac();
  assert.deepEqual(await setupNativeSessions({}, e, plan), { state: 'configured' });
  const at = text => e.calls.findIndex(call => call.startsWith(text));
  const order = ['launchctl print', '/fleet/bin participation enable --authorize-registration-and-wake --codex', 'claude plugin install', `write ${path}`,
    `launchctl enable ${job}`, `launchctl bootstrap gui/501 ${path}`, '/fleet/bin participation start-codex', 'codex app-server daemon version'].map(at);
  assert.ok(order.every((value, i) => value >= 0 && (!i || value > order[i - 1])), e.calls.join('\n'));
  assert.ok(claudeDone(e));
  assert.equal(e.calls.some(call => call.startsWith('systemctl')), false);
  const text = e.files[path];
  assert.ok(ownsNativeCodexAgent(text, profile));
  assert.match(text, /<string>\/fleet\/dist\/cli\.js<\/string><string>participation<\/string><string>serve-codex<\/string>/);
  assert.match(text, /<key>OURS_FLEET_HOME<\/key><string>\/Users\/a user\/fleet &amp; co<\/string>/);
  for (const key of ['PATH', 'CODEX_HOME', 'OURS_CONFIG', 'OURS_FLEET_LAUNCH_AGENT']) assert.ok(text.includes(`<key>${key}</key>`), key);
  assert.match(text, /<key>SuccessfulExit<\/key><false\/>/);
});

test('an update replaces the loaded job with the new Fleet entry', async () => {
  const e = mac({ files: { [path]: definition() }, loaded: printed() });
  assert.deepEqual(await setupNativeSessions({}, e, plan), { state: 'configured' });
  assert.ok(e.calls.indexOf(`launchctl bootout ${job}`) < e.calls.indexOf(`launchctl bootstrap gui/501 ${path}`));
  assert.match(e.files[path], /\/fleet\/dist\/cli\.js/);
  assert.doesNotMatch(e.files[path], /\/old\/cli\.js/);
});

test('a definition or a loaded job that is not ours stops setup before the grant and is kept', async () => {
  const other = '/Users/other/profile.json';
  for (const options of [{ files: { [path]: '<plist/>' } }, { files: { [path]: definition(other) } },
    { loaded: printed('/elsewhere.plist') }, { loaded: printed(path, other) }, { files: { [path]: definition() }, loaded: printed('/elsewhere.plist') }]) {
    const e = mac({ ...options, files: { ...options.files } }), before = { ...e.files };
    await assert.rejects(setupNativeSessions({}, e, plan), /it was retained/);
    assert.deepEqual(e.files, before);
    assert.ok(e.calls.every(call => call.startsWith('launchctl print')), e.calls.join('\n'));
  }
});

test('without a GUI login setup completes, keeps the agent for the next login and says so', async () => {
  const e = mac({ domain: false });
  const result = await setupNativeSessions({}, e, plan);
  assert.equal(result.state, 'configured');
  assert.match(result.codexNote, /next login.*launchctl bootstrap gui\/\$\(id -u\) '\/Users\/a user\//);
  assert.ok(claudeDone(e)); assert.ok(ownsNativeCodexAgent(e.files[path], profile));
});

test('a daemon that does not run is reported, also when Fleet silently does nothing on macOS', async () => {
  for (const failing of ['version', 'start-codex']) {
    const e = mac({ fail: (cmd, args) => args.includes(failing) ? 'not running' : null });
    const result = await setupNativeSessions({}, e, plan);
    assert.match(result.codexNote, /App Server is not running.*CODEX_HOME='\/Users\/a user\/\.codex' codex app-server daemon start/);
    assert.ok(e.loaded && claudeDone(e));
  }
});

test('a different existing grant is kept: Claude completes and no Codex service is installed', async () => {
  const e = mac({ fail: (cmd, args) => args[1] === 'enable' ? conflict : null });
  const result = await setupNativeSessions({}, e, plan);
  assert.match(result.codexNote, /was kept.*OURS_CONFIG='\/Users\/a user\/\.ours-client\/profile\.json' \/fleet\/bin participation disable \(this disconnects the sessions shared now\)/);
  assert.ok(claudeDone(e));
  assert.equal(e.files[path], undefined);
  assert.equal(e.calls.some(call => / disable$|bootstrap|bootout|start-codex/.test(call)), false);
});

test('any other grant failure, and the same conflict on Linux, still fail setup', async () => {
  const unrelated = mac({ fail: (cmd, args) => args[1] === 'enable' ? 'profile unreadable' : null });
  await assert.rejects(setupNativeSessions({}, unrelated, plan), /profile unreadable/);
  const linux = mac({ fail: (cmd, args) => args[1] === 'enable' ? conflict : null });
  linux.platform.platform = 'linux';
  await assert.rejects(setupNativeSessions({}, linux, plan), /before replacing it/);
  for (const e of [unrelated, linux]) { assert.equal(claudeDone(e), false); assert.equal(e.files[path], undefined); }
});

test('removal unloads and deletes only our agent and its log', async () => {
  const log = nativeCodexAgentLog(home), A = '11111111-1111-1111-1111-111111111111';
  const steps = async e => {
    const launchAgent = await discoverNativeCodexAgent(e, profile);
    const removal = planRemoval({ installations: [{ root: '/r', instanceId: A, project: 'ours-x', mode: 'packages' }], client: { root: `${home}/.ours-client`, path: profile, instanceId: A }, generations: [], kept: [],
      fleet: { installedByOurs: false, units: [], launchAgent } }, { home });
    return { steps: removal.steps.filter(step => step.type === 'launch-agent'), kept: removal.kept };
  };
  for (const loaded of [printed(), null]) {
    const e = mac({ files: { [path]: definition(), [log]: 'x' }, loaded });
    const found = await steps(e);
    assert.equal(found.steps.length, 1);
    assert.deepEqual([...(await executeRemoval({ steps: found.steps }, e)).values()], [{ state: 'done' }]);
    assert.deepEqual(e.files, {}); assert.equal(e.loaded, null);
  }
  const orphan = mac({ loaded: printed() }); // the file is gone, but our job still runs
  await executeRemoval({ steps: (await steps(orphan)).steps }, orphan); assert.equal(orphan.loaded, null);
  for (const options of [{ files: { [path]: definition('/other.json') } }, { files: { [path]: definition() }, loaded: printed('/elsewhere.plist') }]) {
    const found = await steps(mac(options));
    assert.equal(found.steps.length, 0); assert.ok(found.kept.some(item => item.label.includes(path)));
  }
  // Replaced between the plan and the removal.
  const late = mac({ files: { [path]: definition(), [log]: 'x' }, loaded: printed() }), planned = await steps(late);
  late.loaded = printed('/elsewhere.plist');
  assert.equal([...(await executeRemoval({ steps: planned.steps }, late)).values()][0].state, 'failed');
  assert.ok(late.loaded && late.files[path]);
  const linux = mac({ files: { [path]: definition() } }); linux.platform.platform = 'linux';
  assert.equal(await discoverNativeCodexAgent(linux, profile), null); assert.deepEqual(linux.calls, []);
});
