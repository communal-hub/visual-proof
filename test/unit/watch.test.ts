import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CaptureResult, CaptureSignals, Capturer, LinkPage, PrimeResult, ScenarioPlan, ScenarioResult } from '../../src/browser.js';
import type { JsonResponse } from '../../src/resolve/param-sources.js';
import { parseConfig, type Config } from '../../src/config.js';
import type { Dirs } from '../../src/paths.js';
import type { ImportGraph } from '../../src/resolve/import-graph.js';
import { clearSessionParams, readSessionParams, setSessionParams } from '../../src/resolve/session-params.js';
import { Timeline } from '../../src/timeline.js';
import type { FsWatchOptions, WatchBatch } from '../../src/trigger/fs-watch.js';
import type { BarrierResult, HmrState } from '../../src/trigger/vite-hmr.js';
import { startWatch, type BarrierSource, type BatchEvent, type WatchHandle } from '../../src/watch.js';
import { workingTreeHash } from '../../src/git.js';
import { requestClaimCapture } from '../../src/claim-status.js';
import { git, tmpDir } from './helpers.js';

const cleanSignals: CaptureSignals = {
  navOk: true,
  httpStatus: 200,
  consoleErrors: [],
  pageErrors: [],
  appRootPresent: true,
  appRootChildCount: 2,
  visibleSpinnerCount: 0,
  text: 'page text',
};

class FakeCapturer implements Capturer {
  urls: string[] = [];
  closed = false;
  warmed = false;
  /** Optional hook run during each capture, after the call is recorded. */
  onCapture: (url: string) => Promise<void> | void = () => {};
  signalsFor: (url: string) => Partial<CaptureSignals> = () => ({});
  failFor: (url: string) => boolean = () => false;
  /** Set to make the fake able to fetch JSON (paramSources); like `prime`, a fake without it cannot. */
  getJson?: (urlPath: string) => Promise<JsonResponse>;
  /** Set to make the fake able to collect page links (link discovery); a fake without it cannot. */
  collectLinks?: (url: string) => Promise<LinkPage>;
  /** Set to report a timing breakdown on each capture. */
  timing?: { settleMs: number; screenshotMs: number };
  /** Set to make the fake warm-up capable; the default fake cannot prime, like a capturer without the method. */
  prime?: (url: string) => Promise<PrimeResult>;
  /** Set to make the fake able to run sidecar scenarios. */
  runScenario?: (plan: ScenarioPlan) => Promise<ScenarioResult>;
  async warm() {
    this.warmed = true;
  }
  async capture(url: string): Promise<CaptureResult> {
    this.urls.push(url);
    await this.onCapture(url);
    if (this.failFor(url)) throw new Error(`boom ${url}`);
    return {
      png: Buffer.from(`png:${url}`),
      signals: { ...cleanSignals, ...this.signalsFor(url) },
      finalUrl: url,
      ...(this.timing ? { timing: this.timing } : {}),
    };
  }
  async close() {
    this.closed = true;
  }
}

class FakeBarrier implements BarrierSource {
  state: HmrState = 'connected';
  calls: Array<{ timeoutMs: number; since?: number; files?: string[] }> = [];
  result: BarrierResult = 'hmr';
  started = false;
  stopped = false;
  start() {
    this.started = true;
  }
  async stop() {
    this.stopped = true;
  }
  async waitForNextMessage(timeoutMs: number, options: { since?: number; files?: string[] } = {}) {
    this.calls.push({ timeoutMs, since: options.since, files: options.files });
    return this.result;
  }
  async waitForConnected() {
    return true;
  }
  on() {
    return this;
  }
}

const graph: ImportGraph = {
  fileToRoutes: new Map([
    ['src/pages/Detail.vue', ['/invoices/:id']],
    ['src/pages/Home.vue', ['/']],
    ['src/components/Badge.vue', ['/', '/invoices/:id']],
  ]),
  routes: [],
  unresolved: [],
};

let repo: string;
let dirs: Dirs;
let config: Config;
let capturer: FakeCapturer;
let barrier: FakeBarrier;
let pushBatch: (batch: Partial<WatchBatch>) => void;
let fireEvent: () => void;
/** A save that wrote the same bytes, as the real trigger reports it. */
let fireUnchanged: (file: string) => void;
/** The content baseline the watcher handed its trigger. */
let triggerBaseline: ReadonlyMap<string, string> | undefined;
let fireSession: () => void;
let fireClaim: () => void;
let fireRequest: () => void;
/** Paths the fake trigger reports through `eventsSince`; null makes it a trigger that only counts. */
let eventPaths: string[] | null;
let triggerStopped: boolean;
let eventCounter: number;
let handle: WatchHandle | null;
let batches: BatchEvent[];
let tree: string;
let treeCalls: number;

beforeEach(() => {
  repo = tmpDir('vp-watch-repo-');
  const status = tmpDir('vp-watch-status-');
  dirs = { statusDir: status, scratchDir: path.join(status, 'scratch'), artifactDir: path.join(status, 'artifacts') };
  fs.writeFileSync(path.join(repo, '.hot'), 'x');
  config = parseConfig(
    {
      appUrl: 'http://app.test',
      freshnessMarker: '.hot',
      routeFiles: ['src/router/**/*.js'],
      routeParams: { '/invoices/:id': '/invoices/1' },
      screenGlobs: ['src/**'],
      backendGlobs: ['server/**'],
    },
    repo,
    {},
  );
  capturer = new FakeCapturer();
  barrier = new FakeBarrier();
  triggerStopped = false;
  eventCounter = 0;
  eventPaths = null;
  handle = null;
  batches = [];
  tree = 'a'.repeat(40);
  treeCalls = 0;
});
afterEach(async () => {
  await handle?.stop();
  fs.rmSync(repo, { recursive: true, force: true });
  fs.rmSync(dirs.statusDir, { recursive: true, force: true });
});

async function start(overrides: Parameters<typeof startWatch>[1] = {}): Promise<WatchHandle> {
  handle = await startWatch(config, {
    dirs,
    env: {},
    capturer,
    barrier,
    buildGraph: async () => graph,
    treeHash: async () => {
      treeCalls++;
      return tree;
    },
    // The real watcher on session-params.json is covered by session-watch.test.ts and the integration tests.
    watchSession: async (_file: string, onChange: () => void) => {
      fireSession = onChange;
      return { stop: async () => {} };
    },
    watchClaim: async (_file: string, onChange: () => void) => {
      fireClaim = onChange;
      return { stop: async () => {} };
    },
    watchClaimRequest: async (_file: string, onChange: () => void) => {
      fireRequest = onChange;
      return { stop: async () => {} };
    },
    startTrigger: async (options: FsWatchOptions) => {
      pushBatch = (batch) =>
        options.onBatch({ screen: [], backend: [], startedAt: Date.now(), ...batch });
      fireEvent = () => options.onEvent?.();
      fireUnchanged = (file) => options.onUnchanged?.(file);
      triggerBaseline = options.baseline;
      return {
        eventCount: () => eventCounter,
        eventsSince: (count: number) => (eventPaths === null ? null : eventPaths.slice(count)),
        stop: async () => {
          triggerStopped = true;
        },
      };
    },
    barrierTimeoutMs: 500,
    ...overrides,
  });
  handle.events.on('batch', (b: BatchEvent) => batches.push(b));
  return handle;
}

