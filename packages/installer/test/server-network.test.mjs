import { createHash } from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import * as target from '../lib/target.mjs';
import * as plan from '../lib/plan.mjs';
import { runInstall } from '../lib/orchestrate.mjs';
import { fx } from './fake-effects.mjs';

// A listIdentities row of a daemon with principal identities.
// A stable agent ID for a fixture name; the name itself is only a label.
const agentId = name => createHash('sha256').update(name).digest('hex').slice(0, 32);
const id = (name, principalCid, principal = 'default', over = {}) => ({ id: agentId(name), name, type: 'application', principal, principalCid, exposed: false, temporary: false, ...over });

test('explicit server selection rejects ambiguous and cross-operation options', () => {
  assert.equal(typeof target.parseNetworkArgs, 'function');
  const parse = target.parseNetworkArgs;
  assert.deepEqual(parse(['server', 'install', '--mode', 'docker', '--sources', '/input/sources.json', '--state-dir', '/srv/ours']).mode, 'docker');
  assert.equal(parse(['server', 'update', '--state-dir', '/srv/ours', '--compatible']).sources, undefined);
  for (const args of [
    ['server', 'install', '--mode', 'other', '--state-dir', '/srv/ours'],
    ['server', 'restart', '--state-dir', '/srv/ours', '--sources', '/new'],
    ['server', 'access-replace', '--state-dir', '/srv/ours'],
    ['client', 'install', '--config', '/profile', '--state-dir', '/srv/ours'],
  ]) assert.throws(() => parse(args));
});

test('source selection retains complete authority but only selects server packages', () => {
  assert.equal(typeof plan.selectSourcePackages, 'function');
  const packages = Object.fromEntries(['sdk', 'cli', 'daemon', 'mcp', 'tg-connector', 'cowork', 'messenger-server', 'fleet', 'codex', 'claude-code', 'install'].map(n => [`@ours.network/${n}`, { type: 'npm', version: '2.6.2' }]));
  assert.deepEqual(Object.keys(plan.selectSourcePackages({ packages }, 'server')), ['@ours.network/sdk', '@ours.network/cli', '@ours.network/daemon', '@ours.network/tg-connector', '@ours.network/cowork', '@ours.network/messenger-server']);
  assert.equal(Object.keys(packages).length, 11);
  assert.throws(() => plan.selectSourcePackages({ packages: { ...packages, '@ours.network/sdk': { type: 'npm', version: 'latest' } } }, 'server'));
});

test('source policy resolves selected npm ranges to exact versions and preserves exact Git commits', async () => {
  const commit = 'd'.repeat(40);
  const policy = { sources: { mcp: { type: 'git', url: 'https://example.invalid/ours-mcp.git', commit } }, packages: {
    '@ours.network/sdk': { type: 'npm', version: '^2.0.1' },
    '@ours.network/cli': { type: 'npm', version: '~2.1.0' },
    '@ours.network/daemon': { type: 'npm', version: '3.8.0' },
    '@ours.network/mcp': { source: 'mcp' },
    '@ours.network/tg-connector': { type: 'npm', version: '2.0.4' },
    '@ours.network/cowork': { type: 'npm', version: '2.0.5' },
    '@ours.network/messenger-server': { type: 'npm', version: '2.0.6' },
    '@ours.network/fleet': { type: 'npm', version: '^9.0.0' },
  } };
  const requested = [];
  const resolved = await plan.resolveSourcePolicy(policy, 'server', [], async (name, range) => {
    requested.push([name, range]);
    return name === '@ours.network/sdk' ? '2.3.4' : '2.1.7';
  });
  assert.deepEqual(requested, [['@ours.network/sdk', '^2.0.1'], ['@ours.network/cli', '~2.1.0']]);
  assert.equal(resolved.sources, undefined);
  assert.deepEqual(resolved.packages['@ours.network/sdk'], { type: 'npm', version: '2.3.4' });
  assert.deepEqual(resolved.packages['@ours.network/cli'], { type: 'npm', version: '2.1.7' });
  assert.equal(resolved.packages['@ours.network/mcp'], undefined);
  assert.equal(resolved.packages['@ours.network/fleet'], undefined);
});

test('source policy refuses an npm resolution outside its allowed range', async () => {
  const packages = Object.fromEntries(plan.SERVER_PACKAGES.map(name => [name, { type: 'npm', version: name.endsWith('/sdk') ? '^2.0.1' : '2.0.1' }]));
  for (const version of ['2.0.1-alpha', '3.0.0']) {
    await assert.rejects(plan.resolveSourcePolicy({ packages }, 'server', [], async () => version), /outside allowed range/);
  }
  packages['@ours.network/sdk'].version = '~2.0.1';
  await assert.rejects(plan.resolveSourcePolicy({ packages }, 'server', [], async () => '2.1.0'), /outside allowed range/);
  packages['@ours.network/sdk'].version = '^0.2.1';
  await assert.rejects(plan.resolveSourcePolicy({ packages }, 'server', [], async () => '0.3.0'), /outside allowed range/);
  packages['@ours.network/sdk'].version = '02.0.1';
  await assert.rejects(plan.resolveSourcePolicy({ packages }, 'server', [], async () => '2.0.1'), /Invalid npm source policy/);
});

test('source policy accepts exact build metadata under standard SemVer syntax', async () => {
  const packages = Object.fromEntries(plan.SERVER_PACKAGES.map(name => [name, { type: 'npm', version: '2.0.1+build.7' }]));
  const exact = await plan.resolveSourcePolicy({ packages }, 'server', [], async () => assert.fail('exact versions do not resolve'));
  assert.equal(exact.packages['@ours.network/sdk'].version, '2.0.1+build.7');
});

