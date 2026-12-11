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
// Int32 slots: 0 desired (1 draw, 0 stop), 1 drawn (worker-owned), 2 label length.
const SPINNER = `
const { workerData } = require('node:worker_threads');
const { writeSync } = require('node:fs');
const state = new Int32Array(workerData.state), label = new Uint8Array(workerData.label);
const frames = ['⠋','⠙','⠹','⠸','⠼','⠴','⠦','⠧','⠇','⠏'];
let i = 0;
const tick = () => {
  if (Atomics.load(state, 0) === 1) {
    const text = Buffer.from(label.slice(0, Atomics.load(state, 2))).toString('utf8');
    i = (i + 1) % frames.length;
    try { writeSync(workerData.fd, '\\r\\x1b[K  ' + workerData.color + frames[i] + '\\x1b[0m ' + text); } catch {}
    Atomics.store(state, 1, 1);
  } else if (Atomics.load(state, 1) === 1) {
    try { writeSync(workerData.fd, '\\r\\x1b[K'); } catch {}
    Atomics.store(state, 1, 0);
    Atomics.notify(state, 1);
  }
};
setInterval(tick, 80);
`;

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
 */
export function createReporter({ write = (s) => process.stdout.write(s), live = false, fd = 1, columns = () => process.stdout.columns || 80, draw } = {}) {
  const stack = [];
  let suspended = 0;
  let spinner = null;
  let unavailable = false;
  const state = new Int32Array(new SharedArrayBuffer(12));
  const label = new Uint8Array(new SharedArrayBuffer(LABEL_BYTES));

  const ensureWorker = () => {
    if (spinner || unavailable || draw) return;
    // Own execArgv: the spinner is plain CommonJS whatever flags started the installer.
    spinner = new Worker(SPINNER, { eval: true, execArgv: [], workerData: { state: state.buffer, label: label.buffer, fd, color: '\x1b[36m' } });
    spinner.unref();
    // Without the worker the outcome lines still appear; the animation is not retried.
    spinner.on('error', () => { spinner = null; unavailable = true; });
  };
  const stop = () => {
    if (!live) return;
    if (draw) { if (state[1]) { draw('', { cleared: true }); state[1] = 0; } state[0] = 0; return; }
    Atomics.store(state, 0, 0);
    // The worker clears the line on its next tick; wait for that so our text lands on a clean line.
    const deadline = Date.now() + 500;
    while (Atomics.load(state, 1) === 1 && Date.now() < deadline) Atomics.wait(state, 1, 1, 100);
    if (Atomics.load(state, 1) === 1) { Atomics.store(state, 1, 0); write('\r\x1b[K'); }
  };
  const start = () => {
    if (!live || suspended || !stack.length) return;
    const top = stack.at(-1);
    const text = fit(top.live, columns());
    if (draw) { state[0] = 1; state[1] = 1; draw(text, {}); return; }
    const bytes = Buffer.from(text, 'utf8').subarray(0, LABEL_BYTES);
    label.set(bytes);
    Atomics.store(state, 2, bytes.length);
    ensureWorker();
    Atomics.store(state, 0, 1);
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
