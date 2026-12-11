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
