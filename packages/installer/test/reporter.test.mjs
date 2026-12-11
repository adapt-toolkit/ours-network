// One logical line per operation: live spinner → outcome on a terminal, outcome lines in logs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, openSync, readFileSync, rmSync, writeSync, closeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createReporter, activity } from '../lib/reporter.mjs';
import { realEffects } from '../lib/effects.mjs';

const plain = text => text.replace(/\x1b\[[0-9;]*m/g, '');
function recorder(live) {
  const writes = [], draws = [];
  const reporter = createReporter({ live, columns: () => 40, write: text => writes.push(plain(text)),
    draw: (text, { cleared } = {}) => draws.push(cleared ? '<clear>' : plain(text)) });
  return { reporter, writes, draws };
}

test('a log gets exactly one outcome line per operation and no cursor control', async () => {
  const { reporter, writes, draws } = recorder(false);
  await reporter.activity('Runtime preparation', async () => {}, { detail: 'Prepare the Docker runtime' });
  await assert.rejects(reporter.activity('Credential delivery', async () => { throw new Error('denied'); }, { failed: 'Server installation stopped during credential delivery.' }), /denied/);
  assert.deepEqual(writes, ['  ✓ Runtime preparation\n', '  ✗ Server installation stopped during credential delivery.\n']);
  assert.deepEqual(draws, []);
  assert(!writes.join('').includes('\r'));
});

test('a terminal shows the running action live, then replaces it with the outcome; other output lands on a clean line', async () => {
  const { reporter, writes, draws } = recorder(true);
  await reporter.activity('Runtime preparation', async () => {
    assert.match(draws.at(-1), /^Runtime preparation · Prepare the D…$/, 'detail is shown while running');
    assert(draws.at(-1).length <= 36, 'fitted to the terminal width so the line never wraps');
    reporter.out('  ! Docker is not set to start at boot');
    assert.equal(draws.at(-1), draws.at(-3), 'the live line is redrawn after the warning');
    assert.equal(draws.at(-2), '<clear>');
  }, { detail: 'Prepare the Docker runtime. Downloads may take several minutes.' });
  assert.equal(draws.at(-1), '<clear>');
  assert.deepEqual(writes, ['  ! Docker is not set to start at boot\n', '  ✓ Runtime preparation\n']);
});

test('steps inside a stage leave only failures; the stage states the outcome once', async () => {
  const { reporter, writes } = recorder(true);
  await reporter.activity('Restore previously running services', async () => {
    for (const service of ['daemon', 'cowork']) await activity({ activity: reporter.activity }, `Starting ${service}`, async () => {}, { done: `${service} ready`, quiet: true });
  }, { done: 'Previously running services are ready' });
  assert.deepEqual(writes, ['  ✓ Previously running services are ready\n']);
  // A service started on its own (server start) still reports its readiness.
  await reporter.activity('Starting daemon', async () => {}, { done: 'daemon ready', quiet: true });
  assert.equal(writes.at(-1), '  ✓ daemon ready\n');
  const failed = recorder(true);
  await assert.rejects(failed.reporter.activity('Service startup', () => failed.reporter.activity('Starting cowork', async () => { throw new Error('unhealthy'); },
    { failed: 'cowork did not become ready', quiet: true }), { failed: 'Server installation stopped during service startup.' }), /unhealthy/);
  assert.deepEqual(failed.writes, ['  ✗ cowork did not become ready\n', '  ✗ Server installation stopped during service startup.\n']);
});

test('a prompt or streamed child takes the terminal: the live line is down while it runs', async () => {
  const { reporter, draws } = recorder(true);
  await reporter.activity('Image download', async () => {
    let during;
    await reporter.suspend(async () => { during = draws.at(-1); });
    assert.equal(during, '<clear>');
    assert.equal(draws.at(-1), 'Image download', 'restored afterwards');
  });
});

test('the spinner keeps animating while a synchronous child blocks this thread, and is cleared for the outcome', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ours-reporter-'));
  const path = join(dir, 'terminal');
  const fd = openSync(path, 'w');
  try {
    const reporter = createReporter({ live: true, fd, columns: () => 80, write: text => writeSync(fd, text) });
    await reporter.activity('Prerequisite checks', async () => { spawnSync(process.execPath, ['-e', 'setTimeout(() => {}, 600)']); });
    reporter.close();
    const text = plain(readFileSync(path, 'utf8'));
    const frames = text.match(/\r\x1b\[K {2}\S Prerequisite checks/g) ?? [];
    assert(frames.length >= 3, `animated during the blocking child (${frames.length} frames)`);
    assert(text.endsWith('\r\x1b[K  ✓ Prerequisite checks\n'), JSON.stringify(text.slice(-60)));
  } finally { closeSync(fd); rmSync(dir, { recursive: true, force: true }); }
});

test('installer effects without a terminal write plain outcome lines through the supplied sink', async () => {
  const lines = [];
  const effects = realEffects({ env: {}, home: '/home/u', out: line => lines.push(line) });
  await effects.activity('Build verification', async () => {});
  effects.out('plain');
  assert.deepEqual(lines.map(plain), ['  ✓ Build verification', 'plain']);
  effects.closeReporter();
});

// The spinner worker must never outlive what it decorates: not an error, a cancel or a question.
const reporterUrl = new URL('../lib/reporter.mjs', import.meta.url).href;
function child(body, { signalAfter } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ours-reporter-child-'));
  const path = join(dir, 'terminal');
  const script = `import { createReporter } from ${JSON.stringify(reporterUrl)};
import { openSync, writeSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
const fd = openSync(${JSON.stringify(path)}, 'w');
const reporter = createReporter({ live: true, fd, columns: () => 80, write: text => writeSync(fd, text) });
${body}`;
  const started = Date.now();
  const run = signalAfter
    ? spawnSync('/bin/sh', ['-c', `${JSON.stringify(process.execPath)} --input-type=module -e "$1" & pid=$!; sleep ${signalAfter}; kill -INT $pid; wait $pid`, 'sh', script], { encoding: 'utf8', timeout: 15000 })
    : spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 15000 });
  const result = { ...run, elapsed: Date.now() - started, text: plain(readFileSync(path, 'utf8')) };
  rmSync(dir, { recursive: true, force: true });
  return result;
}

