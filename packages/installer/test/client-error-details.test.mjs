import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { parseSetupArgs } from '../lib/setup-options.mjs';
import { runClientCommand } from '../lib/orchestrate.mjs';
import { fx } from './fake-effects.mjs';

function fixture(status = 'ok') {
  const path = '/home/me/.ours-client/profile.json', sourcesPath = '/home/me/.ours-client/sources.json';
  const profile = { serverUrl: 'http://server:3050', endpoint: 'http://server:3050/daemon', expectedInstanceId: '12345678-1234-1234-1234-123456789abc', credentialPath: '/home/me/.ours-client/credential', installer: { sourcesPath, integrations: ['codex'] } };
  const effects = fx({ harnesses: [{ name: 'codex', status, command: 'codex' }], json: { [path]: profile, [sourcesPath]: { packages: {} } } });
  effects.acquireClientPackages = async () => ({ localPackages: { codex: '/exact/codex' }, packages: {}, cliBin: '/exact/ours', fleetBin: '/exact/ours-fleet' });
  effects.realpath = () => '/exact/fleet/dist/cli.js';
  effects.prepareClientMarketplace = async () => '/private/marketplace';
  return { effects, path };
}
const finalOutput = effects => effects.recorder.out.join('\n').split('Client setup incomplete').at(-1);

// Interpret only our generated fixture command with the platform shell. The
// shell captures argv without invoking the installer or touching a profile.
function retryOptions(output) {
  const command = output.match(/re-run (ours-install client install[^\n]*)/)?.[1];
  assert(command, 'summary contains a complete retry command');
  const captured = execFileSync('/bin/sh', ['-c', `set -- ${command}; printf '%s\\0' "$@"`], { encoding: 'utf8' });
  return parseSetupArgs(captured.split('\0').slice(1, -1), { home: '/home/me' });
}

for (const [command, label] of [['marketplace', 'Register Codex marketplace'], ['add', 'Install Codex plugin']]) {
  test(`client summary preserves failed Codex ${command} step and actionable command`, async () => {
    const f = fixture();
    f.effects.run = async (_cmd, args) => {
      if (args[1] === command) throw new Error('Permission denied writing plugin registry');
      return { ok: true, code: 0 };
    };
    assert.equal(await runClientCommand({ operation: 'install' }, f.effects), 2);
    const output = finalOutput(f.effects);
    assert.match(output, new RegExp(label));
    assert.match(output, /Permission denied writing plugin registry/);
    assert.match(output, /Fix the reported command error/);
    const retry = retryOptions(output);
    assert.equal(retry.config, f.path);
    assert.deepEqual(retry.integrations, ['codex']);
    assert.equal(retry.sources, '/home/me/.ours-client/sources.json');
    assert.doesNotMatch(output, /Client setup complete/);
  });
}

for (const status of ['absent', 'alias', 'unsafe']) {
  test(`client summary explains ${status} Codex without inventing a command failure`, async () => {
    const f = fixture(status);
    assert.equal(await runClientCommand({ operation: 'install' }, f.effects), 2);
    const output = finalOutput(f.effects);
    assert.match(output, status === 'absent' ? /Codex.*not found.*PATH/ : /Codex.*cannot.*automatically/);
    assert.match(output, /codex --version/);
    assert.match(output, /Saved profile and settings retained/);
    assert.doesNotMatch(output, /Permission denied|Server installation failed/);
  });
}

test('client diagnostics redact common credentials and strip terminal controls', async () => {
  const f = fixture();
  f.effects.run = async () => { throw new Error('\x1b[31mDenied Authorization: Bearer very-private-token apiToken=another-secret https://user:private-password@example.test/path\x1b[0m'); };
  assert.equal(await runClientCommand({ operation: 'install' }, f.effects), 2);
  const output = f.effects.recorder.out.join('\n');
  assert.doesNotMatch(output, /very-private-token|another-secret|private-password|\x1b/);
  assert.match(output, /redacted/);
});

test('retry retains all selected integrations and safely quotes saved paths', async () => {
  const f = fixture();
  const original = f.effects.importClientProfile;
  f.effects.importClientProfile = options => {
    const result = original(options);
    return { ...result, configPath: "/private/user's settings/profile.json", settings: { ...result.settings, sourcesPath: "/private/user's settings/sources.json" } };
  };
  f.effects.run = async () => { throw new Error('registration denied'); };
  assert.equal(await runClientCommand({ operation: 'install', integrations: ['codex', 'claude-code'] }, f.effects), 2);
  const output = finalOutput(f.effects);
  const retry = retryOptions(output);
  assert.deepEqual(retry.integrations, ['codex', 'claude-code']);
  assert.equal(retry.config, "/private/user's settings/profile.json");
  assert.equal(retry.sources, "/private/user's settings/sources.json");
});

