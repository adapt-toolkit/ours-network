import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { hostname, userInfo } from 'node:os';
import { hostPrincipalName } from '../lib/principal-name.mjs';
import { networkEffects } from '../lib/effects.mjs';

test('the principal name is username@host, with only the first part of the host name', () => {
  assert.equal(hostPrincipalName('vitaly', 'macbook'), 'vitaly@macbook');
  assert.equal(hostPrincipalName('vitaly', 'macbook.local.example.net'), 'vitaly@macbook');
  assert.equal(hostPrincipalName(), hostPrincipalName(userInfo().username, hostname()));
});
test('unsuitable characters are dropped, a long name is cut, and one missing part is left out', () => {
  assert.equal(hostPrincipalName('DOMAIN\\vit/aly\n', 'mac\u200bbook'), 'DOMAINvitaly@macbook');
  assert.equal([...hostPrincipalName('v'.repeat(70), 'host')].length, 64);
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