/** Wait until `count` batches in total have been processed (the event can fire synchronously inside pushBatch). */
async function nextBatch(count = 1): Promise<void> {
  const deadline = Date.now() + 3000;
  while (batches.length < count) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for batch #${count}; saw ${JSON.stringify(batches)}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

const timeline = () => new Timeline(dirs.scratchDir, 200);
const logText = () => fs.readFileSync(path.join(dirs.statusDir, 'watcher.log'), 'utf8');
const statusJson = () => JSON.parse(fs.readFileSync(path.join(dirs.statusDir, 'status.json'), 'utf8'));

describe('startWatch', () => {
  it('starts the barrier, warms the browser, and reports ready with the vite-hmr barrier', async () => {
    const h = await start();
    expect(barrier.started).toBe(true);
    expect(capturer.warmed).toBe(true);
    expect(statusJson()).toMatchObject({
      state: 'ready',
      sessionId: h.sessionId,
      trigger: 'fs-watch',
      barrier: 'vite-hmr',
      lastCaptureAt: null,
      lastError: null,
      frames: 0,
    });
  });

  it('records the pid and the HEAD commit it started from (the anchor) in status.json', async () => {
    await start({ headCommit: async () => 'c'.repeat(40) });
    expect(statusJson()).toMatchObject({ pid: process.pid, anchor: 'c'.repeat(40) });
  });

  it('has a null anchor outside a git repo or with no commits', async () => {
    await start({ headCommit: async () => null });
    expect(statusJson().anchor).toBeNull();
  });

  it('reports a timeout-only barrier when the HMR client is disabled', async () => {
    await start({ barrier: null, barrierTimeoutMs: 10 });
    expect(statusJson().barrier).toBe('timeout-only');
  });

  it('fails to start (status error, resources released) when the tree hash cannot be computed', async () => {
    await expect(
      start({
        treeHash: async () => {
          throw new Error('not a git repository');
        },
      }),
    ).rejects.toThrow('not a git repository');
    expect(statusJson()).toMatchObject({ state: 'error', lastError: 'not a git repository' });
    handle = null;
  });
});

describe('status.json shared with finish', () => {
  it("keeps finish's lastFinish across the watcher's own status rewrites", async () => {
    await start();
    const lastFinish = { at: '2026-10-08T12:00:00.000Z', ok: false, failures: ['no frame at HEAD for /'] };
    const file = path.join(dirs.statusDir, 'status.json');
    fs.writeFileSync(file, JSON.stringify({ ...statusJson(), lastFinish }));

    pushBatch({ screen: ['src/pages/Home.vue'] });
    await nextBatch();
    const status = statusJson();
    expect(status).toMatchObject({ state: 'ready', frames: 1, lastFinish });

    await handle!.stop();
    expect(statusJson()).toMatchObject({ state: 'stopped', lastFinish });
  });
});

async function until(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for condition');
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe('pending flag in status.json (what finish waits on)', () => {
  it('is set at the first file event, before the debounce ends, and cleared only when the batch is fully handled', async () => {
    await start();
    expect(statusJson()).toMatchObject({ pending: false, pendingSince: null, lastEventAt: null });

    fireEvent(); // a save: the batch has not even been emitted yet
    expect(statusJson()).toMatchObject({ pending: true, state: 'ready' });
    expect(Date.parse(statusJson().pendingSince)).not.toBeNaN();
    expect(Date.parse(statusJson().lastEventAt)).not.toBeNaN();

    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    capturer.onCapture = () => gate;
    pushBatch({ screen: ['src/pages/Home.vue'] });
    await until(() => statusJson().state === 'capturing');
    expect(statusJson().pending).toBe(true);

    release();
    await until(() => statusJson().pending === false);
    expect(statusJson()).toMatchObject({ state: 'ready', pendingSince: null, frames: 1 });
  });

  it('stays pending across a re-queue and clears after the re-capture', async () => {
    await start();
    let captures = 0;
    const pendingDuring: boolean[] = [];
    capturer.onCapture = () => {
      pendingDuring.push(statusJson().pending);
      if (++captures === 1) tree = 'b'.repeat(40);
    };
    fireEvent();
    pushBatch({ screen: ['src/pages/Home.vue'] });
    await nextBatch(2);
    await until(() => statusJson().pending === false);
    expect(pendingDuring).toEqual([true, true]);
    expect(timeline().list()).toHaveLength(1);
  });

  it('is cleared when the watcher stops', async () => {
    await start();
    fireEvent();
    await handle!.stop();
    expect(statusJson()).toMatchObject({ state: 'stopped', pending: false });
  });
});

describe('lastError as the reason there is no frame', () => {
  it('records a refused capture in lastError and clears it after a clean batch', async () => {
    await start();
    fs.rmSync(path.join(repo, '.hot'));
    pushBatch({ screen: ['src/pages/Home.vue'] });
    await nextBatch();
    expect(statusJson().lastError).toBe('stale: freshness marker missing, capture refused');

    fs.writeFileSync(path.join(repo, '.hot'), 'x');
    pushBatch({ screen: ['src/pages/Home.vue'] });
    await nextBatch(2);
    expect(statusJson().lastError).toBeNull();
  });
});

describe('screen batches', () => {
  it('resolves routes, waits on the HMR barrier, and records a frame per route', async () => {
    await start();
    const startedAt = Date.now() - 20;
    pushBatch({ screen: ['src/pages/Detail.vue'], startedAt });
    await nextBatch();

    expect(barrier.calls).toEqual([{ timeoutMs: 500, since: startedAt - 50, files: ['src/pages/Detail.vue'] }]);
    expect(capturer.urls).toEqual(['http://app.test/invoices/1']);
    const frames = timeline().list();
    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatchObject({
      id: 'f-000001',
      sessionId: handle!.sessionId,
      route: '/invoices/1',
      routeKey: '/invoices/:id',
      treeHash: tree,
      trigger: 'screen',
      sourceFile: 'src/pages/Detail.vue',
      status: 'clean',
      reasons: [],
    });
    expect(fs.readFileSync(timeline().pngPath(frames[0]!), 'utf8')).toBe('png:http://app.test/invoices/1');
    expect(statusJson()).toMatchObject({ state: 'ready', frames: 1, lastCaptureAt: frames[0]!.at });
    expect(logText()).toMatch(/frame f-000001 \/invoices\/1 clean/);
  });

  it('fans a shared component out to every route that renders it', async () => {
    await start();
    pushBatch({ screen: ['src/components/Badge.vue'] });
    await nextBatch();
    expect(capturer.urls.sort()).toEqual(['http://app.test/', 'http://app.test/invoices/1']);
  });

  it('records triage status and reasons from the capture signals', async () => {
    capturer.signalsFor = () => ({ consoleErrors: ['TypeError: x is undefined'] });
    await start();
    pushBatch({ screen: ['src/pages/Home.vue'] });
    await nextBatch();
    expect(timeline().list()[0]).toMatchObject({
      status: 'error',
      reasons: ['console error: TypeError: x is undefined'],
    });
  });

  it('logs and skips files with no route, and routes whose params are unfilled', async () => {
    config = { ...config, routeParams: {} };
    await start();
    pushBatch({ screen: ['src/pages/Detail.vue', 'src/lib/util.js'] });
    await nextBatch();
    expect(capturer.urls).toEqual([]);
    expect(batches[0]).toMatchObject({ outcome: 'no-routes' });
    expect(logText()).toContain('no route for src/lib/util.js');
    expect(logText()).toContain('skipped route /invoices/:id');
  });

  it('re-reads routeParamsFile for every batch, so a file written after start is picked up', async () => {
    config = { ...config, routeParams: { '/invoices/:id': '/invoices/1' }, routeParamsFile: '.visual-proof/params.json' };
    await start();
    pushBatch({ screen: ['src/pages/Detail.vue'] });
    await nextBatch(1);
    expect(capturer.urls).toEqual(['http://app.test/invoices/1']);

    fs.mkdirSync(path.join(repo, '.visual-proof'));
    fs.writeFileSync(path.join(repo, '.visual-proof/params.json'), JSON.stringify({ routes: { '/invoices/:id': '/invoices/42' } }));
    pushBatch({ screen: ['src/pages/Detail.vue'] });
    await nextBatch(2);
    expect(capturer.urls).toEqual(['http://app.test/invoices/1', 'http://app.test/invoices/42']);
    expect(logText()).not.toContain('warning:');

    // a backend change re-captures the session's routes at their current params
    fs.writeFileSync(path.join(repo, '.visual-proof/params.json'), JSON.stringify({ '/invoices/:id': '/invoices/43' }));
    pushBatch({ backend: ['server/data.json'] });
    await nextBatch(3);
    expect(capturer.urls.at(-1)).toBe('http://app.test/invoices/43');
  });

  it('logs one warning line for an invalid routeParamsFile, falls back to config, and does not repeat it', async () => {
    config = { ...config, routeParamsFile: '.visual-proof/params.json' };
    fs.mkdirSync(path.join(repo, '.visual-proof'));
    fs.writeFileSync(path.join(repo, '.visual-proof/params.json'), '{ nope');
    await start();
    pushBatch({ screen: ['src/pages/Detail.vue'] });
    await nextBatch(1);
    pushBatch({ screen: ['src/pages/Detail.vue'] });
    await nextBatch(2);
    expect(capturer.urls).toEqual(['http://app.test/invoices/1', 'http://app.test/invoices/1']);
    const warnings = logText().split('\n').filter((l) => l.includes('warning: routeParamsFile'));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('is not valid JSON');
  });

  it('rebuilds the import graph when a route file or an unknown file changes, not otherwise', async () => {
    let builds = 0;
    await start({
      buildGraph: async () => {
        builds++;
        return graph;
      },
    });
    const afterStart = builds;
    pushBatch({ screen: ['src/pages/Home.vue'] });
    await nextBatch();
    // Known file: served from the cache, then refreshed once in the background after the batch.
    await new Promise((r) => setTimeout(r, 20));
    expect(builds).toBe(afterStart + 1);

    pushBatch({ screen: ['src/router/index.js'] });
    await nextBatch(2);
    expect(builds).toBe(afterStart + 2);

    pushBatch({ screen: ['src/pages/Brand New.vue'] });
    await nextBatch(3);
    expect(builds).toBe(afterStart + 3);
  });

  it('uses a plain timeout wait when there is no barrier', async () => {
    await start({ barrier: null, barrierTimeoutMs: 80 });
    const t0 = Date.now();
    pushBatch({ screen: ['src/pages/Home.vue'] });
    await nextBatch();
    expect(Date.now() - t0).toBeGreaterThanOrEqual(75);
    expect(capturer.urls).toEqual(['http://app.test/']);
  });
});

describe('freshness marker', () => {
  it('refuses a capture and records nothing when the marker is missing', async () => {
    await start();
    fs.rmSync(path.join(repo, '.hot'));
    const refused: unknown[] = [];
    handle!.events.on('refused', (e) => refused.push(e));

    pushBatch({ screen: ['src/pages/Home.vue'] });
    await nextBatch();

    expect(refused).toEqual([
      expect.objectContaining({ reason: 'stale: freshness marker missing, capture refused', screen: ['src/pages/Home.vue'] }),
    ]);
    expect(batches[0]!.outcome).toBe('refused');
    expect(capturer.urls).toEqual([]);
    expect(barrier.calls).toEqual([]);
    expect(timeline().list()).toEqual([]);
    expect(logText()).toContain('stale: freshness marker missing, capture refused');
    expect(statusJson()).toMatchObject({ state: 'ready', frames: 0 });

    fs.writeFileSync(path.join(repo, '.hot'), 'x');
    pushBatch({ screen: ['src/pages/Home.vue'] });
    await nextBatch(2);
    expect(timeline().list()).toHaveLength(1);
  });

  it('does not check anything when no marker is configured', async () => {
    config = { ...config, freshnessMarker: undefined };
    fs.rmSync(path.join(repo, '.hot'));
    await start();
    pushBatch({ screen: ['src/pages/Home.vue'] });
    await nextBatch();
    expect(timeline().list()).toHaveLength(1);
  });
});

describe('tree stability', () => {
  it('discards the batch frames when the working tree changed mid-capture, then re-captures', async () => {
    await start();
    const discarded: unknown[] = [];
    handle!.events.on('discarded', (e) => discarded.push(e));
    const frames: unknown[] = [];
    handle!.events.on('frame', (e) => frames.push(e));

    let first = true;
    capturer.onCapture = () => {
      if (first) {
        first = false;
        tree = 'b'.repeat(40); // the user saved again while the page loaded
      }
    };
    pushBatch({ screen: ['src/pages/Home.vue'] });
    await nextBatch(2);

    expect(discarded).toEqual([
      expect.objectContaining({ routes: ['/'], before: 'a'.repeat(40), after: 'b'.repeat(40), requeued: true }),
    ]);
    expect(batches.map((b) => b.outcome)).toEqual(['discarded', 'captured']);
    // Only the re-capture at the settled tree is on the timeline.
    const recorded = timeline().list();
    expect(recorded).toHaveLength(1);
    expect(recorded[0]!.treeHash).toBe('b'.repeat(40));
    expect(frames).toHaveLength(1);
    expect(capturer.urls).toHaveLength(2);
    expect(logText()).toMatch(/discarded 1 frame\(s\): working tree changed during capture.*re-queued/);
  });

  it('gives up after maxRequeues when the tree never settles', async () => {
    await start({ maxRequeues: 1 });
    let n = 0;
    capturer.onCapture = () => {
      tree = String(++n).padStart(40, '0');
    };
    pushBatch({ screen: ['src/pages/Home.vue'] });
    await nextBatch(2);
    await new Promise((r) => setTimeout(r, 50));
    expect(batches.map((b) => b.outcome)).toEqual(['discarded', 'discarded']);
    expect(timeline().list()).toEqual([]);
    expect(logText()).toContain('giving up after repeated changes');
  });

  it('captures what it gave up on at the next save, even one that wrote the same bytes', async () => {
    await start({ maxRequeues: 1 });
    let n = 0;
    capturer.onCapture = () => {
      tree = String(++n).padStart(40, '0');
    };
    pushBatch({ screen: ['src/pages/Home.vue'] });
    await nextBatch(2);
    await new Promise((r) => setTimeout(r, 50));
    expect(logText()).toContain('giving up after repeated changes');
    expect(timeline().list()).toEqual([]);

    capturer.onCapture = () => {};
    fireUnchanged('src/pages/Home.vue');
    await nextBatch(3);
    expect(batches[2]!.outcome).toBe('captured');
    expect(timeline().list().map((f) => f.route)).toEqual(['/']);
    expect(logText()).toContain('src/pages/Home.vue saved with the same content: capturing again what was given up on (/)');

    fireUnchanged('src/pages/Home.vue');
    await new Promise((r) => setTimeout(r, 50));
    expect(batches).toHaveLength(3);
  });

  it('captures what it gave up on when finish or ready --claim asks for the claim screens', async () => {
    await start({ maxRequeues: 0 });
    capturer.onCapture = () => {
      tree = 'b'.repeat(40);
    };
    pushBatch({ screen: ['src/pages/Home.vue'] });
    await nextBatch();
    expect(batches[0]!.outcome).toBe('discarded');
    capturer.onCapture = () => {};
    requestClaimCapture(path.join(dirs.statusDir, 'claim-request.json'), 'finish');
    fireRequest();
    await nextBatch(2);
    expect(timeline().list().map((f) => f.route)).toEqual(['/']);
  });

  it('captures a batch refused for a stale marker at the next save that wrote the same bytes', async () => {
    await start();
    fs.rmSync(path.join(repo, '.hot'));
    pushBatch({ screen: ['src/pages/Home.vue'] });
    await nextBatch();
    expect(batches[0]!.outcome).toBe('refused');

    fs.writeFileSync(path.join(repo, '.hot'), 'x');
    fireUnchanged('src/pages/Home.vue');
    await nextBatch(2);
    expect(timeline().list().map((f) => f.route)).toEqual(['/']);
  });

  it('leaves the files the branch changed out of the content baseline, so their first save after a restart counts', async () => {
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'config', 'user.name', 'Test');
    git(repo, 'config', 'user.email', 'test@example.test');
    git(repo, 'config', 'commit.gpgsign', 'false');
    for (const f of ['src/pages/Home.vue', 'src/pages/Detail.vue']) {
      fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true });
      fs.writeFileSync(path.join(repo, f), `<template>${f}</template>\n`);
    }
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'base');
    git(repo, 'checkout', '-q', '-b', 'work');
    fs.writeFileSync(path.join(repo, 'src/pages/Home.vue'), '<template>edited</template>\n');
    await start({ treeHash: workingTreeHash });
    expect(triggerBaseline?.has('src/pages/Detail.vue')).toBe(true);
    expect(triggerBaseline?.has('src/pages/Home.vue')).toBe(false);
  });

  it('discards and re-captures when a file event arrived during the capture even though the tree hash is unchanged (A -> B -> A)', async () => {
    await start();
    const discarded: Array<{ requeued: boolean; before: string; after: string; events: number }> = [];
    handle!.events.on('discarded', (e) => discarded.push(e));

    let first = true;
    capturer.onCapture = () => {
      if (first) {
        first = false;
        eventCounter++; // saved B and then reverted to A while the page loaded: the hash alone cannot tell
      }
    };
    pushBatch({ screen: ['src/pages/Home.vue'] });
    await nextBatch(2);

    expect(discarded).toEqual([expect.objectContaining({ requeued: true, before: tree, after: tree, events: 1 })]);
    expect(batches.map((b) => b.outcome)).toEqual(['discarded', 'captured']);
    expect(timeline().list()).toHaveLength(1);
    expect(capturer.urls).toHaveLength(2);
    expect(logText()).toMatch(/discarded 1 frame\(s\): 1 file event\(s\) arrived during capture \(tree unchanged.*re-queued/);
  });

  it('does not discard for events that arrived before the batch started processing', async () => {
    await start();
    eventCounter += 5; // the events that formed this batch were counted when they happened
    pushBatch({ screen: ['src/pages/Home.vue'] });
    await nextBatch();
    expect(batches[0]!.outcome).toBe('captured');
  });

  it('a requeued batch waits for a fresh HMR message: it does not reuse the old startedAt', async () => {
    await start();
    let first = true;
    capturer.onCapture = () => {
      if (first) {
        first = false;
        tree = 'b'.repeat(40);
      }
    };
    const startedAt = Date.now() - 10_000; // an old save whose message (or the lack of one) is long gone
    pushBatch({ screen: ['src/pages/Home.vue'], startedAt });
    await nextBatch(2);

    expect(barrier.calls).toHaveLength(2);
    expect(barrier.calls[0]!.since).toBe(startedAt - 50);
    expect(barrier.calls[1]!.since).toBeGreaterThan(startedAt + 5_000);
    expect(barrier.calls[1]!.files).toEqual(['src/pages/Home.vue']);
  });

  it('computes the tree hash before and after each capturing batch', async () => {
    await start();
    const base = treeCalls;
    pushBatch({ screen: ['src/pages/Home.vue'] });
    await nextBatch();
    expect(treeCalls - base).toBe(2);
  });
});

