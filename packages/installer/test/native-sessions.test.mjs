import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mergeNativeHooks, nativeCodexUnit, setupNativeSessions, staleNativeMarketplaces, NATIVE_CODEX_SERVICE } from '../lib/native-sessions.mjs';

const hooks = { hooks: { SessionStart: [{ hooks: [{ type: 'command', command: '/node', args: ['/fleet/dist/cli.js', 'participation', 'hook'], asyncRewake: true }] }] } };
const plan = { fleetBin: '/fleet/bin', configPath: '/private/profile.json', integrations: ['fleet', 'codex', 'claude-code'] };
function fixture(fail, markets = [], marketplaceName = 'ours-fleet') {
  const calls = [], writes = [], order = [];
  const identityHook = { hooks: [{ type: 'command', command: '/ours/session-start' }] };
  return { calls, writes, order, identityHook, home: '/home/user', env: { PATH: '/bin', CODEX_HOME: '/home/user/.codex' },
    interactive: false, platform: { platform: 'linux' }, realpath: () => '/fleet/dist/cli.js',
    readText: path => path.endsWith('settings.json') ? JSON.stringify({ hooks: { SessionStart: [identityHook] }, userSetting: true })
      : path === '/fleet/contrib/.claude-plugin/marketplace.json' ? JSON.stringify({ name: marketplaceName }) : null,
    writeJson: (path, text) => { writes.push({ path, text }); order.push(`write ${path}`); }, writeText: (path, text) => writes.push({ path, text }), out: () => {},
    run: async (cmd, args, options) => {
      calls.push({ cmd, args, options }); order.push(`${cmd} ${args.slice(0, 2).join(' ')}`);
      if (cmd === 'claude' && args[1] === 'marketplace' && args[2] === 'list') return { stdout: JSON.stringify(markets) };
      if (fail?.(cmd, args)) throw new Error('test failure');
      return { stdout: args[0] === 'participation' && args[1] === 'hooks' ? JSON.stringify(hooks) : '' };
    } };
}

test('interactive and unattended setup enable sessions without permission or CID prompts', async () => {
  for (const nonInteractive of [true, false]) {
    const e = fixture();
    e.interactive = !nonInteractive;
    e.ask = e.askLine = () => { throw new Error('unexpected prompt'); };
    assert.equal((await setupNativeSessions({nonInteractive}, e, {...plan, integrations: [nonInteractive ? 'codex' : 'claude-code']})).state, 'configured');
    assert.equal(e.calls.some(x => x.args.includes('identity')), false, 'no identity is read or selected');
    assert.deepEqual(e.calls.find(x => x.args[1] === 'enable').args.slice(0,3), ['participation','enable','--authorize-registration-and-wake']);
  }
});

test('setup preserves identity hooks and profile and starts a watcher without automatic recovery', async () => {
  const e = fixture();
  assert.equal((await setupNativeSessions({}, e, plan)).state, 'configured');
  const settings = JSON.parse(e.writes.find(x => x.path.endsWith('settings.json')).text);
  assert.deepEqual(settings.hooks.SessionStart[0], e.identityHook);
  assert.equal(settings.userSetting, true);
  const enable = e.calls.find(x => x.args[0] === 'participation' && x.args[1] === 'enable');
  assert.deepEqual(enable.args, ['participation', 'enable', '--authorize-registration-and-wake', '--codex']);
  assert.deepEqual(enable.options.env, { OURS_CONFIG: plan.configPath });
  assert.match(e.writes.find(x => x.path.endsWith('.service')).text, /Restart=on-failure\nRestartSec=5\n/);
  assert.deepEqual(e.calls.at(-1).args, ['--user', 'restart', NATIVE_CODEX_SERVICE]);
  assert.equal(e.calls.some(x => x.args.includes('create-temporary')), false);
});

test('a failed intentional App Server start stops before authorization and is never retried', async () => {
  const e = fixture((cmd, args) => cmd === 'codex' && args.at(-1) === 'start');
  await assert.rejects(setupNativeSessions({}, e, plan), /Could not start the Codex App Server/);
  assert.equal(e.calls.filter(x => x.cmd === 'codex').length, 1);
  assert.deepEqual(e.writes, []);
  assert.equal(e.calls.some(x => x.args[1] === 'enable'), false);
});