test('update and rebuild prepare isolated runtimes without replacing the active selection', async () => {
  const { realEffects } = await import('../lib/effects.mjs');
  const fs = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const root = fs.mkdtempSync(join(tmpdir(), 'ours-build-candidate-'));
  const manifest = version => JSON.stringify({ packages: Object.fromEntries(plan.SERVER_PACKAGES.map(name => [name, { type: 'npm', version }])) });
  const original = manifest('1.2.3'), replacement = manifest('1.2.4');
  const sourcesPath = join(root, 'sources.json'), next = join(root, 'next.json');
  fs.writeFileSync(sourcesPath, original, { mode: 0o600 });
  fs.writeFileSync(next, replacement, { mode: 0o600 });
  const record = { schema: 2, root, mode: 'packages', sourcesPath, workDir: join(root, 'runtime'),
    configPath: join(root, 'storage/state/daemon/config.json'), instanceId: '12345678-1234-1234-1234-123456789abc',
    project: 'ours-fixture', services: ['daemon', 'telegram', 'cowork', 'messenger'] };
  fs.mkdirSync(record.workDir);
  fs.writeFileSync(join(record.workDir, 'active'), 'retained');
  try {
    for (const mode of ['packages', 'docker']) for (const operation of ['update', 'rebuild']) {
      const effects = realEffects({ env: { OURS_BUILD_LOCALLY: '1' }, home: root });
      let candidate, qualified = false;
      effects.qualifyDockerRuntime = async selected => {
        assert.equal(selected.workDir, candidate);
        assert.notEqual(selected.project, record.project);
        qualified = true;
      };
      effects.run = async (command, args, options) => {
        if (command === process.execPath) {
          candidate = options.cwd;
          fs.writeFileSync(join(candidate, 'package-lock.json'), '{"name":"candidate"}\n');
        } else if (command === 'npm') {
          assert.equal(options.cwd, candidate);
          return { code: 0, stdout: '{"dependencies":{}}\n' };
        } else if (command === 'docker') {
          if (args[0] === 'image') return { code: 1, stdout: '' };
          if (args[0] === 'compose') {
            assert.ok(args.includes('build'), 'candidate preparation must not start containers or touch volumes');
            candidate = args[args.indexOf('--project-directory') + 1];
            assert.notEqual(options.env.OURS_IMAGE, 'ours-fixture:runtime');
            assert.notEqual(options.env.OURS_MAINTENANCE_IMAGE, 'ours-fixture:maintenance');
          } else if (args[0] === 'cp') fs.writeFileSync(args.at(-1), '{"name":"candidate"}\n');
          // Read-only check for a stopped helper left by an interrupted run.
          else if (args[0] === 'container' && args[1] === 'inspect') return { code: 1, stdout: '' };
          else assert.ok(['create', 'rm'].includes(args[0]));
        } else assert.fail(`Unexpected command: ${command}`);
        return { code: 0, stdout: '' };
      };
      const prepared = await effects.prepareServerBuild({ ...record, mode }, { operation, ...(operation === 'update' ? { sources: next } : {}) });
      assert.equal(qualified, mode === 'docker');
      assert.equal(prepared.workDir, candidate);
      assert.notEqual(prepared.workDir, record.workDir);
      assert.equal(fs.readFileSync(prepared.sourcesPath, 'utf8'), operation === 'update' ? replacement : original);
      assert.equal(fs.readFileSync(join(prepared.workDir, 'sources.json'), 'utf8'), operation === 'update' ? replacement : original);
      assert.ok(fs.existsSync(join(prepared.workDir, 'dependency-tree.json')));
      assert.ok(fs.existsSync(join(prepared.workDir, 'package-lock.json')));
      assert.equal(fs.statSync(join(prepared.workDir, 'package-lock.json')).mode & 0o777, 0o600);
      assert.equal(fs.existsSync(join(prepared.root, 'storage')), false);
      assert.equal(fs.readFileSync(sourcesPath, 'utf8'), original);
      assert.equal(fs.readFileSync(join(record.workDir, 'active'), 'utf8'), 'retained');
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('replacement stops writers before replacing and reports changed authority when delivery fails', async () => {
  const record = { schema: 2, mode: 'docker', root: '/srv/ours', configPath: '/srv/ours/storage/state/daemon/config.json', sourcesPath: '/srv/ours/sources.json', workDir: '/srv/ours/runtime', project: 'ours-fixture', instanceId: '12345678-1234-1234-1234-123456789abc', services: ['daemon', 'telegram', 'cowork', 'messenger'] };
  const effects = fx({ json: { '/srv/ours/installation.json': record } });
  const events = [];
  effects.serverPreflight = async () => {};
  effects.serverLifecycle = async (_record, op) => { events.push(op); return record.services; };
  effects.serverAccess = async (_record, op) => { events.push(op); if (op === 'access-issue') throw new Error('delivery refused'); };
  const code = await runInstall(['server', 'access-replace', '--state-dir', '/srv/ours', '--confirm'], effects);
  assert.equal(code, 2);
  assert.deepEqual(events, ['status', 'stop', 'access-replace', 'access-issue']);
  assert.match(effects.recorder.out.join('\n'), /master has changed.*incomplete/i);
});

test('server build activation retains its candidate after readiness failure and resumes without rebuilding', async () => {
  const { realEffects } = await import('../lib/effects.mjs');
  const fs = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const root = fs.mkdtempSync(join(tmpdir(), 'ours-activate-build-'));
  const record = { schema: 2, mode: 'packages', root, workDir: join(root, 'runtime'), sourcesPath: join(root, 'sources.json'),
    configPath: join(root, 'storage/state/daemon/config.json'), project: 'ours-fixture',
    instanceId: '12345678-1234-1234-1234-123456789abc', services: ['daemon', 'telegram', 'cowork', 'messenger'] };
  const candidateRoot = fs.mkdtempSync(join(root, '.build-'));
  const candidate = { ...record, root: candidateRoot, workDir: join(candidateRoot, 'runtime'), sourcesPath: join(candidateRoot, 'sources.json'),
    configPath: join(candidateRoot, 'storage/state/daemon/config.json'), project: 'ours-build' + 'a'.repeat(32) };
  const oldSources = '{"selected":"old"}\n', newSources = '{"selected":"new"}\n';
  fs.mkdirSync(record.workDir, { mode: 0o700 });
  fs.mkdirSync(candidate.workDir, { mode: 0o700 });
  fs.writeFileSync(join(record.workDir, 'old'), 'old');
  fs.writeFileSync(join(candidate.workDir, 'new'), 'new');
  fs.writeFileSync(record.sourcesPath, oldSources, { mode: 0o600 });
  fs.writeFileSync(candidate.sourcesPath, newSources, { mode: 0o600 });
  const input = join(root, 'replacement.json');
  fs.writeFileSync(input, '{"packages":{"@ours.network/sdk":{"type":"npm","version":"^2.0.1"}}}\n', { mode: 0o600 });
  const effects = realEffects({ env: { OURS_BUILD_LOCALLY: '1' }, home: root, out: () => {} });
  const events = [];
  effects.prepareServerBuild = async () => { events.push('build'); return candidate; };
  effects.checkServerBuild = async () => { events.push('compatibility'); };
  effects.retireServerBuildRuntime = async () => { events.push('retire'); };
  effects.updateServerBuildState = async () => { events.push('state-update'); };
  effects.validateServerBuildState = async () => { events.push('offline-validation'); };
  let ready = false;
  effects.serverLifecycle = async (_record, operation, selected) => {
    if (operation === 'status') return ['daemon'];
    assert.equal(operation, 'start');
    assert.deepEqual(selected, ['daemon']);
    events.push('start');
    if (!ready) throw new Error('readiness failed');
  };
  try {
    const args = { operation: 'update', sources: input, compatible: true };
    await assert.rejects(() => effects.serverBuildTransition(record, args), /readiness failed/);
    const pending = effects.readJson(join(root, 'installation.json'));
    assert.equal(pending.buildTransition.phase, 'runtime-activated');
    assert.equal(fs.readFileSync(record.sourcesPath, 'utf8'), newSources);
    assert.equal(fs.readFileSync(join(record.workDir, 'new'), 'utf8'), 'new');
    assert.equal(fs.readFileSync(join(candidateRoot, 'previous-runtime/old'), 'utf8'), 'old');
    assert.deepEqual(events, ['build', 'compatibility', 'retire', 'state-update', 'offline-validation', 'start']);
    ready = true;
    await effects.serverBuildTransition(pending, args);
    assert.equal(effects.readJson(join(root, 'installation.json')).buildTransition, undefined);
    assert.deepEqual(events.slice(6), ['retire', 'offline-validation', 'start']);
    assert.equal(fs.existsSync(candidateRoot), false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('pending build selection blocks other mutations and rejects a candidate outside its installation', async () => {
  const root = '/srv/ours';
  const record = { schema: 2, mode: 'packages', root, workDir: `${root}/runtime`, sourcesPath: `${root}/sources.json`,
    configPath: `${root}/storage/state/daemon/config.json`, project: 'ours-fixture',
    instanceId: '12345678-1234-1234-1234-123456789abc', services: ['daemon'] };
  const candidateRoot = `${root}/.build-Ab1234`;
  const candidate = { ...record, root: candidateRoot, workDir: `${candidateRoot}/runtime`, sourcesPath: `${candidateRoot}/sources.json`,
    configPath: `${candidateRoot}/storage/state/daemon/config.json`, project: 'ours-build' + 'a'.repeat(32) };
  const pending = { ...record, buildTransition: { candidate, operation: 'update', phase: 'state-updated', compatible: true, runningServices: ['daemon'] } };
  for (const operation of ['start', 'restart', 'install']) {
    const effects = fx({ json: { [`${root}/installation.json`]: pending } });
    effects.serverPreflight = async () => assert.fail('Unrelated mutation reached preflight');
    assert.equal(await runInstall(['server', operation, '--state-dir', root], effects), 2);
    assert.match(effects.recorder.out.join('\n'), /activation is incomplete/);
  }
  assert.throws(() => plan.validateInstallation({ ...pending, buildTransition: { ...pending.buildTransition,
    candidate: { ...candidate, root: '/other/.build-Ab1234' } } }, root), /build transition/);
});

test('explicit update resolves the packaged policy while retry reuses its pending exact candidate', async () => {
  const root = '/srv/ours';
  const record = { schema: 2, mode: 'packages', root, configPath: `${root}/storage/state/daemon/config.json`, sourcesPath: `${root}/sources.json`, workDir: `${root}/runtime`, project: 'ours-fixture', instanceId: '12345678-1234-1234-1234-123456789abc', services: ['daemon'] };
  const exact = { packages: Object.fromEntries(plan.SERVER_PACKAGES.map(name => [name, { type: 'npm', version: '2.0.1' }])) };
  for (const pending of [false, true]) {
    const selected = pending ? { ...record, buildTransition: { operation: 'update', phase: 'prepared', candidate: { ...record, root: `${root}/.build-Ab1234`, workDir: `${root}/.build-Ab1234/runtime`, sourcesPath: `${root}/.build-Ab1234/sources.json`, configPath: `${root}/.build-Ab1234/storage/state/daemon/config.json`, project: `ours-build${'a'.repeat(32)}` }, compatible: true, runningServices: ['daemon'] } } : record;
    const effects = fx({ json: { [`${root}/installation.json`]: selected } });
    let resolutions = 0;
    effects.resolveSourcePolicy = async () => { resolutions += 1; return exact; };
    effects.serverPreflight = async () => {};
    effects.serverBuildTransition = async (_record, args) => assert.equal(args.resolvedSources, pending ? undefined : exact);
    assert.equal(await runInstall(['server', 'update', '--state-dir', root, '--compatible'], effects), 0);
    assert.equal(resolutions, pending ? 0 : 1);
  }
});

test('same-source rebuild requires equivalent dependency records and changed sources require explicit compatibility', async () => {
  const { realEffects } = await import('../lib/effects.mjs');
  const fs = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const root = fs.mkdtempSync(join(tmpdir(), 'ours-rebuild-admission-'));
  try {
    const record = { mode: 'packages', root, workDir: join(root, 'old'), sourcesPath: join(root, 'old-sources.json') };
    const candidate = { root, workDir: join(root, 'new'), sourcesPath: join(root, 'new-sources.json') };
    for (const item of [record, candidate]) {
      fs.mkdirSync(item.workDir, { mode: 0o700 });
      fs.writeFileSync(item.sourcesPath, '{"selection":"retained"}');
      for (const name of ['package-lock.json', 'dependency-tree.json']) fs.writeFileSync(join(item.workDir, name), JSON.stringify({ build: item.workDir }), { mode: 0o600 });
    }
    const effects = realEffects({ env: { OURS_BUILD_LOCALLY: '1' }, home: root });
    for (const compatible of [false, true]) await assert.rejects(effects.checkServerBuild(record, candidate, compatible, 'rebuild'), /build|dependenc|compatibility/i);
    for (const name of ['package-lock.json', 'dependency-tree.json']) fs.copyFileSync(join(record.workDir, name), join(candidate.workDir, name));
    await effects.checkServerBuild(record, candidate, false, 'rebuild');
    fs.writeFileSync(candidate.sourcesPath, '{"selection":"changed"}');
    for (const name of ['package-lock.json', 'dependency-tree.json']) fs.copyFileSync(join(record.workDir, name), join(candidate.workDir, name));
    await assert.rejects(effects.checkServerBuild(record, candidate, false, 'rebuild'), /sources/);
    await assert.rejects(effects.checkServerBuild(record, candidate, false, 'update'), /compatibility/);
    // The selected SDK decides whether its daemon can read the stored state.
    const sdk = join(candidate.workDir, 'node_modules/@ours.network/sdk');
    fs.mkdirSync(sdk, { recursive: true });
    fs.writeFileSync(join(sdk, 'package.json'), JSON.stringify({ name: '@ours.network/sdk', type: 'module', exports: { './state-layout': './state-layout.js' } }));
    fs.writeFileSync(join(sdk, 'state-layout.js'), 'export function assertNoOldStateLayout() {}');
    await effects.checkServerBuild(record, candidate, true, 'update');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('repeated setup retains sources and authority and repairs managed delivery', async () => {
  const record = { schema: 2, mode: 'docker', root: '/srv/ours', configPath: '/srv/ours/storage/state/daemon/config.json', sourcesPath: '/srv/ours/sources.json', workDir: '/srv/ours/runtime', project: 'ours-fixture', instanceId: '12345678-1234-1234-1234-123456789abc', services: ['daemon', 'telegram', 'cowork', 'messenger'], sourcePolicyHash: 'a'.repeat(64) };
  const effects = fx({ json: { '/srv/ours/installation.json': record }, text: { '/override/policy.json': '{"range":"^2.0.1"}', '/srv/ours/sources.json': '{"exact":"2.4.0"}' } });
  const events = [];
  effects.serverPreflight = async () => {};
  effects.prepareInstallation = async () => { events.push('prepare'); };
  effects.recordInstallationBuild = async () => { events.push('provenance'); };
  effects.serverLifecycle = async (_record, op) => { events.push(op); };
  effects.serverAccess = async (_record, op) => { events.push(op); };
  effects.serverEnsureMessengerIdentity = async (_record, name) => { events.push('messenger-identity:' + name); return { name, cid: 'p'.repeat(64), agentId: agentId(name), created: false }; };
  effects.serverPrincipalName = async () => 'vitaly@macbook';
  assert.equal(await runInstall(['server', 'install', '--state-dir', '/srv/ours'], effects), 0);
  // Messenger runs as the retained (here: default) identity of the default principal; no root is involved.
  assert.deepEqual(events, ['prepare', 'stop', 'access-init', 'access-issue', 'provenance', 'start', 'messenger-identity:messenger', 'start']);
  assert.equal(effects.recorder.wrote.length, 1);
  effects.sourcePolicyHash = () => 'a'.repeat(64);
  assert.equal(await runInstall(['server', 'install', '--sources', '/override/policy.json', '--state-dir', '/srv/ours'], effects), 0);
});

test('first server install resolves the packaged policy once before retaining it', async () => {
  const effects = fx();
  const events = [];
  const exact = { packages: Object.fromEntries(plan.SERVER_PACKAGES.map(name => [name, { type: 'npm', version: '2.0.1' }])) };
  effects.newInstallation = (root, mode) => ({ schema: 2, root, mode, configPath: `${root}/storage/state/daemon/config.json`, sourcesPath: `${root}/sources.json`, workDir: `${root}/runtime`, project: 'ours-fixture', instanceId: '12345678-1234-1234-1234-123456789abc', services: ['daemon'] });
  effects.resolveSourcePolicy = async (policy, role) => { events.push(['resolve', policy, role]); return exact; };
  effects.serverPreflight = async (_record, _operation, options) => events.push(['preflight', options.sourceManifest]);
  effects.initializeSelection = async (_record, manifest) => events.push(['retain', manifest]);
  effects.prepareInstallation = async () => {};
  effects.serverLifecycle = async () => {};
  effects.serverAccess = async () => {};
  effects.recordInstallationBuild = async () => {};
  effects.serverPrincipalName = async () => 'vitaly@macbook';
  assert.equal(await runInstall(['server', 'install', '--mode', 'packages', '--state-dir', '/srv/ours'], effects), 0);
  assert.equal(events[0][0], 'resolve');
  assert.equal(events[0][2], 'server');
  assert.deepEqual(events.slice(1), [['preflight', exact], ['retain', exact]]);
});

test('client verifies daemon API before any integration mutation', async () => {
  const profile = { serverUrl: 'http://server:3050', endpoint: 'http://server:3050/daemon', expectedInstanceId: '12345678-1234-1234-1234-123456789abc', credentialPath: '/home/me/token' };
  const effects = fx({ profile, json: { '/home/me/profile.json': profile } });
  effects.verifyHostProfile = async () => { throw new Error('Daemon API is absent'); };
  assert.equal(await runInstall(['client', 'install', '--config', '/home/me/profile.json'], effects), 2);
  assert.deepEqual(effects.recorder.ran, []);
  assert.match(effects.recorder.out.join('\n'), /Daemon API is absent/);
});

test('client-only setup uses the packaged policy without an external sources input', async () => {
  const profile = { serverUrl: 'http://server:3050', endpoint: 'http://server:3050/daemon', expectedInstanceId: '12345678-1234-1234-1234-123456789abc', credentialPath: '/home/me/token', installer: { integrations: ['codex'] } };
  const effects = fx({ profile, json: { '/home/me/profile.json': profile } });
  assert.equal(await runInstall(['client', 'install', '--config', '/home/me/profile.json'], effects), 2);
  assert.deepEqual(effects.recorder.ran, []);
  assert.equal(effects.recorder.wrote.length, 1);
  assert.doesNotMatch(effects.recorder.out.join('\n'), /sourcesPath/);
});

test('client profile resolves relative Fleet settings and retains profile and output selection', async () => {
  const profilePath = '/home/me/private/client/profile.json';
  const sourcesPath = '/home/me/private/client/sources.json';
  const settingsPath = '/home/me/private/client/setup/fleet.json';
  const profile = { serverUrl: 'http://server:3050', endpoint: 'http://server:3050/daemon', expectedInstanceId: '12345678-1234-1234-1234-123456789abc',
    credentialPath: '/home/me/token', installer: { sourcesPath: 'sources.json', integrations: ['fleet'],
      fleetSettingsPath: 'setup/fleet.json' } };
  const fleetConfig = '/home/me/fleet.yaml';
  const text = {};
  const effects = fx({ profile, json: {
    [profilePath]: profile,
    [sourcesPath]: { packages: {
      '@ours.network/sdk': { type: 'npm', version: '3.7.2' },
      '@ours.network/cli': { type: 'npm', version: '1.0.1' },
      '@ours.network/fleet': { type: 'npm', version: '1.1.5' },
    } },
  }, text });
  effects.acquireClientPackages = async () => ({ localPackages: {}, packages: {}, fleetBin: '/exact/ours-fleet' });
  const run = effects.run;
  effects.run = async (...call) => {
    const result = await run(...call);
    text[fleetConfig] = 'api_version: ours.network/fleet/v2\n';
    return result;
  };

  assert.equal(await runInstall(['client', 'install', '--config', profilePath], effects), 0);
  assert.deepEqual(effects.recorder.interactive, []);
  const init = effects.recorder.ran.findIndex(call => call[1] === 'init');
  assert.deepEqual(effects.recorder.ran[init], [
    '/exact/ours-fleet', 'init', '--configuration', fleetConfig, '--settings', '/home/me/.ours-client/fleet-settings.json',
  ]);
  assert.deepEqual(effects.recorder.ranEnv[init], { OURS_CONFIG: '/home/me/.ours-client/profile.json' });
});

test('native Messenger definitions preserve selection, escape values and reject control injection', () => {
  const record = { root: '/srv/ours & team', project: 'ours-abc' };
  assert.equal(typeof plan.messengerServicePlan, 'function');
  const environment = { OURS_MESSENGER_STATE_DIR: '/srv/ours & team/messenger', OURS_DAEMON_CREDENTIAL_PATH: '/srv/token' };
  const linux = plan.messengerServicePlan(record, 'linux', '/home/me', '/srv/ours/bin/messenger', environment, 1000);
  assert.match(linux.text, /ExecStart="\/srv\/ours\/bin\/messenger" serve/);
  assert.match(linux.text, /OURS_DAEMON_CREDENTIAL_PATH=\/srv\/token/);
  const mac = plan.messengerServicePlan(record, 'darwin', '/home/me', '/srv/bin/messenger', environment, 501);
  assert.match(mac.text, /ours &amp; team/);
  assert.throws(() => plan.messengerServicePlan(record, 'linux', '/home/me', '/bin/run\nInjected=true', environment, 1000));
});

test('real new server selection never invents a Messenger identity', async () => {
  const { realEffects } = await import('../lib/effects.mjs');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const root = mkdtempSync(join(tmpdir(), 'ours-selection-'));
  try {
    const effects = realEffects({ env: { OURS_BUILD_LOCALLY: '1' }, home: root });
    assert.equal(effects.newInstallation(root, 'docker').messengerIdentity, null);
    assert.equal(effects.newInstallation(root, 'packages').messengerIdentity, null);
    const record = effects.newInstallation(root, 'docker');
    assert.equal(record.schema, 2);
    assert.equal(record.configPath, `${root}/storage/state/daemon/config.json`);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('actual packaged Docker prepare keeps daemon fresh for owning HMAC init', { skip: process.getuid?.() !== 0 || !process.env.OURS_TEST_ACCESS_CLI }, async () => {
  const { existsSync, mkdirSync, writeFileSync, readFileSync, readdirSync, cpSync, rmSync, chownSync, symlinkSync } = await import('node:fs');
  const { spawnSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const paths = ['/storage', '/credentials', '/owner-locks', '/opt/ours', '/var/lib/ours', '/var/lib/ours-mcp'];
  for (const path of paths) assert.equal(existsSync(path), false, `disposable fixture path must be absent: ${path}`);
  const helper = fileURLToPath(new URL('../assets/scripts/runtime/client-setup.mjs', import.meta.url));
  const cli = process.env.OURS_TEST_ACCESS_CLI;
  assert.ok(cli, 'explicit disposable built CLI package is required');
  const env = { ...process.env, OURS_UID: '1000', OURS_GID: '1000', OURS_DAEMON_ID: '12345678-1234-1234-1234-123456789abc', OURS_COWORK_REST_PORT: '3052', OURS_ACCESS_MIGRATE: '0' };
  const invoke = (operation, uid = 0) => {
    const result = spawnSync(process.execPath, [helper, operation], { env, uid, gid: uid, encoding: 'utf8' });
    assert.equal(result.status, 0, `${operation}: ${result.stderr}`);
  };
  try {
    mkdirSync('/storage');
    for (const domain of ['telegram', 'cowork', 'messenger']) mkdirSync(`/credentials/${domain}`, { recursive: true });
    mkdirSync('/owner-locks');
    for (const path of ['/var/lib/ours', '/var/lib/ours-mcp']) { mkdirSync(path, { mode: 0o700 }); chownSync(path, 1000, 1000); }
    mkdirSync('/opt/ours/node_modules/@ours.network', { recursive: true });
    symlinkSync(cli, '/opt/ours/node_modules/@ours.network/cli');
    for (const name of ['package-lock.json', 'dependency-tree.json']) writeFileSync(`/opt/ours/${name}`, '{}\n');
    invoke('prepare');
    assert.deepEqual(readdirSync('/storage/state/daemon'), ['config.json']);
    assert.ok(existsSync('/storage/state/mcp'));
    assert.ok(existsSync('/storage/state/credentials/telegram'));
    assert.equal(JSON.parse(readFileSync('/storage/state/daemon/config.json')).networkMcp, undefined);
    invoke('prepare');
    cpSync('/storage/state/daemon/config.json', '/var/lib/ours/config.json'); chownSync('/var/lib/ours/config.json', 1000, 1000);
    writeFileSync('/var/lib/ours/state_data.bin', 'existing-state', { mode: 0o600 }); chownSync('/var/lib/ours/state_data.bin', 1000, 1000);
    const refused = spawnSync(process.execPath, [helper, 'access-init'], { env, uid: 1000, gid: 1000, encoding: 'utf8' });
    const diagnostic = refused.stderr.split('\n').map(line => { try { return JSON.parse(line).oursInstallerError; } catch { return null; } }).find(Boolean);
    assert.equal(diagnostic.stage, 'official-cli');
    assert.match(diagnostic.message, /Existing daemon state requires explicit --migrate/);
    assert.equal(refused.status, 1, 'existing state must not trigger implicit migration');
    assert.equal(existsSync('/var/lib/ours/api-master.key'), false, 'refused migration does not initialize authority');
    rmSync('/var/lib/ours/state_data.bin');
    invoke('access-init', 1000);
    const authority = readFileSync('/var/lib/ours/api-master.key');
    assert.ok(existsSync('/var/lib/ours/.ours-provenance/package-lock.json'));
    assert.ok(existsSync('/var/lib/ours-mcp/profile.json'));
    invoke('access-init', 1000);
    assert.equal(readFileSync('/var/lib/ours/api-master.key').equals(authority), true, 'repeat setup retains current master');
  } finally { for (const path of paths) rmSync(path, { recursive: true, force: true }); }
});

test('real native stop unloads the owning daemon service and refuses a still-loaded launchd job', async () => {
  const { realEffects } = await import('../lib/effects.mjs');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const root = mkdtempSync(join(tmpdir(), 'ours-stop-review-'));
  const record = { root, workDir: join(root, 'runtime'), configPath: join(root, 'config.json'), mode: 'packages', project: 'ours-fixture', services: ['daemon'] };
  try {
    const effects = realEffects({ env: { OURS_BUILD_LOCALLY: '1' }, home: root }); effects.platform = { platform: 'darwin' };
    const calls = [];
    effects.run = async (command, args) => { calls.push([command, ...args]); return { code: args.includes('status') ? 3 : 0, stdout: '' }; };
    await assert.rejects(() => effects.serverLifecycle(record, 'stop'), /service.*loaded|job.*loaded/i);
    assert.ok(calls.some(call => call.includes('uninstall-service') && call.includes('--yes')));
    const unload = calls.findIndex(call => call.includes('uninstall-service'));
    const stop = calls.findIndex(call => call.includes('daemon') && call.includes('stop'));
    assert.ok(unload >= 0 && unload < stop, 'owning unload precedes PID/endpoint stop');
    assert.ok(calls.some(call => call[0] === 'launchctl' && call[1] === 'print'));
    effects.run = async (command, args) => ({ code: command === 'launchctl' ? 113 : args.includes('status') ? 3 : 0, stdout: '' });
    await effects.serverLifecycle(record, 'stop');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('real native start reactivates a retained daemon definition through its owning manager', async () => {
  const { realEffects } = await import('../lib/effects.mjs');
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  for (const fixture of [
    {
      platform: 'linux',
      definition: root => join(root, '.config/systemd/user/ours-daemon.service'),
      managerStart: ['systemctl', '--user', 'start', 'ours-daemon.service'],
    },
    {
      platform: 'darwin',
      definition: root => join(root, 'Library/LaunchAgents/solutions.adaptframework.ours.daemon.plist'),
      managerStart: ['launchctl', 'kickstart', `gui/${process.getuid()}/solutions.adaptframework.ours.daemon`],
    },
  ]) for (const splitRuntime of [false, true]) {
    const root = mkdtempSync(join(tmpdir(), `ours-native-${fixture.platform}-`));
    const record = { schema: 2, root, workDir: join(root, 'runtime'), configPath: join(root, 'storage/state/daemon/config.json'), mode: 'packages', project: 'ours-fixture', services: ['daemon'] };
    try {
      if (splitRuntime) { const binDir = join(record.workDir, 'node_modules/.bin'); mkdirSync(binDir, { recursive: true }); writeFileSync(join(binDir, 'ours-daemon'), 'fixture'); }
      const definition = fixture.definition(root);
      mkdirSync(join(definition, '..'), { recursive: true });
      writeFileSync(definition, 'retained definition bytes\n');
      const effects = realEffects({ env: { OURS_BUILD_LOCALLY: '1' }, home: root }); effects.platform = { platform: fixture.platform };
      const calls = [];
      effects.run = async (command, args) => {
        calls.push([command, ...args]);
        if (command === 'launchctl' && args[0] === 'print') return { code: 113, stdout: '' };
        return { code: 0, stdout: args.includes('install-service') ? JSON.stringify({ changed: false }) : '' };
      };
      effects.verifyHostProfile = async () => {};
      await effects.serverLifecycle(record, 'start');
      const install = calls.findIndex(call => call.includes('install-service'));
      assert.equal(calls[install][0].endsWith(splitRuntime ? '/ours-daemon' : '/ours'), true);
      assert.equal(calls[install].includes('daemon'), !splitRuntime);
      const managerStart = calls.findIndex(call => JSON.stringify(call) === JSON.stringify(fixture.managerStart));
      assert.ok(install >= 0 && managerStart > install, `${fixture.platform}: owning install precedes native manager start; calls=${JSON.stringify(calls)}`);
      assert.equal(calls.some(call => call.includes('daemon') && call.includes('start')), false, `${fixture.platform}: no detached daemon competes with the service`);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
});

test('native start waits for a slow daemon before starting consumers and still bounds failure', async t => {
  const { realEffects } = await import('../lib/effects.mjs');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  for (const readyAfter of [58, Infinity]) {
    const root = mkdtempSync(join(tmpdir(), 'ours-slow-start-'));
    try {
      const effects = realEffects({ env: { OURS_BUILD_LOCALLY: '1' }, home: root });
      effects.platform = { platform: 'linux' };
      let elapsed = 0;
      let consumerStartedAt;
      effects.run = async (command, args) => {
        if (command.endsWith('/ours-cowork') && args.includes('install-service')) consumerStartedAt = elapsed;
        return { code: 0, stdout: '' };
      };
      effects.verifyHostProfile = async () => {
        if (elapsed < readyAfter) throw new Error('Daemon API is still starting');
      };
      const record = { root, workDir: join(root, 'runtime'), mode: 'packages', project: 'ours-fixture', services: ['daemon', 'cowork'] };
      let settled = false;
      let failure;
      const started = effects.serverLifecycle(record, 'start').catch(error => { failure = error; }).finally(() => { settled = true; });
      for (; elapsed < 180 && !settled; elapsed++) {
        await new Promise(resolve => setImmediate(resolve));
        t.mock.timers.tick(1000);
      }
      assert.ok(settled, 'startup must have a bounded failure outcome');
      await started;
      if (Number.isFinite(readyAfter)) {
        assert.ifError(failure);
        assert.ok(consumerStartedAt >= 58, 'consumers start only after daemon API becomes ready');
      } else {
        assert.match(failure?.message ?? '', /Daemon API is not ready/);
        assert.equal(consumerStartedAt, undefined, 'failed readiness must not start consumers');
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
});

test('real native effects reject a consumer state prefix collision before manager operations', async () => {
  const { realEffects } = await import('../lib/effects.mjs');
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const root = mkdtempSync(join(tmpdir(), 'ours-owner-review-'));
  try {
    const effects = realEffects({ env: { OURS_BUILD_LOCALLY: '1' }, home: root }); effects.platform = { platform: 'linux' };
    const directory = join(root, '.config/systemd/user'); mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, 'ours-cowork.service'), `[Service]\nEnvironment="OURS_COWORK_STATE_DIR=${root}/cowork-old"\n# ${root}/cowork\n`);
    const calls = []; effects.run = async (...args) => { calls.push(args); return { code: 0, stdout: '' }; };
    await assert.rejects(() => effects.serverLifecycle({ root, workDir: join(root, 'runtime'), project: 'ours-fixture', services: ['daemon', 'cowork'] }, 'stop'), /unrelated existing cowork service/);
    assert.deepEqual(calls, []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('native owner decoding accepts exact emitted escaped paths, not comments or duplicate fields', () => {
  assert.equal(typeof plan.consumerServiceState, 'function');
  assert.equal(plan.consumerServiceState('<dict><key>EnvironmentVariables</key><dict><key>OURS_COWORK_STATE_DIR</key><string>/srv/ours &amp; team/cowork</string></dict></dict>', 'cowork', 'darwin'), '/srv/ours & team/cowork');
  assert.equal(plan.consumerServiceState('[Service]\nEnvironment="OURS_COWORK_STATE_DIR=/srv/ours %% team/cowork"\n', 'cowork', 'linux'), '/srv/ours % team/cowork');
  assert.equal(plan.consumerServiceState('# Environment=OURS_TG_STATE_DIR=/srv/tg\n[Service]\n', 'telegram', 'linux'), undefined);
  assert.equal(plan.consumerServiceState('[Service]\nEnvironment=OURS_TG_STATE_DIR=/srv/tg\nEnvironment=OURS_TG_STATE_DIR=/srv/other\n', 'telegram', 'linux'), undefined);
});

test('guided client selection discovers instance, validates before import, and reports unavailable selected integrations', async () => {
  const profile = { serverUrl: 'http://server:3050', endpoint: 'http://server:3050/daemon', expectedInstanceId: '12345678-1234-1234-1234-123456789abc', credentialPath: '/private/token' };
  const sources = { packages: {
    '@ours.network/sdk': { type: 'npm', version: '3.7.2' },
    '@ours.network/codex': { type: 'npm', version: '1.1.1' },
  } };
  const effects = fx({ lines: ['http://server:3050', '/private/token', '/input/sources.json'], answers: [true, false, false], json: { '/input/sources.json': sources } });
  effects.interactive = true;
  const calls = [];
  effects.discoverClientProfile = async (endpoint, credential) => { calls.push(['discover', endpoint, credential]); return profile; };
  effects.verifyHostProfile = async () => { calls.push('daemon'); };
  const publish = effects.importClientProfile;
  effects.importClientProfile = options => { calls.push('import'); return publish(options); };
  effects.acquireClientPackages = async (path, sourcesPath) => { calls.push(['acquire', path, sourcesPath]); return { localPackages: {}, packages: {} }; };
  assert.equal(await runInstall(['client', 'install'], effects), 2);
  assert.deepEqual(calls.slice(0, 3), [['discover', profile.serverUrl, profile.credentialPath], 'daemon', 'import']);
  assert.deepEqual(calls.at(-1), ['acquire', '/home/me/.ours-client/profile.json', '/home/me/.ours-client/sources.json']);
  assert.match(effects.recorder.out.join('\n'), /Client setup incomplete \(codex\)/);
  assert.doesNotMatch(effects.recorder.askedLines.join('\n'), /UUID|instance/i);
});

test('saved client retry preserves settings, refuses a different server and diagnoses an explicit environment override', async () => {
  const configPath = '/home/me/.ours-client/profile.json';
  const sourcesPath = '/home/me/.ours-client/sources.json';
  const profile = { serverUrl: 'http://server:3050', endpoint: 'http://server:3050/daemon', expectedInstanceId: '12345678-1234-1234-1234-123456789abc', credentialPath: '/home/me/.ours-client/credential', installer: { sourcesPath, integrations: ['fleet'] } };
  const effects = fx({ json: { [configPath]: profile, [sourcesPath]: { packages: {
    '@ours.network/sdk': { type: 'npm', version: '3.7.2' }, '@ours.network/cli': { type: 'npm', version: '2.7.2' }, '@ours.network/fleet': { type: 'npm', version: '1.1.5' },
  } } }, text: { '/home/me/fleet.yaml': 'retained' }, env: { OURS_CONFIG: '/input/removed.json' } });
  effects.acquireClientPackages = async () => ({ localPackages: {}, packages: {}, fleetBin: '/exact/ours-fleet' });
  assert.equal(await runInstall(['client', 'install'], effects), 0);
  assert.match(effects.recorder.out.join('\n'), /explicit OURS_CONFIG override/);
  assert.match(effects.recorder.out.join('\n'), /no OURS_CONFIG export is required/);
  effects.readProfile = () => ({ ...profile, serverUrl: 'http://other:3050', endpoint: 'http://other:3050/daemon', expectedInstanceId: '00000000-0000-4000-8000-000000000001' });
  const writes = effects.recorder.wrote.length;
  assert.equal(await runInstall(['client', 'install', '--config', '/input/another.json'], effects), 2);
  assert.equal(effects.recorder.wrote.length, writes);
  assert.match(effects.recorder.out.join('\n'), /another server/);
});

test('missing client dependency selection refuses before activating the managed profile', async () => {
  const path = '/home/me/profile.json';
  const profile = { serverUrl: 'http://server:3050', endpoint: 'http://server:3050/daemon', expectedInstanceId: '12345678-1234-1234-1234-123456789abc', credentialPath: '/home/me/token', installer: { sourcesPath: '/input/sources.json', integrations: ['codex'] } };
  const effects = fx({ profile, json: { [path]: profile, '/input/sources.json': { packages: { '@ours.network/codex': { type: 'npm', version: '1.1.1' } } } } });
  assert.equal(await runInstall(['client', 'install', '--config', path], effects), 2);
  assert.equal(effects.recorder.wrote.length, 0);
  assert.match(effects.recorder.out.join('\n'), /sdk/);
});


test('acquired native commands are published before setup and retried without reacquisition', async () => {
  const { realEffects } = await import('../lib/effects.mjs');
  const { mkdtempSync, writeFileSync, rmSync, mkdirSync, symlinkSync } = await import('node:fs');
  const { join, dirname } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const home = mkdtempSync(join(tmpdir(), 'ours-command-publication-'));
  try {
    const sourcesPath = join(home, 'sources.json');
    writeFileSync(sourcesPath, JSON.stringify({ packages: Object.fromEntries(
      ['sdk', 'cli', 'mcp', 'fleet', 'codex', 'claude-code'].map(name => [`@ours.network/${name}`, { type: 'npm', version: '1.2.3' }]),
    ) }));
    const effects = realEffects({ env: { OURS_BUILD_LOCALLY: '1' }, home });
    const calls = [];
    let refuse = true;
    effects.run = async (cmd, args, options) => {
      calls.push({ cmd, args, options });
      if (args[0] === 'prefix') return { stdout: home };
      if (args[0] === 'root') return { stdout: join(home, 'lib/node_modules') };
      if (args.includes('--global') && refuse) throw new Error('configured npm prefix is not writable');
      if (args[0] === 'install' && args.includes('--global') && args.at(-1).endsWith('/cli')) {
        const selected = args.at(-1); mkdirSync(selected, { recursive: true });
        writeFileSync(join(selected, 'package.json'), JSON.stringify({ name: '@ours.network/cli', version: '1.2.3', bin: { ours: 'cli.js' } }));
        writeFileSync(join(selected, 'cli.js'), '#!/usr/bin/env node\n');
        mkdirSync(join(home, 'lib/node_modules/@ours.network'), { recursive: true }); mkdirSync(join(home, 'bin'));
        symlinkSync(selected, join(home, 'lib/node_modules/@ours.network/cli'));
        symlinkSync(join(selected, 'cli.js'), join(home, 'bin/ours'));
      }
      return { ok: true, code: 0, stdout: '' };
    };
    writeFileSync(join(home, 'profile.json'), JSON.stringify({}), { mode: 0o600 });
    const acquire = () => effects.acquireClientPackages(join(home, 'profile.json'), sourcesPath, ['fleet', 'codex', 'claude-code']);
    await assert.rejects(acquire(), /configured npm prefix is not writable/);
    refuse = false;
    const suite = await acquire();
    const packageRoot = dirname(suite.localPackages.codex);
    const publication = calls.filter(call => call.args[0] === 'install' && call.args.includes('--global'));
    assert.equal(calls.filter(call => call.args[0] === 'prefix').length, 1);
    const install = path => ({ cmd: 'npm', args: ['install', '--global', '--install-links=false', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', path], options: undefined });
    assert.deepEqual(publication, [install(join(packageRoot, 'fleet')), install(join(packageRoot, 'fleet')), install(join(packageRoot, 'codex')), install(join(packageRoot, 'cli'))]);
    assert.equal(calls.filter(call => call.args[0] === 'install' && !call.args.includes('--global')).length, 1);
    assert.equal(suite.fleetBin, join(dirname(packageRoot), '.bin', 'ours-fleet'));
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('prepared plugin dependencies survive native cache relocation and setup retry', async () => {
  const { realEffects } = await import('../lib/effects.mjs');
  const fs = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const { createRequire } = await import('node:module');
  const root = fs.mkdtempSync(join(tmpdir(), 'ours-marketplace-relocation-'));
  const packages = join(root, 'runtime/node_modules/@ours.network');
  try {
    for (const name of ['sdk', 'codex']) {
      const directory = join(packages, name);
      fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(join(directory, 'package.json'), JSON.stringify({
        name: `@ours.network/${name}`, version: '1.0.0', main: 'index.cjs',
        ...(name === 'codex' ? { dependencies: { '@ours.network/sdk': '1.0.0' } } : {}),
      }));
      fs.writeFileSync(join(directory, 'index.cjs'), name === 'sdk'
        ? 'module.exports = "selected SDK";' : 'module.exports = require("@ours.network/sdk");');
    }
    const effects = realEffects({ home: root, env: { ...process.env, npm_config_cache: join(root, 'npm-cache') } });
    const marketplace = await effects.prepareClientMarketplace('codex', join(packages, 'codex'));
    const plugin = join(marketplace, 'plugins/ours');
    fs.rmSync(join(plugin, 'node_modules'), { recursive: true, force: true });
    await effects.prepareClientMarketplace('codex', join(packages, 'codex'));
    const cached = join(root, 'native-cache/ours');
    fs.cpSync(plugin, cached, { recursive: true });
    fs.rmSync(packages, { recursive: true });
    assert.equal(createRequire(join(cached, 'package.json'))('./index.cjs'), 'selected SDK');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('native command publication failure reports incomplete setup and retains its retry route', async () => {
  const configPath = '/home/me/.ours-client/profile.json';
  const sourcesPath = '/home/me/.ours-client/sources.json';
  const profile = { serverUrl: 'http://server:3050', endpoint: 'http://server:3050/daemon', expectedInstanceId: '12345678-1234-1234-1234-123456789abc', credentialPath: '/home/me/.ours-client/credential', installer: { sourcesPath, integrations: ['fleet'] } };
  const effects = fx({ json: { [configPath]: profile, [sourcesPath]: { packages: Object.fromEntries(
    ['sdk', 'cli', 'fleet'].map(name => [`@ours.network/${name}`, { type: 'npm', version: '1.2.3' }]),
  ) } }, text: { '/home/me/fleet.yaml': 'retained' } });
  effects.acquireClientPackages = async () => { throw new Error('configured npm prefix is not writable'); };
  assert.equal(await runInstall(['client', 'install'], effects), 2);
  const output = effects.recorder.out.join('\n');
  assert.match(output, /Client setup incomplete.*configured npm prefix is not writable/);
  assert.match(output, /Saved profile and settings retained.*Run ours-install.*interactive Fleet configuration/);
  assert.doesNotMatch(output, /Client setup complete|ours-fleet installed and initialized/);
  assert.deepEqual(effects.recorder.ran, []);
  effects.acquireClientPackages = async () => ({ localPackages: {}, packages: {}, fleetBin: '/exact/ours-fleet' });
  assert.equal(await runInstall(['client', 'install'], effects), 0);
});

test('domain maintenance stops only its selected writers in either installation mode', async () => {
  const { realEffects } = await import('../lib/effects.mjs');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  for (const mode of ['docker', 'packages']) {
    const root = mkdtempSync(join(tmpdir(), 'ours-selected-stop-'));
    try {
      const effects = realEffects({ env: { OURS_BUILD_LOCALLY: '1' }, home: root });
      effects.platform = { platform: 'linux' };
      const record = effects.newInstallation(join(root, 'server'), mode);
      const calls = [];
      effects.run = async (cmd, args) => {
        calls.push([cmd, ...args]);
        return { ok: true, code: args.includes('status') ? 6 : 0, stdout: '[]' };
      };
      await effects.serverLifecycle(record, 'stop', ['cowork']);
      if (mode === 'docker') {
        const stops = calls.filter(call => call.includes('stop'));
        assert.equal(stops.length, 1);
        assert.deepEqual(stops[0].slice(stops[0].indexOf('stop')), ['stop', 'cowork']);
      } else {
        assert.ok(calls.length > 0);
        assert.ok(calls.every(call => call[0].endsWith('/ours-cowork')), JSON.stringify(calls));
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
});

test('maintenance commands require explicit domain labels, destructive confirmation and compatible update selection', () => {
  const parse = target.parseNetworkArgs;
  for (const domain of ['daemon', 'telegram', 'cowork', 'messenger']) {
    assert.equal(parse(['server', 'backup', domain, 'before-change', '--state-dir', '/srv/ours']).domain, domain);
    assert.equal(parse(['server', 'restore', domain, 'before-change', '--state-dir', '/srv/ours', '--compatible']).compatible, true);
    assert.equal(parse(['server', 'reset', domain, '--state-dir', '/srv/ours', '--confirm']).confirm, true);
  }
  assert.equal(parse(['server', 'rebuild', '--state-dir', '/srv/ours']).operation, 'rebuild');
  assert.equal(parse(['server', 'update', '--state-dir', '/srv/ours', '--sources', '/input/next.json', '--compatible']).sources, '/input/next.json');
  for (const args of [
    ['backup', 'daemon', '../outside'], ['backup', 'daemon', 'ok', '--compatible'],
    ['restore', 'other', 'ok'], ['reset', 'daemon'], ['reset', 'daemon', '--confirm', '--compatible'],
    ['rebuild', '--compatible'], ['rebuild', '--sources', '/input/next.json'],
  ]) assert.throws(() => parse(['server', ...args, '--state-dir', '/srv/ours']));
});

test('shared layout is accepted only with its own config selection', () => {
  const record = { schema: 2, mode: 'packages', root: '/srv/ours', configPath: '/srv/ours/storage/state/daemon/config.json', sourcesPath: '/srv/ours/sources.json', workDir: '/srv/ours/runtime', project: 'ours-fixture', instanceId: '12345678-1234-1234-1234-123456789abc', services: ['daemon', 'telegram', 'cowork', 'messenger'] };
  assert.equal(plan.validateInstallation(record, record.root), record);
  assert.throws(() => plan.validateInstallation({ ...record, configPath: '/srv/ours/config.json' }, record.root));
  assert.throws(() => plan.validateInstallation({ ...record, schema: 3 }, record.root));
});

test('shared layout sends owner commands to component paths', async () => {
  const { realEffects } = await import('../lib/effects.mjs');
  const calls = [];
  const effects = realEffects({ env: { OURS_BUILD_LOCALLY: '1' }, home: '/tmp' });
  effects.platform = { platform: 'linux' };
  effects.run = async (command, args, options) => { calls.push({ command, args, env: options?.env }); return { code: 3, stdout: '' }; };
  const root = '/tmp/ours-layout-fixture';
  const record = { schema: 2, root, mode: 'packages', workDir: `${root}/runtime`, project: 'ours-fixture', services: ['daemon'], configPath: `${root}/storage/state/daemon/config.json` };
  await effects.serverLifecycle(record, 'status');
  assert.equal(calls[0].args[calls[0].args.indexOf('--state-dir') + 1], `${root}/storage/state/daemon`);
  calls.length = 0;
  await effects.serverAccess(record, 'access-issue');
  assert.deepEqual(calls.map(c => c.args[c.args.indexOf('--output') + 1]), [
    `${root}/storage/state/daemon/daemon-token`,
    `${root}/storage/state/credentials/telegram/daemon-token`,
    `${root}/storage/state/credentials/cowork/daemon-token`,
    `${root}/storage/state/credentials/messenger/daemon-token`,
  ]);
});

test('schema-1 and pending layout-conversion selections are refused as unsupported old layouts', () => {
  const oldRecord = { schema: 1, mode: 'packages', root: '/srv/ours', configPath: '/srv/ours/config.json', sourcesPath: '/srv/ours/sources.json', workDir: '/srv/ours/runtime', project: 'ours-fixture', instanceId: '12345678-1234-1234-1234-123456789abc', services: ['daemon', 'cowork'] };
  const marker = { version: 1, sourceRecord: oldRecord, backupPath: '/srv/ours/storage/backups/before-layout-2.tar', runningServices: ['daemon'] };
  const pending = { ...oldRecord, schema: 2, configPath: '/srv/ours/storage/state/daemon/config.json', layoutConversion: marker };
  for (const record of [oldRecord, pending, { ...oldRecord, layoutConversion: marker }]) {
    assert.throws(() => plan.validateInstallation(record, record.root), { message: plan.UNSUPPORTED_LAYOUT });
  }
  const current = { ...pending }; delete current.layoutConversion;
  assert.equal(plan.validateInstallation(current, current.root), current);
  const imported = { ...current, legacyMigrationSource: '/home/me/.ours/config.json' };
  assert.equal(plan.refuseOldLayout(imported, imported.root, () => ({ phase: 'complete' })), imported, 'a completed import is an ordinary schema-2 installation');
  for (const journal of [null, { phase: 'copied' }]) assert.throws(() => plan.refuseOldLayout(imported, imported.root, () => journal), { message: plan.UNSUPPORTED_LAYOUT });
});

test('package preparation keeps MCP and consumer state outside daemon scanning', async () => {
  const { realEffects } = await import('../lib/effects.mjs');
  const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const home = mkdtempSync(join(tmpdir(), 'ours-shared-prepare-'));
  try {
    const root = join(home, 'server');
    const source = join(home, 'sources.json');
    writeFileSync(source, JSON.stringify({ packages: Object.fromEntries(['sdk', 'cli', 'daemon', 'mcp', 'tg-connector', 'cowork', 'messenger-server'].map(name => [`@ours.network/${name}`, { type: 'npm', version: '1.2.3' }])) }));
    const effects = realEffects({ env: { OURS_BUILD_LOCALLY: '1' }, home });
    const record = { schema: 2, root, mode: 'packages', workDir: join(root, 'runtime'), sourcesPath: join(root, 'sources.json'), configPath: join(root, 'storage/state/daemon/config.json'), instanceId: '12345678-1234-1234-1234-123456789abc', port: 3050, coworkPort: 3052 };
    await effects.initializeSelection(record, source);
    mkdirSync(record.workDir, { mode: 0o700 });
    writeFileSync(join(record.workDir, '.packages-ready'), 'ready\n');
    effects.run = async (command, args, options) => {
      assert.equal(command, 'npm');
      assert.deepEqual(args, ['ls', '--omit=dev', '--all', '--json']);
      assert.equal(options.cwd, record.workDir);
      return { code: 0, stdout: '{"name":"prepared-runtime","dependencies":{}}\n' };
    };
    await effects.prepareInstallation(record, { runtimeOnly: true });
    assert.equal(JSON.parse(readFileSync(join(record.workDir, 'dependency-tree.json'))).name, 'prepared-runtime');
    assert.equal(existsSync(`${root}/storage/state/daemon/.ours-provenance`), false);
    assert.equal(existsSync(`${root}/storage/state/mcp`), false, 'runtime preparation must not rewrite live state before backup');
    await effects.prepareInstallation(record);
    const config = JSON.parse(readFileSync(record.configPath));
    assert.equal(config.stateDir, `${root}/storage/state/daemon`);
    assert.equal(config.networkMcp, undefined);
    assert.equal(existsSync(`${root}/storage/state/credentials/cowork`), true);
    assert.equal(existsSync(`${root}/storage/state/mcp/profile.json`), true);
    assert.equal(existsSync(`${root}/data`), false);
    assert.equal(existsSync(`${root}/storage/state/daemon/.mcp`), false);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('full-server and paired daemon maintenance select all writers and pass the common tree', async () => {
  const { realEffects } = await import('../lib/effects.mjs');
  assert.equal(target.parseNetworkArgs(['server', 'backup', 'server', 'snapshot', '--state-dir', '/srv/ours']).domain, 'server');
  assert.throws(() => target.parseNetworkArgs(['server', 'reset', 'server', '--confirm', '--state-dir', '/srv/ours']));
  for (const [domain, operation] of [['server', 'restore'], ['daemon', 'restore']]) for (const mode of ['packages', 'docker']) {
    const record = { schema: 2, root: '/srv/ours', mode, workDir: '/srv/ours/runtime', configPath: '/srv/ours/storage/state/daemon/config.json', project: 'ours-fixture', services: ['daemon', 'telegram', 'cowork', 'messenger'] };
    const effects = realEffects({ env: { OURS_BUILD_LOCALLY: '1' }, home: '/tmp' });
    const events = [];
    effects.serverLifecycle = async (_record, operation, selected) => { events.push([operation, selected]); return ['daemon', 'cowork']; };
    effects.run = async (command, args, options) => { events.push(['run', command, args, options]); return { code: 0, stdout: '' }; };
    await effects.serverMaintenance(record, { operation, domain, label: 'snapshot', confirm: true });
    assert.deepEqual(events[0], ['status', record.services]);
    assert.deepEqual(events[1], ['stop', record.services]);
    assert.equal(events[2][0], 'run');
    const call = events.find(event => event[0] === 'run' && (event[1] === process.execPath || event[2].includes('state-operation')));
    assert.ok(call, 'maintenance uses the installer Node runtime or its Docker service');
    if (mode === 'packages') {
      const { INSTALLER_ASSETS } = await import('../lib/effects.mjs');
      assert.equal(call[2][0], `${INSTALLER_ASSETS}scripts/maintenance/state-operation.mjs`);
    }
    if (mode === 'docker') {
      const removal = events.find(event => event[0] === 'run' && event[2].includes('rm'));
      assert.ok(removal, 'discard stopped mounts before swapping their parent');
      assert.ok(events.indexOf(call) > events.indexOf(removal));
    }
    const env = call[3].env;
    assert.equal(env.OURS_LIVE_ROOT, mode === 'docker' ? '/storage/state' : '/srv/ours/storage/state');
    assert.equal(env.OURS_STATE_DOMAIN, domain);
    if (operation === 'reset') { assert.ok(call[2].includes('--confirm')); assert.equal(call[2].includes('snapshot'), false); }
    assert.deepEqual(events.at(-1), ['start', ['daemon', 'cowork']]);
    events.length = 0;
    effects.run = async () => { throw new Error('restore refused'); };
    await assert.rejects(() => effects.serverMaintenance(record, { operation, domain, label: 'snapshot', confirm: true }), /restore refused/);
    assert.equal(events.some(e => e[0] === 'start'), false);
  }
});

test('daemon reset keeps Messenger stopped after the backed-up exchange and preserves desired services', async t => {
  const { realEffects } = await import('../lib/effects.mjs');
  const fs = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'ours-reset-')));
  t.after(() => fs.rmSync(root, {recursive:true, force:true}));
  const output = [], starts = [];
  const effects = realEffects({home:root,env:{OURS_BUILD_LOCALLY:'1'},out:line => output.push(line)});
  // This fixture covers the Messenger exchange; Telegram is opted out explicitly.
  const record = effects.newInstallation(root,'docker',{optionalComponents:[]});
  record.messengerIdentity = 'Alex';
  fs.mkdirSync(record.workDir);
  fs.writeFileSync(record.sourcesPath,'{}',{mode:0o600});
  const path = join(root,'installation.json');
  fs.writeFileSync(path,JSON.stringify(record),{mode:0o600});
  const running = new Set(record.services);
  let rows = [id('Alex','original-principal')], principal = 'original-principal', exchanges = 0, profileReady = false;
  effects.serverListIdentities = async () => rows;
  effects.serverDefaultPrincipal = async () => principal;
  effects.run = async (_cmd,args) => {
    const ok = stdout => ({code:0,stdout});
    if (args.includes('ps') && args.includes('--format')) return ok(JSON.stringify([...running].map(Service=>({Service,State:'running'}))));
    if (args.includes('stop')) for (const service of args.slice(args.indexOf('stop')+1)) running.delete(service);
    if (args.includes('room') && args.includes('list')) return ok('{"ok":true,"result":[]}');
    if (args.includes('--entrypoint') && args.includes('state-operation')) {
      assert.deepEqual([...running],['gateway']);
      return ok(JSON.stringify(['cowork']));
    }
    if (args.includes('state-operation')) {
      assert.deepEqual([...running],['gateway']);
      exchanges++;
      rows = []; principal = 'fresh-principal';
      return ok('Validated pre-reset backup: pre-reset-fixture\n');
    }
    if (args.at(-1) === 'ensure-mcp-profile') {
      assert.equal(exchanges, 1);
      profileReady = true;
    }
    if (args.includes('up')) {
      assert.ok(profileReady);
      const service = args.at(-1);
      if (service==='messenger' && !rows.length) throw Error('Messenger has no identity');
      starts.push(service);
      running.add(service);
    }
    return ok('');
  };
  const reset = {operation:'reset',domain:'daemon',confirm:true};
  await effects.serverMaintenance(record,reset);
  assert.deepEqual(starts,['daemon','cowork']);
  const saved = JSON.parse(fs.readFileSync(path));
  assert.equal(saved.daemonResetRecovery.originalPrincipalCid,'original-principal');
  assert.equal(saved.daemonResetRecovery.backupLabel,'pre-reset-fixture');
  assert.equal(saved.daemonResetRecovery.bindings.messenger.cid,'original-principal');
  assert.equal(saved.messengerIdentity,'Alex');
  assert.deepEqual(saved.services,record.services);
  assert.match(output.join('\n'),/Messenger.*restore|restore.*Messenger/is);
  assert.equal(JSON.parse(fs.readFileSync(join(record.workDir,'compose.recovery.json'))).services.messenger.restart,'no');
  const intent = JSON.parse(fs.readFileSync(join(root,'compose-intent.json'))).services;
  assert.equal(intent.messenger,true);
  await effects.serverLifecycle(saved,'start',['cowork','messenger'],{resume:saved.services});
  assert.equal(JSON.parse(fs.readFileSync(join(record.workDir,'compose.recovery.json'))).services.messenger.restart,'no');
  await effects.serverMaintenance(saved,reset);
  assert.equal(exchanges,1);
  assert.equal(running.has('messenger'),false);
});

test('daemon reset refuses an ambiguous exchange and preserves the actual maintenance failure', async t => {
  const { realEffects } = await import('../lib/effects.mjs');
  const fs = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'ours-reset-interrupted-')));
  t.after(() => fs.rmSync(root,{recursive:true,force:true}));
  const {runSetup}=await import('../lib/setup.mjs');
  const output=[];
  const effects = realEffects({home:root,env:{},out:line=>output.push(line)});
  effects.serverPreflight=async()=>{};
  const record=effects.newInstallation(root,'docker',{product:'plugin-only'});
  fs.mkdirSync(record.workDir); fs.writeFileSync(record.sourcesPath,'{}',{mode:0o600});
  const path=join(root,'installation.json'), intent=join(root,'compose-intent.json');
  fs.writeFileSync(path,JSON.stringify(record),{mode:0o600});
  const read=()=>JSON.parse(fs.readFileSync(path));
  let exchanges=0, restores=0, running=true, rows=[], stoppedCleanly=true, fail=true;
  const old='A'.repeat(64), other='B'.repeat(64);
  let principal=old;
  effects.run=async (_cmd,args)=>{
    const ok=stdout=>({code:0,stdout});
    if (args.includes('ps') && args.includes('--format')) return ok(JSON.stringify(running?[{Service:'daemon',State:'running'}]:[]));
    if (args.includes('ps') && args.includes('-aq') && !stoppedCleanly) return ok('dirty-writer');
    if (args.includes('inspect') && args.includes('dirty-writer')) return ok(JSON.stringify({Status:'exited',ExitCode:137}));
    if (args.includes('stop')) running=false;
    if (args.includes('up')) running=true;
    if (args.at(-1) === 'ensure-mcp-profile') return ok('');
    if (args.includes('--input-type=module')) {
      const {operation}=JSON.parse(args.at(-1));
      assert.ok(['list','principals'].includes(operation));
      return ok(JSON.stringify(operation==='list'?rows:[{handle:'default',name:'vitaly@macbook',cid:principal,routable:false,identities:rows.length}]));
    }
    if (args.includes('state-operation') && args.includes('restore')) {
      assert.equal(running,false); restores++;
      principal=args.includes('original')?old:other;
    }
    if (args.includes('state-operation') && args.includes('reset')) {
      exchanges++;
      if (fail) throw Error('backup medium full');
      rows=[]; principal='F'.repeat(63)+exchanges;
    }
    return ok('');
  };
  const cli=(...args)=>runSetup(['server',...args,'--state-dir',root],effects);
  await t.test('tools can explicitly reconcile the disk-full failure by confirming the observed default principal',async()=>{
    assert.equal(await cli('reset','daemon','--confirm'),2);
    assert.match(output.at(-1),/backup medium full/);
    assert.equal(read().daemonResetRecovery.phase,'exchanging');
    assert.equal(read().daemonResetRecovery.originalPrincipalCid,old);
    assert.equal(await cli('reset','daemon','--confirm'),2);
    assert.match(output.at(-1),/outcome/);
    assert.equal(exchanges,1);
    // An uncertain exchange that left another default principal requires its displayed CID.
    principal=other;
    assert.equal(await cli('recover','--confirm'),2);
    assert.match(output.slice(-2).join(' '),new RegExp(other));
    assert.equal(read().daemonResetRecovery.phase,'exchanging');
    assert.equal(await cli('stop'),0);
    const stopped=fs.readFileSync(intent);
    assert.equal(await cli('recover','--confirm','--principal-cid',other),0);
    assert.equal(read().daemonResetRecovery,undefined);
    assert.deepEqual(fs.readFileSync(intent),stopped);
    assert.equal(running,false);
    assert.equal(exchanges,1);
  });
  await t.test('a prepared CID mismatch can exit through an original daemon archive',async()=>{
    fs.writeFileSync(path,JSON.stringify({...record,daemonResetRecovery:{version:1,phase:'prepared',originalPrincipalCid:old,bindings:{}}}));
    principal=other;
    assert.equal(await cli('reset','daemon','--confirm'),2);
    assert.match(output.at(-1),/identity changed/i);
    assert.equal(exchanges,1);
    assert.equal(await cli('status'),0);
    assert.deepEqual(JSON.parse(output.at(-1)).daemonResetRecovery.restoreOriginal,['server','restore','daemon','LABEL','--state-dir',root]);
    running=true; stoppedCleanly=false;
    assert.equal(await cli('restore','daemon','original'),2);
    assert.equal(read().daemonResetRecovery.phase,'prepared');
    assert.equal(restores,0);
    stoppedCleanly=true;
    assert.equal(await cli('restore','daemon','wrong'),2);
    assert.match(output.at(-1),/original default principal/i);
    assert.equal(principal,other);
    assert.equal(await cli('restore','daemon','original'),0);
    assert.equal(principal,old);
    assert.equal(read().daemonResetRecovery,undefined);
    assert.equal(running,false);
    assert.equal(restores,2);
    assert.equal(exchanges,1);
  });
  // A fresh tools-only reset has no identity-bound service and completes normally.
  fail=false; rows=[];
  const freshRoot=join(root,'fresh');
  fs.mkdirSync(freshRoot,{mode:0o700});
  const fresh=effects.newInstallation(freshRoot,'docker',{product:'plugin-only'});
  await effects.serverMaintenance(fresh,{operation:'reset',domain:'daemon',confirm:true});
  assert.equal(JSON.parse(fs.readFileSync(join(freshRoot,'installation.json'))).daemonResetRecovery,undefined);
});

test('a second tools-only reset on macOS preserves an explicit Compose stop', async t=>{
  const {realEffects}=await import('../lib/effects.mjs');
  const fs=await import('node:fs'); const {join}=await import('node:path');
  const root=fs.realpathSync(fs.mkdtempSync(join((await import('node:os')).tmpdir(),'ours-mac-stop-')));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const e=realEffects({env:{},home:root,out:()=>{}}); e.platform={platform:'darwin'};
  const r=e.newInstallation(root,'docker',{product:'plugin-only'});
  fs.mkdirSync(r.workDir); fs.writeFileSync(r.sourcesPath,'{}',{mode:0o600});
  let running=true, exchanges=0; const starts=[];
  e.withResetDaemon=async (_r,_actual,fn)=>fn(e);
  e.serverListIdentities=async()=>[];
  e.serverDefaultPrincipal=async()=>'principal-'+exchanges;
  e.run=async (_cmd,args)=>{
    let stdout='';
    if(args.includes('state-operation') && args.includes('reset')) exchanges++;
    if(args.includes('ps')&&args.includes('--format')) stdout=JSON.stringify(running?[{Service:'daemon',State:'running'}]:[]);
    if(args.includes('stop')) running=false;
    if(args.includes('up')) { starts.push(args.at(-1)); running=true; }
    return {code:0,stdout};
  };
  const reset={domain:'daemon',operation:'reset',confirm:true};
  await e.serverMaintenance(r,reset);
  await e.serverLifecycle(r,'stop',['daemon']);
  await e.serverMaintenance(JSON.parse(fs.readFileSync(join(root,'installation.json'))),reset);
  assert.deepEqual(starts,['daemon']);
  assert.equal(JSON.parse(fs.readFileSync(join(root,'compose-intent.json'))).services.daemon,false);
});

test('prepared retry fences newly configured Cowork rooms when the default principal is unchanged',async t=>{
  const {realEffects}=await import('../lib/effects.mjs');
  const fs=await import('node:fs'); const {join}=await import('node:path');
  const root=fs.realpathSync(fs.mkdtempSync(join((await import('node:os')).tmpdir(),'ours-room-retry-')));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const e=realEffects({env:{},home:root,out:()=>{}});
  const r=e.newInstallation(root,'docker'); r.services=['daemon','cowork']; delete r.gateway;
  r.daemonResetRecovery={version:1,phase:'prepared',originalPrincipalCid:'principal',bindings:{cowork:[]}};
  const state=join(root,'storage','state');
  fs.mkdirSync(join(state,'cowork','rooms','room-created-during-stop'),{recursive:true});
  const running=new Set(r.services);
  let liveRooms=[{room_id:'room-one',identity_cid:'room-cid'}];
  e.serverListIdentities=async()=>running.has('reset')?[]:[id('Alex','principal')];
  e.serverDefaultPrincipal=async()=>running.has('reset')?'fresh-principal':'principal';
  e.serverLifecycle=async (_r,op,services)=>{
    if(op==='stop') services.forEach(s=>running.delete(s));
    if(op==='start') services.forEach(s=>running.add(s));
    return [...running].filter(s=>r.services.includes(s));
  };
  e.run=async (_cmd,args)=>{
    if(args.includes('room') && args.includes('list')) return {code:0,stdout:JSON.stringify({ok:true,result:liveRooms})};
    if(args.includes('--entrypoint') && args.includes('state-operation')) {
      assert.equal(running.has('cowork'),false);
      const {execFileSync}=await import('node:child_process');
      return {code:0,stdout:execFileSync(process.execPath,['-e',args[args.indexOf('-e')+1],state,'cowork'],{encoding:'utf8'})};
    }
    if(args.includes('state-operation')) running.add('reset');
    return {code:0,stdout:''};
  };
  await e.serverMaintenance(r,{domain:'daemon',operation:'reset',confirm:true});
  assert.equal(running.has('cowork'),false);
  assert.deepEqual(JSON.parse(fs.readFileSync(join(root,'installation.json'))).daemonResetRecovery.bindings.cowork,[{name:'room-one',cid:'room-cid'}]);
  running.clear(); running.add('daemon'); running.add('cowork'); liveRooms=[];
  await e.serverMaintenance(r,{domain:'daemon',operation:'reset',confirm:true});
  assert.equal(running.has('cowork'),false,'a room created after the live list must keep Cowork stopped');
  assert.equal(JSON.parse(fs.readFileSync(join(root,'installation.json'))).daemonResetRecovery.bindings.cowork,null);
  // An interruption stopped both writers while their original start intent and
  // the prepared, formerly empty owner inventory remained on disk.
  e.recordComposeIntent(r,'start',r.services,{});
  e.withResetDaemon=async (_record,_actual,action)=>action(e);
  for (const empty of [false,true]) {
    running.clear();
    if (empty) fs.rmdirSync(join(state,'cowork','rooms','room-created-during-stop'));
    await e.serverMaintenance(r,{domain:'daemon',operation:'reset',confirm:true});
    const saved=JSON.parse(fs.readFileSync(join(root,'installation.json')));
    // A proven empty room inventory leaves nothing identity-bound to recover: the condition is complete.
    if (empty) assert.equal(saved.daemonResetRecovery,undefined);
    else assert.equal(saved.daemonResetRecovery.bindings.cowork,null);
    assert.equal(running.has('cowork'),empty);
  }
});

test('a stopped daemon owner operation must prove clean shutdown without making it bootable', async t => {
  const {realEffects} = await import('../lib/effects.mjs');
  const fs = await import('node:fs');
  const {join} = await import('node:path');
  const {tmpdir} = await import('node:os');
  const root=fs.realpathSync(fs.mkdtempSync(join(tmpdir(),'ours-probe-')));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const effects=realEffects({env:{},home:root});
  const record=effects.newInstallation(root,'docker',{product:'plugin-only'});
  const {spawnSync}=await import('node:child_process');
  const daemon=join(root,'entrypoint.sh'), health=join(root,'health.mjs'), ready=join(root,'ready');
  fs.writeFileSync(daemon,`exec node -e 'const fs=require("node:fs");process.on("SIGTERM",()=>process.exit(Number(process.env.EXIT_CODE)));fs.writeFileSync(process.env.READY,"ready");setInterval(()=>{},1000)'`);
  fs.writeFileSync(health,'process.exit((await import("node:fs")).existsSync(process.env.READY)?0:1)');
  const calls=[];
  let exitCode=17;
  effects.run=async (_cmd,args)=>{
    calls.push(args);
    if(!args.includes('run')) return {code:0,stdout:''};
    const wrapper=args[args.indexOf('-c')+1].replace('/opt/ours/docker/entrypoint.sh',daemon)
      .replace('/opt/ours/docker/healthcheck.mjs',health);
    const child=spawnSync('/bin/sh',['-c',wrapper,'recovery',process.execPath,'-e','process.stdout.write("[]")'],{
      env:{...process.env,READY:ready,EXIT_CODE:String(exitCode)},encoding:'utf8',timeout:8000});
    if (child.status!==0) throw Error(child.stderr);
    return {code:0,stdout:child.stdout};
  };
  const read=()=>effects.withResetDaemon(record,[],owner=>owner.serverListIdentities(record));
  await assert.rejects(read(),/clean shutdown/);
  exitCode=0; fs.unlinkSync(ready);
  assert.deepEqual(await read(),[]);
  const launch=calls.find(args=>args.includes('run'));
  assert(launch.includes('--rm') && launch.includes('--no-deps') && launch.includes('timeout'));
  assert(!calls.some(args=>args.includes('up') || args.includes('--service-ports')));
  assert.equal(fs.existsSync(join(root,'compose-intent.json')),false);
});

test('package daemon reset refuses an unproven manager registration before mutation', async () => {
  const { realEffects } = await import('../lib/effects.mjs');
  const effects = realEffects({env:{},home:'/tmp'});
  effects.platform={platform:'linux'};
  const root='/tmp/no-ours-reset-manager';
  const record=effects.newInstallation(root,'packages');
  effects.serverListIdentities=async()=>[id('messenger','previous')];
  effects.serverDefaultPrincipal=async()=>'previous';
  const calls=[];
  effects.run=async (_cmd,args)=>{calls.push(args);return {code:0,stdout:'active'};};
  await assert.rejects(effects.serverMaintenance(record,{operation:'reset',domain:'daemon',confirm:true}),/registration|manager|intent/i);
  assert(!calls.some(args=>args.some(a=>['stop','uninstall-service','disable','reset'].includes(a))));
});

test('a same-name native daemon registration owned by another state directory is refused before shutdown', async t=>{
  const {realEffects}=await import('../lib/effects.mjs');
  const fs=await import('node:fs');
  const {join,dirname}=await import('node:path');
  const home=fs.realpathSync(fs.mkdtempSync(join((await import('node:os')).tmpdir(),'ours-native-owner-')));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const effects=realEffects({env:{},home});
  effects.platform={platform:'linux'};
  const root=join(home,'server');fs.mkdirSync(root,{mode:0o700});
  const record=effects.newInstallation(root,'packages');
  record.services=['daemon'];
  const unit=join(home,'.config/systemd/user/ours-daemon.service');
  fs.mkdirSync(dirname(unit),{recursive:true});
  fs.writeFileSync(unit,'# Managed by @ours.network/daemon\n[Service]\nEnvironment=OURS_STATE_DIR="/another/state/daemon"\n');
  effects.serverListIdentities=async()=>[];
  effects.serverDefaultPrincipal=async()=>'principal';
  const calls=[];
  effects.run=async (_cmd,args)=>{
    calls.push(args);
    let stdout='';
    if(args.includes('show')) stdout='LoadState=loaded\nActiveState=active\nFragmentPath='+unit+'\nUnitFileState=enabled\n';
    if(args.includes('--dry-run')) stdout=JSON.stringify({dryRun:true,conflict:{message:'different state directory'}});
    return {code:0,stdout};
  };
  await assert.rejects(effects.serverMaintenance(record,{domain:'daemon',operation:'reset',confirm:true}),/registration|different state directory/i);
  assert(calls.some(args=>args.includes('uninstall-service') && args.includes('--dry-run')));
  assert(!calls.some(args=>args.includes('uninstall-service') && !args.includes('--dry-run')));
  assert.equal(fs.existsSync(join(root,'installation.json')),false);
});

for (const changedCustody of [true,false]) test(changedCustody
  ? 'prepared package retry refuses changed manager custody before shutdown'
  : 'prepared package retry proves writer exit before retirement and resumes a durable clean fence',async t=>{
  const {realEffects}=await import('../lib/effects.mjs');
  const fs=await import('node:fs'); const {join,dirname}=await import('node:path');
  const home=fs.realpathSync(fs.mkdtempSync(join((await import('node:os')).tmpdir(),'ours-native-fence-')));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const e=realEffects({env:{},home,out:()=>{}}); e.platform={platform:'linux'};
  const root=join(home,'server'); fs.mkdirSync(root,{mode:0o700});
  const r=e.newInstallation(root,'packages'); r.services=['daemon'];
  r.daemonResetRecovery={version:1,phase:'prepared',originalPrincipalCid:'prior',bindings:{},nativeActivation:{daemon:'enabled'}};
  const name='ours-daemon.service',path=join(home,'.config/systemd/user',name);
  fs.mkdirSync(dirname(path),{recursive:true}); fs.writeFileSync(path,'managed');
  let restored=false;
  let active=true, enabled=true, owned=!changedCustody, exitStatus=137, exchanges=0, retired=0, interruptRetirement=false;
  e.withResetDaemon=async (_r,_actual,fn)=>fn(e);
  e.serverListIdentities=async()=>[];
  e.serverDefaultPrincipal=async()=>restored || !exchanges?'prior':'fresh-'+exchanges;
  e.verifyHostProfile=async()=>{};
  e.run=async (_cmd,args)=>{
    let stdout='',code=0;
    if(args.includes('status')) code=active?0:3;
    if(args.includes('show') && interruptRetirement && retired) {
      interruptRetirement=false; throw Error('interrupted after retirement');
    }
    if(args.includes('show')) stdout=fs.existsSync(path)?[
      'LoadState=loaded','UnitFileState='+(enabled?'enabled':'disabled'),'FragmentPath='+path,
      'DropInPaths='+(owned?'':'/foreign/drop-in'),'ActiveState='+(active?'active':'inactive'),
      'MainPID='+(active?555:0),'ExecMainPID=555','ExecMainCode=1','ExecMainStatus='+exitStatus,'Result='+(exitStatus?'exit-code':'success'),
    ].join('\n'):'LoadState=not-found\nActiveState=inactive';
    if(args.includes('uninstall-service')) {
      if(args.includes('--dry-run')) stdout=JSON.stringify({dryRun:true,changed:true,action:'uninstall',unitName:name,serviceFile:path,stateDir:join(root,'storage/state/daemon')});
      else {retired++; active=false; fs.rmSync(path,{force:true});}
    }
    if(args.includes('is-active')) code=active?0:3;
    if(args.includes('disable')) enabled=false;
    if(args.includes('stop')) active=false;
    if(args.includes('install-service')) {active=true; enabled=true; fs.writeFileSync(path,'managed');}
    if(args.includes('reset')) exchanges++;
    if(args.includes('restore')) restored=true;
    return {code,stdout};
  };
  const reset={domain:'daemon',operation:'reset',confirm:true};
  if(changedCustody) {
    await assert.rejects(e.serverMaintenance(r,reset),/registration|drop-in|ownership/);
    assert.deepEqual([active,enabled,retired,exchanges],[true,true,0,0]);
    return;
  }
  await assert.rejects(e.serverMaintenance(r,reset),/clean|termination/);
  assert.deepEqual([active,retired,exchanges],[false,0,0]);
  exitStatus=0; interruptRetirement=true;
  await assert.rejects(e.serverMaintenance(r,reset),/interrupted after retirement/);
  const saved=JSON.parse(fs.readFileSync(join(root,'installation.json')));
  assert.equal(saved.daemonResetRecovery.phase,'fenced');
  assert.deepEqual([retired,exchanges],[1,0]);
  await e.serverMaintenance(saved,reset);
  assert.deepEqual([retired,exchanges,active],[1,1,true]);
  // A daemon-only installation has no identity-bound service; the new default principal needs no recovery.
  const current=()=>JSON.parse(fs.readFileSync(join(root,'installation.json')));
  assert.equal(current().daemonResetRecovery,undefined);
  const {runSetup}=await import('../lib/setup.mjs');
  e.serverPreflight=async()=>{};
  const cli=(...args)=>runSetup(['server',...args,'--state-dir',root],e);
  assert.equal(await cli('stop'),0);
  assert.equal(active,false);
  assert.equal(await cli('start'),0);
  assert.deepEqual([active,enabled],[true,true]);
});

test('package setup records the installed build before allowing state maintenance', async () => {
  const { realEffects } = await import('../lib/effects.mjs');
  const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const root = mkdtempSync(join(tmpdir(), 'ours-build-state-'));
  try {
    const record = { schema: 2, root, mode: 'packages', workDir: join(root, 'runtime') };
    mkdirSync(record.workDir, { mode: 0o700 });
    writeFileSync(join(record.workDir, 'package-lock.json'), '{"name":"selected-build"}\n', { mode: 0o600 });
    for (const name of ['daemon', 'telegram', 'cowork', 'messenger']) mkdirSync(join(root, 'storage/state', name), { recursive: true, mode: 0o700 });
    const effects = realEffects({ env: { OURS_BUILD_LOCALLY: '1' }, home: root });
    effects.run = async (cmd, args, options) => {
      assert.equal(cmd, 'npm'); assert.deepEqual(args, ['ls', '--omit=dev', '--all', '--json']);
      assert.equal(options.cwd, record.workDir); return { code: 0, stdout: '{"dependencies":{}}\n' };
    };
    await effects.recordInstallationBuild(record);
    await effects.recordInstallationBuild(record);
    for (const name of ['daemon', 'telegram', 'cowork', 'messenger']) {
      assert.equal(readFileSync(join(root, 'storage/state', name, '.ours-provenance/package-lock.json'), 'utf8'), '{"name":"selected-build"}\n');
    }
    writeFileSync(join(record.workDir, 'package-lock.json'), '{"name":"different-build"}\n');
    await assert.rejects(() => effects.recordInstallationBuild(record), /provenance|build/i);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('Docker maintenance refuses unclean source containers before archive or removal', async () => {
  const { realEffects } = await import('../lib/effects.mjs');
  const effects = realEffects({ env: { OURS_BUILD_LOCALLY: '1' }, home: '/tmp' });
  const calls = [];
  effects.serverLifecycle = async () => ['daemon'];
  effects.run = async (command, args) => {
    calls.push(args);
    if (args.includes('ps')) return { code: 0, stdout: 'fixture-container\n' };
    if (args.includes('inspect')) return { code: 0, stdout: JSON.stringify({ Status: 'exited', ExitCode: 137, OOMKilled: true, Dead: false }) };
    return { code: 0, stdout: '' };
  };
  const record = { schema: 2, root: '/srv/ours', mode: 'docker', workDir: '/srv/ours/runtime', project: 'ours-fixture', services: ['daemon'] };
  await assert.rejects(() => effects.serverMaintenance(record, { operation: 'restore', domain: 'server', label: 'snapshot' }), /cleanly/);
  assert.equal(calls.some(args => args.includes('rm') || args.includes('state-operation')), false);
});

test('addressed consumer restore excludes unrelated writers and uses its own subtree', async () => {
  const { realEffects } = await import('../lib/effects.mjs');
  const record = { schema: 2, root: '/srv/ours', mode: 'packages', workDir: '/srv/ours/runtime', services: ['daemon', 'telegram', 'cowork', 'messenger'] };
  const effects = realEffects({ env: { OURS_BUILD_LOCALLY: '1' }, home: '/tmp' });
  const events = [];
  effects.serverLifecycle = async (_record, operation, selected) => { events.push([operation, selected]); return ['cowork']; };
  effects.run = async (command, args, options) => { events.push(['run', options.env]); return { code: 0, stdout: '' }; };
  await effects.serverMaintenance(record, { operation: 'restore', domain: 'cowork', label: 'snapshot' });
  assert.deepEqual(events[0], ['status', ['cowork']]);
  assert.deepEqual(events[1], ['stop', ['cowork']]);
  assert.equal(events[2][1].OURS_LIVE_ROOT, '/srv/ours/storage/state/cowork');
  assert.equal(events[2][1].OURS_STATE_DOMAIN, 'cowork');
  assert.deepEqual(events[3], ['start', ['cowork']]);
});

test('Docker mutations refuse a surviving one-off operation while status remains available', async () => {
  const { realEffects } = await import('../lib/effects.mjs');
  const effects = realEffects();
  const record = { mode: 'docker', project: 'ours-fixture' };
  effects.run = async (_cmd, args) => ({ code: 0, stdout: args[0] === 'ps' ? 'active-operation\n' : args.includes('version') ? '2.35.0\n' : '28.0\n' });
  await assert.rejects(effects.serverPreflight(record, 'restore'), /another.*operation/i);
  await effects.serverPreflight(record, 'status');
});

test('published server packages need no source-build toolchain during preflight', async () => {
  const { realEffects } = await import('../lib/effects.mjs');
  const effects = realEffects();
  const packages = Object.fromEntries(['sdk', 'cli', 'daemon', 'mcp', 'tg-connector', 'cowork', 'messenger-server'].map(name => [`@ours.network/${name}`, { type: 'npm', version: '1.2.3' }]));
  effects.readJson = path => { assert.equal(path, '/supplied/sources.json'); return { packages }; };
  const checked = [];
  effects.run = async (command) => {
    checked.push(command);
    if (['python3', 'git', 'make', 'cc'].includes(command)) throw new Error('source-build tools are absent');
    return { code: 0, stdout: '' };
  };
  await effects.serverPreflight({ mode: 'packages' }, 'install', { sourcePath: '/supplied/sources.json' });
  assert.ok(checked.includes('node') && checked.includes('npm'));
});

test('MCP is selected with harness plugins and excluded from server, CLI-only and Fleet-only installs', () => {
  assert.ok(!plan.SERVER_PACKAGES.includes('@ours.network/mcp'));
  assert.ok(plan.SERVER_PACKAGES.includes('@ours.network/daemon'));
  assert.ok(!plan.SERVER_PACKAGES.includes('@ours.network/fleet'));
  for (const selected of [[], ['fleet'], ['codex'], ['claude-code']]) assert.ok(!plan.clientPackageNames(selected).includes('daemon'));
  assert.deepEqual(plan.clientPackageNames([]), ['sdk', 'cli']);
  assert.deepEqual(plan.clientPackageNames(['fleet']), ['sdk', 'cli', 'fleet']);
  for (const plugin of ['codex', 'claude-code']) {
    assert.deepEqual(plan.clientPackageNames([plugin]), ['sdk', 'cli', 'mcp', 'fleet', plugin]);
  }
  assert.equal(plan.clientPackageNames(['codex', 'claude-code']).filter(name => name === 'mcp').length, 1);
});

test('client gateway capability rejection occurs before importing active managed inputs', async () => {
  const profile = { serverUrl: 'http://server:3050/base', endpoint: 'http://server:3050/base/daemon', expectedInstanceId: '12345678-1234-1234-1234-123456789abc', credentialPath: '/home/me/token', installer: { integrations: ['fleet'] } };
  const effects = fx({ profile, json: { '/home/me/profile.json': profile } });
  let imported = false;
  effects.qualifyGatewayClient = async () => { throw new Error('old Fleet artifact'); };
  effects.importClientProfile = () => { imported = true; throw new Error('must not import'); };
  assert.equal(await runInstall(['client', 'install', '--config', '/home/me/profile.json'], effects), 2);
  assert.equal(imported, false);
  assert.deepEqual(effects.recorder.wrote, []);
  assert.match(effects.recorder.out.join('\n'), /old Fleet artifact/);
});

test('explicit reset recovery confirms the new default principal, selects the Messenger identity and retains the stopped daemon intent', async t => {
  const {realEffects} = await import('../lib/effects.mjs');
  const {runSetup} = await import('../lib/setup.mjs');
  const fs = await import('node:fs');
  const {join} = await import('node:path');
  const root = fs.realpathSync(fs.mkdtempSync(join((await import('node:os')).tmpdir(),'ours-recover-')));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const output=[], activations=[], starts=[];
  const e=realEffects({home:root,env:{},out:msg=>output.push(msg)});
  const record={...e.newInstallation(root,'docker'),services:['daemon','messenger'],messengerIdentity:'Alex'};
  delete record.gateway;
  const selection=join(root,'installation.json');
  const read=()=>JSON.parse(fs.readFileSync(selection));
  const old='A'.repeat(64), fresh='B'.repeat(64);
  const former={name:'Alex',cid:old,agentId:agentId('Alex')};
  fs.writeFileSync(selection,JSON.stringify({...record,daemonResetRecovery:{version:1,phase:'pending',originalPrincipalCid:old,
    backupLabel:'pre-reset-real',bindings:{messenger:former}}}),{mode:0o600});
  fs.writeFileSync(join(root,'compose-intent.json'),JSON.stringify({version:1,instanceId:record.instanceId,services:{daemon:false,messenger:false}}),{mode:0o600});
  const state=join(root,'storage/state'), messengerDir=join(state,'messenger');
  fs.mkdirSync(messengerDir,{recursive:true});
  const push=join(messengerDir,'push.json'), queue=join(messengerDir,'notification-outbox.json');
  e.run=async(_cmd,args)=>{
    const script=args.indexOf('-e');
    if (args.at(-1) === 'ensure-mcp-profile') return {code:0,stdout:''};
    assert.ok(script>=0 && args.includes('state-operation'));
    const {execFileSync}=await import('node:child_process');
    return {code:0,stdout:execFileSync(process.execPath,['-e',args[script+1],state,...args.slice(script+3)],{encoding:'utf8'})};
  };
  // The reset daemon has a new default principal and no identities.
  let rows=[], creations=0, selections=0, failReadiness=false;
  e.withInstallationLock=async(_root,fn)=>fn();
  e.serverPreflight=async()=>{};
  e.serverLifecycle=async(_record,operation,selected)=>{
    if(operation==='status') return [];
    if(operation==='start') { starts.push(selected); if(failReadiness) throw Error('readiness failure'); }
  };
  e.withResetDaemon=async(_record,running,fn)=>{ activations.push(running); return fn(e); };
  e.serverListIdentities=async()=>rows;
  e.serverDefaultPrincipal=async()=>fresh;
  e.serverEnsureMessengerIdentity=async(current,name,options)=>{
    assert.deepEqual(options,{recover:true});
    assert.equal(read().daemonResetRecovery.confirmedPrincipalCid,fresh,'the principal is confirmed before any identity is created');
    selections++;
    if (!rows.some(row=>row.name===name)) { creations++; rows=[...rows,id(name,fresh)]; }
    return {name,cid:fresh,agentId:agentId(name),created:false};
  };
  e.serverVerifyMessengerIdentity=async(_record,wanted,principalCid)=>{
    assert.equal(principalCid,fresh);
    const row=rows.find(row=>row.id===wanted && row.principalCid===fresh);
    return row ? {name:row.name,cid:fresh,agentId:row.id} : null;
  };
  const recover=(...flags)=>runSetup(['server','recover','--state-dir',root,'--confirm',...flags],e);
  assert.equal(await runSetup(['server','status','--state-dir',root],e),0);
  const status=JSON.parse(output.at(-1)).daemonResetRecovery;
  assert.equal(status.phase,'pending');
  assert.equal(status.backupLabel,'pre-reset-real');
  assert.equal(status.originalPrincipalCid,old);
  assert.match(status.blocked.messenger,/messenger-identity/);
  assert.equal(await recover(),2);
  assert.match(output.slice(-2).join(' '),new RegExp(fresh));
  assert.match(output.at(-1),/principal-cid/);
  for (const removed of [['--identity-name','Alex'],['--root-cid',fresh]]) {
    assert.equal(await recover(...removed),2);
    assert.match(output.at(-1),/Unexpected or repeated option/);
  }
  const before=fs.readFileSync(selection);
  assert.equal(await recover('--principal-cid',old),2);
  assert.deepEqual(fs.readFileSync(selection),before);
  assert.equal(await recover('--principal-cid',fresh),2);
  assert.match(output.at(-1),/messenger-identity/);
  assert.equal(read().daemonResetRecovery.confirmedPrincipalCid,fresh);
  assert.equal(read().daemonResetRecovery.bindings.messenger.cid,old);
  assert.equal(selections,0);
  const legacy=JSON.stringify({subscriptions:[{endpoint:'old subscription'}]});
  fs.writeFileSync(push,legacy);
  assert.equal(await recover('--messenger-identity','messenger'),2);
  assert.match(output.at(-1),/unscoped|subscriptions/i);
  assert.equal(fs.readFileSync(push,'utf8'),legacy);
  assert.equal(read().messengerIdentity,'Alex');
  const scoped=JSON.stringify({version:3,identities:{[old]:{bindings:[]}}});
  fs.writeFileSync(push,scoped); // model the original owner having upgraded its store
  fs.writeFileSync(queue,JSON.stringify({entries:[{id:'old-notification'}]}));
  assert.equal(await recover('--messenger-identity','messenger'),2);
  assert.match(output.at(-1),/outbox|queued/i);
  assert.equal(JSON.parse(fs.readFileSync(queue)).entries[0].id,'old-notification');
  fs.writeFileSync(queue,JSON.stringify({entries:[]}));
  failReadiness=true;
  assert.equal(await recover('--messenger-identity','messenger'),2);
  assert.match(output.at(-1),/readiness failure/);
  assert.equal(read().messengerIdentity,'messenger');
  assert.ok(read().daemonResetRecovery);
  failReadiness=false;
  assert.equal(await recover(),0);
  assert.equal(read().daemonResetRecovery,undefined);
  assert.equal(fs.readFileSync(push,'utf8'),scoped);
  assert.deepEqual([selections,creations],[3,1],'an explicit selection creates the identity once and reuses it');
  assert.ok(activations.length && activations.every(s=>s.length===0));
  assert.ok(starts.length && starts.every(s=>s.length===0));
  assert.equal(await recover(),2);
});

test('original daemon restore checks retained room and route CIDs before resuming the selected intent', async t=>{
  const {realEffects} = await import('../lib/effects.mjs');
  const {runSetup} = await import('../lib/setup.mjs');
  const fs = await import('node:fs');
  const {join} = await import('node:path');
  const {execFileSync} = await import('node:child_process');
  const root=fs.realpathSync(fs.mkdtempSync(join((await import('node:os')).tmpdir(),'ours-restore-bindings-')));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const output=[], running=new Set(['daemon']);
  const e=realEffects({home:root,env:{},out:msg=>output.push(msg)});
  e.serverPreflight=async()=>{};
  e.withInstallationLock=async(_root,fn)=>fn();
  const record={...e.newInstallation(root,'docker'),services:['daemon','telegram','cowork','messenger'],messengerIdentity:'Alex'};
  delete record.gateway;
  const old='A'.repeat(64), room='B'.repeat(64), route='C'.repeat(64), peer='D'.repeat(64);
  const state=join(root,'storage/state'), selection=join(root,'installation.json');
  fs.mkdirSync(record.workDir); fs.writeFileSync(record.sourcesPath,'{}',{mode:0o600});
  fs.mkdirSync(join(state,'cowork/rooms/r1'),{recursive:true}); fs.mkdirSync(join(state,'telegram/t1'),{recursive:true});
  const roomPath=join(state,'cowork/rooms/r1/room.json'), routePath=join(state,'telegram/t1/connection.json');
  fs.writeFileSync(roomPath,JSON.stringify({room_id:'r1',identity_name:'Room R',identity_agent_id:agentId('Room R'),identity_cid:room}));
  const routeBytes=JSON.stringify({v:1,name:'t1',identityId:agentId('t1'),peerCid:peer,leaseToken:'retained-route-lease'});
  fs.writeFileSync(routePath,routeBytes);
  fs.writeFileSync(selection,JSON.stringify({...record,daemonResetRecovery:{version:1,phase:'pending',originalPrincipalCid:old,
    backupLabel:'pre-reset-real',bindings:{messenger:{name:'Alex',cid:old,agentId:agentId('Alex')},cowork:[{name:'r1',cid:room}],telegram:[{name:'t1',cid:route}]}}}),{mode:0o600});
  fs.writeFileSync(join(root,'compose-intent.json'),JSON.stringify({version:1,instanceId:record.instanceId,
    services:{daemon:true,messenger:true,cowork:false,telegram:true}}),{mode:0o600});
  const fresh='E'.repeat(64);
  // Cowork rooms and Telegram routes here act as identities of additional principals with their own CIDs.
  let rows=[], principal=old, restores=0, temporaryReads=0, creations=0, restoredPrincipal=old;
  fs.mkdirSync(join(state,'messenger'));
  e.run=async(_cmd,args)=>{
    const ok=stdout=>({code:0,stdout});
    if (args.includes('ps') && args.includes('--format')) return ok(JSON.stringify([...running].map(Service=>({Service,State:'running'}))));
    if (args.includes('stop')) for (const service of args.slice(args.indexOf('stop')+1)) running.delete(service);
    if (args.includes('up')) running.add(args.at(-1));
    if (args.includes('state-operation') && args.includes('restore')) {
      assert.deepEqual([...running],[]);
      restores++; principal=restoredPrincipal;
      rows=[id('Alex',restoredPrincipal),id('Room R',room,'rooms'),id('t1',peer,'routes')]; // valid principal, wrong route
    }
    if (args.includes('state-operation') && args.includes('reset')) {
      rows=[]; principal=fresh; return ok('Validated pre-reset backup: pre-reset-second');
    }
    if (args.includes('exec') && args.includes('telegram') && args.includes('node')) return ok(JSON.stringify([{name:'t1',cid:route}]));
    if (args.includes('--entrypoint') && args.includes('state-operation')) {
      return ok(execFileSync(process.execPath,['-e',args[args.indexOf('-e')+1],state,...args.slice(args.indexOf('-e')+3)],{encoding:'utf8'}));
    }
    if (args.at(-1) === 'ensure-mcp-profile') return ok('');
    if (args.includes('--input-type=module')) {
      const call=JSON.parse(args.at(-1));
      if (call.operation==='principals') return ok(JSON.stringify([{handle:'default',name:'vitaly@macbook',cid:principal,routable:true,identities:rows.length}]));
      if (call.operation==='create') {
        assert.equal(JSON.parse(fs.readFileSync(selection)).daemonResetRecovery.confirmedPrincipalCid,principal);
        assert.equal(call.type,'application');
        creations++;
        rows=[...rows,id(call.name,principal)];
        return ok(JSON.stringify({info:{id:agentId(call.name),name:call.name,type:call.type,principal:'default',principalCid:principal}}));
      }
      assert.equal(call.operation,'list');
      if(args.includes('--entrypoint')) temporaryReads++;
      return ok(JSON.stringify(rows));
    }
    return ok('');
  };
  const cli=(...args)=>runSetup(['server',...args,'--state-dir',root],e);
  assert.equal(await cli('restore','daemon','pre-reset-real'),2);
  assert.match(output.at(-1),/telegram stopped/i);
  assert.ok(temporaryReads>0);
  assert.deepEqual([...running],['daemon','messenger']);
  const saved=JSON.parse(fs.readFileSync(selection));
  assert.equal(saved.daemonResetRecovery.backupLabel,'pre-reset-real');
  assert.equal(JSON.parse(fs.readFileSync(join(record.workDir,'compose.recovery.json'))).services.telegram.restart,'no');
  rows.at(-1).principalCid=route;
  assert.equal(await cli('recover','--confirm'),0);
  assert.equal(restores,1);
  assert.deepEqual([...running].sort(),['daemon','messenger','telegram']);
  assert.equal(fs.readFileSync(routePath,'utf8'),routeBytes);
  assert.equal(JSON.parse(fs.readFileSync(roomPath)).identity_cid,room);
  assert.equal(JSON.parse(fs.readFileSync(selection)).daemonResetRecovery,undefined);

  assert.equal(await cli('reset','daemon','--confirm'),0);
  assert.equal(await cli('recover','--confirm','--principal-cid',fresh,'--messenger-identity','Alex'),2);
  assert.deepEqual([...running].sort(),['daemon','messenger']);
  const partial=JSON.parse(fs.readFileSync(selection)).daemonResetRecovery;
  assert.equal(partial.confirmedPrincipalCid,fresh);
  assert.equal(partial.messengerRebind.cid,fresh);
  assert.deepEqual(partial.verified.services,['messenger']);
  assert.equal(await cli('recover','--confirm'),2);
  assert.match(output.at(-1),/telegram stopped/i);
  assert.equal(creations,1);
  assert.equal(fs.readFileSync(routePath,'utf8'),routeBytes);
  assert.equal(JSON.parse(fs.readFileSync(roomPath)).identity_cid,room);
  const snapshot=fs.readFileSync(selection);
  const read=()=>JSON.parse(fs.readFileSync(selection)).daemonResetRecovery;
  const rewind=()=>{
    fs.writeFileSync(selection,snapshot); rows=[id('Alex',fresh)]; principal=fresh;
    running.clear(); running.add('daemon'); running.add('messenger');
  };
  await t.test('ordinary lifecycle respects partial authorization and directs repeated reset to recovery',async()=>{
    rewind();
    const before = fs.readFileSync(selection);
    const intent = join(root,'compose-intent.json'), beforeIntent = fs.readFileSync(intent);
    const run = e.run, commands = [];
    e.run = async (cmd,args,options) => { commands.push(args); return run(cmd,args,options); };
    try {
      assert.equal(await cli('reset','daemon','--confirm'),2);
      assert.match(output.at(-1),/server recover/);
      assert.deepEqual(commands,[]);
      assert.deepEqual(fs.readFileSync(selection),before);
      assert.equal(await cli('start'),0);
      assert.deepEqual([...running].sort(),['daemon','messenger']);
      principal=peer;
      assert.equal(await cli('restart'),2);
      assert.match(output.at(-1),/server recover/);
      assert.ok(!running.has('messenger'));
      assert.deepEqual(read().verified.services,[]);
      assert.equal(JSON.parse(fs.readFileSync(join(record.workDir,'compose.recovery.json'))).services.messenger.restart,'no');
      assert.equal(await cli('stop'),0);
      principal=fresh;
      assert.equal(await cli('recover','--confirm'),2);
      assert.deepEqual([...running],[]);
    } finally { e.run=run; fs.writeFileSync(intent,beforeIntent); }
  });
  await t.test('the same principal cannot activate a moved or temporary Messenger identity after partial verification',async()=>{
    for (const [command, observed] of [['start',{principal:'other',principalCid:peer}],['restart',{temporary:true}],['backup',{principal:'other',principalCid:peer}]]) {
      rewind();
      const current=JSON.parse(snapshot);
      current.messengerIdentity='Personal';
      current.daemonResetRecovery.messengerRebind={name:'Personal',cid:fresh,agentId:agentId('Personal')};
      fs.writeFileSync(selection,JSON.stringify(current));
      rows.push(id('Personal',fresh));
      assert.equal(await cli('restart'),0);
      assert.equal(running.has('messenger'),true);
      Object.assign(rows.at(-1),observed);
      if (command==='backup') assert.equal(await cli('backup','daemon','partial'),0);
      else {
        assert.equal(await cli(command),2);
        assert.match(output.at(-1),/server recover/);
      }
      assert.equal(running.has('messenger'),false);
      assert.deepEqual(read().verified.services,[]);
      assert.equal(JSON.parse(fs.readFileSync(join(record.workDir,'compose.recovery.json'))).services.messenger.restart,'no');
    }
  });
  await t.test('an unchanged original principal cannot resume a room or route whose owner CID changed',async()=>{
    for (const service of ['cowork','telegram']) {
      rewind();
      fs.writeFileSync(selection,JSON.stringify(saved));
      principal=old;
      rows=[id('Alex',old),id('Room R',service==='cowork'?room:peer,'rooms'),id('t1',service==='telegram'?route:peer,'routes')];
      assert.equal(await cli('recover','--confirm'),2);
      assert.ok(read().verified.services.includes(service));
      assert.equal(await cli('restart'),0);
      rows.find(row=>row.principalCid===(service==='cowork'?room:route)).principalCid=peer;
      assert.equal(await cli('start'),2);
      assert.match(output.at(-1),/server recover/);
      assert.deepEqual(read().verified.services,[]);
      assert.equal(running.has(service),false);
    }
  });
  await t.test('stale proof is revoked and fenced even when owner reconciliation refuses',async()=>{
    for (const observed of [[],[id('Alex',peer)]]) {
      rewind();
      assert.equal(await cli('recover','--confirm','--principal-cid',old),2);
      assert.deepEqual(fs.readFileSync(selection),snapshot);
      assert.ok(running.has('messenger'));
      principal=peer; rows=observed;
      assert.equal(await cli('recover','--confirm'),2);
      assert.deepEqual(read().verified.services,[]);
      assert.equal(running.has('messenger'),false);
      assert.equal(JSON.parse(fs.readFileSync(join(record.workDir,'compose.recovery.json'))).services.messenger.restart,'no');
    }
  });
  await t.test('interrupted ordinary and stale fences finish before a changed principal is refused',async()=>{
    for (const [first,second] of [[fresh,peer],[peer,peer]]) {
      rewind();
      principal=first;
      const run=e.run;
      e.run=async(cmd,args,options)=>{
        if(args.includes('stop')) throw Error('manager stop interrupted');
        return run(cmd,args,options);
      };
      try {
        assert.equal(await cli('recover','--confirm'),2);
        assert.match(output.at(-1),/manager stop interrupted/);
        assert.deepEqual(read().verified,{services:[],suspending:true});
        assert.ok(running.has('messenger'));
      } finally { e.run=run; }
      principal=second;
      const sequence=[];
      e.run=async(cmd,args,options)=>{
        if(args.includes('stop')) sequence.push('stop');
        if(args.includes('rm')) sequence.push('remove');
        if(args.at(-1)==='ensure-mcp-profile') sequence.push('profile');
        else if(args.includes('--input-type=module')) sequence.push('inspect principal');
        return run(cmd,args,options);
      };
      try {
        assert.equal(await cli('recover','--confirm'),2);
        assert.match(output.at(-1),/confirm the displayed/i);
        assert.deepEqual(sequence,['stop','remove','profile','inspect principal']);
        assert.deepEqual(read().verified,{services:[]});
        assert.equal(running.has('messenger'),false);
        assert.equal(JSON.parse(fs.readFileSync(join(record.workDir,'compose.recovery.json'))).services.messenger.restart,'no');
      } finally { e.run=run; }
    }
  });
  await t.test('removed root registration options are refused before any change',async()=>{
    rewind();
    const before=fs.readFileSync(selection);
    for (const flags of [['--identity-name','Another Human'],['--root-cid',fresh]]) {
      assert.equal(await cli('recover','--confirm',...flags),2);
      assert.match(output.at(-1),/Unexpected or repeated option/);
      assert.deepEqual(fs.readFileSync(selection),before);
    }
  });
  await t.test('full-server restore invalidates the previous Messenger data lineage',async()=>{
    rewind(); restoredPrincipal=fresh;
    const push=join(state,'messenger/push.json'), legacy=JSON.stringify({subscriptions:[{endpoint:'old'}]});
    fs.writeFileSync(push,legacy);
    try {
      assert.equal(await cli('restore','server','another-snapshot'),2);
      assert.equal(read().bindings.messenger.cid,old);
      assert.equal(await cli('recover','--confirm','--principal-cid',fresh,'--messenger-identity','Alex'),2);
      assert.match(output.at(-1),/unscoped push subscriptions/);
      assert.equal(running.has('messenger'),false);
      assert.equal(fs.readFileSync(push,'utf8'),legacy);
    } finally { fs.unlinkSync(push); restoredPrincipal=old; }
  });
  await t.test('malformed Messenger data leaves the original compatible route available',async()=>{
    rewind();
    principal=old; rows=[id('Alex',old),id('t1',route,'routes')];
    const push=join(state,'messenger/push.json');
    fs.writeFileSync(push,'{');
    try {
      assert.equal(await cli('recover','--confirm'),2);
      assert.match(output.at(-1),/messenger stopped:.*malformed/i);
      assert.deepEqual([...running].sort(),['daemon','telegram']);
      assert.equal(fs.readFileSync(push,'utf8'),'{');
    } finally { fs.unlinkSync(push); }
  });
  await t.test('a shared inspection failure stays visible',async()=>{
    rewind();
    const run=e.run;
    e.run=async(cmd,args,options)=>{
      if(args.includes('state-operation') && args.includes('-e')) throw Error('shared inspection runner failed');
      return run(cmd,args,options);
    };
    try {
      assert.equal(await cli('recover','--confirm'),2);
      assert.match(output.at(-1),/shared inspection runner failed/);
      assert.deepEqual(read().verified.services,[]);
    } finally { e.run=run; }
  });
  await t.test('malformed retained metadata blocks its owner and resumes independently verified Messenger',async()=>{
    for(const [name,file] of [['telegram',routePath],['cowork',roomPath]]) {
      rewind();
      const original=fs.readFileSync(file);
      fs.writeFileSync(file,'{');
      try {
        assert.equal(await cli('recover','--confirm'),2);
        assert.match(output.at(-1),new RegExp(name+' stopped:.*malformed','i'));
        assert.ok(running.has('messenger')); assert.ok(!running.has(name));
        assert.deepEqual(read().verified.services,['messenger']);
      } finally { fs.writeFileSync(file,original); }
    }
  });
});

test('native disabled Messenger rebind retries a manager reload under durable authorization',async t=>{
  const {realEffects}=await import('../lib/effects.mjs');
  const fs=await import('node:fs'); const {join,dirname}=await import('node:path');
  const {execFileSync}=await import('node:child_process');
  const home=fs.realpathSync(fs.mkdtempSync(join((await import('node:os')).tmpdir(),'ours-native-rebind-')));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const root=join(home,'server'); fs.mkdirSync(root,{mode:0o700});
  const e=realEffects({env:{},home,out:()=>{}}); e.platform={platform:'linux'};
  const r=e.newInstallation(root,'packages'); r.services=['daemon','messenger']; r.messengerIdentity='Human';
  const paths=plan.installationPaths(r), old='A'.repeat(64);
  fs.mkdirSync(paths.messenger,{recursive:true});
  fs.mkdirSync(paths.mcp,{mode:0o700});
  fs.chownSync(paths.mcp,process.getuid(),process.getgid());
  r.daemonResetRecovery={version:1,phase:'pending',originalPrincipalCid:old,bindings:{messenger:{name:'Human',cid:old,agentId:agentId('Human')}},nativeActivation:{daemon:'absent',messenger:'disabled'}};
  const file=join(root,'installation.json'),read=()=>JSON.parse(fs.readFileSync(file));
  fs.writeFileSync(file,JSON.stringify(r),{mode:0o600});
  const unit=name=>plan.messengerServicePlan(r,'linux',home,join(r.workDir,'node_modules/.bin/ours-messenger-server'),{
    OURS_DAEMON_ID:r.instanceId,OURS_DAEMON_URL:'http://127.0.0.1:3050',OURS_DAEMON_CREDENTIAL_PATH:paths.credentials.messenger,
    OURS_MESSENGER_STATE_DIR:paths.messenger,OURS_MESSENGER_IDENTITY:name,OURS_MESSENGER_PORT:'8420',
    OURS_MESSENGER_HOST:'127.0.0.1',OURS_MESSENGER_PUBLIC_ORIGIN:'http://127.0.0.1:8420',
  },process.getuid());
  const previous=unit('Human'); fs.mkdirSync(dirname(previous.path),{recursive:true}); fs.writeFileSync(previous.path,previous.text);
  const starts=[];
  e.serverLifecycle=async(_r,op,selected)=>op==='status'?[]:starts.push(selected);
  e.withResetDaemon=async(_r,_actual,fn)=>fn(e);
  e.serverListIdentities=async()=>[id('Human',old),id('Personal',old)];
  e.serverDefaultPrincipal=async()=>old;
  e.serverEnsureMessengerIdentity=async(_r,name,options)=>{ assert.deepEqual(options,{recover:true}); return {name,cid:old,agentId:agentId(name),created:false}; };
  e.serverVerifyMessengerIdentity=async(_r,wanted,principalCid)=>principalCid===old?{name:'Personal',cid:old,agentId:wanted}:null;
  let reloads=0;
  e.run=async(cmd,args,options)=>{
    if(cmd===process.execPath) return {code:0,stdout:execFileSync(cmd,args,{encoding:'utf8',env:{...process.env,...options.env}})};
    if(args.includes('show')) return {code:0,stdout:'LoadState=loaded\nFragmentPath='+previous.path+'\nUnitFileState=disabled\nActiveState=inactive'};
    if(args.includes('is-active')) return {code:3,stdout:''};
    if(args.includes('daemon-reload')) { if (++reloads===1) throw Error('interrupted manager reload'); return {code:0,stdout:''}; }
    assert.fail('Unexpected manager operation '+args.join(' '));
  };
  await assert.rejects(e.serverRecover(read(),{operation:'recover',confirm:true,messengerIdentity:'Personal'}),/interrupted manager reload/);
  assert.equal(fs.readFileSync(previous.path,'utf8'),unit('Personal').text);
  assert.equal(read().daemonResetRecovery.messengerRebind?.name,'Personal');
  assert.ok(!read().daemonResetRecovery.verified.services.includes('messenger'));
  await e.serverRecover(read(),{operation:'recover',confirm:true});
  assert.equal(read().messengerIdentity,'Personal'); assert.equal(read().daemonResetRecovery,undefined);
  assert.equal(reloads,2); assert.deepEqual(starts,[[]]);
  assert.deepEqual(JSON.parse(fs.readFileSync(join(paths.mcp,'profile.json'))),
    {endpoint:'http://127.0.0.1:3050',expectedInstanceId:r.instanceId,credentialPath:join(paths.daemon,'daemon-token')});
});
