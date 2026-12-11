// Focused terminal reporting: every operation occupies ONE logical line.
//
// On a real colour terminal the running operation is a live line, a spinner beside the current
// action, that is replaced in place by its outcome (✓ done / ✗ failed). Anything else printed
// meanwhile (a warning, a heading, a prompt, a streamed child such as an image pull) first clears
// the live line, so nothing overlaps; the live line is redrawn afterwards.
//
// Redirected/NO_COLOR output never contains cursor control: an operation prints exactly one line
// when it ends, so logs read as a concise list of outcomes.
//
// Everything runs on this one thread. The first frame is drawn synchronously when an operation
// starts, so the line is visibly busy even while a blocking child (spawnSync) holds the event loop;
// the spinner advances whenever the loop runs. stop() clears the timer and the line synchronously,
// and a tick queued before that sees a newer generation and draws nothing.
import { c } from './ui.mjs';

const FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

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
 * @param {() => number} [options.columns]
 * @param {number} [options.interval] spinner frame interval in ms
 */
export function createReporter({ write = (s) => process.stdout.write(s), live = false, columns = () => process.stdout.columns || 80, interval = 80 } = {}) {
  const stack = [];
  let suspended = 0;
  let timer = null;
  let generation = 0;
  let drawn = false;
  let frame = 0;

  const paint = (text) => {
    frame = (frame + 1) % FRAMES.length;
    write(`\r\x1b[K  ${c.cyan(FRAMES[frame])} ${text}`);
    drawn = true;
  };
  // Take the line back: no timer remains, no queued tick can draw, and the line is clear.
  const stop = () => {
    if (!live) return;
    generation += 1;
    if (timer) { clearInterval(timer); timer = null; }
    if (drawn) { write('\r\x1b[K'); drawn = false; }
  };
  const start = () => {
    if (!live || suspended || !stack.length) return;
    const text = fit(stack.at(-1).live, columns());
    const mine = ++generation;
    paint(text);
    timer = setInterval(() => { if (mine === generation) paint(text); }, interval);
    timer.unref();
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
  const close = () => { stop(); stack.length = 0; };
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