describe('backend batches', () => {
  it('re-captures every distinct route captured this session', async () => {
    await start();
    pushBatch({ screen: ['src/pages/Home.vue'] });
    await nextBatch();
    pushBatch({ screen: ['src/pages/Detail.vue'] });
    await nextBatch(2);
    capturer.urls = [];

    pushBatch({ backend: ['server/data.json'] });
    await nextBatch(3);

    expect(capturer.urls.sort()).toEqual(['http://app.test/', 'http://app.test/invoices/1']);
    const backendFrames = timeline().list().filter((f) => f.trigger === 'backend');
    expect(backendFrames.map((f) => [f.route, f.routeKey, f.sourceFile]).sort()).toEqual([
      ['/', '/', 'server/data.json'],
      ['/invoices/1', '/invoices/:id', 'server/data.json'],
    ]);
    // Backend-only batches skip the HMR barrier.
    expect(barrier.calls).toHaveLength(2);
  });

  it('captures nothing for a backend change before any route was captured', async () => {
    await start();
    pushBatch({ backend: ['server/data.json'] });
    await nextBatch();
    expect(batches[0]!.outcome).toBe('no-routes');
    expect(capturer.urls).toEqual([]);
    expect(logText()).toContain('no routes captured this session yet');
  });

  it('does not count routes whose batch was refused or discarded as captured', async () => {
    await start();
    fs.rmSync(path.join(repo, '.hot'));
    pushBatch({ screen: ['src/pages/Home.vue'] });
    await nextBatch();
    fs.writeFileSync(path.join(repo, '.hot'), 'x');
    pushBatch({ backend: ['server/data.json'] });
    await nextBatch(2);
    // The refused screen batch is redone by the next save (as a screen capture), not re-captured as a session route.
    expect(capturer.urls).toEqual(['http://app.test/']);
    expect(timeline().list()).toEqual([expect.objectContaining({ route: '/', trigger: 'screen' })]);
  });

  it('a mixed batch captures the screen routes plus session routes once each, screen trigger winning', async () => {
    await start();
    pushBatch({ screen: ['src/pages/Home.vue'] });
    await nextBatch();
    pushBatch({ screen: ['src/pages/Detail.vue'] });
    await nextBatch(2);
    capturer.urls = [];

    pushBatch({ screen: ['src/pages/Home.vue'], backend: ['server/data.json'] });
    await nextBatch(3);
    expect(capturer.urls.sort()).toEqual(['http://app.test/', 'http://app.test/invoices/1']);
    const last = timeline().list().slice(-2);
    expect(Object.fromEntries(last.map((f) => [f.route, f.trigger]))).toEqual({ '/': 'screen', '/invoices/1': 'backend' });
  });
});

describe('queue', () => {
  it('serialises captures and coalesces batches that arrive while one is in flight', async () => {
    await start();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let concurrent = 0;
    let maxConcurrent = 0;
    let first = true;
    capturer.onCapture = async () => {
      concurrent++;
      maxConcurrent = Math.max(maxConcurrent, concurrent);
      if (first) {
        first = false;
        await gate;
      }
      concurrent--;
    };

    pushBatch({ screen: ['src/pages/Home.vue'] });
    await new Promise((r) => setTimeout(r, 30)); // first capture now blocked on the gate
    pushBatch({ screen: ['src/pages/Detail.vue'] });
    pushBatch({ screen: ['src/components/Badge.vue'] });
    pushBatch({ screen: ['src/pages/Detail.vue', 'src/pages/Home.vue'] });
    release();
    await nextBatch(2);
    await new Promise((r) => setTimeout(r, 50));

    expect(maxConcurrent).toBe(1);
    expect(batches).toHaveLength(2); // the three queued batches became one
    expect(batches[1]!.screen).toEqual(['src/components/Badge.vue', 'src/pages/Detail.vue', 'src/pages/Home.vue']);
    // 1 for the first batch, then each distinct route exactly once.
    expect(capturer.urls.slice(1).sort()).toEqual(['http://app.test/', 'http://app.test/invoices/1']);
    expect(capturer.urls).toHaveLength(3);
  });
});

describe('errors and shutdown', () => {
  it('survives a failing capture: emits error, records lastError, still captures other routes and later batches', async () => {
    capturer.failFor = (url) => url.endsWith('/invoices/1');
    await start();
    const errors: Error[] = [];
    handle!.events.on('error', (e: Error) => errors.push(e));

    pushBatch({ screen: ['src/components/Badge.vue'] });
    await nextBatch();
    expect(errors.map((e) => e.message)).toEqual(['capture /invoices/1 failed: boom http://app.test/invoices/1']);
    expect(timeline().list().map((f) => f.route)).toEqual(['/']);
    expect(statusJson()).toMatchObject({ state: 'ready', lastError: 'capture /invoices/1 failed: boom http://app.test/invoices/1' });

    capturer.failFor = () => false;
    pushBatch({ screen: ['src/pages/Home.vue'] });
    await nextBatch(2);
    expect(batches[1]!.outcome).toBe('captured');
  });

  it('does not throw when no error listener is attached', async () => {
    capturer.failFor = () => true;
    await start();
    pushBatch({ screen: ['src/pages/Home.vue'] });
    await nextBatch();
    expect(batches[0]!.outcome).toBe('captured'); // per-route failures do not fail the batch
    expect(logText()).toContain('error: capture / failed');
  });

  it('stop closes the browser, barrier and trigger, writes stopped, and drops queued work', async () => {
    const h = await start();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    capturer.onCapture = () => gate;
    pushBatch({ screen: ['src/pages/Home.vue'] });
    await new Promise((r) => setTimeout(r, 30));
    pushBatch({ screen: ['src/pages/Detail.vue'] }); // queued behind the in-flight capture

    const stopping = h.stop();
    setTimeout(release, 20);
    await stopping;

    expect(capturer.closed).toBe(true);
    expect(barrier.stopped).toBe(true);
    expect(triggerStopped).toBe(true);
    expect(statusJson().state).toBe('stopped');
    expect(timeline().list()).toEqual([]);
    expect(capturer.urls).toEqual(['http://app.test/']);
    await expect(h.stop()).resolves.toBeUndefined();
  });
});

const primed = (reloads = 0): PrimeResult => ({ passes: reloads > 0 ? 2 : 1, reloads, navOk: true, httpStatus: 200 });

describe('warm-up', () => {
  const routeGraph: ImportGraph = {
    fileToRoutes: graph.fileToRoutes,
    routes: ['/invoices/:id', '/orders/:oid', '/', '/about'].map((p) => ({
      path: p,
      routeFile: 'src/router/index.js',
      component: null,
      layouts: [],
      dynamic: false,
    })),
    unresolved: [],
  };
  let primedUrls: string[];
  beforeEach(() => {
    primedUrls = [];
    capturer.prime = async (url) => {
      primedUrls.push(url);
      return primed();
    };
  });

  it('visits the first route of the import graph without unfilled params, before reporting ready', async () => {
    // /invoices/:id has a routeParams entry; /orders/:oid has none, but the first resolvable route wins anyway.
    await start({ buildGraph: async () => routeGraph });
    expect(primedUrls).toEqual(['http://app.test/invoices/1']);
    expect(capturer.urls).toEqual([]); // no screenshots, no frames
    expect(statusJson()).toMatchObject({ state: 'ready', warmup: { state: 'done', routes: [{ route: '/invoices/1', ok: true }] } });
    const log = logText();
    expect(log.indexOf('warmup: done in')).toBeGreaterThan(-1);
    expect(log.indexOf('warmup: done in')).toBeLessThan(log.indexOf(' ready (trigger'));
  });

  it('skips graph routes whose params cannot be filled, and falls back to / without any', async () => {
    config = { ...config, routeParams: {} };
    await start({
      buildGraph: async () => ({ ...routeGraph, routes: routeGraph.routes.filter((r) => r.path !== '/invoices/:id') }),
    });
    expect(primedUrls).toEqual(['http://app.test/']); // /orders/:oid skipped, / is next

    await handle!.stop();
    handle = null;
    primedUrls = [];
    await start({ buildGraph: async () => ({ ...routeGraph, routes: [] }) });
    expect(primedUrls).toEqual(['http://app.test/']);
  });

  it('visits warmupRoutes: route keys through routeParams, concrete paths as they are, unresolvable ones skipped', async () => {
    config = { ...config, warmupRoutes: ['/invoices/:id', '/about', '/orders/:oid', '/about'] };
    await start();
    expect(primedUrls).toEqual(['http://app.test/invoices/1', 'http://app.test/about']);
    expect(logText()).toContain('warmup: skipped /orders/:oid');
  });

  it('an empty warmupRoutes disables the warm-up', async () => {
    config = { ...config, warmupRoutes: [] };
    await start();
    expect(primedUrls).toEqual([]);
    expect(statusJson()).toMatchObject({ state: 'ready', warmup: { state: 'skipped' } });
  });

  it('does not warm up with a capturer that cannot prime', async () => {
    capturer.prime = undefined;
    await start({ buildGraph: async () => routeGraph });
    expect(statusJson()).toMatchObject({ state: 'ready', warmup: { state: 'skipped' } });
  });

  it('stays starting while it warms up, then ready; reloads are reported', async () => {
    let seen: Record<string, unknown> | null = null;
    capturer.prime = async () => {
      seen = statusJson();
      return primed(1);
    };
    await start();
    expect(seen).toMatchObject({ state: 'starting', warmup: { state: 'running' } });
    expect(statusJson()).toMatchObject({ state: 'ready', warmup: { state: 'done', routes: [{ reloads: 1 }] } });
    expect(logText()).toContain('1 reload(s) from Vite, 2 passes');
  });

  it('never fails startup: a throwing prime is logged and the watcher becomes ready', async () => {
    capturer.prime = async () => {
      throw new Error('net::ERR_CONNECTION_REFUSED');
    };
    await start();
    expect(statusJson()).toMatchObject({ state: 'ready', warmup: { state: 'failed', routes: [{ ok: false, error: 'net::ERR_CONNECTION_REFUSED' }] } });
    expect(logText()).toContain('warmup: / failed: net::ERR_CONNECTION_REFUSED');
  });

  it('is bounded by warmupBudgetMs', async () => {
    config = { ...config, warmupBudgetMs: 60, warmupRoutes: ['/', '/about'] };
    capturer.prime = async (url) => {
      primedUrls.push(url);
      await new Promise((r) => setTimeout(r, 2000));
      return primed();
    };
    const t0 = Date.now();
    await start();
    expect(Date.now() - t0).toBeLessThan(1500);
    expect(primedUrls).toEqual(['http://app.test/']);
    expect(statusJson()).toMatchObject({ state: 'ready', warmup: { state: 'timeout' } });
  });

  it('queues file events that arrive during the warm-up and captures them once ready', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    capturer.prime = async () => {
      // the trigger is already live: a save during warm-up is held, not captured against a cold server
      pushBatch({ screen: ['src/pages/Home.vue'] });
      await new Promise((r) => setTimeout(r, 30));
      expect(capturer.urls).toEqual([]);
      expect(statusJson()).toMatchObject({ state: 'starting', pending: true });
      await gate;
      return primed();
    };
    setTimeout(release, 50);
    await start();
    await nextBatch();
    expect(capturer.urls).toEqual(['http://app.test/']);
    expect(statusJson()).toMatchObject({ state: 'ready', pending: false, frames: 1 });
  });
});

describe('unmapped screen changes', () => {
  it('re-capture every route captured this session, so frames stay at HEAD', async () => {
    await start();
    pushBatch({ screen: ['src/pages/Home.vue'] });
    await nextBatch();
    pushBatch({ screen: ['src/pages/Detail.vue'] });
    await nextBatch(2);
    capturer.urls = [];

    tree = 'b'.repeat(40);
    pushBatch({ screen: ['src/helpers/orphan.vue'] });
    await nextBatch(3);
    expect(capturer.urls.sort()).toEqual(['http://app.test/', 'http://app.test/invoices/1']);
    const latest = timeline().list().slice(-2);
    expect(latest.map((f) => [f.treeHash, f.trigger, f.sourceFile])).toEqual([
      ['b'.repeat(40), 'screen', 'src/helpers/orphan.vue'],
      ['b'.repeat(40), 'screen', 'src/helpers/orphan.vue'],
    ]);
    expect(logText()).toContain('no route for src/helpers/orphan.vue: re-capturing 2 route(s) captured this session');
  });

  it('capture nothing when no route was captured yet', async () => {
    await start();
    pushBatch({ screen: ['src/helpers/orphan.vue'] });
    await nextBatch();
    expect(batches[0]!.outcome).toBe('no-routes');
    expect(logText()).toContain('no route for src/helpers/orphan.vue: no routes captured this session yet');
  });

  it('finishes computing the tree hash before it reports a batch with nothing to capture (git must not outlive the batch)', async () => {
    let started = 0;
    let finished = 0;
    await start({
      treeHash: async () => {
        started++;
        await new Promise((r) => setTimeout(r, 40));
        finished++;
        return tree;
      },
    });
    const before = started;
    pushBatch({ screen: ['src/helpers/orphan.vue'] });
    await nextBatch();
    expect(batches[0]!.outcome).toBe('no-routes');
    expect(started).toBeGreaterThan(before);
    expect(finished).toBe(started);
  });

  it('a mapped change in the same batch keeps its own trigger and source file', async () => {
    await start();
    pushBatch({ screen: ['src/pages/Home.vue'] });
    await nextBatch();
    pushBatch({ screen: ['src/pages/Detail.vue'] });
    await nextBatch(2);
    capturer.urls = [];
    pushBatch({ screen: ['src/pages/Home.vue', 'src/helpers/orphan.vue'] });
    await nextBatch(3);
    const last = timeline().list().slice(-2);
    expect(Object.fromEntries(last.map((f) => [f.route, [f.trigger, f.sourceFile]]))).toEqual({
      '/': ['screen', 'src/pages/Home.vue'],
      '/invoices/1': ['screen', 'src/helpers/orphan.vue'],
    });
  });
});

describe('frame timing', () => {
  it('stores the capturer timing breakdown on the frame record', async () => {
    capturer.timing = { settleMs: 612, screenshotMs: 48 };
    await start();
    pushBatch({ screen: ['src/pages/Home.vue'] });
    await nextBatch();
    expect(timeline().list()[0]).toMatchObject({ route: '/', timing: { settleMs: 612, screenshotMs: 48 } });
  });

  it('leaves the field out when the capturer reports none', async () => {
    await start();
    pushBatch({ screen: ['src/pages/Home.vue'] });
    await nextBatch();
    expect(timeline().list()[0]).not.toHaveProperty('timing');
  });
});

