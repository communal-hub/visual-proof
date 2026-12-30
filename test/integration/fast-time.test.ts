import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Browser, type ScenarioPlan, type ScenarioResult } from '../../src/browser.js';
import { parseConfig, type Config } from '../../src/config.js';
import { parseSidecar } from '../../src/sidecar.js';

/** Pages whose result depends on time in the ways real apps' do; each fills `#out`. */
const PAGES: Record<string, string> = {
  // lodash's debounce: the timer asks the clock whether enough time went by, and starts over if not.
  debounce: `let last = 0, t; const wait = 600;
    const expired = () => { const gone = Date.now() - last; if (gone >= wait) say('searched'); else t = setTimeout(expired, wait - gone); };
    go.onclick = () => { last = Date.now(); clearTimeout(t); t = setTimeout(expired, wait); };`,
  // Each answer leads to the next request, with the page busy in between for longer than a quiet network counts as idle.
  chain: `go.onclick = async () => { for (let i = 0; i < 4; i++) { await fetch('/slow'); const end = performance.now() + 120; while (performance.now() < end); } say('chained'); };`,
  // A result that replaces an earlier one, late.
  late: `go.onclick = () => { say('draft'); setTimeout(async () => { await fetch('/slow'); setTimeout(() => say('final'), 900); }, 1200); };`,
  // An interval that is cleared by its own callback, and a timer cleared by another of the same moment.
  interval: `go.onclick = () => { let n = 0; const id = setInterval(() => { if (++n === 5) { clearInterval(id); say('ticks ' + n); } }, 200);
      let b; setTimeout(() => clearTimeout(b), 100); b = setTimeout(() => say('wrong'), 100); };`,
  // A backend job started by a write: it takes real time, and the page only shows it after its next poll.
  job: `go.onclick = async () => { await fetch('/queue', { method: 'POST' }); const poll = setInterval(async () => { const s = await (await fetch('/queue')).text(); say(s); if (s === 'done') clearInterval(poll); }, 200); };`,
  // Leaves through a transition, like Vue's: the element goes when transitionend fires.
  transition: `const box = document.createElement('p'); box.textContent = 'old'; box.style.cssText = 'transition:opacity 1s;opacity:1'; out.before(box);
    go.onclick = () => { box.style.opacity = 0; box.addEventListener('transitionend', () => { box.remove(); say('gone'); }); };`,
  // Only right at real pace: it gives up on a worker (not a request, not a timer) by the clock.
  worker: `go.onclick = () => { const w = new Worker(URL.createObjectURL(new Blob(['setTimeout(() => postMessage(1), 400)'])));
      const t = setTimeout(() => { say('gave up'); console.error('worker timed out'); }, 2000); w.onmessage = () => { clearTimeout(t); say('worked'); }; };`,
  // The same, after a write.
  writer: `go.onclick = async () => { await fetch('/write', { method: 'POST' }); console.error('refused'); say('written'); };`,
};

let server: http.Server;
let config: Config;
let jobStarted = 0;
let writes = 0;
const log: string[] = [];

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const name = req.url!.slice(1);
    if (name === 'write') {
      writes++;
      return void res.end('ok');
    }
    if (name === 'slow') return void setTimeout(() => res.end('ok'), 200);
    if (name === 'queue') {
      if (req.method === 'POST') jobStarted = Date.now();
      return void res.end(Date.now() - jobStarted > 1000 ? 'done' : 'working');
    }
    res.setHeader('content-type', 'text/html');
    res.end(`<!doctype html><link rel="icon" href="data:,"><div id="app"><button id="go">go</button><p id="out">nothing</p></div>
      <script>const go = document.getElementById('go'), out = document.getElementById('out'); const say = (s) => { out.textContent = s; };${PAGES[name] ?? ''}</script>`);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const appUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  config = parseConfig({ appUrl, viteUrl: appUrl }, process.cwd());
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
});

async function run(page: string, wait: number, pace: Config['pace'] = 'fast', shared?: Browser): Promise<ScenarioResult> {
  const file = `${page}.vp`;
  const { steps } = parseSidecar(`goto /${page}\nclick #go\nwait ${wait}\nstill end\n`, file);
  const plan: ScenarioPlan = { file, name: page, steps, gotos: new Map([[1, { url: `${config.appUrl}/${page}`, path: `/${page}` }]]) };
  const browser = shared ?? (await Browser.launch({ ...config, pace }, { log: (m) => log.push(m) }));
  try {
    const result = await browser.runScenario(plan);
    expect(result.failure).toBeUndefined();
    return result;
  } finally {
    if (!shared) await browser.close();
  }
}
const text = (result: ScenarioResult): string => result.stills[0]!.signals.text;

describe('fast time', () => {
  it.each([
    ['debounce', 1000, 'searched'],
    ['chain', 3000, 'chained'],
    ['late', 3000, 'final'],
    ['interval', 1500, 'ticks 5'],
    ['transition', 1500, 'gone'],
  ])('%s: ends where the real wait of %i ms ends, sooner, with the same picture', async (page, wait, expected) => {
    const [fast, real] = await Promise.all([run(page, wait), run(page, wait, 'real')]);
    expect(text(real)).toContain(expected);
    expect(text(fast)).toBe(text(real));
    expect(fast.stills[0]!.png.equals(real.stills[0]!.png)).toBe(true);
    expect(fast.ms).toBeLessThan(real.ms - 500);
  });

  it('waits in real time after a write, for what the backend does with it', async () => {
    const result = await run('job', 1800);
    expect(text(result)).toContain('done');
    expect(result.wrote).toBe(true);
    expect(result.ms).toBeGreaterThan(1800);
  });

  it('runs again at real pace when the fast result is not clean', async () => {
    log.length = 0;
    const result = await run('worker', 2500);
    expect(text(result)).toContain('worked');
    expect(result.stills[0]!.signals.consoleErrors).toEqual([]);
    expect(log).toContainEqual(expect.stringMatching(/worker\.vp: still end logged errors in fast time \(\d+ ms\); running it again at real pace/));
  });

  it('does not write twice on every run: a writer whose fast result did not count goes straight to real pace', async () => {
    const browser = await Browser.launch({ ...config, pace: 'fast' });
    try {
      await run('writer', 100, 'fast', browser);
      expect(writes).toBe(2);
      await run('writer', 100, 'fast', browser);
      expect(writes).toBe(3);
    } finally {
      await browser.close();
    }
  });

  it('runs scenarios side by side, each with its own cookies, and closes them all', async () => {
    const browser = await Browser.launch({ ...config, pace: 'real' });
    try {
      const started = Date.now();
      const results = await Promise.all([run('late', 2600, 'real', browser), run('late', 2600, 'real', browser), run('late', 2600, 'real', browser)]);
      expect(results.map(text).every((t) => t.includes('final'))).toBe(true);
      expect(Date.now() - started).toBeLessThan(2 * 2600);
    } finally {
      await browser.close();
    }
  });
});
