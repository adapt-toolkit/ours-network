import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { hostPrincipalName, principalNameNote, validPrincipalName } from '../lib/principal-name.mjs';
import { validateInstallation, installationPaths } from '../lib/plan.mjs';
import { parseSetupArgs } from '../lib/setup-options.mjs';
import { networkEffects } from '../lib/effects.mjs';

test('the principal name is username@host, with only the first part of the host name', () => {
  assert.equal(hostPrincipalName('vitaly', 'macbook'), 'vitaly@macbook');
  assert.equal(hostPrincipalName('vitaly', 'macbook.local.example.net'), 'vitaly@macbook');
  assert.equal(hostPrincipalName(), hostPrincipalName(userInfo().username, hostname()));
});
test('one missing part is left out, and control characters never reach a service file', () => {
  assert.equal(hostPrincipalName('vit\naly\0', ' macbook\r'), 'vitaly@macbook');
  assert.equal(hostPrincipalName('', 'macbook'), 'macbook');
  assert.equal(hostPrincipalName('vitaly', ''), 'vitaly');
  assert.equal(hostPrincipalName('', ''), '');
});
test('every daemon start gets the name of the host, not of the container', async () => {
  const compose = readFileSync(new URL('../assets/docker-compose.yaml', import.meta.url), 'utf8');
  const owner = compose.slice(compose.indexOf('x-owner-environment:'), compose.indexOf('x-owner-volumes:'));
  assert.match(owner, /OURS_PRINCIPAL_NAME: "\$\{OURS_PRINCIPAL_NAME:-\}"/);
  assert.match(compose.slice(compose.indexOf('\n  daemon:\n')), /^\n  daemon:\n[\s\S]*?environment:[\s\S]*?\*owner-environment/);
  const calls = [];
  const effects = networkEffects({ home: '/tmp', env: {}, platform: { platform: 'linux' }, out() {},
    run: async (command, args, options) => { calls.push({ args, env: options?.env }); return { code: 0, stdout: '' }; } });
  const record = { schema: 2, mode: 'docker', root: '/srv/ours', workDir: '/srv/ours/runtime', project: 'ours-fixture', port: 3050,
    instanceId: '12345678-1234-1234-1234-123456789abc', services: ['daemon'] };
  await effects.serverLifecycle(record, 'status').catch(() => {});
  assert.ok(calls.length && calls.every(call => call.env.OURS_PRINCIPAL_NAME === hostPrincipalName()));
});

