// One logical line per operation: live spinner → outcome on a terminal, outcome lines in logs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createReporter, activity } from '../lib/reporter.mjs';
import { realEffects } from '../lib/effects.mjs';

const plain = text => text.replace(/\x1b\[[0-9;]*m/g, '');
const FRAME = /\r\x1b\[K {2}[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] /;
// A minimal terminal: \r returns to column 0, ESC[K clears the rest of the line, \n starts a new one.
function screen(raw) {
  const lines = []; let cur = [], col = 0;
  for (let i = 0; i < raw.length;) {
    if (raw.startsWith('\x1b[K', i)) { cur.length = col; i += 3; continue; }
    const ch = raw[i++];
    if (ch === '\r') col = 0;
    else if (ch === '\n') { lines.push(cur.join('')); cur = []; col = 0; }
    else { cur[col++] = ch; }
  }
  if (cur.length) lines.push(cur.join(''));
  return lines;
}
function recorder(live, options = {}) {
  let raw = '';
  const reporter = createReporter({ live, columns: () => 40, write: text => { raw += plain(text); }, ...options });
  return { reporter, raw: () => raw };
}
const tick = ms => new Promise(resolve => setTimeout(resolve, ms));

test('a log gets exactly one outcome line per operation and no cursor control', async () => {
  const { reporter, raw } = recorder(false);
  await reporter.activity('Runtime preparation', async () => {}, { detail: 'Prepare the Docker runtime' });
  await assert.rejects(reporter.activity('Credential delivery', async () => { throw new Error('denied'); }, { failed: 'Server installation stopped during credential delivery.' }), /denied/);
  assert.equal(raw(), '  ✓ Runtime preparation\n  ✗ Server installation stopped during credential delivery.\n');
});

test('a terminal shows the running action at once, keeps it busy through a blocking child, then replaces it on the same line', async () => {
  const { reporter, raw } = recorder(true);
  await reporter.activity('Runtime preparation', async () => {
    assert.match(raw(), /^\r\x1b\[K {2}. Runtime preparation · Prepare the D…$/, 'first frame drawn synchronously, fitted to the width');
    const before = raw();
    spawnSync('sleep', ['0.3']);
    assert.equal(raw(), before, 'during the blocking child the busy line stays as it is');
    await tick(250);
    assert(raw().length > before.length && FRAME.test(raw().slice(before.length)), 'it animates again once the event loop runs');
    reporter.out('  ! Docker is not set to start at boot');
  }, { detail: 'Prepare the Docker runtime. Downloads may take several minutes.' });
  assert.deepEqual(screen(raw()), ['  ! Docker is not set to start at boot', '  ✓ Runtime preparation']);
});

test('after the line is taken back no queued or later tick draws: outcome, prompt and streamed child stay clean', async () => {
  const { reporter, raw } = recorder(true, { interval: 1 });
  await reporter.activity('Image download', async () => {
    for (let round = 0; round < 200; round += 1) {
      await tick(round % 3);
      await reporter.suspend(async () => {
        const before = raw();
        assert(before.endsWith('\r\x1b[K'), 'the live line is cleared first');
        await tick(2);
        assert.equal(raw(), before, 'nothing drawn while a question or child has the terminal');
      });
    }
  });
  const after = raw();
  await tick(20);
  assert.equal(raw(), after, 'nothing drawn after the outcome');
  assert.deepEqual(screen(after), ['  ✓ Image download']);
});

test('steps inside a stage leave only failures; the stage states the outcome once', async () => {
  const { reporter, raw } = recorder(false);
  await reporter.activity('Restore previously running services', async () => {
    for (const service of ['daemon', 'cowork']) await activity({ activity: reporter.activity }, `Starting ${service}`, async () => {}, { done: `${service} ready`, quiet: true });
  }, { done: 'Previously running services are ready' });
  assert.equal(raw(), '  ✓ Previously running services are ready\n');
  // A service started on its own (server start) still reports its readiness.
  await reporter.activity('Starting daemon', async () => {}, { done: 'daemon ready', quiet: true });
  assert(raw().endsWith('  ✓ daemon ready\n'));
  const failed = recorder(true);
  await assert.rejects(failed.reporter.activity('Service startup', () => failed.reporter.activity('Starting cowork', async () => { throw new Error('unhealthy'); },
    { failed: 'cowork did not become ready', quiet: true }), { failed: 'Server installation stopped during service startup.' }), /unhealthy/);
  assert.deepEqual(screen(failed.raw()), ['  ✗ cowork did not become ready', '  ✗ Server installation stopped during service startup.']);
});

// The reporter's timer must never keep the installer alive or draw after an error or Ctrl-C.
const reporterUrl = new URL('../lib/reporter.mjs', import.meta.url).href;
function child(body, { signalAfter } = {}) {
  const script = `import { createReporter } from ${JSON.stringify(reporterUrl)};
import { spawnSync } from 'node:child_process';
const reporter = createReporter({ live: true, columns: () => 80, write: text => process.stdout.write(text) });
${body}`;
  const started = Date.now();
  const run = signalAfter
    ? spawnSync('/bin/sh', ['-c', `${JSON.stringify(process.execPath)} --input-type=module -e "$1" & pid=$!; sleep ${signalAfter}; kill -INT $pid; wait $pid`, 'sh', script], { encoding: 'utf8', timeout: 15000 })
    : spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 15000 });
  return { ...run, elapsed: Date.now() - started, text: plain(run.stdout) };
}

test('an operation that fails ends the process normally; the failure replaces the live line', () => {
  const r = child(`await reporter.activity('Credential delivery', async () => { await new Promise(r => setTimeout(r, 300)); throw new Error('denied'); });`);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /denied/);
  assert(r.elapsed < 5000, `exited promptly (${r.elapsed} ms)`);
  assert.match(r.text, /^(\r\x1b\[K {2}\S Credential delivery)+\r\x1b\[K {2}✗ Credential delivery failed\n$/);
});

test('an unfinished operation does not keep the process alive', () => {
  const r = child(`await reporter.activity('Runtime preparation', () => new Promise(() => {}));`);
  assert(r.elapsed < 5000, `exited promptly (${r.elapsed} ms)`);
  assert.equal(r.signal, null);
});

test('Ctrl-C during a blocking child stops the installer', () => {
  const r = child(`await reporter.activity('Image download', async () => { spawnSync('sleep', ['8']); });`, { signalAfter: 0.5 });
  assert(r.elapsed < 6000, `stopped on interrupt (${r.elapsed} ms)`);
  assert.notEqual(r.status, 0);
  assert.doesNotMatch(r.text, /✓ Image download/);
});

test('a real run with blocking children ends on the same screen as its log', () => {
  const raw = child(`
await reporter.activity('Package selection', async () => { spawnSync('sleep', ['0.2']); });
await reporter.activity('Service startup', async () => {
  for (const s of ['daemon', 'cowork']) await reporter.activity('Starting ' + s, async () => { spawnSync('sleep', ['0.1']); await new Promise(r => setTimeout(r, 100)); }, { quiet: true });
}, { done: 'Ready: daemon, cowork' });`).text;
  assert.deepEqual(screen(raw), ['  ✓ Package selection', '  ✓ Ready: daemon, cowork']);
  assert.match(raw, FRAME, 'a spinner was shown while running');
});

test('installer effects without a terminal write plain outcome lines through the supplied sink', async () => {
  const lines = [];
  const effects = realEffects({ env: {}, home: '/home/u', out: line => lines.push(line) });
  await effects.activity('Build verification', async () => {});
  effects.out('plain');
  assert.deepEqual(lines.map(plain), ['  ✓ Build verification', 'plain']);
  effects.closeReporter();
});
