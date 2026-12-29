import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { installationPaths } from '../lib/plan.mjs';
import { OLD_STATE_REFUSED, refuseOldDaemonState, validatePackageState } from '../lib/state-validation.mjs';
import { realEffects } from '../lib/effects.mjs';
import { selectedComponents, validateDockerLayout } from '../assets/scripts/maintenance/docker-layout-conversion.mjs';

const instanceId = '12345678-1234-1234-1234-123456789abc';
const records = { 'package-lock.json': '{}', 'dependency-tree.json': '{}' };
const write = (path, value) => { fs.mkdirSync(join(path, '..'), { recursive: true, mode: 0o700 }); fs.writeFileSync(path, value, { mode: 0o600 }); };
const temporary = prefix => fs.realpathSync(fs.mkdtempSync(join(tmpdir(), prefix)));
const marker = directory => { for (const [name, bytes] of Object.entries(records)) write(join(directory, '.ours-provenance', name), bytes); };

test('native state validation accepts the selected build and refuses mixed provenance', () => {
  const root = temporary('ours-package-validation-');
  const record = { schema: 2, mode: 'packages', root, workDir: join(root, 'runtime'), instanceId, port: 3050 };
  record.configPath = installationPaths(record).config;
  const paths = installationPaths(record);
  try {
    for (const [name, bytes] of Object.entries(records)) write(join(record.workDir, name), bytes);
    for (const service of ['daemon', 'telegram', 'cowork', 'messenger']) marker(paths[service]);
    const profile = { endpoint: 'http://127.0.0.1:3050', expectedInstanceId: instanceId, credentialPath: join(paths.daemon, 'daemon-token') };
    write(paths.config, JSON.stringify({ stateDir: paths.daemon, port: 3050, networkMcp: { profile, applicationConfigPath: join(paths.mcp, 'config.json') } }));
    write(join(paths.mcp, 'profile.json'), JSON.stringify(profile));
    write(join(paths.cowork, 'config.json'), JSON.stringify({ stateDir: paths.cowork }));
    for (const credential of [profile.credentialPath, ...Object.values(paths.credentials)]) write(credential, 'opaque-token');
    validatePackageState(record);
    // A current installation never writes that MCP section; a different one is refused.
    write(paths.config, JSON.stringify({ stateDir: paths.daemon, port: 3050 }));
    validatePackageState(record);
    write(paths.config, JSON.stringify({ stateDir: paths.daemon, port: 3050, networkMcp: { profile: {}, applicationConfigPath: join(paths.mcp, 'config.json') } }));
    assert.throws(() => validatePackageState(record), /inconsistent/);
    write(paths.config, JSON.stringify({ stateDir: paths.daemon, port: 3050 }));
    write(join(paths.telegram, '.ours-provenance/package-lock.json'), '{"other":true}');
    assert.throws(() => validatePackageState(record), /telegram differs from the selected build/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('Docker state validation follows the application selection and runs as the image entrypoint', { skip: process.getuid() === 0 }, async () => {
  const root = temporary('ours-docker-validation-');
  const tree = join(root, 'storage/state'), build = join(root, 'build');
  const options = { uid: process.getuid(), gid: process.getgid(), instanceId, provenance: Object.fromEntries(Object.entries(records).map(([name, bytes]) => [name, Buffer.from(bytes)])) };
  const effects = realEffects({ home: root, env: {} });
  const base = effects.newInstallation(root, 'docker', { product: 'plugin-only' });
  try {
    for (const [name, bytes] of Object.entries(records)) write(join(build, name), bytes);
    for (const component of ['daemon', 'telegram', 'cowork', 'messenger']) marker(join(tree, component));
    write(join(tree, 'daemon/config.json'), JSON.stringify({ stateDir: '/var/lib/ours', port: 3050 }));
    write(join(tree, 'mcp/profile.json'), JSON.stringify({ endpoint: 'http://127.0.0.1:3050', expectedInstanceId: instanceId, credentialPath: '/var/lib/ours/daemon-token' }));
    write(join(tree, 'cowork/config.json'), JSON.stringify({ stateDir: '/var/lib/ours-cowork' }));
    write(join(tree, 'daemon/daemon-token'), 'opaque');
    for (const name of ['telegram', 'cowork', 'messenger']) write(join(tree, 'credentials', name, 'daemon-token'), 'opaque');
    // The published reset owner exchanges daemon and MCP together. A fresh
    // managed config has no embedded profile to copy back into the MCP tree.
    const profilePath = join(tree, 'mcp/profile.json');
    fs.unlinkSync(profilePath);
    fs.chownSync(join(tree, 'mcp'), process.getuid(), process.getgid());
    assert.throws(() => validateDockerLayout(tree, options), /ENOENT.*profile\.json/);
    const recoveredCid = 'a'.repeat(64);
    const record = { ...base, instanceId,
      daemonResetRecovery: { version: 1, phase: 'exchanging', originalPrincipalCid: 'prior', bindings: {} } };
    effects.serverLifecycle = async () => [];
    effects.withResetDaemon = async (_record, _actual, action) => action(effects);
    effects.serverDefaultPrincipal = async () => {
      validateDockerLayout(tree, options);
      return recoveredCid;
    };
    effects.serverListIdentities = async () => [];
    effects.run = async (_command, args) => {
      assert.equal(args.at(-1), 'ensure-mcp-profile');
      assert.ok(args.includes('access') && args.includes('--no-deps'));
      const helper = args[args.indexOf('-e') + 1]
        .replace("'/opt/ours/maintenance/build-context.mjs'", JSON.stringify(new URL('../assets/scripts/maintenance/build-context.mjs', import.meta.url).href))
        .replaceAll("'/var/lib/ours-mcp'", JSON.stringify(join(tree, 'mcp')));
      const result = spawnSync(process.execPath, ['--input-type=module', '-e', helper, '--', 'ensure-mcp-profile'], {
        env: { ...process.env, OURS_DAEMON_ID: instanceId }, encoding: 'utf8' });
      if (result.status !== 0) throw new Error(result.stderr);
      return { code: 0, stdout: '' };
    };
    const recover = () => effects.serverRecover(record, { operation: 'recover', confirm: true, principalCid: recoveredCid });
    write(join(root, 'installation.json'), JSON.stringify(record));
    const foreign = JSON.stringify({ endpoint: 'http://127.0.0.1:7777' });
    write(profilePath, foreign);
    await assert.rejects(recover(), /Existing MCP profile differs/);
    assert.equal(fs.readFileSync(profilePath, 'utf8'), foreign);
    assert.deepEqual(JSON.parse(fs.readFileSync(join(root, 'installation.json'))), record);
    fs.unlinkSync(profilePath);
    await recover();
    assert.equal(JSON.parse(fs.readFileSync(join(root, 'installation.json'))).daemonResetRecovery, undefined);
    assert.deepEqual(fs.readdirSync(join(tree, 'mcp')), ['profile.json']);
    validateDockerLayout(tree, options);
    const cowork = join(root, 'cowork.mjs');
    write(cowork, `#!${process.execPath}\nif(process.argv.slice(2).join(' ')!=='--json prepare-backup')process.exit(2);`);
    fs.chmodSync(cowork, 0o700);
    const entrypoint = fileURLToPath(new URL('../assets/scripts/maintenance/docker-layout-conversion.mjs', import.meta.url));
    const env = { ...process.env, OURS_STATE_ROOT: join(root, 'storage'), OURS_BUILD_ROOT: build, OURS_DAEMON_ID: instanceId, OURS_COWORK_CLI_PATH: cowork };
    execFileSync(process.execPath, [entrypoint, 'validate'], { env, stdio: 'pipe' });
    for (const removed of [['prepare', 'label'], ['cleanup']]) assert.throws(() => execFileSync(process.execPath, [entrypoint, ...removed], { env, stdio: 'pipe' }), /usage: validate/);
    write(join(tree, 'cowork/config.json'), '{}');
    assert.throws(() => execFileSync(process.execPath, [entrypoint, 'validate'], { env, stdio: 'pipe' }));
    validateDockerLayout(tree, { ...options, components: ['daemon'] });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
  assert.deepEqual(selectedComponents({}), ['daemon', 'telegram', 'cowork', 'messenger']);
  assert.deepEqual(selectedComponents({ OURS_SERVER_APPLICATIONS: '' }), ['daemon', 'telegram', 'cowork', 'messenger']);
  assert.deepEqual(selectedComponents({ OURS_SERVER_APPLICATIONS: 'daemon' }), ['daemon']);
  for (const bad of ['cowork', 'daemon,daemon', 'daemon,gateway']) assert.throws(() => selectedComponents({ OURS_SERVER_APPLICATIONS: bad }), /invalid/);
});

test('a collaboration-tools installation validates only its daemon state after an update', async () => {
  const root = temporary('ours-validation-plugin-only-');
  const effects = realEffects({ env: {}, home: root });
  const definitions = [];
  effects.run = async (_command, args) => { definitions.push(JSON.parse(fs.readFileSync(args[args.indexOf('--file') + 1]))); assert.ok(args.includes('--rm')); return { code: 0, stdout: '' }; };
  try {
    const base = { root, mode: 'docker', project: 'ours-fixture', uid: 1000, gid: 1000, instanceId };
    await effects.validateServerBuildState({ ...base, product: 'plugin-only', services: ['daemon'] });
    await effects.validateServerBuildState({ ...base, services: ['daemon', 'telegram', 'cowork', 'messenger', 'gateway'] });
    const [plugin, workspace] = definitions.map(value => value.services['state-operation']);
    assert.deepEqual(plugin.volumes.map(v => v.target).sort(), ['/storage', '/var/lib/ours']);
    assert.equal(plugin.environment.OURS_SERVER_APPLICATIONS, 'daemon');
    assert.ok(workspace.volumes.some(v => v.target === '/var/lib/ours-cowork' && v.volume.subpath === 'state/cowork'), 'the workspace keeps its full validation');
    assert.equal(workspace.environment.OURS_SERVER_APPLICATIONS, '');
    assert.ok(definitions.every(value => value.volumes.storage.external === true && value.volumes.storage.name === 'ours-fixture_server-storage'));
    assert.deepEqual(fs.readdirSync(root), []);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

// Stands in for the selected SDK: it alone decides which stored state its daemon can read.
const stubSdk = (workDir, { stateLayout = true } = {}) => {
  const sdk = join(workDir, 'node_modules/@ours.network/sdk');
  write(join(sdk, 'package.json'), JSON.stringify({ name: '@ours.network/sdk', type: 'module', exports: { '.': './index.js', ...(stateLayout ? { './state-layout': './state-layout.js' } : {}) } }));
  write(join(sdk, 'index.js'), '');
  if (stateLayout) write(join(sdk, 'state-layout.js'), `import { readFileSync } from 'node:fs';
export function assertNoOldStateLayout(dir) { if (JSON.parse(readFileSync(dir + '/principals.json')).v < 2) throw Object.assign(new Error('old'), { code: 'STATE_DIR_NOT_EMPTY_OLD_LAYOUT' }); }`);
};

test('an update to a release that cannot read the stored state is refused before anything stops', async () => {
  const root = temporary('ours-old-state-');
  try {
    const record = { schema: 2, mode: 'packages', root, workDir: join(root, 'runtime') };
    const candidate = { ...record, workDir: join(root, 'candidate') };
    const table = join(installationPaths(record).daemon, 'principals.json'), old = JSON.stringify({ v: 1, principals: [] });
    write(table, old);
    write(join(candidate.workDir, 'package.json'), '{}');
    const effects = realEffects({ env: {}, home: root });
    await assert.rejects(refuseOldDaemonState(record, candidate, effects), /could not|Cannot find|state-layout|failed/i, 'a candidate without an SDK is never treated as compatible');
    stubSdk(candidate.workDir);
    await assert.rejects(refuseOldDaemonState(record, candidate, effects), error => error.message === OLD_STATE_REFUSED);
    assert.equal(fs.readFileSync(table, 'utf8'), old);
    fs.writeFileSync(table, JSON.stringify({ v: 2, principals: [] }));
    await refuseOldDaemonState(record, candidate, effects);
    fs.rmSync(join(candidate.workDir, 'node_modules'), { recursive: true });
    fs.writeFileSync(table, old);
    stubSdk(candidate.workDir, { stateLayout: false });
    await refuseOldDaemonState(record, candidate, effects); // an older selected SDK reads its own state
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('the Docker state check runs in the new image and mounts the live storage read-only', async () => {
  const root = temporary('ours-old-state-docker-');
  const effects = realEffects({ env: {}, home: root });
  let answer = '{"refused":true}', definition, args;
  effects.run = async (_command, value) => { args = value; definition = JSON.parse(fs.readFileSync(value[value.indexOf('--file') + 1])); return { code: 0, stdout: answer }; };
  try {
    const record = { root, mode: 'docker', project: 'ours-fixture', uid: 1000, gid: 1000 }, candidate = { root: join(root, '.build-x'), mode: 'docker', project: 'ours-next' };
    await assert.rejects(refuseOldDaemonState(record, candidate, effects), error => error.message === OLD_STATE_REFUSED);
    const service = definition.services['state-check'];
    assert.equal(service.image, 'ours-next:runtime');
    assert.equal(service.network_mode, 'none');
    assert.deepEqual(service.volumes.map(v => [v.source, v.read_only]), [['storage', true]]);
    assert.equal(definition.volumes.storage.name, 'ours-fixture_server-storage');
    assert.equal(args.at(-1), '/storage/state/daemon');
    answer = '{"refused":false}'; await refuseOldDaemonState(record, candidate, effects);
    answer = ''; await assert.rejects(refuseOldDaemonState(record, candidate, effects), /could not be checked/);
    assert.deepEqual(fs.readdirSync(root), []);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