const daemonNames = async record => {
  const calls = [];
  const effects = networkEffects({ home: '/tmp', env: {}, platform: { platform: 'linux' }, out() {}, exists: () => false,
    run: async (command, args, options) => { calls.push(options?.env?.OURS_PRINCIPAL_NAME); return { code: 0, stdout: '' }; } });
  await effects.serverLifecycle(record, 'status').catch(() => {});
  return [...new Set(calls.filter(name => name !== undefined))];
};
for (const mode of ['docker', 'packages']) test(`a chosen name reaches every ${mode} daemon start instead of the names of this computer`, async () => {
  const root = '/srv/ours';
  const record = { schema: 2, mode, root, workDir: root + '/runtime', configPath: installationPaths({ schema: 2, root }).config, sourcesPath: root + '/sources.json',
    project: 'ours-fixture', port: 3050, instanceId: '12345678-1234-1234-1234-123456789abc', services: ['daemon'] };
  assert.deepEqual(await daemonNames(record), [hostPrincipalName()]);
  assert.deepEqual(await daemonNames({ ...record, principalName: 'alex@laptop' }), ['alex@laptop']);
});
test('a new installation keeps the chosen name with it, and a damaged one is refused', () => {
  const effects = networkEffects({ home: '/tmp', env: {}, platform: { platform: 'linux' }, out() {} });
  const root = '/tmp/ours-principal-name-does-not-exist';
  const record = effects.newInstallation(root, 'docker', { principalName: 'alex@laptop' });
  assert.equal(record.principalName, 'alex@laptop');
  assert.equal(validateInstallation(record, root), record);
  assert.equal('principalName' in effects.newInstallation(root, 'docker', {}), false);
  for (const principalName of ['', 'a/b', 'a\nb', 7, null]) assert.throws(() => validateInstallation({ ...record, principalName }, root), /Invalid or conflicting/);
});
test('the option takes exactly one usable name and refuses anything else before a change', () => {
  const base = ['all', 'install', '--mode', 'docker', '--state-dir', '/srv/ours', '--integrations', 'none'];
  assert.equal(parseSetupArgs([...base, '--principal-name', 'alex@laptop'], { home: '/home/me' }).principalName, 'alex@laptop');
  assert.equal(parseSetupArgs([...base, '--principal-name=alex@laptop'], { home: '/home/me' }).principalName, 'alex@laptop');
  assert.equal(parseSetupArgs(base, { home: '/home/me' }).principalName, undefined);
  for (const value of [' alex', 'a/b', 'a\\b', '..', 'x'.repeat(65), 'a\u202eb']) assert.throws(() => parseSetupArgs([...base, '--principal-name', value], { home: '/home/me' }), /--principal-name/);
  assert.throws(() => parseSetupArgs([...base, '--principal-name'], { home: '/home/me' }), /requires a value/);
  assert.throws(() => parseSetupArgs([...base, '--principal-name', 'a@b', '--principal-name', 'c@d'], { home: '/home/me' }), /Duplicate/);
  assert.throws(() => parseSetupArgs(['client', '--config', '/p.json', '--integrations', 'none', '--principal-name', 'a@b'], { home: '/home/me' }), /only valid for server/);
  for (const value of [undefined, null, 7, {}, ['a@b']]) assert.equal(validPrincipalName(value), false);
});
test('a name that already exists is kept and both are named', () => {
  assert.equal(principalNameNote('alex@laptop', 'alex@laptop'), null);
  assert.equal(principalNameNote('me@omarchy', undefined), null);
  assert.match(principalNameNote('me@omarchy', 'alex@laptop'), /already named me@omarchy.*alex@laptop was not used.*identities were kept/);
});
test('a new native installation creates its principal with the chosen name before the service, which carries no name', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ours-principal-'));
  try {
    const root = join(home, 'ours'), state = installationPaths({ schema: 2, root }).daemon;
    const record = { schema: 2, mode: 'packages', root, workDir: join(root, 'runtime'), configPath: installationPaths({ schema: 2, root }).config, sourcesPath: join(root, 'sources.json'),
      project: 'ours-fixture', port: 3050, instanceId: '12345678-1234-1234-1234-123456789abc', services: ['daemon'], principalName: 'alex@laptop' };
    mkdirSync(state, { recursive: true });
    const start = async record => {
      const steps = [];
      const effects = networkEffects({ home, env: {}, platform: { platform: 'linux' }, out() {}, run: async (_command, args, options) => {
        const step = ['install-service', 'start', 'stop'].find(name => args.includes(name));
        if (step) steps.push([step, options?.env?.OURS_PRINCIPAL_NAME]);
        if (step === 'install-service') throw new Error('end of this test'); // before the wait for a real daemon
        return { code: 0, stdout: '' };
      } });
      await assert.rejects(effects.serverLifecycle(record, 'start', ['daemon']), /not ready/);
      return steps;
    };
    assert.deepEqual(await start(record), [['start', 'alex@laptop'], ['stop', 'alex@laptop'], ['install-service', 'alex@laptop']]);
    writeFileSync(join(state, 'principals.json'), '{}');
    assert.deepEqual(await start(record), [['install-service', 'alex@laptop']], 'a principal that exists is not started an extra time');
    rmSync(join(state, 'principals.json'));
    const { principalName: _, ...unnamed } = record;
    assert.deepEqual(await start(unnamed), [['install-service', hostPrincipalName()]]);
  } finally { rmSync(home, { recursive: true, force: true }); }
});
