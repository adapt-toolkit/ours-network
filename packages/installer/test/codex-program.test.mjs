import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { realEffects } from '../lib/effects.mjs';
import { codexProgramNote, ensureCodexProgram } from '../lib/codex-program.mjs';
import { executeSetupPlan } from '../lib/setup.mjs';

const program = `@openai/codex-${process.platform}-${process.arch}`;
const write = (path, value, mode) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value)); if (mode) chmodSync(path, mode); };

// The wrapper finds its platform package as the real one does; only the program itself is a stand-in.
const wrapper = `const { spawnSync } = require('node:child_process'); const { createRequire } = require('node:module');
const path = createRequire(__filename).resolve('${program}/program.js');
const r = spawnSync(process.execPath, [path, ...process.argv.slice(2)], { stdio: 'inherit' }); process.exit(r.status ?? 1);`;

function fixture(t, { programs = { [program]: 'npm:@openai/codex@1.2.3' } } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ours-codex-program-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const packages = root => {
    const modules = join(root, 'node_modules');
    write(join(modules, '@ours.network/fleet/package.json'), { name: '@ours.network/fleet' });
    write(join(modules, '@agentclientprotocol/codex-acp/package.json'), { name: '@agentclientprotocol/codex-acp' });
    write(join(modules, '@openai/codex/package.json'), { name: '@openai/codex', optionalDependencies: programs });
    write(join(modules, '@openai/codex/bin/codex.js'), wrapper);
  };
  const addProgram = (root, source = "require('node:fs').writeFileSync(require('node:path').join(process.env.CODEX_HOME, 'seen'), ''); console.log('codex-cli 1.2.3')") => {
    write(join(root, 'node_modules', program, 'package.json'), { name: '@openai/codex' });
    write(join(root, 'node_modules', program, 'program.js'), source);
  };
  const out = [], effects = realEffects({ env: { PATH: process.env.PATH }, home, out: line => out.push(line) });
  return { home, root: home, packages, addProgram, out, effects };
}
const check = (f, reinstall, options) => ensureCodexProgram(f.effects, f.root, { reinstall, ...options });
const never = async () => assert.fail('nothing to install again');

test('a Codex that starts is accepted without another installation or files in the user’s Codex home', async t => {
  const f = fixture(t); f.packages(f.root); f.addProgram(f.root);
  assert.equal(await check(f, never), 'ready');
  assert.deepEqual(readdirSync(f.home), ['node_modules']);
});

test('a missing program is installed again once and must then start', async t => {
  const f = fixture(t); f.packages(f.root);
  let installs = 0;
  assert.equal(await check(f, async () => { installs++; f.addProgram(f.root); }), 'ready');
  assert.equal(installs, 1);
});

test('a damaged program is removed first, because npm takes its folder for a complete package', async t => {
  const f = fixture(t); f.packages(f.root); f.addProgram(f.root, 'process.exit(1)');
  assert.equal(await check(f, async () => {
    assert.equal(existsSync(join(f.root, 'node_modules', program)), false);
    f.addProgram(f.root);
  }), 'ready');
});

for (const [name, reinstall] of [['still brings no program', async () => {}], ['fails', async () => { throw new Error('offline'); }]])
  test(`one repeated installation that ${name} ends as broken, without a loop`, async t => {
    const f = fixture(t); f.packages(f.root);
    let installs = 0;
    assert.equal(await check(f, async () => { installs++; await reinstall(); }), 'broken');
    assert.equal(installs, 1);
  });

test('a program that is only slow is neither removed nor reported as missing', async t => {
  const f = fixture(t); f.packages(f.root); f.addProgram(f.root);
  f.effects.run = async () => { throw Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }); };
  assert.equal(await check(f, never), 'slow');
  assert.equal(existsSync(join(f.root, 'node_modules', program)), true);
});

test('a computer without a Codex program is named as unsupported and nothing is repeated', async t => {
  const f = fixture(t, { programs: { '@openai/codex-other-cpu': 'npm:@openai/codex@1.2.3' } }); f.packages(f.root);
  assert.equal(await check(f, never), 'unsupported');
});

test('a Fleet without its own Codex is left alone, also with a Codex in a folder above', async t => {
  const f = fixture(t); f.packages(f.home);
  f.root = join(f.home, 'client'); write(join(f.root, 'node_modules/@ours.network/fleet/package.json'), {});
  assert.equal(await check(f, never), 'absent');
});

test('Client packages accept Codex only with its program, and the next run repairs an earlier acceptance', async t => {
  const f = fixture(t), input = join(f.home, 'input'), sourcesPath = join(input, 'sources.json');
  write(sourcesPath, { packages: Object.fromEntries(['fleet', 'sdk', 'cli'].map(name => [`@ours.network/${name}`, { type: 'npm', version: '1.1.5' }])) });
  write(join(input, 'token'), 'token\n', 0o600);
  const imported = f.effects.importClientProfile({ sourcesPath, integrations: ['fleet'],
    profile: { endpoint: 'http://127.0.0.1:4050/daemon', serverUrl: 'http://127.0.0.1:4050', expectedInstanceId: '12345678-1234-1234-1234-123456789abc', credentialPath: join(input, 'token') } });
  const run = f.effects.run;
  let online = false, installs = 0;
  f.effects.run = async (command, args, options) => {
    if (command !== 'npm') return run(command, args, options);
    if (args.includes('--global')) throw new Error('publication reached');
    if (args[0] === 'install') {
      installs++;
      f.packages(options.cwd); if (online) f.addProgram(options.cwd);
      write(join(options.cwd, 'node_modules/@ours.network/fleet/dist/build-info.json'), { capabilities: ['cowork.http-management-v1'] });
    }
    return { ok: true, code: 0, stdout: '' };
  };
  const acquire = () => f.effects.acquireClientPackages(imported.configPath, imported.settings.sourcesPath, ['fleet']);
  await assert.rejects(acquire(), /publication reached/, 'the missing program does not stop the installation');
  assert.equal(installs, 2, 'the first installation and one repetition');
  online = true;
  await assert.rejects(acquire(), /publication reached/);
  assert.equal(installs, 3);
  await assert.rejects(acquire(), /publication reached/);
  assert.equal(installs, 3, 'a working program is not installed again');
});

test('the closing summary does not call a setup complete while Codex is not ready', async () => {
  for (const state of ['broken', 'slow', 'unsupported']) {
    const out = [];
    const plan = { operation: 'install', scope: 'client', config: '/profile.json', integrations: ['fleet'], disableFleetAgentsSetup: true };
    assert.equal(await executeSetupPlan(plan, { home: '/home/me', out: line => out.push(line) },
      { client: async command => { command.notes.push(codexProgramNote(state)); return 0; } }), 0);
    const summary = out.join('\n').split('Your installation summary')[1];
    assert.match(summary, /Requested install completed, except the following/);
    assert.match(summary, /Codex (is not|has no)/);
  }
  for (const state of ['ready', 'absent', undefined]) assert.equal(codexProgramNote(state), null);
});