describe('paramSources (route params from list endpoints)', () => {
  let json: JsonResponse;
  let fetched: string[];

  beforeEach(() => {
    config = parseConfig(
      {
        appUrl: 'http://app.test',
        freshnessMarker: '.hot',
        routeFiles: ['src/router/**/*.js'],
        screenGlobs: ['src/**'],
        backendGlobs: ['server/**'],
        paramSources: { '/invoices/:id': { url: '/api/invoices', pick: 'data.0.id' } },
      },
      repo,
      {},
    );
    json = { status: 200, json: { data: [{ id: 7 }] } };
    fetched = [];
    capturer.getJson = async (urlPath) => {
      fetched.push(urlPath);
      return json;
    };
  });

  it('fills a param route nobody configured, lazily, and records the outcome in status.json', async () => {
    await start();
    expect(fetched).toEqual([]);
    pushBatch({ screen: ['src/pages/Detail.vue'] });
    await nextBatch();
    expect(fetched).toEqual(['/api/invoices']);
    expect(capturer.urls).toEqual(['http://app.test/invoices/7']);
    expect(timeline().list()[0]).toMatchObject({ route: '/invoices/7', routeKey: '/invoices/:id', status: 'clean' });
    expect(statusJson().paramSources['/invoices/:id']).toMatchObject({ path: '/invoices/7' });
    expect(statusJson().paramSources['/invoices/:id'].error).toBeUndefined();
    expect(logText()).toContain('param source /api/invoices: /invoices/:id -> /invoices/7');
  });

  it('prefers routeParams, then the seed file, over the list endpoint', async () => {
    config = parseConfig(
      {
        appUrl: 'http://app.test',
        freshnessMarker: '.hot',
        routeFiles: ['src/router/**/*.js'],
        screenGlobs: ['src/**'],
        routeParams: { '/invoices/:id': '/invoices/1' },
        paramSources: { '/invoices/:id': { url: '/api/invoices', pick: 'data.0.id' } },
      },
      repo,
      {},
    );
    await start();
    pushBatch({ screen: ['src/pages/Detail.vue'] });
    await nextBatch();
    expect(capturer.urls).toEqual(['http://app.test/invoices/1']);
    expect(fetched).toEqual([]);
  });

  it('caches the lookup for the session', async () => {
    await start();
    pushBatch({ screen: ['src/pages/Detail.vue'] });
    await nextBatch();
    pushBatch({ screen: ['src/pages/Detail.vue'] });
    await nextBatch(2);
    expect(fetched).toEqual(['/api/invoices']);
    expect(capturer.urls).toEqual(['http://app.test/invoices/7', 'http://app.test/invoices/7']);
  });

  it('looks the ids up again on a backend recapture, and captures the new id', async () => {
    await start();
    pushBatch({ screen: ['src/pages/Detail.vue'] });
    await nextBatch();
    json = { status: 200, json: { data: [{ id: 99 }] } }; // a re-seed moved the first row
    capturer.urls = [];
    tree = 'b'.repeat(40);
    pushBatch({ backend: ['server/data.json'] });
    await nextBatch(2);
    expect(fetched).toEqual(['/api/invoices', '/api/invoices']);
    expect(capturer.urls).toEqual(['http://app.test/invoices/99']);
    expect(timeline().list().at(-1)).toMatchObject({ route: '/invoices/99', routeKey: '/invoices/:id', trigger: 'backend' });
  });

  it('skips the route with the source error in the log and in status.json when the endpoint fails', async () => {
    json = { status: 500, error: 'HTTP 500' };
    await start();
    pushBatch({ screen: ['src/pages/Detail.vue', 'src/pages/Home.vue'] });
    await nextBatch();
    expect(capturer.urls).toEqual(['http://app.test/']); // the other route still captures
    expect(timeline().list().map((f) => f.route)).toEqual(['/']);
    expect(statusJson().paramSources['/invoices/:id']).toMatchObject({ error: 'paramSources /api/invoices failed: HTTP 500' });
    expect(logText()).toContain('warning: paramSources /api/invoices failed: HTTP 500 (route /invoices/:id)');
  });

  it('retries after a failure, and clears the error once the source answers', async () => {
    json = { status: 500, error: 'HTTP 500' };
    await start();
    pushBatch({ screen: ['src/pages/Detail.vue'] });
    await nextBatch();
    expect(capturer.urls).toEqual([]);

    json = { status: 200, json: { data: [{ id: 3 }] } };
    pushBatch({ screen: ['src/pages/Detail.vue'] });
    await nextBatch(2);
    expect(capturer.urls).toEqual(['http://app.test/invoices/3']);
    expect(statusJson().paramSources['/invoices/:id']).toMatchObject({ path: '/invoices/3' });
    expect(statusJson().paramSources['/invoices/:id'].error).toBeUndefined();
  });

  it('reports a missing path or a non-scalar value as the reason', async () => {
    json = { status: 200, json: { data: [] } };
    await start();
    pushBatch({ screen: ['src/pages/Detail.vue'] });
    await nextBatch();
    expect(statusJson().paramSources['/invoices/:id'].error).toMatch(/^paramSources \/api\/invoices: data has 0 item\(s\), no index 0/);

    json = { status: 200, json: { data: [{ id: { nested: true } }] } };
    pushBatch({ screen: ['src/pages/Detail.vue'] });
    await nextBatch(2);
    expect(statusJson().paramSources['/invoices/:id'].error).toMatch(/is an object, expected a string or number/);
  });

  it('a capturer that cannot fetch JSON leaves the route skipped with that reason', async () => {
    delete capturer.getJson;
    await start();
    pushBatch({ screen: ['src/pages/Detail.vue'] });
    await nextBatch();
    expect(capturer.urls).toEqual([]);
    expect(statusJson().paramSources['/invoices/:id'].error).toContain('this capturer cannot fetch JSON');
  });

  it('on a backend recapture, skips a source route whose lookup now fails rather than capturing the old id', async () => {
    await start();
    pushBatch({ screen: ['src/pages/Detail.vue', 'src/pages/Home.vue'] });
    await nextBatch();
    json = { status: 503, error: 'HTTP 503' };
    capturer.urls = [];
    pushBatch({ backend: ['server/data.json'] });
    await nextBatch(2);
    expect(capturer.urls).toEqual(['http://app.test/']);
    expect(statusJson().paramSources['/invoices/:id']).toMatchObject({ path: '/invoices/7', error: 'paramSources /api/invoices failed: HTTP 503' });
  });

  it('resolves explicit warmupRoutes entries through the list endpoint', async () => {
    config = parseConfig(
      {
        appUrl: 'http://app.test',
        routeFiles: ['src/router/**/*.js'],
        screenGlobs: ['src/**'],
        warmupRoutes: ['/invoices/:id'],
        paramSources: { '/invoices/:id': { url: '/api/invoices', pick: 'data.0.id' } },
      },
      repo,
      {},
    );
    const primed: string[] = [];
    capturer.prime = async (url) => {
      primed.push(url);
      return { passes: 1, reloads: 0, navOk: true, httpStatus: 200 };
    };
    await start();
    expect(primed).toEqual(['http://app.test/invoices/7']);
  });
});

describe('sidecar scenarios', () => {
  const SC = '.visual-proof/sidecars/refund.vp';
  const OTHER = '.visual-proof/sidecars/home.vp';
  const sidecarGraph: ImportGraph = {
    ...graph,
    routes: ['/', '/invoices/:id'].map((p) => ({ path: p, routeFile: 'src/router/index.js', component: null, layouts: [], dynamic: false })),
  };
  let plans: ScenarioPlan[];
  let scenarioFailure: { line: number; text: string; reason: string } | undefined;

  const writeSidecar = (file: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    fs.writeFileSync(path.join(repo, file), text);
  };

  beforeEach(() => {
    plans = [];
    scenarioFailure = undefined;
    capturer.runScenario = async (plan) => {
      plans.push(plan);
      const stills = plan.steps.filter((s) => s.verb === 'still');
      const done = scenarioFailure ? stills.slice(0, 0) : stills;
      const out = done.map((s) => ({
        name: (s as { name: string }).name,
        at: new Date().toISOString(),
        png: Buffer.from(`still:${(s as { name: string }).name}`),
        signals: { ...cleanSignals, ...(scenarioFailure ? { stepFailure: `line ${scenarioFailure.line} ${scenarioFailure.text}: ${scenarioFailure.reason}` } : {}) },
        renderedFiles: ['src/pages/Detail.vue'],
        steps: plan.steps.filter((x) => x.line <= s.line).map((x) => ({ line: x.line, text: x.text })),
        failed: false,
      }));
      if (scenarioFailure) {
        const next = stills[0] as { name: string };
        out.push({
          name: next.name,
          at: new Date().toISOString(),
          png: Buffer.from('failed'),
          signals: { ...cleanSignals, stepFailure: `line ${scenarioFailure.line} ${scenarioFailure.text}: ${scenarioFailure.reason}` } as never,
          renderedFiles: null as never,
          steps: [{ line: scenarioFailure.line, text: scenarioFailure.text }],
          failed: true,
        });
      }
      return { stills: out, ms: 5, ...(scenarioFailure ? { failure: scenarioFailure } : {}) };
    };
    writeSidecar(SC, '# refund\ngoto /invoices/:id\nclick [data-test=refund]\nstill modal\nstill after\n');
    writeSidecar(OTHER, 'goto /\nstill home\n');
  });

  const startSc = (overrides: Parameters<typeof startWatch>[1] = {}) => start({ buildGraph: async () => sidecarGraph, ...overrides });
  const sidecarFrames = () => timeline().list().filter((f) => f.route.startsWith('sidecar:'));

  it('replays a changed sidecar file: one frame per still, with route, routeKey, sourceFile, steps and the sidecar trigger', async () => {
    await startSc();
    pushBatch({ sidecar: [SC] });
    await nextBatch();

    expect(plans).toHaveLength(1);
    expect(plans[0]).toMatchObject({ file: SC, name: 'refund' });
    expect(plans[0]!.gotos.get(2)).toEqual({ url: 'http://app.test/invoices/1', path: '/invoices/1' }); // through routeParams
    expect(capturer.urls).toEqual([]); // no route captured
    const frames = sidecarFrames();
    expect(frames.map((f) => f.route)).toEqual([`sidecar:${SC}#modal`, `sidecar:${SC}#after`]);
    expect(frames[0]).toMatchObject({
      routeKey: `sidecar:${SC}#modal`,
      sourceFile: SC,
      trigger: 'sidecar',
      status: 'clean',
      treeHash: tree,
      renderedFiles: ['src/pages/Detail.vue'],
      steps: [{ line: 2, text: 'goto /invoices/:id' }, { line: 3, text: 'click [data-test=refund]' }, { line: 4, text: 'still modal' }],
    });
    expect(handle!.sessionId).toBe(frames[0]!.sessionId);
    expect(statusJson().frames).toBe(2);
    expect(batches[0]).toMatchObject({ sidecar: [SC], routes: [`sidecar:${SC}#modal`, `sidecar:${SC}#after`], outcome: 'captured' });
    expect(logText()).toMatch(/sidecar \.visual-proof\/sidecars\/refund\.vp: 2 still\(s\)/);
  });

  it('does not wait on the HMR barrier for a sidecar-only batch', async () => {
    await startSc();
    pushBatch({ sidecar: [SC] });
    await nextBatch();
    expect(barrier.calls).toEqual([]);
  });

  it('a screen file whose route a scenario visits replays it (through the import graph); an unrelated one does not', async () => {
    await startSc();
    pushBatch({ screen: ['src/pages/Detail.vue'] }); // /invoices/:id: refund.vp visits it
    await nextBatch();
    expect(plans.map((p) => p.file)).toEqual([SC]);
    expect(capturer.urls).toEqual(['http://app.test/invoices/1']);
    expect(sidecarFrames().every((f) => f.trigger === 'screen' && f.sourceFile === SC)).toBe(true);

    plans.length = 0;
    pushBatch({ screen: ['src/pages/Home.vue'] }); // /: only home.vp visits it
    await nextBatch(2);
    expect(plans.map((p) => p.file)).toEqual([OTHER]);
  });

  it('a shared component replays every scenario on any of its routes', async () => {
    await startSc();
    pushBatch({ screen: ['src/components/Badge.vue'] }); // / and /invoices/:id
    await nextBatch();
    expect(plans.map((p) => p.file).sort()).toEqual([OTHER, SC]);
  });

  it('a backend change replays only scenarios that have run this session', async () => {
    await startSc();
    pushBatch({ backend: ['server/data.json'] });
    await nextBatch();
    expect(plans).toEqual([]);

    pushBatch({ sidecar: [SC] });
    await nextBatch(2);
    plans.length = 0;
    pushBatch({ backend: ['server/data.json'] });
    await nextBatch(3);
    expect(plans.map((p) => p.file)).toEqual([SC]);
    expect(sidecarFrames().filter((f) => f.trigger === 'backend')).toHaveLength(2);
  });

  it('an unmapped screen file recaptures like a backend change, scenarios included', async () => {
    await startSc();
    pushBatch({ sidecar: [SC] });
    await nextBatch();
    plans.length = 0;
    pushBatch({ screen: ['src/unknown/Thing.vue'] });
    await nextBatch(2);
    expect(plans.map((p) => p.file)).toEqual([SC]);
  });

  it('resolves a route-key goto through paramSources when routeParams has nothing', async () => {
    config = parseConfig(
      {
        appUrl: 'http://app.test',
        routeFiles: ['src/router/**/*.js'],
        screenGlobs: ['src/**'],
        paramSources: { '/invoices/:id': { url: '/api/invoices', pick: '0.id' } },
      },
      repo,
      {},
    );
    capturer.getJson = async () => ({ status: 200, json: [{ id: 7 }] });
    await startSc();
    pushBatch({ sidecar: [SC] });
    await nextBatch();
    expect(plans[0]!.gotos.get(2)).toEqual({ url: 'http://app.test/invoices/7', path: '/invoices/7' });
  });

  it('resolves a route-key goto through session params, which outrank routeParams (v0.8)', async () => {
    config = parseConfig({ appUrl: 'http://app.test', screenGlobs: ['src/**'], routeFiles: ['src/router/**/*.js'], routeParams: { '/invoices/:id': '/invoices/1' } }, repo, {});
    setSessionParams(path.join(dirs.statusDir, 'session-params.json'), '/invoices/:id', { path: '/invoices/9', params: { id: '9' }, at: new Date().toISOString() });
    await startSc();
    pushBatch({ sidecar: [SC] });
    await nextBatch();
    expect(plans[0]!.gotos.get(2)).toEqual({ url: 'http://app.test/invoices/9', path: '/invoices/9' });
  });

  it('resolves a route-key goto by link discovery when no other tier has it (v0.8)', async () => {
    config = parseConfig({ appUrl: 'http://app.test', screenGlobs: ['src/**'], routeFiles: ['src/router/**/*.js'] }, repo, {});
    const loaded: string[] = [];
    capturer.collectLinks = async (url) => {
      loaded.push(url);
      return { ok: true, hrefs: ['http://app.test/invoices/4'], ms: 1 };
    };
    const routes = ['/', '/invoices', '/invoices/:id'].map((p) => ({ path: p, routeFile: 'src/router/index.js', component: null, layouts: [], dynamic: false }));
    await startSc({ buildGraph: async () => ({ ...graph, routes }) });
    pushBatch({ sidecar: [SC] });
    await nextBatch();
    expect(loaded).toEqual(['http://app.test/invoices']);
    expect(plans[0]!.gotos.get(2)).toEqual({ url: 'http://app.test/invoices/4', path: '/invoices/4' });
  });

  it('a goto that discovery cannot fill reports why (v0.8)', async () => {
    config = parseConfig({ appUrl: 'http://app.test', screenGlobs: ['src/**'], routeFiles: ['src/router/**/*.js'] }, repo, {});
    capturer.collectLinks = async () => ({ ok: true, hrefs: [], ms: 1 });
    const routes = ['/', '/invoices', '/invoices/:id'].map((p) => ({ path: p, routeFile: 'src/router/index.js', component: null, layouts: [], dynamic: false }));
    await startSc({ buildGraph: async () => ({ ...graph, routes }) });
    pushBatch({ sidecar: [SC] });
    await nextBatch();
    const goto = plans[0]!.gotos.get(2)!;
    expect('error' in goto && goto.error).toBe('cannot fill /invoices/:id: discovery: no link matching /invoices/:id on /invoices (the page has no links)');
  });

  it('an unfillable route key is passed on as the goto error, so the scenario fails at that line', async () => {
    config = parseConfig({ appUrl: 'http://app.test', screenGlobs: ['src/**'], routeFiles: ['src/router/**/*.js'] }, repo, {});
    await startSc();
    pushBatch({ sidecar: [SC] });
    await nextBatch();
    const goto = plans[0]!.gotos.get(2)!;
    expect('error' in goto && goto.error).toContain('cannot fill /invoices/:id');
  });

  it('records the error frame of a failed step with its reasons, and still counts the scenario as run', async () => {
    scenarioFailure = { line: 3, text: 'click [data-test=refund]', reason: 'selector not found' };
    await startSc();
    pushBatch({ sidecar: [SC] });
    await nextBatch();
    const frames = sidecarFrames();
    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatchObject({ route: `sidecar:${SC}#modal`, status: 'error', reasons: ['line 3 click [data-test=refund]: selector not found'] });
    expect(logText()).toContain('failed at line 3 click [data-test=refund]: selector not found');

    plans.length = 0;
    pushBatch({ backend: ['server/data.json'] });
    await nextBatch(2);
    expect(plans.map((p) => p.file)).toEqual([SC]);
  });

  it('skips a scenario that does not parse, logging each problem once', async () => {
    writeSidecar(SC, 'goto /\nclik x\nlogin ghost\nstill s\n');
    await startSc();
    pushBatch({ sidecar: [SC] });
    await nextBatch();
    pushBatch({ sidecar: [SC] });
    await nextBatch(2);
    expect(plans).toEqual([]);
    expect(sidecarFrames()).toEqual([]);
    const warnings = logText().split('\n').filter((l) => l.includes('warning: sidecar'));
    expect(warnings).toHaveLength(2); // one line per problem, and the second batch repeats neither
    expect(warnings[0]).toContain(`${SC}:2: unknown verb "clik"`);
    expect(warnings[1]).toContain(`${SC}:3: login needs a login hook`);
    expect(batches[0]!.outcome).toBe('no-routes');
  });

  it('a deleted sidecar file runs nothing and is forgotten', async () => {
    await startSc();
    pushBatch({ sidecar: [SC] });
    await nextBatch();
    fs.rmSync(path.join(repo, SC));
    plans.length = 0;
    pushBatch({ sidecar: [SC] });
    await nextBatch(2);
    pushBatch({ backend: ['server/data.json'] });
    await nextBatch(3);
    expect(plans).toEqual([]);
  });

  it('discards scenario frames when the tree changed during the run, then replays', async () => {
    await startSc();
    let calls = 0;
    const run = capturer.runScenario!;
    capturer.runScenario = async (plan) => {
      if (++calls === 1) tree = 'b'.repeat(40);
      return run(plan);
    };
    pushBatch({ sidecar: [SC] });
    await nextBatch(2);
    expect(batches.map((b) => b.outcome)).toEqual(['discarded', 'captured']);
    expect(sidecarFrames().map((f) => f.treeHash)).toEqual(['b'.repeat(40), 'b'.repeat(40)]);
    expect(calls).toBe(2);
  });

  it('a capturer without runScenario skips sidecars with a log line', async () => {
    capturer.runScenario = undefined;
    await startSc();
    pushBatch({ sidecar: [SC] });
    await nextBatch();
    expect(logText()).toContain(`sidecar ${SC} skipped: this capturer cannot run scenarios`);
    expect(sidecarFrames()).toEqual([]);
  });

  it('does nothing when the sidecars list is empty', async () => {
    config = parseConfig({ appUrl: 'http://app.test', sidecars: [], screenGlobs: ['src/**'] }, repo, {});
    await startSc();
    pushBatch({ sidecar: [SC] });
    await nextBatch();
    expect(plans).toEqual([]);
  });
});

