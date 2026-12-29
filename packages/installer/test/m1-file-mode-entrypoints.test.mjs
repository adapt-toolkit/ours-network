// Owner M1: public runtime/Quadlet entrypoints accept readable 0644/0664 files and
// 0755/0775 directories; only type/owner/link and content are judged, and access
// is not preflighted (real OS errors surface at use).
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const script = rel => fileURLToPath(new URL(`../assets/scripts/${rel}`, import.meta.url));
const temp = t => { const d = mkdtempSync(join(tmpdir(), 'ours-m1-')); t.after(() => rmSync(d, { recursive: true, force: true })); return d; };
const ID = '12345678-1234-1234-1234-123456789abc';

test('client-setup ensure-mcp-profile accepts a 0755/0775 profile directory and 0644/0664 profile', { skip: !process.getuid?.() }, t => {
  for (const [dirMode, fileMode] of [[0o755, 0o644], [0o775, 0o664]]) {
    const root = temp(t), dir = join(root, 'ours-mcp'), state = join(root, 'ours');
    mkdirSync(dir); mkdirSync(state); chmodSync(dir, dirMode);
    const run = () => spawnSync(process.execPath, [script('runtime/client-setup.mjs'), 'ensure-mcp-profile', dir, state, '3050'],
      { env: { ...process.env, OURS_DAEMON_ID: ID }, encoding: 'utf8' });
    const first = run();
    assert.equal(first.status, 0, first.stderr);
    chmodSync(join(dir, 'profile.json'), fileMode);
    const again = run();
    assert.equal(again.status, 0, again.stderr);
    assert.equal(JSON.parse(readFileSync(join(dir, 'profile.json'))).expectedInstanceId, ID);
  }
});

test('Quadlet service guard reads a 0644/0664 plan file and judges its content, not its mode', t => {
  for (const mode of [0o644, 0o664]) {
    const file = join(temp(t), 'plan.json');
    writeFileSync(file, JSON.stringify({ record: {} })); chmodSync(file, mode);
    const r = spawnSync(process.execPath, [script('quadlet/guard.mjs'), 'start', file], { encoding: 'utf8' });
    assert.notEqual(r.status, 0);
    assert.doesNotMatch(r.stderr, /unsafe service guard file/);
    assert.match(r.stderr, /incorrect rootless owner or executable/);
  }
});

test('runtime-common accepts 0644/0664 config/credential files and a 0755/0775/0555 state directory without access preflight', { skip: !process.getuid?.() }, async t => {
  const { jsonConfig, checkCredential, checkRuntime } = await import('../assets/scripts/runtime/runtime-common.mjs');
  for (const [dirMode, fileMode] of [[0o755, 0o644], [0o775, 0o664], [0o555, 0o644]]) {
    const root = temp(t), state = join(root, 'state'), config = join(root, 'config.json'), credential = join(root, 'token');
    mkdirSync(state); writeFileSync(config, '{"a":1}'); writeFileSync(credential, 'secret\n');
    chmodSync(config, fileMode); chmodSync(credential, fileMode); chmodSync(state, dirMode);
    try {
      assert.deepEqual(jsonConfig(config), { a: 1 });
      assert.doesNotThrow(() => checkCredential(credential));
      assert.doesNotThrow(() => checkRuntime(state, ID));
    } finally { chmodSync(state, 0o700); }
  }
});

test('retained-consumer inventory reads 0644/0664 metadata in 0755/0775 trees, also under a state root the runner may traverse but not list', { skip: !process.getuid?.() }, async t => {
  const { RETAINED_CONSUMER_INVENTORY } = await import('../lib/effects.mjs');
  const inventory = (root, ...services) => spawnSync(process.execPath, ['-e', RETAINED_CONSUMER_INVENTORY, root, ...services], { encoding: 'utf8' });
  for (const [dirMode, fileMode, rootMode] of [[0o755, 0o644, 0o755], [0o775, 0o664, 0o775], [0o755, 0o644, 0o311]]) {
    const root = join(temp(t), 'state');
    for (const dir of ['cowork/rooms/r1', 'telegram/t1', 'messenger']) mkdirSync(join(root, dir), { recursive: true });
    writeFileSync(join(root, 'cowork/rooms/r1/room.json'), JSON.stringify({ room_id: 'r1', identity_name: 'Room R', identity_agent_id: 'd'.repeat(32), identity_cid: 'c'.repeat(64) }));
    writeFileSync(join(root, 'telegram/t1/connection.json'), JSON.stringify({ v: 1, name: 't1', identityId: 'e'.repeat(32) }));
    writeFileSync(join(root, 'messenger/push.json'), JSON.stringify({ version: 3, identities: {} }));
    for (const file of ['cowork/rooms/r1/room.json', 'telegram/t1/connection.json', 'messenger/push.json']) chmodSync(join(root, file), fileMode);
    for (const dir of ['cowork/rooms/r1', 'cowork/rooms', 'cowork', 'telegram/t1', 'telegram', 'messenger']) chmodSync(join(root, dir), dirMode);
    chmodSync(root, rootMode);
    const result = inventory(root, 'cowork', 'telegram', 'messenger');
    chmodSync(root, 0o755);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), {
      cowork: [{ name: 'r1', agentId: 'd'.repeat(32), cid: 'c'.repeat(64) }],
      telegram: [{ name: 't1', agentId: 'e'.repeat(32) }],
      messenger: 'compatible',
    }, `dirs ${dirMode.toString(8)}, files ${fileMode.toString(8)}, root ${rootMode.toString(8)}`);
  }
});

test('retained-consumer inventory maps a real per-service access error to unreadable and still reads the others', { skip: !process.getuid?.() }, async t => {
  const { RETAINED_CONSUMER_INVENTORY } = await import('../lib/effects.mjs');
  const root = join(temp(t), 'state');
  mkdirSync(join(root, 'cowork/rooms/r1'), { recursive: true }); mkdirSync(join(root, 'telegram/t1'), { recursive: true });
  writeFileSync(join(root, 'cowork/rooms/r1/room.json'), JSON.stringify({ room_id: 'r1', identity_name: 'Room R', identity_agent_id: 'd'.repeat(32), identity_cid: 'c'.repeat(64) }));
  writeFileSync(join(root, 'telegram/t1/connection.json'), JSON.stringify({ v: 1, name: 't1', identityId: 'e'.repeat(32) }));
  chmodSync(join(root, 'telegram'), 0o000);
  const result = spawnSync(process.execPath, ['-e', RETAINED_CONSUMER_INVENTORY, root, 'cowork', 'telegram'], { encoding: 'utf8' });
  chmodSync(join(root, 'telegram'), 0o755);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { cowork: [{ name: 'r1', agentId: 'd'.repeat(32), cid: 'c'.repeat(64) }], telegram: 'unreadable' });
});