test('an operation that fails ends the process normally; the failure replaces the live line', () => {
  const r = child(`await reporter.activity('Credential delivery', async () => { spawnSync('sleep', ['1']); throw new Error('denied'); });`);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /denied/);
  assert(r.elapsed < 5000, `exited promptly (${r.elapsed} ms)`);
  assert.match(r.text, /^(\r\x1b\[K {2}\S Credential delivery)+\r\x1b\[K {2}✗ Credential delivery failed\n$/, JSON.stringify(r.text.slice(-80)));
});

test('an unfinished operation does not keep the process alive', () => {
  const r = child(`await reporter.activity('Runtime preparation', () => new Promise(() => {}));`);
  assert(r.elapsed < 5000, `exited promptly (${r.elapsed} ms)`);
  assert.equal(r.signal, null);
});

test('Ctrl-C during a blocking child stops the installer and its spinner', () => {
  const r = child(`await reporter.activity('Image download', async () => { spawnSync('sleep', ['8']); });`, { signalAfter: 0.5 });
  assert(r.elapsed < 6000, `stopped on interrupt (${r.elapsed} ms)`);
  assert.notEqual(r.status, 0);
  assert.doesNotMatch(r.text, /✓ Image download/);
});

test('while a question has the terminal, the spinner draws nothing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ours-reporter-'));
  const path = join(dir, 'terminal');
  const fd = openSync(path, 'w');
  try {
    const reporter = createReporter({ live: true, fd, columns: () => 80, write: text => writeSync(fd, text) });
    await reporter.activity('Fleet configuration', async () => {
      spawnSync('sleep', ['0.3']);
      await reporter.suspend(async () => {
        const before = readFileSync(path, 'utf8');
        assert(before.endsWith('\r\x1b[K'), 'the live line is cleared before the question');
        spawnSync('sleep', ['0.5']);
        assert.equal(readFileSync(path, 'utf8'), before, 'nothing drawn over the question');
      });
    });
    reporter.close();
  } finally { closeSync(fd); rmSync(dir, { recursive: true, force: true }); }
});