describe('link discovery (v0.8)', () => {
  const DETAIL = 'src/pages/Detail.vue';
  const discoveryGraph: ImportGraph = {
    fileToRoutes: new Map([
      [DETAIL, ['/invoices/:id']],
      ['src/pages/Team.vue', ['/clubs/:clubId/teams/:teamId']],
    ]),
    routes: ['/', '/invoices', '/invoices/:id', '/clubs', '/clubs/:clubId/teams', '/clubs/:clubId/teams/:teamId'].map((path) => ({
      path,
      routeFile: 'src/router/index.js',
      component: null,
      layouts: [],
      dynamic: false,
    })),
    unresolved: [],
  };
  let pages: Record<string, string[]>;
  let loaded: string[];

  const configure = (extra: Record<string, unknown> = {}): void => {
    config = parseConfig(
      { appUrl: 'http://app.test', freshnessMarker: '.hot', routeFiles: ['src/router/**/*.js'], screenGlobs: ['src/**'], backendGlobs: ['server/**'], ...extra },
      repo,
      {},
    );
  };
  const startDiscovery = (overrides: Parameters<typeof startWatch>[1] = {}) => start({ buildGraph: async () => discoveryGraph, ...overrides });

  beforeEach(() => {
    configure();
    pages = { '/invoices': ['/', '/invoices/12', '/invoices/13'] };
    loaded = [];
    capturer.timing = { settleMs: 30, screenshotMs: 10 };
    capturer.collectLinks = async (url) => {
      loaded.push(url);
      const hrefs = pages[new URL(url).pathname];
      return hrefs ? { ok: true, hrefs, ms: 1 } : { ok: false, hrefs: [], error: 'HTTP 404', ms: 1 };
    };
  });

  it('fills a param route nobody configured from the first matching link of its parent page', async () => {
    await startDiscovery();
    pushBatch({ screen: [DETAIL] });
    await nextBatch();
    expect(loaded).toEqual(['http://app.test/invoices']);
    expect(capturer.urls).toEqual(['http://app.test/invoices/12']);
    const frame = timeline().list()[0]!;
    expect(frame).toMatchObject({ route: '/invoices/12', routeKey: '/invoices/:id', status: 'clean', trigger: 'screen', paramsFrom: 'discovered', paramsFoundOn: '/invoices' });
    expect(frame.timing).toMatchObject({ settleMs: 30, screenshotMs: 10, discoveryMs: expect.any(Number) });
    expect(statusJson().paramDiscovery['/invoices/:id']).toMatchObject({ path: '/invoices/12', foundOn: '/invoices' });
    expect(statusJson().paramDiscovery['/invoices/:id'].error).toBeUndefined();
    expect(logText()).toContain('param discovery: /invoices/:id -> /invoices/12 (found on /invoices,');
    expect(JSON.parse(fs.readFileSync(path.join(dirs.statusDir, 'param-discovery.json'), 'utf8'))).toMatchObject({
      sessionId: handle!.sessionId,
      routes: { '/invoices/:id': { path: '/invoices/12', foundOn: '/invoices' } },
    });
  });

  it('caches the id for the session: a second batch does not load the parent again', async () => {
    await startDiscovery();
    pushBatch({ screen: [DETAIL] });
    await nextBatch();
    pushBatch({ screen: [DETAIL] });
    await nextBatch(2);
    expect(loaded).toEqual(['http://app.test/invoices']);
    expect(capturer.urls).toEqual(['http://app.test/invoices/12', 'http://app.test/invoices/12']);
  });

  it('a backend change drops the cache and discovers again, so a re-seeded id is followed', async () => {
    await startDiscovery();
    pushBatch({ screen: [DETAIL] });
    await nextBatch();
    pages['/invoices'] = ['/invoices/30'];
    pushBatch({ backend: ['server/data.json'] });
    await nextBatch(2);
    expect(loaded).toEqual(['http://app.test/invoices', 'http://app.test/invoices']);
    expect(capturer.urls.at(-1)).toBe('http://app.test/invoices/30');
    expect(timeline().list().at(-1)).toMatchObject({ route: '/invoices/30', trigger: 'backend', paramsFrom: 'discovered' });
    expect(JSON.parse(fs.readFileSync(path.join(dirs.statusDir, 'param-discovery.json'), 'utf8')).routes['/invoices/:id'].path).toBe('/invoices/30');
  });

  it('a route discovery cannot fill is skipped and not reused after a backend change; the reason is in status.json and the log', async () => {
    await startDiscovery();
    pushBatch({ screen: [DETAIL] });
    await nextBatch();
    pages['/invoices'] = ['/'];
    capturer.urls = [];
    pushBatch({ backend: ['server/data.json'] });
    await nextBatch(2);
    expect(capturer.urls).toEqual([]);
    expect(statusJson().paramDiscovery['/invoices/:id']).toMatchObject({ path: '/invoices/12', error: 'no link matching /invoices/:id on /invoices' });
    expect(logText()).toContain('warning: param discovery for /invoices/:id: no link matching /invoices/:id on /invoices');
    expect(logText()).toContain('skipped route /invoices/:id: discovery: no link matching /invoices/:id on /invoices');
  });

  it('does not cache a failure: the next batch tries again', async () => {
    pages['/invoices'] = [];
    await startDiscovery();
    pushBatch({ screen: [DETAIL] });
    await nextBatch();
    expect(timeline().list()).toEqual([]);
    expect(statusJson().paramDiscovery['/invoices/:id'].error).toBe('no link matching /invoices/:id on /invoices (the page has no links)');
    pages['/invoices'] = ['/invoices/5'];
    pushBatch({ screen: [DETAIL] });
    await nextBatch(2);
    expect(loaded).toHaveLength(2);
    expect(timeline().list()[0]).toMatchObject({ route: '/invoices/5', paramsFrom: 'discovered' });
    expect(statusJson().paramDiscovery['/invoices/:id'].error).toBeUndefined();
  });

  it('fills a nested route through its parent, which is discovered first', async () => {
    pages = { '/clubs': ['/clubs/4/teams'], '/clubs/4/teams': ['/clubs/4/teams/40'] };
    await startDiscovery();
    pushBatch({ screen: ['src/pages/Team.vue'] });
    await nextBatch();
    expect(loaded).toEqual(['http://app.test/clubs', 'http://app.test/clubs/4/teams']);
    expect(timeline().list()[0]).toMatchObject({ route: '/clubs/4/teams/40', paramsFrom: 'discovered', paramsFoundOn: '/clubs/4/teams' });
    const entries = statusJson().paramDiscovery;
    expect(entries['/clubs/:clubId/teams']).toMatchObject({ path: '/clubs/4/teams', foundOn: '/clubs' });
    expect(entries['/clubs/:clubId/teams/:teamId']).toMatchObject({ path: '/clubs/4/teams/40', foundOn: '/clubs/4/teams' });
  });

  it('paramDiscovery "off" never loads a parent page', async () => {
    configure({ paramDiscovery: 'off' });
    await startDiscovery();
    pushBatch({ screen: [DETAIL] });
    await nextBatch();
    expect(loaded).toEqual([]);
    expect(capturer.urls).toEqual([]);
    expect(logText()).toContain('skipped route /invoices/:id: no routeParams entry for /invoices/:id');
    expect(statusJson().paramDiscovery).toBeUndefined();
  });

  it('a capturer that cannot collect links leaves the route skipped, as before', async () => {
    capturer.collectLinks = undefined;
    await startDiscovery();
    pushBatch({ screen: [DETAIL] });
    await nextBatch();
    expect(capturer.urls).toEqual([]);
    expect(logText()).toContain('skipped route /invoices/:id: no routeParams entry for /invoices/:id');
  });

  it('prefers routeParams, then a working list endpoint, over discovery; a failing list endpoint falls through to it', async () => {
    configure({ routeParams: { '/invoices/:id': '/invoices/1' } });
    await startDiscovery();
    pushBatch({ screen: [DETAIL] });
    await nextBatch();
    expect(loaded).toEqual([]);
    expect(timeline().list()[0]).toMatchObject({ route: '/invoices/1', paramsFrom: 'config' });
    await handle!.stop();
    handle = null;
    batches = [];
    fs.rmSync(dirs.scratchDir, { recursive: true, force: true });

    configure({ paramSources: { '/invoices/:id': { url: '/api/i', pick: '0.id' } } });
    capturer.getJson = async () => ({ status: 200, json: [{ id: 99 }] });
    await startDiscovery();
    pushBatch({ screen: [DETAIL] });
    await nextBatch();
    expect(loaded).toEqual([]);
    expect(timeline().list()[0]).toMatchObject({ route: '/invoices/99', paramsFrom: 'source' });
    await handle!.stop();
    handle = null;
    batches = [];
    fs.rmSync(dirs.scratchDir, { recursive: true, force: true });

    capturer.getJson = async () => ({ status: 500, error: 'HTTP 500' });
    await startDiscovery();
    pushBatch({ screen: [DETAIL] });
    await nextBatch();
    expect(loaded).toEqual(['http://app.test/invoices']);
    expect(timeline().list()[0]).toMatchObject({ route: '/invoices/12', paramsFrom: 'discovered' });
    expect(statusJson().paramSources['/invoices/:id'].error).toBe('paramSources /api/i failed: HTTP 500');
  });

  it('labels a route filled from the config or the seed file with its tier', async () => {
    configure({ routeParams: { '/invoices/:id': '/invoices/1' }, routeParamsFile: '.vp/params.json' });
    fs.mkdirSync(path.join(repo, '.vp'));
    fs.writeFileSync(path.join(repo, '.vp/params.json'), JSON.stringify({ '/invoices/:id': '/invoices/2' }));
    await startDiscovery();
    pushBatch({ screen: [DETAIL] });
    await nextBatch();
    expect(timeline().list().map((f) => [f.route, f.paramsFrom])).toEqual([['/invoices/2', 'file']]);
  });
});

