import type { Page } from 'playwright';

/**
 * Fast time (v0.16): a sidecar scenario spends nearly all of its time waiting for clocks, not for work: `wait 1000`
 * steps, a quiet window after every action, debounces, transitions. Here the page's clock jumps to its next timer
 * instead of sitting through the time before it. Work is never skipped: requests to the backend and the dev server
 * take as long as they take, and nothing jumps while one is in flight.
 */

/**
 * Init script of a page whose time can be skipped: `window.__vpTime.skip(ms)`. Timers, `Date` and `performance.now`
 * move together, so a debounce that compares times and one that only counts on its timer both fire. A string, like the
 * other in-page scripts: transpilers must not touch it.
 */
export const FAST_TIME_SCRIPT = `(() => {
  if (window.__vpTime) return;
  const setT = window.setTimeout.bind(window), clearT = window.clearTimeout.bind(window);
  const raf = window.requestAnimationFrame.bind(window);
  const RealDate = Date, dateNow = Date.now.bind(Date), perf = performance.now.bind(performance);
  let skew = 0, seq = 0, started = 0;
  const base = 1e9, timers = new Map();
  const now = () => perf() + skew;
  const run = (id, t) => {
    if (t.every === null) timers.delete(id);
    else { t.at = now() + t.every; arm(id, t); }
    t.fn.apply(window, t.args);
  };
  const arm = (id, t) => { clearT(t.native); t.native = setT(() => run(id, t), Math.max(0, t.at - now())); };
  const add = (fn, ms, every, args) => {
    const delay = Math.max(0, Number(ms) || 0), id = base + ++seq;
    const t = { fn: typeof fn === 'function' ? fn : () => (0, eval)(String(fn)), args, at: now() + delay, every: every ? Math.max(4, delay) : null, native: 0 };
    timers.set(id, t);
    arm(id, t);
    return id;
  };
  const drop = (id) => {
    const t = timers.get(Number(id));
    if (t) { clearT(t.native); timers.delete(Number(id)); } else clearT(id);
  };
  window.setTimeout = function setTimeout(fn, ms, ...args) { return add(fn, ms, false, args); };
  window.setInterval = function setInterval(fn, ms, ...args) { return add(fn, ms, true, args); };
  window.clearTimeout = function clearTimeout(id) { drop(id); };
  window.clearInterval = function clearInterval(id) { drop(id); };
  window.requestAnimationFrame = function requestAnimationFrame(fn) { return raf((t) => fn(t + skew)); };
  performance.now = now;
  const wall = () => Math.round(dateNow() + skew);
  window.Date = new Proxy(RealDate, {
    construct: (D, args, target) => Reflect.construct(D, args.length === 0 ? [wall()] : args, target === window.Date ? D : target),
    apply: () => new RealDate(wall()).toString(),
    get: (D, key) => (key === 'now' ? wall : Reflect.get(D, key)),
  });
  RealDate.prototype.constructor = window.Date;
  const fetch0 = window.fetch;
  if (fetch0) window.fetch = function fetch(...args) { started++; return fetch0.apply(this, args); };
  const send = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.send = function (...args) { started++; return send.apply(this, args); };
  // Up to ms ahead, stopping after the timers of one moment ran: what they started may have to be waited for first.
  // Nothing passes when a request was made since the caller last looked (seen).
  const skip = (ms, seen) => {
    if (started !== seen) return { passed: 0, started };
    const from = now(), target = from + ms;
    let due = target;
    for (const t of timers.values()) if (t.at < due) due = Math.max(from, t.at);
    skew += due - now();
    const moment = [...timers].filter(([, t]) => t.at <= due + 0.5).sort((a, b) => a[1].at - b[1].at || a[0] - b[0]);
    for (const [id, t] of moment) {
      if (timers.get(id) !== t) continue; // cleared by one before it
      clearT(t.native);
      try { run(id, t); } catch (e) { reportError(e); }
    }
    for (const [id, t] of timers) arm(id, t); // the rest is that much closer now
    return { passed: due - from, started };
  };
  Object.defineProperty(window, '__vpTime', { value: { skip, get started() { return started; } } });
})()`;

/** Transitions and CSS animations run this many times faster: they still run and end, and their events still fire. */
const ANIMATION_RATE = 25;

/** Real time without a request before the page counts as quiet: enough for one response to lead to the next request. */
export const REAL_QUIET_MS = 30;

/** The network as {@link passTime} needs it. */
export interface Quiet {
  wait(idleMs: number, maxMs: number): Promise<boolean>;
}

/** Give a page fast time. Call before its first navigation. */
export async function installFastTime(page: Page): Promise<void> {
  await page.addInitScript(FAST_TIME_SCRIPT);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Animation.enable');
  await cdp.send('Animation.setPlaybackRate', { playbackRate: ANIMATION_RATE });
}

/**
 * Let `ms` of page time pass, waiting in real time only for requests. With `quiet`, the time starts over whenever a
 * request is made: the page has then been idle for `ms`. False when `maxMs` of real time ran out first.
 */
export async function passTime(page: Page, network: Quiet, ms: number, maxMs: number, quiet: boolean): Promise<boolean> {
  const deadline = Date.now() + maxMs;
  let left = ms;
  let seen = (await page.evaluate('window.__vpTime ? window.__vpTime.started : -1')) as number;
  if (seen < 0) return network.wait(ms, maxMs); // not a page of ours (about:blank, a PDF)
  for (;;) {
    const room = deadline - Date.now();
    if (room <= 0 || !(await network.wait(REAL_QUIET_MS, room))) return false;
    // Runs once the page is done with what it was doing, so a request made meanwhile shows in `started`.
    for (;;) {
      const step = (await page.evaluate(`window.__vpTime ? window.__vpTime.skip(${Math.max(0, left)}, ${seen}) : null`)) as { passed: number; started: number } | null;
      if (step === null) return network.wait(ms, Math.max(1, deadline - Date.now()));
      const requested = step.started !== seen;
      seen = step.started;
      left = requested && quiet ? ms : left - step.passed;
      if (requested) break; // wait for it before any more time passes
      if (left <= 0) return true;
      if (Date.now() >= deadline) return false;
    }
  }
}