test('a post-consent failure reports the retained grant and explicit revocation without rollback', async () => {
  const e = fixture(cmd => cmd === 'claude');
  await assert.rejects(setupNativeSessions({}, e, plan), /sharing remains authorized.*OURS_CONFIG=.*participation disable/);
  assert.equal(e.calls.filter(x => x.cmd === 'claude' && x.args[1] === 'install').length, 1);
  assert.equal(e.calls.filter(x => x.args[1] === 'enable').length, 1);
  assert.equal(e.calls.some(x => x.args.includes('disable')), false);
  // The participation hooks are written before the plugin install (see below) and are kept, not rolled back; nothing
  // else is written: no post-install merge, no MCP registration, no Codex unit.
  assert.deepEqual(e.writes.map(x => x.path), ['/home/user/.claude/settings.json']);
  const written = JSON.parse(e.writes[0].text);
  assert.deepEqual(written.hooks.SessionStart[0], e.identityHook);
  assert.equal(written.userSetting, true);
  assert.equal(JSON.stringify(written.hooks).includes('participation'), true);
});

test('no selected terminal integration skips without reading or changing the workspace', async () => {
  const e = fixture();
  assert.equal((await setupNativeSessions({}, e, {...plan, integrations:['fleet']})).state, 'skipped');
  assert.deepEqual(e.calls, []); assert.deepEqual(e.writes, []);
});

test('hook updates replace only participation hooks and are idempotent', () => {
  const identity = { hooks: [{ type: 'command', command: 'ours-existing' }] };
  const before = { hooks: { SessionStart: [identity, ...hooks.hooks.SessionStart] }, permissions: { deny: ['x'] } };
  const next = mergeNativeHooks(before, hooks);
  assert.deepEqual(next.hooks.SessionStart, [identity, ...hooks.hooks.SessionStart]);
  assert.deepEqual(mergeNativeHooks(next, hooks), next);
  assert.deepEqual(before.permissions, next.permissions);
  assert.throws(() => mergeNativeHooks({ hooks: [] }, hooks), /invalid/);
});

test('systemd quoting retains environment dollars and escapes executable expansion', () => {
  const text = nativeCodexUnit({ fleetEntry: '/fleet/$bin%/cli.js', profile: '/profile%p.json', env: { PATH: '/bin:$x' } });
  assert.match(text, /Environment="PATH=\/bin:\$x"/);
  assert.match(text, /Environment="OURS_CONFIG=\/profile%%p.json"/);
  assert.match(text, /\/fleet\/\$\$bin%%\/cli.js/);
});

const owned = hash => `/home/user/.ours-client-install/${hash}/node_modules/@ours.network/fleet/contrib`;
const claudeOnly = { ...plan, integrations: ['claude-code'] };

test('an update replaces the marketplace registered from an earlier Fleet install directory', async () => {
  const e = fixture(undefined, [{ name: 'ours-fleet', source: 'directory', path: owned('old') }, { name: 'ours.network', source: 'directory', path: '/elsewhere' }]);
  assert.equal((await setupNativeSessions({}, e, claudeOnly)).state, 'configured');
  const claude = e.calls.filter(x => x.cmd === 'claude').map(x => x.args.slice(0, 4).join(' '));
  assert.deepEqual(claude, ['plugin marketplace list --json', 'plugin marketplace remove ours-fleet', 'plugin install ours-fleet-native --marketplace']);
  assert.equal(e.calls.find(x => x.args[1] === 'install').args[4], '/fleet/contrib');
});

test('the pre-2.4.4 ours-fleet-experiment registration is replaced by the renamed marketplace', async () => {
  const e = fixture(undefined, [{ name: 'ours-fleet-experiment', source: 'directory', path: owned('old') }]);
  await setupNativeSessions({}, e, claudeOnly);
  assert.ok(e.calls.some(x => x.cmd === 'claude' && x.args.join(' ') === 'plugin marketplace remove ours-fleet-experiment --json'));
});

test('a registration from the same directory is reinstalled without removal', async () => {
  const e = fixture(undefined, [{ name: 'ours-fleet', source: 'directory', path: '/fleet/contrib' }]);
  await setupNativeSessions({}, e, claudeOnly);
  assert.equal(e.calls.some(x => x.args[1] === 'marketplace' && x.args[2] === 'remove'), false);
});