describe('session params (v0.8)', () => {
  const DETAIL = 'src/pages/Detail.vue';
  const sessionFile = (): string => path.join(dirs.statusDir, 'session-params.json');
  const set = (routeKey: string, routePath: string): number =>
    setSessionParams(sessionFile(), routeKey, { path: routePath, params: {}, at: new Date().toISOString() });

  beforeEach(() => {
    config = parseConfig(
      {
        appUrl: 'http://app.test',
        freshnessMarker: '.hot',
        routeFiles: ['src/router/**/*.js'],
        screenGlobs: ['src/**'],
        backendGlobs: ['server/**'],
        routeParams: { '/invoices/:id': '/invoices/1' },
      },
      repo,
      {},
    );
  });

  it('a params set captures its route at the current tree, with no file change, and acknowledges the revision', async () => {
    await start();
    expect(statusJson().sessionParamsRev).toBe(0);
    const rev = set('/invoices/:id', '/invoices/5');
    fireSession();
    await nextBatch();
    expect(batches[0]).toMatchObject({ screen: [], backend: [], routes: ['/invoices/5'], outcome: 'captured' });
    expect(capturer.urls).toEqual(['http://app.test/invoices/5']);
    expect(timeline().list()[0]).toMatchObject({
      route: '/invoices/5',
      routeKey: '/invoices/:id',
      trigger: 'params',
      paramsFrom: 'session',
      treeHash: tree,
      status: 'clean',
    });
    expect(statusJson()).toMatchObject({ sessionParamsRev: rev, pending: false, state: 'ready' });
    expect(logText()).toContain('session params set for /invoices/:id; capturing');
  });

  it('marks the watcher pending from the moment it hears of the change until the capture is done', async () => {
    await start();
    let during: Record<string, unknown> | null = null;
    capturer.onCapture = () => {
      during = statusJson();
    };
    set('/invoices/:id', '/invoices/5');
    fireSession();
    expect(statusJson()).toMatchObject({ pending: true });
    await nextBatch();
    expect(during).toMatchObject({ state: 'capturing', pending: true, sessionParamsRev: 0 }); // acknowledged only once handled
    expect(statusJson()).toMatchObject({ pending: false, sessionParamsRev: 1 });
  });

  it('outranks routeParams in the next screen batch too, and clearing falls back to them', async () => {
    await start();
    set('/invoices/:id', '/invoices/5');
    fireSession();
    await nextBatch();
    capturer.urls = [];
    pushBatch({ screen: [DETAIL] });
    await nextBatch(2);
    expect(capturer.urls).toEqual(['http://app.test/invoices/5']);
    expect(timeline().list().at(-1)).toMatchObject({ trigger: 'screen', paramsFrom: 'session' });

    clearSessionParams(sessionFile(), '/invoices/:id');
    fireSession();
    pushBatch({ screen: [DETAIL] });
    await nextBatch(3);
    expect(capturer.urls.at(-1)).toBe('http://app.test/invoices/1');
    expect(timeline().list().at(-1)).toMatchObject({ paramsFrom: 'config' });
  });

  it('a clear, or a rewrite that changes nothing, captures nothing but acknowledges the revision', async () => {
    await start();
    set('/invoices/:id', '/invoices/5');
    fireSession();
    await nextBatch();
    capturer.urls = [];
    const rev = clearSessionParams(sessionFile()).rev;
    fireSession();
    expect(capturer.urls).toEqual([]);
    expect(batches).toHaveLength(1);
    expect(statusJson().sessionParamsRev).toBe(rev);
  });

  it('entries that were already there when the watcher started are used but not captured by themselves', async () => {
    fs.mkdirSync(dirs.statusDir, { recursive: true });
    const rev = set('/invoices/:id', '/invoices/8');
    await start();
    expect(statusJson().sessionParamsRev).toBe(rev);
    expect(logText()).toContain('session params: /invoices/:id');
    fireSession();
    expect(capturer.urls).toEqual([]);
    pushBatch({ screen: [DETAIL] });
    await nextBatch();
    expect(capturer.urls).toEqual(['http://app.test/invoices/8']);
  });

  it('a backend change re-captures the session route at its session path', async () => {
    await start();
    set('/invoices/:id', '/invoices/5');
    fireSession();
    await nextBatch();
    capturer.urls = [];
    pushBatch({ backend: ['server/data.json'] });
    await nextBatch(2);
    expect(capturer.urls).toEqual(['http://app.test/invoices/5']);
    expect(timeline().list().at(-1)).toMatchObject({ trigger: 'backend', paramsFrom: 'session' });
  });

  it('merges a set that arrives while a capture runs into the next batch', async () => {
    await start();
    const unblock: { release?: () => void } = {};
    capturer.onCapture = () => new Promise<void>((resolve) => (unblock.release = resolve));
    pushBatch({ screen: ['src/pages/Home.vue'] });
    await new Promise((r) => setTimeout(r, 30));
    capturer.onCapture = () => {};
    set('/invoices/:id', '/invoices/6');
    fireSession();
    unblock.release!();
    await nextBatch(2);
    expect(capturer.urls).toEqual(['http://app.test/', 'http://app.test/invoices/6']);
  });

  it('a refused capture (stale freshness marker) still acknowledges, so params set stops waiting', async () => {
    await start();
    fs.rmSync(path.join(repo, '.hot'));
    const refused: unknown[] = [];
    handle!.events.on('refused', (e) => refused.push(e));
    const rev = set('/invoices/:id', '/invoices/5');
    fireSession();
    await nextBatch();
    expect(refused).toHaveLength(1);
    expect(capturer.urls).toEqual([]);
    expect(statusJson().sessionParamsRev).toBe(rev);
  });

  it('keeps the route and the revision across a discarded, re-queued batch, and acknowledges only the final one', async () => {
    await start();
    let calls = 0;
    capturer.onCapture = () => {
      if (calls++ === 0) tree = 'b'.repeat(40); // the tree moves under the first capture
    };
    const rev = set('/invoices/:id', '/invoices/5');
    fireSession();
    await nextBatch(2);
    expect(batches.map((b) => b.outcome)).toEqual(['discarded', 'captured']);
    expect(timeline().list()).toHaveLength(1);
    expect(timeline().list()[0]).toMatchObject({ route: '/invoices/5', paramsFrom: 'session', treeHash: 'b'.repeat(40) });
    expect(statusJson().sessionParamsRev).toBe(rev);
  });

  it('a broken session file is logged once and the other tiers still apply', async () => {
    await start();
    fs.writeFileSync(sessionFile(), '{ nope');
    pushBatch({ screen: [DETAIL] });
    await nextBatch();
    pushBatch({ screen: [DETAIL] });
    await nextBatch(2);
    expect(capturer.urls).toEqual(['http://app.test/invoices/1', 'http://app.test/invoices/1']);
    expect(logText().match(/warning: session params file is not valid JSON/g)).toHaveLength(1);
    expect(readSessionParams(sessionFile()).error).toBeDefined();
  });
});