// The worker draws concurrently with this thread. Once this thread has taken the terminal (to print a
// line, ask a question or report an outcome) no frame may appear until it hands the line back.
test('no spinner frame is ever written while this thread owns the terminal (stress)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ours-reporter-race-'));
  const path = join(dir, 'terminal');
  const fd = openSync(path, 'w');
  const MARK_OPEN = '<<own>>', MARK_CLOSE = '<</own>>';
  try {
    const reporter = createReporter({ live: true, fd, interval: 1, columns: () => 80, write: text => writeSync(fd, text) });
    await reporter.activity('Race', async () => {
      for (let round = 0; round < 400; round += 1) {
        // Let the worker get going, then take the terminal at an arbitrary moment of its tick.
        const until = Date.now() + 1 + (round % 3);
        while (Date.now() < until) { /* spin: the worker keeps ticking */ }
        await reporter.suspend(async () => {
          writeSync(fd, MARK_OPEN);
          const spinUntil = Date.now() + 2;
          while (Date.now() < spinUntil) { /* a frame here would be drawn over the question */ }
          writeSync(fd, MARK_CLOSE);
        });
      }
    });
    reporter.close();
    const text = plain(readFileSync(path, 'utf8'));
    const owned = text.split(MARK_OPEN).slice(1).map(part => part.split(MARK_CLOSE)[0]);
    assert.equal(owned.length, 400);
    assert.deepEqual(owned.filter(part => part !== ''), [], 'frames written inside owned sections');
  } finally { closeSync(fd); rmSync(dir, { recursive: true, force: true }); }
});

test('a worker that never gives the line back is retired: this thread continues and nothing is drawn later', async () => {
  const { SPINNER_PROTOCOL: P } = await import('../lib/reporter.mjs');
  // Follows the protocol, but hangs mid-frame while holding the line, then tries to draw again.
  const stuck = `
const { workerData } = require('node:worker_threads');
const { writeSync } = require('node:fs');
const state = new Int32Array(workerData.state), hang = new Int32Array(new SharedArrayBuffer(4));
setInterval(() => {
  if (Atomics.compareExchange(state, ${P.LOCK}, ${P.FREE}, ${P.WORKER}) !== ${P.FREE}) return;
  if (Atomics.load(state, ${P.RETIRED}) === 1) { Atomics.store(state, ${P.LOCK}, ${P.FREE}); return; }
  Atomics.store(state, ${P.DRAWN}, 1);
  writeSync(workerData.fd, '\\r\\x1b[K  * frame');
  Atomics.wait(hang, 0, 0, 1500);
  writeSync(workerData.fd, 'STALE');
  Atomics.store(state, ${P.LOCK}, ${P.FREE});
}, 5);`;
  const dir = mkdtempSync(join(tmpdir(), 'ours-reporter-stuck-'));
  const path = join(dir, 'terminal');
  const fd = openSync(path, 'w');
  try {
    const reporter = createReporter({ live: true, fd, columns: () => 80, write: text => writeSync(fd, text), takeBackMs: 300, spinnerSource: stuck });
    await reporter.activity('Credential delivery', async () => {
      spawnSync('sleep', ['0.2']);
      const began = Date.now();
      reporter.out('  ! a warning');
      const waited = Date.now() - began;
      assert(waited >= 250 && waited < 1200, `bounded wait for the line (${waited} ms)`);
      await reporter.suspend(async () => { spawnSync('sleep', ['0.3']); });
    });
    spawnSync('sleep', ['2']);
    reporter.close();
    const text = readFileSync(path, 'utf8');
    assert.doesNotMatch(text, /STALE/, 'the retired worker never wrote again');
    assert.equal(plain(text), '\r\x1b[K  * frame\r\x1b[K  ! a warning\n  ✓ Credential delivery\n');
    assert.equal((text.match(/\* frame/g) ?? []).length, 1, 'no frame after retirement');
  } finally { closeSync(fd); rmSync(dir, { recursive: true, force: true }); }
});
