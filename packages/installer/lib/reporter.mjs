// Focused terminal reporting: every operation occupies ONE logical line.
//
// On a real colour terminal the running operation is a live line, an animated spinner beside the
// current action, that is replaced in place by its outcome (✓ done / ✗ failed). Anything else
// printed meanwhile (a warning, a heading, a prompt, a streamed child such as an image pull)
// first clears the live line, so nothing overlaps; the live line is redrawn afterwards.
//
// Redirected/NO_COLOR output never contains cursor control: an operation prints exactly one line
// when it ends, so logs read as a concise list of outcomes.
//
// Child processes run through spawnSync, which blocks this thread's event loop for their whole
// duration. The spinner is therefore drawn by a small worker thread that shares only a byte
// buffer with this one; the main thread stops it synchronously before writing anything itself.
import { Worker } from 'node:worker_threads';
import { writeSync } from 'node:fs';
import { c } from './ui.mjs';

const LABEL_BYTES = 1024;
// Shared Int32 slots. The terminal has one owner at a time: LOCK is FREE only while this thread has
// handed the live line to the worker. The worker draws only while holding LOCK (claimed by
// compare-exchange), so once this thread has re-taken LOCK no write of the worker is in flight or
// can start until the line is handed back.
const LOCK = 0, DRAWN = 1, LENGTH = 2, RETIRED = 3;
const FREE = 0, MAIN = 1, WORKER = 2;
const SPINNER = `
const { workerData } = require('node:worker_threads');
const { writeSync } = require('node:fs');
const state = new Int32Array(workerData.state), label = new Uint8Array(workerData.label);
const frames = ['⠋','⠙','⠹','⠸','⠼','⠴','⠦','⠧','⠇','⠏'];
let i = 0;
const tick = () => {
  if (Atomics.compareExchange(state, ${LOCK}, ${FREE}, ${WORKER}) !== ${FREE}) return;
  try {
    if (Atomics.load(state, ${RETIRED}) === 1) { clearInterval(timer); return; }
    const text = Buffer.from(label.slice(0, Atomics.load(state, ${LENGTH}))).toString('utf8');
    i = (i + 1) % frames.length;
    Atomics.store(state, ${DRAWN}, 1);
    try { writeSync(workerData.fd, '\\r\\x1b[K  ' + workerData.color + frames[i] + '\\x1b[0m ' + text); } catch {}
  } finally {
    Atomics.store(state, ${LOCK}, ${FREE});
    Atomics.notify(state, ${LOCK});
  }
};
const timer = setInterval(tick, workerData.interval);
`;
// A worker holds LOCK for one frame write. Should it not give it back in time, it is retired: RETIRED
// makes any later claim of LOCK draw nothing, it is terminated, and this thread never hands it the
// line again. LOCK itself is left alone, so a late release cannot reopen it. Outcome lines continue.
const TAKE_BACK_MS = 2000;

// Visible width of a terminal string: escape sequences take no columns.
const plain = (s) => String(s).replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
function fit(text, columns) {
  const max = Math.max(10, columns - 4);
  const chars = [...plain(text)];
  return chars.length <= max ? plain(text) : `${chars.slice(0, max - 1).join('')}…`;
}

/**
 * @param {object} [options]
 * @param {(text: string) => void} [options.write] raw writer for the output stream
 * @param {boolean} [options.live] draw a live line (real colour terminal only)
 * @param {number} [options.fd] descriptor the spinner worker draws on (live only)
 * @param {() => number} [options.columns]
 * @param {(text: string, state: object) => void} [options.draw] test hook replacing the worker
 * @param {number} [options.interval] spinner frame interval in ms (tests shorten it to provoke races)
 * @param {number} [options.takeBackMs] how long to wait for the worker to give the line back
 * @param {string} [options.spinnerSource] test hook: worker source honouring the same protocol
 */
export const SPINNER_PROTOCOL = Object.freeze({ LOCK, DRAWN, LENGTH, RETIRED, FREE, MAIN, WORKER });