describe('focus before the claim names a screen (v0.12)', () => {
  const CALENDAR = 'src/shared/Calendar.vue';
  const focusGraph: ImportGraph = {
    fileToRoutes: new Map([
      ['src/pages/A.vue', ['/a']],
      ['src/pages/Facility.vue', ['/facilities/:id']],
      [CALENDAR, ['/a', '/b', '/c', '/d', '/facilities/:id']],
    ]),
    routes: [
      ...['a', 'b', 'c', 'd'].map((n) => ({ path: `/${n}`, routeFile: 'src/router/index.js', component: `src/pages/${n.toUpperCase()}.vue`, layouts: [], dynamic: false })),
      { path: '/facilities/:id', routeFile: 'src/router/index.js', component: 'src/pages/Facility.vue', layouts: [], dynamic: false },
    ],
    unresolved: [],
  };
  const claimFile = () => path.join(dirs.statusDir, 'claim.md');
  const startFocus = () => {
    config = { ...config, routeParams: { '/facilities/:id': '/facilities/3' }, focus: { mode: 'claim', maxImpact: 1, maxScenarios: 3, impactConcurrency: 1 } };
    return start({ buildGraph: async () => focusGraph });
  };
  const paths = () => capturer.urls.map((u) => u.replace('http://app.test', ''));

  it('captures the changed page and at most maxImpact other routes, and says so once', async () => {
    await startFocus();
    pushBatch({ screen: [CALENDAR, 'src/pages/A.vue'] });
    await nextBatch();
    expect(paths()[0]).toBe('/a');
    expect(paths()).toHaveLength(2);
    pushBatch({ screen: [CALENDAR] });
    await nextBatch(2);
    expect(paths()).toHaveLength(3); // no page changed: one impact route
    const notes = logText().match(/focus: no claim screens yet \(.*claim\.md\); capturing changed pages first and at most 1 other routes\. Name the screens in the claim to pick the headlines\./g);
    expect(notes).toHaveLength(1);
    expect(logText()).toContain('impact route(s) over focus.maxImpact (1) not captured');
  });

  it('a claim written later captures the claim screens that have no clean frame, and only those', async () => {
    await startFocus();
    pushBatch({ screen: [CALENDAR, 'src/pages/A.vue'] });
    await nextBatch();
    const before = paths().length;
    const captured = new Set(paths());
    const missing = ['/b', '/c', '/d'].find((r) => !captured.has(r))!;
    fs.writeFileSync(claimFile(), `- /a: the calendar on A\n- ${missing}: the calendar spans the column\n- /facilities/3: the booking is visible\nNote: not a screen\n`);
    fireClaim();
    await nextBatch(2);
    expect(paths().slice(before).sort()).toEqual(['/facilities/3', missing].sort());
    const claimFrames = timeline().list().filter((f) => f.trigger === 'claim');
    expect(claimFrames.map((f) => [f.route, f.routeKey]).sort()).toEqual([['/facilities/3', '/facilities/:id'], [missing, missing]].sort());
    expect(logText()).toContain(`claim names `);

    fs.appendFileSync(claimFile(), '- /a: and the header\n'); // same screens: nothing to capture
    fireClaim();
    await new Promise((r) => setTimeout(r, 50));
    expect(batches).toHaveLength(2);

    fs.appendFileSync(claimFile(), '- /a: still\n- /c: x\n- /b: x\n- /d: x\n');
    fireClaim(); // names screens that now all have clean frames, or get one
    await nextBatch(3);
    expect(new Set(paths().slice(before + 2))).toEqual(new Set(['/b', '/c', '/d'].filter((r) => r !== missing && !captured.has(r))));
  });

  it('a claim that names a sidecar still replays its scenario', async () => {
    const plans: ScenarioPlan[] = [];
    capturer.runScenario = async (plan) => {
      plans.push(plan);
      return { stills: [{ name: 'open', at: new Date().toISOString(), png: Buffer.from('still'), signals: cleanSignals, renderedFiles: null, steps: [], failed: false }], ms: 1 };
    };
    fs.mkdirSync(path.join(repo, '.visual-proof/sidecars'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.visual-proof/sidecars/booking.vp'), 'goto /a\nstill open\n');
    await startFocus();
    fs.writeFileSync(claimFile(), 'sidecar booking / open: the booking modal\n');
    fireClaim();
    await nextBatch();
    expect(plans.map((p) => p.file)).toEqual(['.visual-proof/sidecars/booking.vp']);
    expect(timeline().list()).toEqual([expect.objectContaining({ route: 'sidecar:.visual-proof/sidecars/booking.vp#open', trigger: 'claim' })]);
  });
});

describe('changes during a capture (v0.12)', () => {
  /** A file event the fake trigger reports with its path, as the real one does. */
  const touch = (rel: string, content?: string) => {
    if (content !== undefined) fs.writeFileSync(path.join(repo, rel), content);
    eventPaths!.push(rel);
    eventCounter++;
  };

  it('keeps a frame the change cannot reach, drops and re-captures the one it can', async () => {
    git(repo, 'init', '-q');
    for (const f of ['src/pages/Home.vue', 'src/pages/Detail.vue', 'src/components/Badge.vue']) {
      fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true });
      fs.writeFileSync(path.join(repo, f), `<template>${f}</template>\n`);
    }
    eventPaths = [];
    await start({ treeHash: workingTreeHash });
    const discarded: unknown[] = [];
    handle!.events.on('discarded', (e) => discarded.push(e));
    let first = true;
    capturer.onCapture = () => {
      if (!first) return;
      first = false;
      touch('src/pages/Detail.vue', '<template>edited while capturing</template>\n');
    };
    pushBatch({ screen: ['src/components/Badge.vue'] });
    await nextBatch(2);

    expect(batches.map((b) => b.outcome)).toEqual(['captured', 'captured']);
    expect(batches[0]!.routes).toEqual(['/']);
    expect(discarded).toEqual([expect.objectContaining({ routes: ['/invoices/1'], kept: ['/'], requeued: true, events: 1 })]);
    expect(capturer.urls.filter((u) => u.endsWith('/invoices/1'))).toHaveLength(2);
    expect(capturer.urls.filter((u) => u === 'http://app.test/')).toHaveLength(1);
    const after = await workingTreeHash(repo, dirs.scratchDir);
    expect(timeline().list().map((f) => [f.route, f.treeHash])).toEqual([
      ['/', after],
      ['/invoices/1', after],
    ]);
    expect(logText()).toMatch(/kept 1 frame\(s\), discarded 1: working tree changed during capture \(\w{8} -> \w{8}\); stale: \/invoices\/1 \(src\/pages\/Detail\.vue\); re-queued/);
    // The retry waits on the HMR barrier for the file that changed, crediting a message since the capture began.
    expect(barrier.calls.at(-1)!.files).toEqual(['src/pages/Detail.vue']);
  });

  it('keeps everything when an unrelated file was touched and the tree did not change', async () => {
    eventPaths = [];
    await start();
    const discarded: unknown[] = [];
    handle!.events.on('discarded', (e) => discarded.push(e));
    capturer.onCapture = () => touch('src/pages/Detail.vue');
    pushBatch({ screen: ['src/pages/Home.vue'] });
    await nextBatch();
    await new Promise((r) => setTimeout(r, 50));
    expect(batches.map((b) => b.outcome)).toEqual(['captured']);
    expect(discarded).toEqual([]);
    expect(timeline().list()).toHaveLength(1);
    expect(logText()).toMatch(/kept 1 frame\(s\), discarded 0: 1 file event\(s\) arrived during capture \(tree unchanged: a{8}\), but nothing they show depends on src\/pages\/Detail\.vue/);
  });

  it('drops a sidecar run whose own file changed during it, and replays it', async () => {
    eventPaths = [];
    const SC = '.visual-proof/sidecars/home.vp';
    fs.mkdirSync(path.join(repo, '.visual-proof/sidecars'), { recursive: true });
    fs.writeFileSync(path.join(repo, SC), 'goto /\nstill one\nstill two\n');
    let runs = 0;
    capturer.runScenario = async () => {
      if (runs++ === 0) touch(SC);
      return {
        stills: ['one', 'two'].map((name) => ({ name, at: new Date().toISOString(), png: Buffer.from(name), signals: cleanSignals, renderedFiles: null, steps: [], failed: false })),
        ms: 1,
      };
    };
    await start({ buildGraph: async () => ({ ...graph, routes: [{ path: '/', routeFile: 'src/router/index.js', component: 'src/pages/Home.vue', layouts: [], dynamic: false }] }) });
    pushBatch({ sidecar: [SC] });
    await nextBatch(2);
    expect(batches.map((b) => b.outcome)).toEqual(['discarded', 'captured']);
    expect(runs).toBe(2);
    expect(timeline().list().map((f) => f.route)).toEqual([`sidecar:${SC}#one`, `sidecar:${SC}#two`]);
    expect(logText()).toContain(`kept 0 frame(s), discarded 1: 1 file event(s) arrived during capture`);
    expect(logText()).toContain(`stale: sidecar ${SC} (${SC})`);
  });

  it('falls back to discarding the whole batch when there is no import graph', async () => {
    eventPaths = [];
    await start({ buildGraph: async () => Promise.reject(new Error('no graph here')) });
    let first = true;
    capturer.onCapture = () => {
      if (first) {
        first = false;
        touch('src/pages/Home.vue');
      }
    };
    setSessionParams(path.join(dirs.statusDir, 'session-params.json'), '/invoices/:id', { path: '/invoices/5', params: {}, at: new Date().toISOString() });
    fireSession();
    await nextBatch(2);
    expect(batches.map((b) => b.outcome)).toEqual(['discarded', 'captured']);
    expect(logText()).toMatch(/discarded 1 frame\(s\): 1 file event\(s\) arrived during capture \(tree unchanged: a{8}\); no import graph/);
    expect(timeline().list()).toEqual([expect.objectContaining({ route: '/invoices/5', trigger: 'params' })]);
  });
});

describe('claim screens first (v0.13)', () => {
  const SHARED = 'src/shared/Picker.vue';
  const ROUTES = Array.from({ length: 12 }, (_, i) => `/r${i}`);
  const claimGraph: ImportGraph = {
    fileToRoutes: new Map([[SHARED, ROUTES]]),
    routes: ROUTES.map((r) => ({ path: r, routeFile: 'src/router/index.js', component: `src/pages/${r.slice(1).toUpperCase()}.vue`, layouts: [], dynamic: false })),
    unresolved: [],
  };
  const claimFile = () => path.join(dirs.statusDir, 'claim.md');
  const requestFile = () => path.join(dirs.statusDir, 'claim-request.json');
  const paths = () => capturer.urls.map((u) => u.replace('http://app.test', ''));
  const startClaim = (overrides: Partial<Config> = {}, focus: Partial<Config['focus']> = {}) => {
    config = { ...config, ...overrides, focus: { mode: 'claim', maxImpact: 40, maxScenarios: 3, impactConcurrency: 1, ...focus } };
    return start({ buildGraph: async () => claimGraph });
  };
  const request = (): number => {
    const rev = requestClaimCapture(requestFile(), 'test');
    fireRequest();
    return rev;
  };
  const stillOf = (name: string) => ({ name, at: new Date().toISOString(), png: Buffer.from(name), signals: cleanSignals, renderedFiles: null, steps: [], failed: false });

  it('captures the claim screens first and reports them ready while the impact routes are still being captured', async () => {
    fs.writeFileSync(claimFile(), '- /r9: the picker opens\n');
    await startClaim();
    const seen: Array<{ claim: unknown; remaining: unknown }> = [];
    capturer.onCapture = () => {
      const status = statusJson();
      seen.push({ claim: status.claim, remaining: status.remaining });
    };
    pushBatch({ screen: [SHARED] });
    await nextBatch();
    expect(paths()[0]).toBe('/r9');
    expect(paths()).toHaveLength(12);
    // At the first impact capture the claim round is recorded and ready; the impact routes are still queued.
    expect(seen[1]!.claim).toMatchObject({ ready: true, current: true, total: 1, captured: 1, screens: [{ screen: '/r9', kind: 'route', state: 'clean' }] });
    expect(seen[1]!.remaining).toMatchObject({ claim: 0, headline: 0, impact: 11 });
    expect(seen[0]!.remaining).toMatchObject({ claim: 1, impact: 0 });
    expect(statusJson().remaining).toBeUndefined();
    expect(logText()).toContain('claim: 1/1 claim screen(s) ready at tree aaaaaaaa');
  });

  it('runs a sidecar with a claimed still right after the claim routes, before the impact routes', async () => {
    const order: string[] = [];
    capturer.onCapture = (url) => void order.push(url.replace('http://app.test', ''));
    capturer.runScenario = async (plan) => {
      order.push(`sidecar ${plan.name}`);
      return { stills: [stillOf('open')], ms: 1 };
    };
    fs.mkdirSync(path.join(repo, '.visual-proof/sidecars'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.visual-proof/sidecars/pick.vp'), 'goto /r1\nstill open\n');
    fs.writeFileSync(claimFile(), '- /r9: the picker opens\n- sidecar pick / open: the picker modal\n');
    await startClaim();
    pushBatch({ screen: [SHARED] });
    await nextBatch();
    expect(order.slice(0, 3)).toEqual(['/r9', 'sidecar pick', expect.stringMatching(/^\/r\d+$/)]);
    expect(statusJson().claim).toMatchObject({ ready: true, total: 2, captured: 2 });
  });

  it('a claim request moves the claim screens ahead of the impact routes being captured, and the rest resumes after', async () => {
    await startClaim();
    let rev = 0;
    capturer.onCapture = () => {
      if (capturer.urls.length !== 3) return;
      fs.writeFileSync(claimFile(), '- /r11: the picker opens\n');
      rev = request();
    };
    pushBatch({ screen: [SHARED] });
    await nextBatch(2);
    expect(paths()[3]).toBe('/r11');
    expect(paths().slice(0, 3)).not.toContain('/r11');
    expect(new Set(paths()).size).toBe(12);
    expect(paths()).toHaveLength(12);
    expect(statusJson().claim).toMatchObject({ ready: true, request: rev, screens: [{ screen: '/r11', state: 'clean' }] });
    expect(logText()).toContain('claim request from test: capturing the claim screens before the rest of the running batch');
    expect(logText()).toMatch(/preempted: 9 capture\(s\) of this batch moved behind new work/);
  });

  it('answers a claim request with nothing to capture by acknowledging it', async () => {
    fs.writeFileSync(claimFile(), '- /r1: x\n');
    await startClaim();
    pushBatch({ screen: [SHARED] });
    await nextBatch();
    const rev = request();
    await nextBatch(2);
    expect(batches[1]!.outcome).toBe('no-routes');
    expect(capturer.urls).toHaveLength(12);
    expect(statusJson().claim).toMatchObject({ ready: true, request: rev, current: true });
  });

  it('says where each claim screen stands: clean, not clean, unfilled, unmatched', async () => {
    capturer.signalsFor = (url) => (url.endsWith('/broken') ? { httpStatus: 500 } : {});
    fs.writeFileSync(claimFile(), '- /r1: the picker\n- /broken: a page that fails\n- /items/:id: an item\nNote: not a screen at all\n');
    await startClaim({ paramDiscovery: 'off' });
    request();
    await nextBatch();
    const claim = statusJson().claim;
    expect(claim).toMatchObject({ ready: false, total: 3, captured: 1 });
    expect(Object.fromEntries(claim.screens.map((s: { screen: string; state: string }) => [s.screen, s.state]))).toEqual({
      '/r1': 'clean',
      '/broken': 'not-clean',
      '/items/:id': 'unfilled',
      Note: 'unmatched',
    });
    expect(claim.screens.find((s: { screen: string }) => s.screen === '/broken').reason).toMatch(/500/);
  });

  it('a file event makes the claim status stale until the watcher has looked again', async () => {
    fs.writeFileSync(claimFile(), '- /r1: x\n');
    await startClaim();
    request();
    await nextBatch();
    expect(statusJson().claim.current).toBe(true);
    eventCounter++;
    fireEvent();
    expect(statusJson().claim.current).toBe(false);
    pushBatch({ screen: [SHARED] });
    await nextBatch(2);
    expect(statusJson().claim).toMatchObject({ current: true, ready: true });
  });

  it('carries a claim frame across a later change that cannot reach it, without capturing it again', async () => {
    git(repo, 'init', '-q');
    for (const f of ['src/pages/Home.vue', 'src/pages/Detail.vue']) {
      fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true });
      fs.writeFileSync(path.join(repo, f), `<template>${f}</template>\n`);
    }
    fs.writeFileSync(claimFile(), '- /: the home page\n');
    await start({ treeHash: workingTreeHash });
    request();
    await nextBatch();
    expect(capturer.urls).toEqual(['http://app.test/']);
    fs.writeFileSync(path.join(repo, 'src/pages/Detail.vue'), '<template>changed</template>\n');
    pushBatch({ screen: ['src/pages/Detail.vue'] });
    await nextBatch(2);
    request();
    await nextBatch(3);
    expect(capturer.urls).toEqual(['http://app.test/', 'http://app.test/invoices/1']);
    expect(statusJson().claim).toMatchObject({ ready: true, screens: [{ screen: '/', state: 'carried' }] });
  });

  it('backendScope "claim": a backend change re-captures the claim screens, not every route of the session', async () => {
    fs.writeFileSync(claimFile(), '- /r2: x\n');
    await startClaim({ backendScope: 'claim' });
    pushBatch({ screen: [SHARED] });
    await nextBatch();
    const before = capturer.urls.length;
    pushBatch({ backend: ['server/data.json'] });
    await nextBatch(2);
    expect(paths().slice(before)).toEqual(['/r2']);
    expect(timeline().list().at(-1)).toMatchObject({ route: '/r2', trigger: 'backend', sourceFile: 'server/data.json' });
    expect(logText()).toContain('backendScope "claim", re-capturing the claim screens, not the 12 route(s) captured this session');
  });

  it('backendScope "claim" without claim screens re-captures the session, and says why', async () => {
    await startClaim({ backendScope: 'claim' });
    pushBatch({ screen: [SHARED] });
    await nextBatch();
    pushBatch({ backend: ['server/data.json'] });
    await nextBatch(2);
    expect(capturer.urls).toHaveLength(24);
    expect(logText()).toContain('the claim names no screens yet, so every route captured this session is re-captured');
  });

  it('captures impact routes side by side, at most focus.impactConcurrency at once, and claim screens alone', async () => {
    fs.writeFileSync(claimFile(), '- /r5: x\n');
    await startClaim({}, { impactConcurrency: 3 });
    let inFlight = 0;
    let most = 0;
    let duringClaim = 0;
    capturer.onCapture = async (url) => {
      inFlight++;
      most = Math.max(most, inFlight);
      await new Promise((r) => setTimeout(r, 15));
      if (url.endsWith('/r5')) duringClaim = inFlight;
      inFlight--;
    };
    pushBatch({ screen: [SHARED] });
    await nextBatch();
    expect(paths()[0]).toBe('/r5');
    expect(duringClaim).toBe(1);
    expect(most).toBe(3);
    expect(timeline().list()).toHaveLength(12);
  });

  it('answers a claim request with the reason when its batch fails, so ready --claim does not wait for nothing', async () => {
    fs.writeFileSync(claimFile(), '- /r1: x\n');
    let broken = false;
    await start({
      buildGraph: async () => claimGraph,
      treeHash: async () => {
        if (broken) throw new Error('git is gone');
        return tree;
      },
    });
    broken = true;
    const rev = request();
    await nextBatch();
    expect(batches[0]!.outcome).toBe('error');
    expect(statusJson().claim).toMatchObject({ request: rev, ready: false, error: expect.stringContaining('git is gone') });
  });

  it('an unknown change in the impact round re-queues that round only: the recorded claim screen is not captured again', async () => {
    fs.writeFileSync(claimFile(), '- /r1: x\n');
    await startClaim({}, { maxImpact: 3 });
    let n = 0;
    capturer.onCapture = () => {
      if (++n === 2) eventCounter++; // during the first impact capture; this trigger cannot say which file
    };
    pushBatch({ screen: [SHARED] });
    await nextBatch(2);
    expect(batches.map((b) => b.outcome)).toEqual(['captured', 'captured']);
    expect(batches[0]!.routes).toEqual(['/r1']);
    expect(paths().filter((p) => p === '/r1')).toHaveLength(1);
    expect(paths()).toHaveLength(1 + 3 + 3);
  });

  it('keeps route frames when only a sidecar file changed during the capture, even without an import graph', async () => {
    eventPaths = [];
    const SC = '.visual-proof/sidecars/home.vp';
    fs.mkdirSync(path.join(repo, '.visual-proof/sidecars'), { recursive: true });
    fs.writeFileSync(path.join(repo, SC), 'goto /\nstill one\n');
    await start({ buildGraph: async () => Promise.reject(new Error('no graph here')) });
    capturer.onCapture = () => {
      eventPaths!.push(SC);
      eventCounter++;
    };
    setSessionParams(path.join(dirs.statusDir, 'session-params.json'), '/invoices/:id', { path: '/invoices/5', params: {}, at: new Date().toISOString() });
    fireSession();
    await nextBatch();
    expect(batches.map((b) => b.outcome)).toEqual(['captured']);
    expect(timeline().list()).toEqual([expect.objectContaining({ route: '/invoices/5' })]);
    expect(logText()).toContain(`kept 1 frame(s), discarded 0: 1 file event(s) arrived during capture (tree unchanged: aaaaaaaa), but nothing they show depends on ${SC}`);
  });
});

