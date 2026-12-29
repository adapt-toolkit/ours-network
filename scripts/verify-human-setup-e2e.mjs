/**
 * Run the packed installer exactly as the App's install command does, against
 * real Docker and the published component images. CI only: it installs into the
 * runner's home and starts containers.
 */
import * as fs from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import { verifyOwnerAdmission } from './verify-owner-admission.mjs';

if (process.env.CI !== 'true') throw new Error('Run this qualification in CI only');
const root = fs.mkdtempSync(join(tmpdir(), 'ours-human-setup-'));
const prefix = join(root, 'prefix'), stateDir = join(root, 'state');
const [packed] = JSON.parse(execFileSync('npm', ['pack', '--workspace', '@ours.network/install', '--pack-destination', root, '--json'], { encoding: 'utf8' }));
execFileSync('npm', ['install', '--global', '--prefix', prefix, join(root, packed.filename)], { stdio: 'inherit' });
// Same shape as a user whose npm global prefix is their own directory: the
// installer publishes its managed CLI beside itself.
fs.chmodSync(join(prefix, 'bin'), 0o755);
// A pull-request pack carries no published image descriptor (only release jobs add one), so
// the packed installer must be told explicitly to build; a released package never is.
const describedImages = spawnSync('tar', ['-tf', join(root, packed.filename), 'package/assets/images.json']).status === 0;
if (!describedImages) console.log('Packed installer has no published images.json: building server images locally (OURS_BUILD_LOCALLY=1).');
const env = { ...process.env, npm_config_prefix: prefix, PATH: `${join(prefix, 'bin')}:${process.env.PATH}`, ...(describedImages ? {} : { OURS_BUILD_LOCALLY: '1' }) };
const installer = join(prefix, 'bin', 'ours-install');
const readRecord = () => JSON.parse(fs.readFileSync(join(stateDir, 'installation.json'), 'utf8'));
/** Ask the running Messenger what it actually stored, with its own in-container credential. */
function messengerIdentity(record) {
  const script = `import { readFileSync } from 'node:fs';
const token = readFileSync('/credentials/messenger/daemon-token', 'utf8').trim();
const response = await fetch('http://127.0.0.1:8420/api/identity', { headers: { 'X-Ours-Api-Token': token }, redirect: 'error', signal: AbortSignal.timeout(15000) });
if (!response.ok) throw new Error('Messenger identity read failed (HTTP ' + response.status + ')');
const { agentId, name, principalCid, address, humanProfile } = await response.json();
process.stdout.write(JSON.stringify({ agentId, name, principalCid, address, humanProfile }));`;
  return JSON.parse(execFileSync('docker', ['exec', `${record.project}-messenger-1`, 'node', '--input-type=module', '-e', script], { encoding: 'utf8' }));
}
/** The daemon's own answers, read through the installed installer. */
async function daemon() {
  const { realEffects } = await import(pathToFileURL(join(prefix, 'lib/node_modules/@ours.network/install/lib/effects.mjs')).href);
  return realEffects({ out() {}, write() {} });
}
const args = ['--mode', 'docker', '--state-dir', stateDir, '--name', 'Ada', '--surname', 'Lovelace', '--principal-name', 'ada@laptop', '--integrations', 'fleet', '--disable-fleet-agents-setup'];
const install = label => {
  console.log(`\n=== ${label}: ours-install ${args.join(' ')}`);
  const result = spawnSync(installer, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env, maxBuffer: 64 * 1024 * 1024 });
  process.stdout.write(result.stdout); process.stderr.write(result.stderr);
  assert.equal(result.status, 0, `${label} exited ${result.status}`);
  return result.stdout + result.stderr;
};
const person = 'Ada Lovelace';
let failed = true;
try {
  const first = install('Fresh installation');
  assert.match(first, /Messenger Name and Surname initialized\./, 'fresh installation sets the Messenger profile');
  assert.match(first, /Requested install completed/);
  const record = readRecord();
  assert.equal(record.mode, 'docker'); assert.equal(record.gateway?.version, 1, 'fresh Docker installation runs behind the gateway');
  const stored = messengerIdentity(record);
  console.log('Messenger identity after fresh installation:', JSON.stringify(stored));
  assert.deepEqual({ name: stored.humanProfile?.name, surname: stored.humanProfile?.surname }, { name: 'Ada', surname: 'Lovelace' });
  assert.match(String(stored.principalCid), /^[0-9A-Fa-f]{64}$/);
  assert.match(String(stored.agentId), /^[0-9a-f]{32}$/, 'Messenger has a permanent agent ID');
  assert.equal(stored.address, `${stored.agentId}@${stored.principalCid}`, 'Messenger reports its full identity address');
  // The containers' daemon created its principal with the chosen name, not with a name of this runner.
  assert.equal(await (await daemon()).serverPrincipalName(record), 'ada@laptop');
  assert.equal(record.principalName, 'ada@laptop'); assert.match(first, /Workspace name: ada@laptop\./);
  // Messenger runs as an identity named after the person (actor type application) of the default principal; no root exists.
  const listed = await (await daemon()).serverListIdentities(record);
  assert.ok(listed.some(row => row.name === person && row.type === 'application' && row.principal === 'default' && row.address === stored.address), 'Messenger identity is in the default principal');
  // Supplied profile values are used without being echoed back.
  assert.doesNotMatch(first, /Ada Lovelace/);
  assert.doesNotMatch(first, /Human identity/); assert.match(first, /Your Messenger identity is ready\./);
  assert.equal(record.messengerIdentity, person); assert.equal(stored.name, person, 'Messenger is bound to the identity with this name');
  const again = install('Repeated installation');
  assert.match(again, /Retained Messenger Name and Surname\./, 'repeat keeps the stored profile, proving the first write reached Messenger');
  assert.doesNotMatch(again, /Messenger Name and Surname initialized\./);
  assert.equal(readRecord().instanceId, record.instanceId, 'repeat retains the installation');
  const retained = messengerIdentity(readRecord());
  assert.equal(retained.address, stored.address, 'repeat retains the same identity');
  assert.match(again, /Retained your Messenger identity\./); assert.doesNotMatch(again, /Creating your Messenger identity/);
  assert.equal(readRecord().messengerIdentity, person); assert.equal(retained.name, person);
  assert.equal(await (await daemon()).serverPrincipalName(readRecord()), 'ada@laptop', 'repeat retains the principal name');
  assert.deepEqual(retained.humanProfile, stored.humanProfile, 'repeat retains the stored profile');
  execFileSync(join(prefix, 'bin', 'ours-fleet'), ['setup-tunnel', '--help'], { env, stdio: 'inherit' });
  // The runner has no cloudflared: the installed Fleet must refuse before any workspace proof and say nothing was bound.
  const check = spawnSync(join(prefix, 'bin', 'ours-fleet'), ['setup-tunnel', '--check'], { env, encoding: 'utf8' });
  process.stdout.write(check.stdout); process.stderr.write(check.stderr);
  assert.notEqual(check.status, 0, 'prerequisite check fails on a host without the tunnel prerequisites');
  assert.match(check.stdout + check.stderr, /Nothing was changed and this host was not bound\./);
  const admitted = await verifyOwnerAdmission({ env, prefix, root, expectedAddress: retained.address });
  // The admitted identity is still the installation's choice afterwards.
  assert.equal(messengerIdentity(readRecord()).address, retained.address);
  console.log('Owner admission:', JSON.stringify(admitted));
  failed = false;
  console.log('HUMAN_SETUP_E2E_PASS: packed installer, real Docker gateway stack, Messenger stores the requested Name and Surname, identity and profile retained on repeat, installed Fleet offers setup-tunnel and its prerequisite check refuses an unprepared host, a room created by the installed Fleet seats that Messenger identity as its only active Owner. No tunnel, device link, task or browser exercised.');
} finally {
  if (fs.existsSync(join(stateDir, 'installation.json'))) {
    const record = readRecord();
    // Compose addresses an existing project by name; no interpolation of the installation's files is needed.
    const compose = extra => spawnSync('docker', ['compose', '--project-name', record.project, ...extra], { stdio: 'inherit' });
    if (failed) { compose(['ps', '--all']); compose(['logs', '--no-color', '--tail', '200']); }
    const down = compose(['down', '--volumes', '--remove-orphans']);
    const left = execFileSync('docker', ['ps', '--all', '--quiet', '--filter', `label=com.docker.compose.project=${record.project}`], { encoding: 'utf8' }).trim();
    if (!failed) { assert.equal(down.status, 0, 'test stack removed'); assert.equal(left, '', 'no test containers remain'); }
  }
}
