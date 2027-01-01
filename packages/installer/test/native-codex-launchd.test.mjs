// The installer's LaunchAgent against this Mac's real launchd, with a stand-in Fleet entry. Opt-in: it uses the real
// label and ~/Library/LaunchAgents of the current user, so it runs on a CI machine only (OURS_TEST_LAUNCHD=1).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { realEffects } from '../lib/effects.mjs';
import { NATIVE_CODEX_AGENT, checkNativeCodexAgent, discoverNativeCodexAgent, loadedNativeCodexAgent, nativeCodexAgentLog, nativeCodexAgentPath, nativeCodexAgentPlist, startNativeCodexAgent, stopNativeCodexAgent } from '../lib/native-codex-agent.mjs';

test('launchd loads, updates, restarts after a failure, and removes the real LaunchAgent', { skip: process.env.OURS_TEST_LAUNCHD !== '1' }, async t => {
  const home = homedir(), path = nativeCodexAgentPath(home), log = nativeCodexAgentLog(home);
  assert.equal(existsSync(path), false, 'this user already has the agent; refusing to touch it');
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ours agent & 'co' "))), profile = join(root, 'profile.json'), starts = join(root, 'starts');
  const effects = realEffects({ out: () => {} });
  const entry = (name, code) => { const file = join(root, name); writeFileSync(file, `require('fs').appendFileSync(${JSON.stringify(starts)}, JSON.stringify({ name: ${JSON.stringify(name)}, argv: process.argv.slice(2), env: process.env }) + '\\n');\n${code}`); return file; };
  const rows = () => existsSync(starts) ? readFileSync(starts, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
  const until = async (check, what, seconds = 20) => { for (let i = 0; i < seconds * 4; i++) { if (await check()) return; await effects.sleep(250); } assert.fail(`${what}\n${JSON.stringify(rows().map(r => r.name))}`); };
  const install = fleetEntry => effects.writeJson(path, nativeCodexAgentPlist({ fleetEntry, profile, home, env: { PATH: process.env.PATH, OURS_FLEET_HOME: root } }));
  t.after(async () => { await stopNativeCodexAgent(effects, profile).catch(() => {}); for (const file of [path, log]) rmSync(file, { force: true }); rmSync(root, { recursive: true, force: true }); });

  await checkNativeCodexAgent(effects, profile);
  assert.equal((await loadedNativeCodexAgent(effects, profile)).state, 'absent');
  install(entry('one.cjs', 'console.error("one is running"); setInterval(() => {}, 1000);'));
  execFileSync('plutil', ['-lint', path]);
  await startNativeCodexAgent(effects, profile);
  await until(() => rows().length === 1, 'the job did not start');
  const [first] = rows();
  assert.deepEqual(first.argv, ['participation', 'serve-codex']);
  assert.equal(first.env.OURS_CONFIG, profile); assert.equal(first.env.OURS_FLEET_HOME, root); assert.equal(first.env.PATH, process.env.PATH);
  assert.equal((await loadedNativeCodexAgent(effects, profile)).state, 'owned');
  assert.equal((await loadedNativeCodexAgent(effects, '/other/profile.json')).state, 'foreign');
  await until(() => existsSync(log) && readFileSync(log, 'utf8').includes('one is running'), 'nothing was logged');

  // An update: a new entry replaces the running job. This one fails once and then stops cleanly.
  install(entry('two.cjs', `process.exit(require('fs').readFileSync(${JSON.stringify(starts)}, 'utf8').split('"name":"two.cjs"').length > 2 ? 0 : 1);`));
  await startNativeCodexAgent(effects, profile);
  await until(() => rows().filter(r => r.name === 'two.cjs').length === 2, 'the failed job was not restarted', 60);
  await effects.sleep(35_000); // longer than ThrottleInterval
  assert.equal(rows().filter(r => r.name === 'two.cjs').length, 2, 'a clean stop is not restarted');

  assert.equal((await discoverNativeCodexAgent(effects, profile)).bound, true);
  await stopNativeCodexAgent(effects, profile);
  assert.equal((await loadedNativeCodexAgent(effects, profile)).state, 'absent');
  // A user without a login session: launchctl must not report this as an absent job.
  assert.equal((await loadedNativeCodexAgent({ ...effects, uid: 54321 }, profile)).state, 'unavailable');
});