describe('claimed captures first, one at a time (v0.15)', () => {
  const SHARED = 'src/shared/Picker.vue';
  const ROUTES = Array.from({ length: 6 }, (_, i) => `/r${i}`);
  const g: ImportGraph = {
    fileToRoutes: new Map([[SHARED, ROUTES], ['src/pages/R1.vue', ['/r1']], ['src/pages/R5.vue', ['/r5']]]),
    routes: ROUTES.map((r) => ({ path: r, routeFile: 'src/router/index.js', component: `src/pages/${r.slice(1).toUpperCase()}.vue`, layouts: [], dynamic: false })),
    unresolved: [],
  };
  const paths = () => capturer.urls.map((u) => u.replace('http://app.test', ''));
  const still = (name: string) => ({ name, at: new Date().toISOString(), png: Buffer.from(name), signals: cleanSignals, renderedFiles: null, steps: [], failed: false });
  const claim = (text: string) => fs.writeFileSync(path.join(dirs.statusDir, 'claim.md'), text);
  const sidecar = (name: string, text: string) => {
    fs.mkdirSync(path.join(repo, '.visual-proof/sidecars'), { recursive: true });
    fs.writeFileSync(path.join(repo, `.visual-proof/sidecars/${name}.vp`), text);
  };
  const go = (focus: Partial<Config['focus']> = {}) => {
    config = { ...config, focus: { mode: 'claim', maxImpact: 40, maxScenarios: 3, impactConcurrency: 1, ...focus } };
    return start({ buildGraph: async () => g });
  };

  it('records a claimed scenario before the next one runs', async () => {
    sidecar('one', 'goto /r1\nstill a\n');
    sidecar('two', 'goto /r2\nstill b\n');
    claim('- sidecar one / a: x\n- sidecar two / b: y\n');
    const recorded: number[] = [];
    capturer.runScenario = async (plan) => {
      recorded.push(timeline().list().length);
      return { stills: [still(plan.name === 'one' ? 'a' : 'b')], ms: 1 };
    };
    await go();
    pushBatch({ screen: [SHARED] });
    await nextBatch();
    expect(recorded.slice(0, 2)).toEqual([0, 1]);
  });

  it('replays at most focus.maxScenarios scenarios nobody asked for, and does not record them', async () => {
    for (let i = 0; i < 6; i++) sidecar(`s${i}`, `goto /r${i}\nstill x${i}\n`);
    claim('- sidecar s5 / x5: the picker\n');
    const ran: string[] = [];
    capturer.runScenario = async (plan) => {
      ran.push(plan.name);
      if (plan.name !== 's5') expect(plan.record).toBeUndefined();
      return { stills: [still(`x${plan.name.slice(1)}`)], ms: 1 };
    };
    await go({ maxScenarios: 2 });
    pushBatch({ screen: [SHARED] });
    await nextBatch();
    expect(ran).toEqual(['s5', 's0', 's1']);
    expect(logText()).toContain('3 scenario(s) over focus.maxScenarios (2) not replayed');
  });

  it('stops a claimed scenario that a new save made outdated, and runs it again for that save', async () => {
    sidecar('one', 'goto /r1\nstill a\n');
    claim('- sidecar one / a: x\n');
    const ends: string[] = [];
    capturer.runScenario = async (plan) => {
      if (ends.length === 0) pushBatch({ screen: ['src/pages/R1.vue'] });
      if (plan.overtaken!()) {
        ends.push('stopped');
        return { stills: [still('a')], ms: 1, overtaken: true };
      }
      ends.push('done');
      return { stills: [still('a')], ms: 1 };
    };
    await go();
    pushBatch({ screen: ['src/pages/R1.vue'] });
    await nextBatch(2);
    expect(ends).toEqual(['stopped', 'done']);
    expect(timeline().list().filter((f) => f.route.startsWith('sidecar:'))).toHaveLength(1);
  });

  it('a save during the claim round goes before the rest of the batch, which is still captured', async () => {
    claim('- /r5: x\n');
    await go();
    capturer.onCapture = () => {
      if (capturer.urls.length === 1) pushBatch({ screen: ['src/pages/R1.vue'] });
    };
    pushBatch({ screen: [SHARED] });
    await nextBatch(2);
    expect(paths()[0]).toBe('/r5');
    expect([...paths()].sort()).toEqual(ROUTES);
  });

  it('captures what a claim request lists even when idle, and reports nothing left to wait for', async () => {
    await go();
    const file = path.join(dirs.statusDir, 'claim-request.json');
    sidecar('one', 'goto /r1\nstill a\n');
    capturer.runScenario = async () => ({ stills: [still('a')], ms: 1 });
    const rev = requestClaimCapture(file, 'finish', Date.now(), { routes: ['/r3'], sidecars: ['.visual-proof/sidecars/one.vp'] });
    fireRequest();
    expect(statusJson().askedLeft).toBeGreaterThan(0);
    await nextBatch();
    await vi.waitFor(() => expect(statusJson()).toMatchObject({ askedLeft: 0, claim: { request: rev }, state: 'ready' }));
    expect(timeline().list().map((f) => f.route)).toEqual(['/r3', 'sidecar:.visual-proof/sidecars/one.vp#a']);
  });

  it('runs a scenario again for its clip once the claim names it, but not one with a viewport step, which never has one', async () => {
    const bin = path.join(repo, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'ffmpeg'), '#!/bin/sh\necho "ffmpeg version 7 libx264"\n', { mode: 0o755 });
    sidecar('one', 'goto /r1\nstill a\n');
    sidecar('phone', 'goto /r1\nviewport phone\nstill a\n');
    const ran: string[] = [];
    capturer.runScenario = async (plan) => {
      ran.push(plan.name);
      return { stills: [still('a')], ms: 1 };
    };
    config = { ...config, replay: { ...config.replay, enabled: true, motion: true }, focus: { mode: 'claim', maxImpact: 40, maxScenarios: 3, impactConcurrency: 1 } };
    await start({ buildGraph: async () => g, env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
    pushBatch({ screen: [SHARED] });
    await nextBatch();
    expect([...ran].sort()).toEqual(['one', 'phone']);
    ran.length = 0;
    claim('- sidecar one / a: x\n- sidecar phone / a: y\n');
    fireClaim();
    await nextBatch(2);
    expect(ran).toEqual(['one']);
  });

  it('runs claimed scenarios side by side, and those beside a writer again, alone, from then on (v0.16)', async () => {
    for (const name of ['one', 'two', 'three']) sidecar(name, 'goto /r1\nstill a\n');
    claim('- sidecar one / a: x\n- sidecar two / a: y\n- sidecar three / a: z\n');
    let now = 0;
    const ran: string[] = [];
    const beside: Record<string, number> = {};
    capturer.runScenario = async (plan) => {
      ran.push(plan.name);
      now++;
      await new Promise((r) => setTimeout(r, 20));
      beside[plan.name] = now;
      await new Promise((r) => setTimeout(r, 5));
      now--;
      return { stills: [{ ...still('a'), png: Buffer.from(`${plan.name} ${ran.length}`) }], ms: 1, ...(plan.name === 'two' ? { wrote: true } : {}) };
    };
    await go({ impactConcurrency: 3 });
    pushBatch({ screen: ['src/pages/R1.vue'] });
    await nextBatch();
    // The writer had no other writer beside it, so its run stands; the two others may show what it wrote.
    expect([...ran.slice(0, 3)].sort()).toEqual(['one', 'three', 'two']);
    expect([...ran.slice(3)].sort()).toEqual(['one', 'three']);
    expect([beside.one, beside.three]).toEqual([1, 1]);
    expect(timeline().list().filter((f) => f.route.startsWith('sidecar:'))).toHaveLength(3);
    expect(logText()).toContain('two.vp wrote to the backend; running 2 that ran beside it again, one at a time');

    ran.length = 0;
    pushBatch({ screen: ['src/pages/R1.vue'] });
    await nextBatch(2);
    expect(ran).toHaveLength(3);
    expect(beside.two).toBe(1);
  });

  it('a recaptured headline stays a headline', async () => {
    await go();
    pushBatch({ screen: ['src/pages/R1.vue'] });
    await nextBatch();
    const remaining: unknown[] = [];
    capturer.onCapture = () => void remaining.push(statusJson().remaining);
    pushBatch({ backend: ['server/x.php'] });
    await nextBatch(2);
    expect(remaining).toEqual([{ claim: 0, headline: 1, impact: 0 }]);
  });
});

describe('gitignored scenarios (v0.15)', () => {
  it('a claimed scenario edited without the tree moving is replayed again, and its frames record the text they ran', async () => {
    const file = '.visual-proof/sidecars/pick.vp';
    const save = (text: string) => {
      fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
      fs.writeFileSync(path.join(repo, file), text);
    };
    const runs: string[] = [];
    capturer.runScenario = async (plan) => {
      runs.push(plan.file);
      return { stills: [{ name: 'open', at: new Date().toISOString(), png: Buffer.from('s'), signals: cleanSignals, renderedFiles: null, steps: [], failed: false }], ms: 1 };
    };
    save('goto /\nstill open\n');
    fs.writeFileSync(path.join(dirs.statusDir, 'claim.md'), '- sidecar pick / open: the modal\n');
    await start();
    const ask = async () => {
      const next = batches.length + 1;
      requestClaimCapture(path.join(dirs.statusDir, 'claim-request.json'), 'test');
      fireRequest();
      await nextBatch(next);
    };
    await ask();
    await ask();
    expect(runs).toHaveLength(1); // the frame still stands
    save('goto /\nwait 10\nstill open\n');
    await ask();
    expect(runs).toHaveLength(2);
    const hashes = timeline().list().map((f) => f.scenarioHash);
    expect(new Set(hashes).size).toBe(2);
    expect(statusJson().claim).toMatchObject({ ready: true, screens: [{ state: 'clean' }] });
  });
});

describe('claim requests made while the watcher starts (v0.13)', () => {
  const requestFile = () => path.join(dirs.statusDir, 'claim-request.json');

  it('answers a recent request once ready, and ignores an old one', async () => {
    fs.writeFileSync(path.join(dirs.statusDir, 'claim.md'), '- /: home\n');
    const rev = requestClaimCapture(requestFile(), 'ready --claim');
    await start();
    await nextBatch();
    expect(capturer.urls).toEqual(['http://app.test/']);
    expect(statusJson().claim).toMatchObject({ ready: true, request: rev });
    await handle!.stop();
    handle = null;

    fs.writeFileSync(requestFile(), JSON.stringify({ rev: rev + 1, from: 'ready --claim', at: new Date(Date.now() - 10 * 60_000).toISOString() }));
    batches = [];
    await start();
    await new Promise((r) => setTimeout(r, 100));
    expect(batches).toEqual([]);
  });
});
