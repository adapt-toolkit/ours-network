import test from 'node:test';
import assert from 'node:assert/strict';
import { runServerCommand } from '../lib/orchestrate.mjs';
import { createReporter } from '../lib/reporter.mjs';

const labels = ['Package selection', 'Prerequisite checks', 'Installation setup', 'Runtime preparation', 'Service shutdown', 'Credential initialization', 'Credential delivery', 'Build verification', 'Service startup'];
const plain = text => String(text).replace(/\x1b\[[0-9;]*m/g, '');

// A terminal double: `live` lines are what the spinner shows while a stage runs; `out` lines stay.
function fixture(mode, failAt, { live = false } = {}) {
  const events = [];
  const failure = new Error('fixture stage failed');
  const sources = { packages: {} };
  // Live frames (\r ESC[K spinner label) and clears are the transient line; everything else stays.
  const reporter = createReporter({
    live, columns: () => 200,
    write: text => {
      const clean = plain(text);
      if (clean.startsWith('\r\x1b[K')) {
        const rest = clean.slice(4);
        if (rest && !rest.includes('\n')) { events.push({ type: 'live', text: rest }); return; }
        if (!rest) return;
      }
      for (const line of clean.replace(/^\r\x1b\[K/, '').replace(/\n$/, '').split('\n')) events.push({ type: 'out', text: line });
    },
  });
  const stage = async label => {
    if (live) {
      const shown = events.filter(event => event.type === 'live').at(-1);
      assert(shown?.text.includes(label), `${label} is the live line while it runs`);
    }
    assert(!events.some(event => event.type === 'out' && event.text.includes(`✓ ${label}`)), 'no completion before the work');
    events.push({ type: 'effect', label });
    if (label === failAt) throw failure;
  };
  const effects = {
    out: reporter.out, activity: reporter.activity,
    withInstallationLock: async (_root, action) => action(),
    readJson: () => null,
    newInstallation: (root, selectedMode) => ({ schema: 2, root, mode: selectedMode, services: ['daemon'], sourcesPath: `${root}/sources.json` }),
    packagedSourcePolicy: () => sources,
    resolveSourcePolicy: async () => { await stage(labels[0]); return sources; },
    serverPreflight: async () => stage(labels[1]),
    initializeSelection: async () => stage(labels[2]),
    writeJson: () => events.push({ type: 'write' }),
    prepareInstallation: async () => stage(labels[3]),
    serverPrincipalName: async () => 'vitaly@macbook',
    serverLifecycle: async (_record, operation) => stage(operation === 'stop' ? labels[4] : labels[8]),
    serverAccess: async (_record, operation) => stage(operation === 'access-init' ? labels[5] : labels[6]),
    recordInstallationBuild: async () => stage(labels[7]),
  };
  return { effects, events, failure, args: { operation: 'install', stateDir: '/private/progress-fixture', mode } };
}
const outLines = f => f.events.filter(event => event.type === 'out').map(event => event.text);

for (const mode of ['docker', 'packages']) {
  test(`${mode} install shows each stage on one line: live while running, one outcome line when done`, async () => {
    const f = fixture(mode, undefined, { live: true });
    assert.equal(await runServerCommand(f.args, f.effects), 0);
    assert.deepEqual(f.events.filter(event => event.type === 'effect').map(event => event.label), labels);
    const output = outLines(f);
    for (const label of labels) {
      if (label !== 'Service startup') assert.equal(output.filter(line => line.includes(label)).length, 1, `exactly one permanent line for ${label}`);
      if (label !== 'Service startup') assert(output.includes(`  ✓ ${label}`));
    }
    assert(output.includes('  ✓ Ready: daemon'), 'startup states which services are ready');
    assert(!output.some(line => /complete$|starting|%/.test(line)), 'no start/complete pairs or progress bars');
    const live = f.events.filter(event => event.type === 'live').map(event => event.text);
    assert(live.some(line => line.includes('4/9') && line.includes(mode === 'docker' ? 'Prepare the Docker runtime' : 'native runtime packages')), 'the live line says which step and why');
    assert.equal(output.at(-1), '  ✓ Server install completed for /private/progress-fixture');
  });

  test(`${mode} install in a log prints only outcome lines, without cursor control`, async () => {
    const f = fixture(mode);
    assert.equal(await runServerCommand(f.args, f.effects), 0);
    assert.equal(f.events.filter(event => event.type === 'live').length, 0);
    assert.deepEqual(outLines(f), [...labels.slice(0, -1).map(label => `  ✓ ${label}`), '  ✓ Ready: daemon', '  • Workspace name: vitaly@macbook. Your agents belong to it, and contacts see this name. It comes from the user and host name of this computer.', '  ✓ Server install completed for /private/progress-fixture']);
  });

  for (const label of labels) {
    test(`${mode} install reports ${label} failure without later stages or completion`, async () => {
      const f = fixture(mode, label, { live: true });
      await assert.rejects(runServerCommand(f.args, f.effects), error => error === f.failure);
      assert.deepEqual(f.events.filter(event => event.type === 'effect').map(event => event.label), labels.slice(0, labels.indexOf(label) + 1));
      const output = outLines(f).join('\n');
      assert(output.includes(`✗ Server installation stopped during ${label.toLowerCase()}.`));
      assert(!output.includes(`✓ ${label}`));
      assert(!output.includes('completed for'));
    });
  }
}

test('runtime preparation stays the live line while long preparation is pending', async () => {
  const f = fixture('docker', undefined, { live: true });
  let release, began;
  const started = new Promise(resolve => { began = resolve; });
  const pending = new Promise(resolve => { release = resolve; });
  f.effects.prepareInstallation = async () => { began(); await pending; };
  const run = runServerCommand(f.args, f.effects);
  await started;
  assert(f.events.filter(event => event.type === 'live').at(-1).text.includes('Runtime preparation'));
  assert(!outLines(f).some(line => line.includes('Runtime preparation')));
  release();
  await run;
  assert(outLines(f).includes('  ✓ Runtime preparation'));
});
