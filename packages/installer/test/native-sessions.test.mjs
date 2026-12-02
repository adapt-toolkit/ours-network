import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mergeNativeHooks, nativeCodexUnit, setupNativeSessions, NATIVE_CODEX_SERVICE } from '../lib/native-sessions.mjs';
import { parseSetupArgs } from '../lib/setup-options.mjs';

const cid = 'A'.repeat(64);
const hooks = { hooks: { SessionStart: [{ hooks: [{ type: 'command', command: '/node', args: ['/fleet/dist/cli.js', 'participation', 'hook'], asyncRewake: true }] }] } };
const plan = { fleetBin: '/fleet/bin', configPath: '/private/profile.json', integrations: ['fleet', 'codex', 'claude-code'] };
function fixture(fail) {
  const calls = [], writes = [];
  const identityHook = { hooks: [{ type: 'command', command: '/ours/session-start' }] };
  return { calls, writes, identityHook, home: '/home/user', env: { PATH: '/bin', CODEX_HOME: '/home/user/.codex' },
    interactive: false, platform: { platform: 'linux' }, realpath: () => '/fleet/dist/cli.js',
    readText: path => path.endsWith('settings.json') ? JSON.stringify({ hooks: { SessionStart: [identityHook] }, userSetting: true }) : null,
    writeJson: (path, text) => writes.push({ path, text }), out: () => {},
    run: async (cmd, args, options) => {
      calls.push({ cmd, args, options });
      if (fail?.(cmd, args)) throw new Error('test failure');
      return { stdout: args[0] === 'participation' && args[1] === 'hooks' ? JSON.stringify(hooks) : '' };
    } };
}

test('ordinary yes/noninteractive install does not authorize or change terminal sessions', async () => {
  const e = fixture();
  assert.equal((await setupNativeSessions({ nonInteractive: true }, e, plan)).state, 'skipped');
  assert.deepEqual(e.calls, []); assert.deepEqual(e.writes, []);
});

test('native CID option requires explicit Fleet and harness integrations', () => {
  const flags = ['client', 'install', '--config', '/p', '--integrations', 'fleet,codex', '--disable-fleet-agents-setup', '--native-sessions-human-cid', cid];
  assert.equal(parseSetupArgs(flags).nativeSessionsHumanCid, cid);
  assert.throws(() => parseSetupArgs(flags.slice(0, -1).concat('invalid')), /hexadecimal/);
  assert.throws(() => parseSetupArgs(flags.map(x => x === 'fleet,codex' ? 'codex' : x)), /requires Fleet/);
});

test('setup preserves identity hooks and profile and starts a watcher without automatic recovery', async () => {
  const e = fixture();
  assert.equal((await setupNativeSessions({ nativeSessionsHumanCid: cid }, e, plan)).state, 'configured');
  const settings = JSON.parse(e.writes.find(x => x.path.endsWith('settings.json')).text);
  assert.deepEqual(settings.hooks.SessionStart[0], e.identityHook);
  assert.equal(settings.userSetting, true);
  const enable = e.calls.find(x => x.args[0] === 'participation' && x.args[1] === 'enable');
  assert.deepEqual(enable.args, ['participation', 'enable', '--human-cid', cid, '--authorize-registration-and-wake', '--codex']);
  assert.deepEqual(enable.options.env, { OURS_CONFIG: plan.configPath });
  assert.match(e.writes.find(x => x.path.endsWith('.service')).text, /Restart=no/);
  assert.deepEqual(e.calls.at(-1).args, ['--user', 'restart', NATIVE_CODEX_SERVICE]);
  assert.equal(e.calls.some(x => x.args.includes('create-temporary') || x.args.includes('daemon') && x.args.includes('start')), false);
});

test('a failed readiness check stops before grant or config changes and is never retried', async () => {
  const e = fixture((cmd, args) => cmd === 'codex' && args.at(-1) === 'version');
  await assert.rejects(setupNativeSessions({ nativeSessionsHumanCid: cid }, e, plan), /Start it with codex app-server daemon start/);
  assert.equal(e.calls.filter(x => x.cmd === 'codex').length, 1);
  assert.deepEqual(e.writes, []);
  assert.equal(e.calls.some(x => x.args[1] === 'enable'), false);
});

test('a post-consent failure reports the retained grant and explicit revocation without rollback', async () => {
  const e = fixture(cmd => cmd === 'claude');
  await assert.rejects(setupNativeSessions({ nativeSessionsHumanCid: cid }, e, plan), /sharing remains authorized.*OURS_CONFIG=.*participation disable/);
  assert.equal(e.calls.filter(x => x.cmd === 'claude').length, 1);
  assert.equal(e.calls.filter(x => x.args[1] === 'enable').length, 1);
  assert.equal(e.calls.some(x => x.args.includes('disable')), false);
  assert.deepEqual(e.writes, []);
});

test('unchanged settings are reported accurately and an explicit request cannot silently skip missing harnesses', async () => {
  const e = fixture(), messages = [];
  e.out = message => messages.push(message);
  await setupNativeSessions({ nonInteractive: true }, e, plan);
  assert.match(messages.join('\n'), /settings were left unchanged/);
  await assert.rejects(setupNativeSessions({ nativeSessionsHumanCid: cid }, e, { ...plan, integrations: ['fleet'] }), /no Claude Code or Codex/);
  assert.deepEqual(e.calls, []);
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