for (const prepared of [true, false]) {
  test(`Fleet retry ${prepared ? 'parses with saved settings' : 'explains interactive configuration'}`, async () => {
    const f = fixture();
    const original = f.effects.importClientProfile;
    f.effects.importClientProfile = options => {
      const result = original(options);
      return { ...result, settings: { ...result.settings,
        fleetSettingsPath: prepared ? "/private/user's settings/fleet.json" : undefined } };
    };
    f.effects.acquireClientPackages = async () => { throw new Error('package acquisition denied'); };
    assert.equal(await runClientCommand({ operation: 'install', integrations: ['codex', 'fleet'] }, f.effects), 2);
    const output = f.effects.recorder.out.join('\n');
    if (prepared) {
      const retry = retryOptions(output);
      assert.deepEqual(retry.integrations, ['codex', 'fleet']);
      assert.equal(retry.fleetSettingsPath, "/private/user's settings/fleet.json");
      assert.equal(retry.config, f.path);
    } else {
      assert.match(output, /Run ours-install, choose Connect to an existing server/);
      assert.doesNotMatch(output, /re-run ours-install client install/);
    }
  });
}

test('a prepared local profile hands its notification producer credential to the client import', async () => {
  const prepared = '/private/ours/client/issued-1/profile.json', producer = '/private/ours/client/issued-1/notifications-producer.json';
  const base = fixture(), saved = base.effects.readManagedClientProfile();
  const f = { path: base.path, effects: fx({ harnesses: [{ name: 'codex', status: 'ok', command: 'codex' }],
    json: { [base.path]: saved, [prepared]: saved, [saved.installer.sourcesPath]: { packages: {} } } }) };
  f.effects.acquireClientPackages = base.effects.acquireClientPackages;
  f.effects.prepareClientMarketplace = base.effects.prepareClientMarketplace;
  const exists = f.effects.exists;
  f.effects.exists = path => path === producer || exists(path);
  const original = f.effects.importClientProfile, seen = [];
  f.effects.importClientProfile = options => { seen.push(options.notificationsProducerPath); return original(options); };
  await runClientCommand({ operation: 'install', config: prepared }, f.effects);
  // The saved default profile carries no producer beside it; only a prepared handoff does.
  await runClientCommand({ operation: 'install' }, f.effects);
  assert.deepEqual(seen, [producer, undefined]);
});

test('an update moves the Codex plugin source from an earlier download folder, and never replaces a foreign one', async () => {
  const runs = [];
  const moved = fixture();
  moved.effects.codexMarketplace = async () => ({ name: 'ours-codex-marketplace', marketplaceSource: { sourceType: 'local', source: `${moved.effects.home}/.ours-client-install/aaaaaaaaaaaaaaaa/marketplaces/codex` } });
  moved.effects.run = async (cmd, args) => { runs.push([cmd, ...args].join(' ')); return { ok: true, code: 0, stdout: '' }; };
  assert.equal(await runClientCommand({ operation: 'install' }, moved.effects), 0);
  const codex = runs.filter(line => line.startsWith('codex plugin'));
  assert.deepEqual(codex.slice(0, 2), ['codex plugin marketplace remove ours-codex-marketplace', 'codex plugin marketplace add /private/marketplace']);

  const foreign = fixture();
  const foreignRuns = [];
  foreign.effects.codexMarketplace = async () => ({ name: 'ours-codex-marketplace', marketplaceSource: { sourceType: 'local', source: '/home/me/my-own-market' } });
  foreign.effects.run = async (cmd, args) => { foreignRuns.push([cmd, ...args].join(' ')); return { ok: true, code: 0 }; };
  assert.equal(await runClientCommand({ operation: 'install' }, foreign.effects), 2);
  assert.ok(!foreignRuns.some(line => line.startsWith('codex plugin marketplace')), foreignRuns.join('\n'));
  assert.match(foreign.effects.recorder.out.join('\n'), /did not create\. It was left unchanged/);
});

test('macOS Codex sharing that needs attention exits 0 and is named in the client or guided summary', async () => {
  for (const notes of [undefined, []]) {
    const f = fixture();
    f.effects.platform = { platform: 'darwin' }; f.effects.uid = 501;
    const written = new Map(), read = f.effects.readText;
    f.effects.writeJson = (path, text) => written.set(path, text);
    f.effects.readText = path => written.get(path) ?? read(path);
    f.effects.stat = path => f.effects.readText(path) === null ? null : { type: 'file', uid: 501 };
    f.effects.run = async (cmd, args) => {
      if (cmd === 'launchctl') return { ok: true, code: 125, stdout: '' };
      return { ok: true, code: 0, stdout: '' };
    };
    assert.equal(await runClientCommand({ operation: 'install', ...(notes ? { notes } : {}) }, f.effects), 0, f.effects.recorder.out.join('\n'));
    const output = f.effects.recorder.out.join('\n');
    assert.match(output, /Client setup complete, except Codex terminal sharing\./);
    assert.match(notes ? notes.join('\n') : output, /background service is not running yet.*launchctl bootstrap gui/);
  }
});
