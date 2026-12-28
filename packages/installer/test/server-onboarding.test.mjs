import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync, readdirSync, statSync, chmodSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { createServerOnboarding, retainedCredentialRefused } from '../lib/server-onboarding.mjs';

const P = 'p'.repeat(64);
// listIdentities rows of a daemon with principal identities.
const id = name => createHash('sha256').update(name).digest('hex').slice(0, 32);
const row = (name, over = {}) => ({ id: id(name), name, type: 'application', principal: 'default', principalCid: P, exposed: false, temporary: false, ...over });
const messenger = row('messenger');
const created = (over = {}) => ({ info: { id: messenger.id, name: messenger.name, type: 'application', principal: 'default', principalCid: P, ...over } });

function fixture(t, rows = [[]]) {
  const root = mkdtempSync(join(tmpdir(), 'ours-server-onboarding-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const record = { root, workDir: join(root, 'runtime'), configPath: join(root, 'config.json'), schema: 2, mode: 'packages', port: 3050, instanceId: '12345678-1234-1234-1234-123456789abc' };
  const calls = [], messages = [];
  const effects = {
    out: message => messages.push(message), readManagedClientProfile: () => null,
    async run(command, args, options) { calls.push({ command, args, options }); return { stdout: JSON.stringify(rows.shift()) }; },
    async serverAccess(selected, operation, options) { calls.push({ selected, operation, options }); assert.equal(existsSync(options.output), false); writeFileSync(options.output, 'issued-client-secret\n', { mode: 0o600 }); },
  };
  const deps = {
    compose: async (selected, args) => { calls.push({ selected, args }); return { stdout: JSON.stringify(rows.shift()) }; },
    localEnv: selected => ({ OURS_CONFIG: selected.configPath, OURS_DAEMON_ID: selected.instanceId }),
    bin: (selected, name) => join(selected.workDir, 'node_modules/.bin', name),
  };
  return { root, record, calls, messages, effects, deps, helper: () => createServerOnboarding(effects, deps) };
}
test('an existing permanent identity of the default principal is the Messenger identity, without creation', async t => {
  const f = fixture(t, [[messenger, row('planner', { type: 'agent' })]]);
  assert.deepEqual(await f.helper().serverEnsureMessengerIdentity(f.record, 'messenger'), { name: 'messenger', cid: P, agentId: id('messenger'), created: false });
  assert.equal(f.calls.length, 1); assert.equal(JSON.parse(f.calls[0].args.at(-1)).operation, 'list');
  assert.match(f.messages.join('\n'), /Retained your Messenger identity/);
});
test('an existing identity of any actor type is retained as it is; the type is never changed', async t => {
  const f = fixture(t, [[row('Ada Lovelace', { type: 'human' })]]);
  assert.deepEqual(await f.helper().serverEnsureMessengerIdentity(f.record, 'Ada Lovelace'), { name: 'Ada Lovelace', cid: P, agentId: id('Ada Lovelace'), created: false });
  assert.equal(f.calls.length, 1);
});
test('a missing Messenger identity is created as an application in the default principal and reread', async t => {
  const f = fixture(t, [[], created(), [messenger]]);
  assert.deepEqual(await f.helper().serverEnsureMessengerIdentity(f.record, 'messenger'), { name: 'messenger', cid: P, agentId: id('messenger'), created: true });
  const call = f.calls[1];
  assert.equal(call.command, process.execPath);
  assert.deepEqual(call.args.slice(0, 2), ['--input-type=module', '-e']);
  const selection = JSON.parse(call.args.at(-1));
  assert.deepEqual([selection.operation, selection.name, selection.type, selection.principal], ['create', 'messenger', 'application', undefined]);
  assert.match(f.messages.join('\n'), /Your Messenger identity is ready/);
  assert.equal(selection.endpoint, 'http://127.0.0.1:3050');
  assert.equal(selection.instanceId, f.record.instanceId);
  assert.equal(selection.credentialPath, join(f.root, 'storage/state/daemon/daemon-token'));
  assert.equal(selection.anchor, join(f.record.workDir, 'package.json'));
  assert.equal(selection.leaseToken, undefined); assert.match(call.args[2], /leaseToken: randomUUID\(\)/);
  assert.equal(call.options.sensitive, true);
  assert.match(call.args[2], /createIdentity\(\{ name: selection.name, type: selection.type, bio: '' \}\)/);
  assert.doesNotMatch(call.args[2], /createRootIdentity|skipIfRootExists|exposeLocal|localAutoAccept|chooseIdentity/);
  assert.match(call.args[2], /releaseLease/); assert.match(call.args[2], /env: \{\}/);
  assert.equal(call.options.env.OURS_DAEMON_ID, f.record.instanceId);
  assert.equal(JSON.parse(f.calls[2].args.at(-1)).operation, 'list');
});
test('Docker identity operations execute inside the running daemon container', async t => {
  const f = fixture(t, [[messenger]]); f.record.mode = 'docker';
  await f.helper().serverEnsureMessengerIdentity(f.record, 'messenger');
  assert.deepEqual(f.calls[0].args.slice(0, 5), ['exec', '-T', 'daemon', 'node', '--input-type=module']);
  const selection = JSON.parse(f.calls[0].args.at(-1));
  assert.equal(selection.endpoint, 'http://127.0.0.1:3050');
  assert.equal(selection.credentialPath, '/var/lib/ours/daemon-token');
  assert.equal(selection.instanceId, f.record.instanceId);
  assert.equal(selection.anchor, '/opt/ours/package.json');
});
for (const name of ['', '../Ada', 'contact-book', 'root.json', 'e\u0301', 'a'.repeat(65)]) test('invalid Messenger identity name fails before owner effects: ' + JSON.stringify(name), async t => {
  const f = fixture(t); await assert.rejects(f.helper().serverEnsureMessengerIdentity(f.record, name), /identity name/i); assert.equal(f.calls.length, 0);
});
for (const [label, taken] of [['a temporary identity', row('messenger', { temporary: true })], ['an identity of another principal', row('messenger', { principal: 'secure', principalCid: 'q'.repeat(64) })]])
  test('a Messenger name used by ' + label + ' is refused without mutation', async t => {
    const f = fixture(t, [[taken]]);
    await assert.rejects(f.helper().serverEnsureMessengerIdentity(f.record, 'messenger'), /already used/); assert.equal(f.calls.length, 1);
  });
for (const [label, rows] of [['an object', { identities: [] }], ['a root/role tree row', [{ name: 'Human', cid: P, kind: 'root', temp: null }]], ['a row without principal CID', [row('x', { principalCid: undefined })]], ['a row without lifetime', [row('x', { temporary: undefined })]]])
  test('a malformed identity list never triggers identity creation: ' + label, async t => {
    const f = fixture(t, [rows]); await assert.rejects(f.helper().serverEnsureMessengerIdentity(f.record, 'messenger'), /identity list/i); assert.equal(f.calls.length, 1);
  });
for (const [label, result, after] of [
  ['the result names another principal CID', created({ principalCid: 'q'.repeat(64) }), [messenger]],
  ['the result names another identity', created({ id: id('other') }), [messenger]],
  ['the reread list lacks it', created(), []],
  ['the reread list shows it temporary', created(), [row('messenger', { temporary: true })]],
]) test('creation is not accepted when ' + label, async t => {
  const f = fixture(t, [[], result, after]);
  await assert.rejects(f.helper().serverEnsureMessengerIdentity(f.record, 'messenger'), /without a usable identity/);
});
test('a concurrent creator of the same name is accepted only when the reread list shows a usable identity', async t => {
  const winner = fixture(t, [[], { onboardingError: 'NAME_TAKEN' }, [messenger]]);
  assert.deepEqual(await winner.helper().serverEnsureMessengerIdentity(winner.record, 'messenger'), { name: 'messenger', cid: P, agentId: id('messenger'), created: false });
  const temporary = fixture(t, [[], { onboardingError: 'NAME_TAKEN' }, [row('messenger', { temporary: true })]]);
  await assert.rejects(temporary.helper().serverEnsureMessengerIdentity(temporary.record, 'messenger'), /already used/);
  const absent = fixture(t, [[], { onboardingError: 'NAME_TAKEN' }, []]);
  await assert.rejects(absent.helper().serverEnsureMessengerIdentity(absent.record, 'messenger'), error => error.code === 'NAME_TAKEN');
});
test('permission and lifecycle failures never trigger a reread or retry', async t => {
  for (const code of ['UNAUTHORIZED', 'BINDING_REASSIGNED', 'INVALID_ACTOR_TYPE', 'LEASE_RELEASE_INCOMPLETE', 'OWNER_OPERATION_FAILED']) {
    const f = fixture(t, [[], { onboardingError: code }]);
    await assert.rejects(f.helper().serverEnsureMessengerIdentity(f.record, 'messenger'), error => error.code === code);
    assert.equal(f.calls.length, 2);
  }
});
test('the default principal CID is read from the principal list', async t => {
  const f = fixture(t, [[{ handle: 'secure', name: 'me@home', cid: 'q'.repeat(64), routable: true, identities: 1 }, { handle: 'default', name: 'me@home', cid: P, routable: false, identities: 0 }]]);
  assert.equal(await f.helper().serverDefaultPrincipal(f.record), P);
  assert.equal(JSON.parse(f.calls[0].args.at(-1)).operation, 'principals');
  assert.match(f.calls[0].args[2], /client\.listPrincipals\(\)/);
  for (const rows of [[], [{ handle: 'secure', name: 'me@home', cid: P }], Array(2).fill({ handle: 'default', name: 'me@home', cid: P }), [{ handle: 'default', name: 'me@home' }], { principals: [] }]) {
    const bad = fixture(t, [rows]);
    await assert.rejects(bad.helper().serverDefaultPrincipal(bad.record), /principal list/);
  }
});
test('the principal is found by its handle; its name is the one contacts see', async t => {
  const rows = [{ handle: 'other', name: 'default', cid: 'q'.repeat(64) }, { handle: 'default', name: 'vitaly@macbook', cid: P }];
  assert.equal(await fixture(t, [rows]).helper().serverPrincipalName(fixture(t).record), 'vitaly@macbook');
});
test('a renamed Messenger identity is kept by its agent ID, also when its first name is free or taken', async t => {
  for (const other of [[], [row('messenger', { id: id('newcomer') })]]) {
    const f = fixture(t, [[...other, { ...messenger, name: 'Chats' }]]);
    Object.assign(f.record, { messengerIdentity: 'messenger', messengerAgentId: messenger.id });
    assert.deepEqual(await f.helper().serverEnsureMessengerIdentity(f.record, 'messenger'), { name: 'messenger', cid: P, agentId: messenger.id, created: false });
    assert.equal(f.calls.length, 1);
  }
});
test('explicit Messenger recovery verifies an existing permanent identity of the given principal without creation', async t => {
  for (const [rows, expected] of [
    [[messenger], { name: 'messenger', cid: P, agentId: id('messenger') }],
    [[row('messenger', { principalCid: 'q'.repeat(64) })], null],
    [[row('messenger', { temporary: true })], null],
    [[], null],
  ]) {
    const f = fixture(t, [rows]);
    assert.deepEqual(await f.helper().serverVerifyMessengerIdentity(f.record, id('messenger'), P), expected);
    assert.ok(f.calls.every(c => JSON.parse(c.args.at(-1)).operation === 'list'));
  }
});
test('ordinary setup refuses a pending reset before contacting the owner; explicit recovery may proceed', async t => {
  const f = fixture(t, [[messenger]]);
  f.record.daemonResetRecovery = { version: 1, phase: 'pending', originalPrincipalCid: P, bindings: {} };
  await assert.rejects(f.helper().serverEnsureMessengerIdentity(f.record, 'messenger'), /server recover/);
  assert.equal(f.calls.length, 0);
  assert.deepEqual(await f.helper().serverEnsureMessengerIdentity(f.record, 'messenger', { recover: true }), { name: 'messenger', cid: P, agentId: id('messenger'), created: false });
});
test('the identity script releases its lease once, reports an incomplete release, and keeps the first failure', async t => {
  const f = fixture(t, [[messenger]]); await f.helper().serverListIdentities(f.record);
  const script = f.calls[0].args[2];
  // Run the script's own lease handling against stand-in clients; only the client import is replaced.
  const body = script.slice(script.indexOf('let output, released = false;')).replace('process.stdout.write(JSON.stringify(output));', 'return output;');
  const run = (client, selection) => new (Object.getPrototypeOf(async function () {}).constructor)('client', 'selection', body)(client, selection);
  const client = over => { const calls = []; return { calls, listIdentities: async () => { calls.push('list'); return [messenger]; }, releaseLease: async () => { calls.push('release'); return { released: 1, failed: 0 }; }, close: async () => { calls.push('close'); }, ...over(calls) }; };
  let c = client(() => ({}));
  assert.deepEqual(await run(c, { operation: 'list' }), [messenger]); assert.deepEqual(c.calls, ['list', 'release', 'close']);
  c = client(calls => ({ releaseLease: async () => { calls.push('release'); return { released: 0, failed: 1 }; } }));
  assert.deepEqual(await run(c, { operation: 'list' }), { onboardingError: 'LEASE_RELEASE_INCOMPLETE' }); assert.deepEqual(c.calls, ['list', 'release', 'close']);
  c = client(calls => ({ releaseLease: async () => { calls.push('release'); throw Object.assign(Error('refused'), { code: 'RELEASE_REFUSED' }); } }));
  assert.deepEqual(await run(c, { operation: 'list' }), { onboardingError: 'RELEASE_REFUSED' }); assert.deepEqual(c.calls, ['list', 'release', 'close']);
  c = client(calls => ({ listIdentities: async () => { calls.push('list'); throw Object.assign(Error('down'), { code: 'DAEMON_DOWN' }); }, releaseLease: async () => { calls.push('release'); throw Error('refused'); } }));
  assert.deepEqual(await run(c, { operation: 'list' }), { onboardingError: 'DAEMON_DOWN' }); assert.deepEqual(c.calls, ['list', 'release', 'close']);
});
test('client handoff atomically publishes private profile and a separately issued credential', async t => {
  const f = fixture(t), settings = join(f.root, 'fleet.json'); writeFileSync(settings, '{}');
  const result = await f.helper().prepareLocalClient(f.record, ['codex', 'fleet'], settings);
  assert.equal(f.calls.length, 1); assert.equal(f.calls[0].operation, 'access-issue');
  assert.equal(readFileSync(result.profile.credentialPath, 'utf8'), 'issued-client-secret\n');
  assert.deepEqual(JSON.parse(readFileSync(result.configPath)), result.profile);
  assert.equal(result.profile.endpoint, 'http://127.0.0.1:3050'); assert.equal(result.profile.expectedInstanceId, f.record.instanceId);
  assert.deepEqual(result.profile.installer, { integrations: ['codex', 'fleet'], fleetSettingsPath: settings });
  assert.equal(statSync(result.configPath).mode & 0o777, 0o600); assert.equal(statSync(result.profile.credentialPath).mode & 0o777, 0o600);
  assert.equal(f.messages.join('\n').includes('issued-client-secret'), false);
  assert.equal(readdirSync(join(f.root, 'client')).some(name => name.startsWith('.pending-')), false);
});
test('managed client selecting another server refuses before credential issuance', async t => {
  const f = fixture(t); f.effects.readManagedClientProfile = () => ({ endpoint: 'http://elsewhere:3050', expectedInstanceId: f.record.instanceId });
  await assert.rejects(f.helper().prepareLocalClient(f.record, ['codex']), /another server/i); assert.equal(f.calls.length, 0); assert.equal(existsSync(join(f.root, 'client')), false);
});
test('failed issuance leaves prior handoff unchanged and publishes nothing new', async t => {
  const f = fixture(t), prior = await f.helper().prepareLocalClient(f.record, ['codex']);
  const before = readFileSync(prior.configPath, 'utf8');
  f.effects.serverAccess = async () => { throw Error('fixture failure with sensitive diagnostic'); };
  await assert.rejects(f.helper().prepareLocalClient(f.record, ['claude-code']), /credential issuance failed/i);
  assert.equal(readFileSync(prior.configPath, 'utf8'), before); assert.equal(readdirSync(join(f.root, 'client')).length, 1);
});
test('issued credentials accept ordinary readable modes', async t => {
  const f = fixture(t); f.effects.serverAccess = async (_, __, { output }) => { writeFileSync(output, 'secret'); chmodSync(output, 0o644); };
  const handoff = await f.helper().prepareLocalClient(f.record, ['codex']);
  assert.ok(handoff.configPath);
  assert.equal(readdirSync(join(f.root, 'client')).length, 1);
});
for (const integrations of [['unknown'], ['codex', 'codex']]) test('invalid client selection fails before any issuance: ' + JSON.stringify(integrations), async t => {
  const f = fixture(t); await assert.rejects(f.helper().prepareLocalClient(f.record, integrations), /integrations/i); assert.equal(f.calls.length, 0);
});
test('CLI-only workspace handoff issues a private profile without harness integrations', async t => {
  const f = fixture(t), result=await f.helper().prepareLocalClient(f.record, []);
  assert.deepEqual(result.profile.installer.integrations, []);
  assert.equal(f.calls.length, 1);
  assert.equal(statSync(result.profile.credentialPath).mode & 0o777, 0o600);
});

test('gateway handoff derives daemon prefix and retains existing managed credential on rerun', async t => {
  const f = fixture(t);
  f.record.mode = 'docker'; f.record.gateway = { version: 1 };
  // A runtime without the notification service has no producer credential to hand over.
  f.deps.compose = async () => ({ code: 1, stdout: '' });
  const first = await f.helper().prepareLocalClient(f.record, ['fleet']);
  assert.equal(existsSync(join(dirname(first.configPath), 'notifications-producer.json')), false);
  assert.equal(first.profile.serverUrl, 'http://127.0.0.1:3050');
  assert.equal(first.profile.endpoint, 'http://127.0.0.1:3050/daemon');
  f.effects.readManagedClientProfile = () => first.profile;
  const second = await f.helper().prepareLocalClient(f.record, ['fleet', 'codex']);
  assert.equal(f.calls.length, 1, 'reruns must not issue another credential');
  assert.equal(second.profile.credentialPath, first.profile.credentialPath);
  assert.deepEqual(second.profile.installer.integrations, ['fleet', 'codex']);
  assert.equal(readFileSync(first.profile.credentialPath, 'utf8'), 'issued-client-secret\n');
});

test('gateway handoff binds the Fleet notification producer credential to this server', async t => {
  const f = fixture(t);
  f.record.mode = 'docker'; f.record.gateway = { version: 1 };
  const token = 'n'.repeat(43), seen = [];
  f.deps.compose = async (_selected, args, options) => { seen.push({ args, options }); return { code: 0, stdout: token }; };
  const result = await f.helper().prepareLocalClient(f.record, ['fleet']);
  assert.deepEqual(seen[0].args, ['run', '--rm', '--no-deps', '-T', '--entrypoint', 'cat', 'messenger', '/var/lib/ours-notifications/fleet-producer']);
  assert.equal(seen[0].options.sensitive, true);
  const path = join(dirname(result.configPath), 'notifications-producer.json');
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { schema: 1, serverUrl: 'http://127.0.0.1:3050', expectedInstanceId: f.record.instanceId, token });
  f.deps.compose = async () => ({ code: 0, stdout: 'short' });
  f.effects.readManagedClientProfile = () => result.profile;
  await assert.rejects(f.helper().prepareLocalClient(f.record, ['fleet']), /producer credential is invalid/);
});

test('Messenger profile handoff preserves a retained profile byte for byte through the executed helper', async t => {
  const { createServer } = await import('node:http');
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const exec = promisify(execFile);
  const f=fixture(t),cid='a'.repeat(64),original=JSON.stringify({name:'Existing',surname:'Human'}),profilePath=join(f.root,'profile.json');
  writeFileSync(profilePath,original,{mode:0o600});
  const { installationPaths }=await import('../lib/plan.mjs');
  const credential=installationPaths(f.record).credentials.messenger;
  const { dirname }=await import('node:path');
  const { mkdirSync }=await import('node:fs');mkdirSync(dirname(credential),{recursive:true,mode:0o700});writeFileSync(credential,'fixture-token',{mode:0o600});
  const calls=[];
  const server=createServer((req,res)=>{
    calls.push(req.method+' '+req.url);assert.equal(req.headers['x-ours-api-token'],'fixture-token');
    assert.equal(req.method,'GET','existing profile must never be rewritten');assert.equal(req.url,'/api/identity');
    res.setHeader('Content-Type','application/json');res.end(JSON.stringify({cid,name:'messenger',humanProfile:JSON.parse(readFileSync(profilePath,'utf8'))}));
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>new Promise(resolve=>server.close(resolve)));
  f.record.messengerPort=server.address().port;
  f.effects.run=async (command,args,options)=>{const result=await exec(command,args,{env:{...process.env,...options.env}});return {code:0,stdout:result.stdout};};
  await f.helper().serverEnsureHumanProfile(f.record,{name:'Requested',surname:'Replacement'});
  assert.deepEqual(calls,['GET /api/identity']);assert.equal(readFileSync(profilePath,'utf8'),original);
  assert.equal(f.calls.length,0,'no daemon identity operation, credential issuance or Compose mutation');
});

test('Messenger profile handoff uses the gateway origin for a Docker gateway installation', async t => {
  const f=fixture(t);Object.assign(f.record,{mode:'docker',gateway:{version:1},port:3057,messengerPort:8421});
  const selections=[];
  f.deps.compose=async (selected,args)=>{assert.deepEqual(args.slice(0,4),['exec','-T','messenger','node']);selections.push(JSON.parse(args.at(-1)));return {code:0,stdout:'Messenger Name and Surname initialized.'};};
  await f.helper().serverEnsureHumanProfile(f.record,{name:'Ada',surname:'Lovelace'});
  assert.equal(selections.length,1);
  assert.equal(selections[0].origin,'http://127.0.0.1:3057','mutations carry the origin Messenger is configured with');
  assert.equal(selections[0].base,'http://127.0.0.1:8420','requests stay on the container-local Messenger port');
  f.record.gateway={version:1,serverUrl:'https://ours.example.test/team'};
  await f.helper().serverEnsureHumanProfile(f.record,{name:'Ada',surname:'Lovelace'});
  assert.equal(selections[1].origin,'https://ours.example.test');
});

test('a saved credential counts as refused only when this server answers 401 or 403', async t => {
  const root = mkdtempSync(join(tmpdir(), 'ours-refused-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const credentialPath = join(root, 'credential');
  writeFileSync(credentialPath, 'saved-token\n', { mode: 0o600 });
  const profile = { endpoint: 'http://127.0.0.1:3050/daemon', credentialPath };
  const seen = [];
  const answer = status => async (url, init) => { seen.push([url, init.headers['x-ours-api-token']]); return { status }; };
  assert.equal(await retainedCredentialRefused(profile, { fetchImpl: answer(401) }), true);
  assert.equal(await retainedCredentialRefused(profile, { fetchImpl: answer(403) }), true);
  assert.deepEqual(seen[0], ['http://127.0.0.1:3050/daemon/version', 'saved-token']);
  for (const status of [200, 404, 500, 502]) assert.equal(await retainedCredentialRefused(profile, { fetchImpl: answer(status) }), false, String(status));
  assert.equal(await retainedCredentialRefused(profile, { fetchImpl: async () => { throw new Error('ECONNREFUSED'); } }), false, 'unreachable is not proof');
  assert.equal(await retainedCredentialRefused({ ...profile, credentialPath: join(root, 'absent') }, { fetchImpl: answer(401) }), false);
});

test('a rerun replaces a saved credential this server refuses, and keeps one it accepts', async t => {
  const f = fixture(t);
  const first = await f.helper().prepareLocalClient(f.record, ['codex']);
  f.effects.readManagedClientProfile = () => JSON.parse(readFileSync(first.configPath, 'utf8'));
  f.effects.credentialRefused = async () => false;
  const kept = await f.helper().prepareLocalClient(f.record, ['codex']);
  assert.equal(kept.profile.credentialPath, first.profile.credentialPath);
  assert.equal(f.calls.filter(c => c.operation === 'access-issue').length, 1);
  f.effects.credentialRefused = async profile => { assert.equal(profile.credentialPath, first.profile.credentialPath); return true; };
  const replaced = await f.helper().prepareLocalClient(f.record, ['codex']);
  assert.notEqual(replaced.profile.credentialPath, first.profile.credentialPath);
  assert.equal(f.calls.filter(c => c.operation === 'access-issue').length, 2);
  assert.match(f.messages.join('\n'), /no longer accepted/);
});