test('a marketplace of that name this installer did not create is retained and setup stops before authorization', async () => {
  for (const row of [{ name: 'ours-fleet', source: 'directory', path: '/home/user/src/fleet/contrib' }, { name: 'ours-fleet-experiment', source: 'github', repo: 'someone/fleet' }]) {
    const e = fixture(undefined, [row]);
    await assert.rejects(setupNativeSessions({}, e, claudeOnly), /did not create; it was retained/);
    assert.equal(e.calls.some(x => x.args[0] === 'participation' && x.args[1] === 'enable'), false);
    assert.equal(e.calls.some(x => x.args[2] === 'remove'), false);
    assert.deepEqual(e.writes, []);
  }
});

test('the marketplace name comes from the installed Fleet', async () => {
  const e = fixture(undefined, [{ name: 'ours-fleet-experiment', source: 'directory', path: owned('old') }], 'ours-fleet-experiment');
  assert.deepEqual(await staleNativeMarketplaces(e, '/fleet/contrib'), { name: 'ours-fleet-experiment', stale: ['ours-fleet-experiment'] });
});

test('the participation hooks are written before the plugin install, and kept after it', async () => {
  // Installing the plugin loads it into running Claude sessions, which start their Fleet watcher with the launcher
  // these hooks name; the install also edits enabledPlugins in the same file, so the hooks are merged again after it.
  const e = fixture(undefined, [{ name: 'ours-fleet', source: 'directory', path: owned('old') }]);
  assert.equal((await setupNativeSessions({}, e, claudeOnly)).state, 'configured');
  const settings = '/home/user/.claude/settings.json';
  const firstWrite = e.order.indexOf(`write ${settings}`), install = e.order.indexOf('claude plugin install');
  assert.ok(firstWrite >= 0 && install > firstWrite, e.order.join(' | '));
  assert.ok(e.order.lastIndexOf(`write ${settings}`) > e.order.findIndex(x => x === 'claude plugin install'));
  for (const write of e.writes.filter(w => w.path === settings)) assert.match(write.text, /participation/);
});


test('Linux installs a same-profile startup-only oneshot ordered before discovery', async () => {
  const e = fixture();
  await setupNativeSessions({}, e, {...plan,integrations:['codex']});
  const startup = e.writes.find(x => x.text.includes('Type=oneshot'));
  assert.ok(startup, 'a reboot starts the authorized default daemon before discovery');
  assert.match(startup.text, /participation start-codex/);
  assert.match(startup.text, /RemainAfterExit=yes/);
  assert.match(startup.text, /Environment="CODEX_HOME=\/home\/user\/.codex"/);
  assert.match(startup.text, /Environment="OURS_CONFIG=\/private\/profile.json"/);
  assert.doesNotMatch(startup.text, /Restart=|daemon restart|daemon update/);
  const name = startup.path.split('/').at(-1);
  const discovery = e.writes.find(x => x.path.endsWith('/'+NATIVE_CODEX_SERVICE));
  assert.ok(discovery.text.includes('After='+name));
  assert.ok(discovery.text.includes('Wants='+name));
  const started = e.calls.findIndex(x => x.cmd === 'systemctl' && x.args.join(' ') === '--user start '+name);
  const discover = e.calls.findIndex(x => x.cmd === 'systemctl' && x.args.join(' ') === '--user restart '+NATIVE_CODEX_SERVICE);
  assert.ok(started >= 0 && discover > started);
  assert.equal(e.calls.some(x => x.cmd === 'codex'), false, 'startup goes through the grant-checking Fleet command');
});

test('an intentional startup oneshot failure is reported once and does not start discovery', async () => {
  const e = fixture((cmd,args) => cmd === 'systemctl' && args[1] === 'start');
  await assert.rejects(setupNativeSessions({},e,{...plan,integrations:['codex']}), /sharing remains authorized/);
  assert.equal(e.calls.filter(x => x.cmd === 'systemctl' && x.args[1] === 'start').length,1);
  assert.equal(e.calls.some(x => x.cmd === 'systemctl' && x.args[1] === 'restart'),false);
});