export function createReporter({ write = (s) => process.stdout.write(s), live = false, fd = 1, columns = () => process.stdout.columns || 80, draw, interval = 80, takeBackMs = TAKE_BACK_MS, spinnerSource = SPINNER } = {}) {
  const stack = [];
  let suspended = 0;
  let spinner = null;
  let unavailable = false;
  const state = new Int32Array(new SharedArrayBuffer(16));
  state[LOCK] = MAIN;
  const label = new Uint8Array(new SharedArrayBuffer(LABEL_BYTES));
  let lent = false;

  const ensureWorker = () => {
    if (spinner || unavailable || draw) return;
    // Own execArgv: the spinner is plain CommonJS whatever flags started the installer.
    spinner = new Worker(spinnerSource, { eval: true, execArgv: [], workerData: { state: state.buffer, label: label.buffer, fd, color: '\x1b[36m', interval } });
    spinner.unref();
    // Without the worker the outcome lines still appear; the animation is not retried.
    spinner.on('error', () => { spinner = null; unavailable = true; });
  };
  // Take the terminal back from the worker (waiting out a frame being written) and clear its line.
  const stop = () => {
    if (!live) return;
    if (draw) { if (state[DRAWN]) { draw('', { cleared: true }); state[DRAWN] = 0; } lent = false; return; }
    if (lent) {
      const deadline = Date.now() + takeBackMs;
      for (;;) {
        const held = Atomics.compareExchange(state, LOCK, FREE, MAIN);
        if (held === FREE) break;
        const left = deadline - Date.now();
        if (left <= 0) {
          Atomics.store(state, RETIRED, 1);
          unavailable = true;
          spinner?.terminate();
          spinner = null;
          break;
        }
        Atomics.wait(state, LOCK, held, left);
      }
      lent = false;
    }
    if (Atomics.load(state, DRAWN) === 1) { Atomics.store(state, DRAWN, 0); write('\r\x1b[K'); }
  };
  // Hand the live line (with its current label) to the worker.
  const start = () => {
    if (!live || suspended || !stack.length) return;
    const top = stack.at(-1);
    const text = fit(top.live, columns());
    if (draw) { state[DRAWN] = 1; lent = true; draw(text, {}); return; }
    ensureWorker();
    if (!spinner) return;
    const bytes = Buffer.from(text, 'utf8').subarray(0, LABEL_BYTES);
    label.fill(0);
    label.set(bytes);
    Atomics.store(state, LENGTH, bytes.length);
    lent = true;
    Atomics.store(state, LOCK, FREE);
  };
  const out = (line) => {
    stop();
    write(`${line}\n`);
    start();
  };
  // Hand the terminal to something else (a prompt, an interactive or streamed child) meanwhile.
  const suspend = async (fn) => {
    stop();
    suspended += 1;
    try { return await fn(); } finally { suspended -= 1; start(); }
  };
  const suspendSync = (fn) => {
    stop();
    suspended += 1;
    try { return fn(); } finally { suspended -= 1; start(); }
  };

  /**
   * Run one operation on one logical line.
   * @param {string} name the action, e.g. "Runtime preparation"
   * @param {() => Promise<any>} fn
   * @param {object} [options]
   * @param {string} [options.detail] shown beside the action only while it runs
   * @param {string|false|((result: any) => string|false)} [options.done] outcome line; false prints none
   * @param {string} [options.failed] failure line (the error itself is reported by the caller)
   * @param {boolean} [options.quiet] a nested step: success leaves no line of its own
   */
  const activity = async (name, fn, { detail = '', done, failed, quiet = false } = {}) => {
    const entry = { live: detail ? `${name} ${c.gray('· ' + detail)}` : name };
    const nested = stack.length > 0;
    stop();
    stack.push(entry);
    start();
    let result;
    try {
      result = await fn();
    } catch (error) {
      stop();
      stack.splice(stack.indexOf(entry), 1);
      write(`  ${c.red('✗')} ${failed ?? `${name} failed`}\n`);
      start();
      throw error;
    }
    stop();
    stack.splice(stack.indexOf(entry), 1);
    const text = typeof done === 'function' ? done(result) : done;
    if (text !== false && !(quiet && nested)) write(`  ${c.green('✓')} ${text ?? name}\n`);
    start();
    return result;
  };
  const close = () => { stop(); stack.length = 0; if (spinner) { spinner.terminate(); spinner = null; } };
  return { out, activity, suspend, suspendSync, close, get active() { return stack.length; } };
}

/**
 * The single entry point call sites use. Effects built by createEffects carry a reporter; test
 * doubles that only supply `out` get the same outcome lines (the non-terminal behaviour).
 */
const fallbacks = new WeakMap();
export function activity(effects, name, fn, options = {}) {
  if (typeof effects.activity === 'function') return effects.activity(name, fn, options);
  if (!fallbacks.has(effects)) fallbacks.set(effects, createReporter({ write: (s) => { for (const line of s.replace(/\n$/, '').split('\n')) effects.out?.(line); }, live: false }));
  return fallbacks.get(effects).activity(name, fn, options);
}
