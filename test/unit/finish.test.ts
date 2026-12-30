import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { parseConfig, type Config } from '../../src/config.js';
import { finishCommand, routeSlug, runFinish, type FinishResult } from '../../src/finish.js';
import { headTree } from '../../src/git.js';
import type { Dirs } from '../../src/paths.js';
import type { ImportGraph } from '../../src/resolve/import-graph.js';
import { scenarioHash, sidecarRoute } from '../../src/sidecar.js';
import { setSessionParams } from '../../src/resolve/session-params.js';
import { Timeline, type NewFrame } from '../../src/timeline.js';
import type { FrameStatus } from '../../src/triage.js';
import { commitAll, git, initRepo, png, tmpDir, write } from './helpers.js';
import { resetFfmpegProbes } from '../../src/replay.js';

let repo: string;
let dirs: Dirs;
let config: Config;
let env: NodeJS.ProcessEnv;

const graph = (entries: Record<string, string[]>): ImportGraph => ({
  fileToRoutes: new Map(Object.entries(entries)),
  routes: [...new Set(Object.values(entries).flat())].map((p) => ({
    path: p,
    routeFile: 'src/router.js',
    component: Object.keys(entries).find((file) => file.startsWith('src/pages/') && entries[file]!.includes(p)) ?? null,
    layouts: [],
    dynamic: false,
  })),
  unresolved: [],
});

const GRAPH = graph({
  'src/pages/A.vue': ['/a'],
  'src/pages/B.vue': ['/b/:id'],
  'src/pages/Home.vue': ['/'],
  'src/pages/C.vue': ['/c'],
  'src/shared/S.vue': ['/a', '/c'],
});

function configure(extra: Record<string, unknown> = {}): void {
  config = parseConfig(
    {
      appUrl: 'http://localhost:1',
      screenGlobs: ['src/**/*.vue'],
      backendGlobs: ['server/**'],
      routeParams: { '/b/:id': '/b/1' },
      baseRef: 'main',
      replay: { enabled: false }, // the replay video has its own tests; the PNGs here are not real images
      ...extra,
    },
    repo,
    {},
  );
}

beforeEach(() => {
  repo = initRepo();
  for (const f of ['A', 'B', 'C', 'Home']) write(repo, `src/pages/${f}.vue`, `<template>${f}</template>\n`);
  write(repo, 'src/shared/S.vue', '<template>shared</template>\n');
  write(repo, 'server/data.json', '{}\n');
  write(repo, 'README.md', '# readme\n');
  commitAll(repo, 'initial');
  git(repo, 'checkout', '-q', '-b', 'work');

  const root = tmpDir('vp-finish-');
  dirs = { statusDir: path.join(root, 'status'), artifactDir: path.join(root, 'artifacts'), scratchDir: path.join(root, 'status/scratch') };
  env = { VISUAL_PROOF_STATUS_DIR: dirs.statusDir, VISUAL_PROOF_ARTIFACT_DIR: dirs.artifactDir };
  configure();
});

let seq = 0;
/** Record a frame the way the daemon would, at the given tree (default: HEAD's). */
async function frame(
  route: string,
  status: FrameStatus = 'clean',
  extra: Partial<NewFrame> & { tree?: string } = {},
): Promise<void> {
  const { tree, ...rest } = extra;
  new Timeline(dirs.scratchDir, config.maxFrames).append(
    {
      sessionId: 's-test',
      route,
      routeKey: route,
      at: new Date(1_000_000 + seq++).toISOString(),
      treeHash: tree ?? (await headTree(repo))!,
      trigger: 'screen',
      status,
      reasons: status === 'clean' ? [] : [`${status} reason`],
      ...rest,
    },
    Buffer.from(`png:${route}:${status}:${seq}`),
  );
}

const finish = (opts: Parameters<typeof runFinish>[1] = {}): Promise<FinishResult> =>
  runFinish(config, { dirs, buildGraph: async () => GRAPH, ...opts });

function editAndCommit(file: string, body = `<template>${Math.random()}</template>\n`): void {
  write(repo, file, body);
  commitAll(repo, `edit ${file}`);
}

describe('routeSlug', () => {
  it.each([
    ['/', 'root'],
    ['/reports', 'reports'],
    ['/manage/invoices/1', 'manage-invoices-1'],
    ['/a b/c?x=1&y=2', 'a_b-c_x_1_y_2'],
    ['/../etc', '..-etc'],
    ['', 'root'],
  ])('%s -> %s', (route, slug) => {
    expect(routeSlug(route)).toBe(slug);
    expect(slug).toMatch(/^[A-Za-z0-9._-]+$/);
  });
});

describe('runFinish', () => {
  it('reports no screen changes when only non-screen files changed', async () => {
    editAndCommit('README.md', '# changed\n');
    const result = await finish();
    expect(result).toMatchObject({ ok: true, noScreenChanges: true, failures: [], routes: [], summary: 'visual-proof: no screen changes' });
    expect(fs.readFileSync(result.proofBlockPath, 'utf8')).toBe('<!-- visual-proof: no screen changes (diffed main...HEAD) -->\n');
    expect(fs.readdirSync(dirs.artifactDir)).toEqual([]);
  });

  it('writes a proof block with one img per route and copies the headline PNGs', async () => {
    editAndCommit('src/pages/A.vue');
    editAndCommit('src/pages/Home.vue');
    await frame('/a');
    await frame('/');
    const result = await finish();
    expect(result.ok).toBe(true);
    expect(result.summary).toBe('visual-proof: 2 routes ok');

    const tree = (await headTree(repo))!;
    const short = tree.slice(0, 8);
    expect(fs.readdirSync(dirs.artifactDir).sort()).toEqual([`a-${short}.png`, `root-${short}.png`]);
    expect(fs.readFileSync(path.join(dirs.artifactDir, `a-${short}.png`), 'utf8')).toMatch(/^png:\/a:clean/);

    const block = fs.readFileSync(result.proofBlockPath, 'utf8');
    expect(block).toBe(fs.readFileSync(path.join(dirs.statusDir, 'proof-block.md'), 'utf8'));
    expect(block.split('\n')[0]).toBe(`**Visual proof** · tree \`${short}\` · session \`s-test\``);
    expect(block.match(/<img /g)).toHaveLength(2);
    expect(block).toContain(`<img src="${path.join(dirs.artifactDir, `a-${short}.png`)}" alt="/a">`);
    expect(block).toContain(`\`/a\` · clean · tree ${short}`);
    expect(block).toContain(`\`/\` · clean · tree ${short}`);
    expect(block).not.toContain('Failures');
  });

  describe('agent self-review table', () => {
    const HEADER = '| Screen | Expected | Seen | PASS/FAIL |';
    const rows = (block: string): string[] => block.split('\n').filter((l) => l.startsWith('| `'));

    it('lists one row per still with blank Expected when claim.md has no expectation lines', async () => {
      editAndCommit('src/pages/A.vue');
      editAndCommit('src/pages/Home.vue');
      await frame('/a');
      await frame('/');
      const block = (await finish()).proofBlock;
      expect(block).toContain('**Agent self-review**');
      expect(block).toContain(HEADER);
      expect(rows(block)).toEqual(['| `/` |  | _TODO_ | _TODO_ |', '| `/a` |  | _TODO_ | _TODO_ |']);
    });

    it('pre-fills Expected from `<screen>: <what must be visible>` lines and leaves others blank', async () => {
      editAndCommit('src/pages/A.vue');
      editAndCommit('src/pages/Home.vue');
      await frame('/a');
      await frame('/');
      fs.writeFileSync(path.join(dirs.statusDir, 'claim.md'), '- shows totals\n/a: the totals card | with a pipe\n- /unrelated: ignored\n');
      const block = (await finish()).proofBlock;
      expect(rows(block)).toEqual(['| `/` |  | _TODO_ | _TODO_ |', '| `/a` | the totals card \\| with a pipe | _TODO_ | _TODO_ |']);
    });

    it('has no table when there are no stills', async () => {
      editAndCommit('README.md', '# changed\n');
      expect((await finish()).proofBlock).not.toContain('self-review');
    });
  });

  it('fails with "no frame at HEAD" when the only frame is at another tree', async () => {
    await frame('/a', 'clean', { tree: 'f'.repeat(40) });
    editAndCommit('src/pages/A.vue');
    const result = await finish();
    expect(result.ok).toBe(false);
    // (that tree is not a git object, so the frame cannot be carried forward either)
    expect(result.failures).toEqual(['no frame at HEAD for /a (the last clean frame is at tree ffffffff, which git cannot compare with HEAD)']);
    expect(result.summary).toBe(`visual-proof: 1 failure, see ${result.proofBlockPath}`);
    const block = fs.readFileSync(result.proofBlockPath, 'utf8');
    expect(block).toContain('**Failures**');
    expect(block).toContain('- no frame at HEAD for /a (');
    expect(block).not.toContain('<img');
    expect(fs.readdirSync(dirs.artifactDir)).toEqual([]);
  });

  it('never falls back to an earlier clean frame when the final frame is not clean', async () => {
    await frame('/a', 'clean', { tree: 'e'.repeat(40) });
    editAndCommit('src/pages/A.vue');
    await frame('/a', 'error', { reasons: ['console error: boom'] });
    const result = await finish();
    expect(result.failures).toEqual(['/a final frame is error: console error: boom']);
    const short = (await headTree(repo))!.slice(0, 8);
    expect(result.routes[0]).toMatchObject({ route: '/a', status: 'error' });
    // The headline shown is the error frame, not the earlier clean one.
    expect(fs.readFileSync(path.join(dirs.artifactDir, `a-${short}.png`), 'utf8')).toMatch(/:error:/);
    expect(fs.readFileSync(result.proofBlockPath, 'utf8')).toContain(`\`/a\` · error · tree ${short}`);
  });

  it('uses the latest frame at HEAD: a clean frame followed by a loading frame fails, the reverse passes', async () => {
    editAndCommit('src/pages/A.vue');
    await frame('/a', 'clean');
    await frame('/a', 'loading');
    expect((await finish()).failures).toEqual(['/a final frame is loading: loading reason']);

    await frame('/a', 'clean');
    expect((await finish()).ok).toBe(true);
  });

  it('matches frames by routeKey as well as by concrete route', async () => {
    editAndCommit('src/pages/B.vue');
    expect((await finish()).failures).toEqual(['no frame at HEAD for /b/1']);
    await frame('/b/1', 'clean', { routeKey: '/b/:id' });
    expect((await finish()).ok).toBe(true);
  });

  it('re-adds every captured resolvable route when a backend file changed', async () => {
    await frame('/a', 'clean', { tree: 'a'.repeat(40) });
    await frame('/b/1', 'clean', { routeKey: '/b/:id', tree: 'a'.repeat(40) });
    await frame('/gone', 'clean', { tree: 'a'.repeat(40) });
    editAndCommit('server/data.json', '{"v":2}\n');
    await frame('/a', 'clean', { trigger: 'backend' });

    const result = await finish();
    expect(result.routes.map((r) => [r.route, r.via])).toEqual([
      ['/a', 'backend'],
      ['/b/1', 'backend'],
    ]);
    expect(result.failures).toEqual(['no frame at HEAD for /b/1 (the last clean frame is at tree aaaaaaaa, which git cannot compare with HEAD)']);
    expect(result.notes.join('\n')).toContain('captured route /gone no longer resolves');
  });

  it('fails a backend change when no route was ever captured, instead of passing with nothing to prove', async () => {
    editAndCommit('server/data.json', '{"v":2}\n');
    const result = await finish();
    expect(result).toMatchObject({ ok: false, routes: [], noScreenChanges: false });
    expect(result.failures).toEqual([
      'backend change (server/data.json) has no captured route to prove; open a page so the watcher captures it, or add staticRoutes',
    ]);
    expect(result.summary).toBe(`visual-proof: 1 failure, see ${result.proofBlockPath}`);
  });

  it("takes a backend change's routes from the current daemon session only, when status.json names one", async () => {
    fs.mkdirSync(dirs.statusDir, { recursive: true });
    fs.writeFileSync(path.join(dirs.statusDir, 'status.json'), JSON.stringify({ state: 'ready', sessionId: 's-now' }));
    await frame('/a', 'clean', { sessionId: 's-old', tree: 'a'.repeat(40) });
    editAndCommit('server/data.json', '{"v":2}\n');
    // Only an older session captured /a: nothing from this session to prove.
    expect((await finish()).failures[0]).toMatch(/^backend change \(server\/data\.json\) has no captured route/);

    await frame('/c', 'clean', { sessionId: 's-now' });
    const result = await finish();
    expect(result.routes.map((r) => r.route)).toEqual(['/c']);
    expect(result.ok).toBe(true);
  });

  it('fails a changed screen that no route reaches, naming the way out', async () => {
    write(repo, 'src/orphan/Lonely.vue', '<template>x</template>\n');
    commitAll(repo, 'orphan');
    const result = await finish();
    expect(result.failures).toEqual([
      'no route for src/orphan/Lonely.vue (not reachable from routeFiles; add staticRoutes or ignoreScreenGlobs)',
    ]);
    expect(result.ok).toBe(false);
    expect(fs.readFileSync(result.proofBlockPath, 'utf8')).toContain('- no route for src/orphan/Lonely.vue');
  });

  it('skips a screen file the branch deleted with a note instead of failing for no route', async () => {
    editAndCommit('src/pages/A.vue');
    fs.rmSync(path.join(repo, 'src/pages/C.vue'));
    commitAll(repo, 'delete C');
    await frame('/a');
    const result = await finish({ buildGraph: async () => graph({ 'src/pages/A.vue': ['/a'] }) });
    expect(result.failures).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.notes).toContain('src/pages/C.vue was deleted on this branch: nothing renders it, so there is no screen to prove; skipped');
  });

  it('fails a route whose params are unfilled with the params set command, the tiers tried and the advice', async () => {
    configure({ routeParams: {}, paramDiscovery: 'off' });
    editAndCommit('src/pages/B.vue');
    editAndCommit('src/pages/A.vue');
    await frame('/a');
    const result = await finish();
    expect(result.ok).toBe(false);
    expect(result.failures).toEqual([
      "cannot capture /b/:id: params unfilled. Tried: session: none set; routeParams: no entry; routeParamsFile: not configured; paramSources: not configured; discovery: off (paramDiscovery: \"off\"). Fix: npx visual-proof params set '/b/:id' id=<value>. If no record exists, create one first (e.g. with the app's factories or seeders) and use its id.",
    ]);
    expect(result.routes.map((r) => r.route)).toEqual(['/a']);
  });

  describe('routes filled from a paramSources list endpoint', () => {
    const sources = { '/b/:id': { url: '/api/b', pick: '0.id' } };
    const writeStatus = (extra: Record<string, unknown>): void => {
      fs.mkdirSync(dirs.statusDir, { recursive: true });
      fs.writeFileSync(path.join(dirs.statusDir, 'status.json'), JSON.stringify({ state: 'stopped', sessionId: 's-test', ...extra }));
    };

    it('expects the frame the watcher took, whatever id the endpoint gave, and reports its concrete route', async () => {
      configure({ routeParams: {}, paramSources: sources });
      editAndCommit('src/pages/B.vue');
      await frame('/b/77', 'clean', { routeKey: '/b/:id' });
      const result = await finish();
      expect(result).toMatchObject({ ok: true, failures: [] });
      expect(result.routes.map((r) => [r.routeKey, r.route, r.status])).toEqual([['/b/:id', '/b/77', 'clean']]);
      expect(fs.readFileSync(result.proofBlockPath, 'utf8')).toContain('/b/77');
    });

    it('fails with "cannot capture" plus the source error when the watcher could not resolve it', async () => {
      configure({ routeParams: {}, paramSources: sources });
      writeStatus({ paramSources: { '/b/:id': { error: 'paramSources /api/b failed: HTTP 500', at: new Date().toISOString() } } });
      editAndCommit('src/pages/B.vue');
      const result = await finish();
      expect(result.ok).toBe(false);
      expect(result.failures).toHaveLength(1);
      expect(result.failures[0]).toMatch(/^cannot capture \/b\/:id: params unfilled\. Tried: .*paramSources \/api\/b failed: HTTP 500; discovery: .*Fix: npx visual-proof params set '\/b\/:id' id=<value>\./);
    });

    it('with no recorded error and no frame it is the ordinary "no frame at HEAD"', async () => {
      configure({ routeParams: {}, paramSources: sources });
      editAndCommit('src/pages/B.vue');
      expect((await finish()).failures).toEqual(['no frame at HEAD for /b/:id']);
    });

    it('a frame at HEAD wins over an error recorded by a later failed lookup', async () => {
      configure({ routeParams: {}, paramSources: sources });
      writeStatus({ paramSources: { '/b/:id': { path: '/b/4', error: 'paramSources /api/b failed: HTTP 503', at: new Date().toISOString() } } });
      editAndCommit('src/pages/B.vue');
      await frame('/b/4', 'clean', { routeKey: '/b/:id' });
      expect(await finish()).toMatchObject({ ok: true, failures: [] });
    });

    it('does not use a source for a route that has routeParams: those win', async () => {
      configure({ routeParams: { '/b/:id': '/b/1' }, paramSources: sources });
      editAndCommit('src/pages/B.vue');
      await frame('/b/1', 'clean', { routeKey: '/b/:id' });
      const result = await finish();
      expect(result.routes.map((r) => r.route)).toEqual(['/b/1']);
      expect(result.ok).toBe(true);
    });

    it('a backend change re-adds a captured source route by its key, so a moved id still counts', async () => {
      configure({ routeParams: {}, paramSources: sources });
      await frame('/b/1', 'clean', { routeKey: '/b/:id', tree: 'a'.repeat(40) });
      editAndCommit('server/data.json', '{"v":2}\n');
      await frame('/b/2', 'clean', { routeKey: '/b/:id', trigger: 'backend' });
      const result = await finish();
      expect(result).toMatchObject({ ok: true, failures: [] });
      expect(result.routes.map((r) => [r.route, r.via])).toEqual([['/b/2', 'backend']]);
    });

    it('still fails a captured param route that has no source when a backend file changed', async () => {
      configure({ routeParams: {}, paramSources: {} });
      await frame('/b/1', 'clean', { routeKey: '/b/:id', tree: 'a'.repeat(40) });
      editAndCommit('server/data.json', '{"v":2}\n');
      expect((await finish()).failures[0]).toMatch(/^cannot capture \/b\/:id: params unfilled\./);
    });
  });

  it('resolves a param route from routeParamsFile, which overrides config routeParams', async () => {
    configure({ routeParams: { '/b/:id': '/b/1' }, routeParamsFile: '.visual-proof/params.json' });
    write(repo, '.visual-proof/params.json', JSON.stringify({ routes: { '/b/:id': '/b/42' } }));
    editAndCommit('src/pages/B.vue');
    await frame('/b/42');
    const result = await finish();
    expect(result).toMatchObject({ ok: true, failures: [] });
    expect(result.routes.map((r) => [r.routeKey, r.route, r.status])).toEqual([['/b/:id', '/b/42', 'clean']]);
  });

  it('fills a param route that config routeParams leaves unfilled from a file written later', async () => {
    configure({ routeParams: {}, routeParamsFile: '.visual-proof/params.json' });
    editAndCommit('src/pages/B.vue');
    await frame('/b/7');
    expect((await finish()).failures[0]).toMatch(/^cannot capture \/b\/:id: params unfilled\. Tried: .*routeParamsFile: file not found/);

    write(repo, '.visual-proof/params.json', JSON.stringify({ '/b/:id': '/b/7' }));
    expect(await finish()).toMatchObject({ ok: true, failures: [] });
  });

  it('notes an invalid routeParamsFile and falls back to config routeParams', async () => {
    configure({ routeParams: { '/b/:id': '/b/1' }, routeParamsFile: '.visual-proof/params.json' });
    write(repo, '.visual-proof/params.json', '{ nope');
    editAndCommit('src/pages/B.vue');
    await frame('/b/1');
    const result = await finish();
    expect(result.ok).toBe(true);
    expect(result.routes.map((r) => r.route)).toEqual(['/b/1']);
    expect(result.notes.some((n) => n.includes('is not valid JSON') && n.includes('using routeParams from the config only'))).toBe(true);
  });

  it('treats a missing routeParamsFile as empty without a note', async () => {
    configure({ routeParams: { '/b/:id': '/b/1' }, routeParamsFile: '.visual-proof/missing.json' });
    editAndCommit('src/pages/B.vue');
    await frame('/b/1');
    const result = await finish();
    expect(result).toMatchObject({ ok: true, failures: [] });
    expect(result.notes.filter((n) => n.includes('routeParamsFile'))).toEqual([]);
  });

  it('ignoreScreenGlobs removes files from the screen set entirely', async () => {
    configure({ ignoreScreenGlobs: ['src/orphan/**', 'src/pages/B.vue'] });
    write(repo, 'src/orphan/Lonely.vue', '<template>x</template>\n');
    commitAll(repo, 'orphan');
    editAndCommit('src/pages/B.vue');
    expect(await finish()).toMatchObject({ ok: true, noScreenChanges: true, failures: [] });

    editAndCommit('src/pages/A.vue');
    await frame('/a');
    const result = await finish();
    expect(result.ok).toBe(true);
    expect(result.routes.map((r) => r.route)).toEqual(['/a']);
  });

  it('keeps the route-graph failure as the only failure when the graph cannot be built', async () => {
    write(repo, 'src/orphan/Lonely.vue', '<template>x</template>\n');
    commitAll(repo, 'orphan');
    const result = await finish({ buildGraph: async () => Promise.reject(new Error('bad router file')) });
    expect(result.failures).toEqual(['could not build the route graph: bad router file']);
  });

  it('puts the failures section before the routes', async () => {
    editAndCommit('src/pages/A.vue');
    editAndCommit('src/pages/C.vue');
    await frame('/c');
    const block = fs.readFileSync((await finish()).proofBlockPath, 'utf8');
    expect(block.indexOf('**Failures**')).toBeGreaterThan(0);
    expect(block.indexOf('**Failures**')).toBeLessThan(block.indexOf('<img'));
  });

  it('gives routes with the same slug distinct artifact names', async () => {
    configure({ staticRoutes: { 'src/pages/Odd.vue': ['/x/y', '/x-y'] } });
    editAndCommit('src/pages/Odd.vue');
    await frame('/x/y');
    await frame('/x-y');
    const result = await finish({ buildGraph: async () => graph({}) });
    expect(result.ok).toBe(true);
    expect(new Set(result.routes.map((r) => r.artifact)).size).toBe(2);
  });

  it('shares one artifact per route when several files fan out to it', async () => {
    editAndCommit('src/shared/S.vue');
    await frame('/a');
    await frame('/c');
    const result = await finish();
    expect(result.routes.map((r) => r.route)).toEqual(['/a', '/c']);
    expect(fs.readdirSync(dirs.artifactDir)).toHaveLength(2);
  });

  it('resolves a change in a config subdirectory of the git repo (paths are relative to the config, not the toplevel)', async () => {
    write(repo, 'sub/src/pages/A.vue', '<template>a</template>\n');
    commitAll(repo, 'sub app');
    write(repo, 'sub/src/pages/A.vue', '<template>a2</template>\n');
    write(repo, 'src/pages/B.vue', '<template>outside the config dir</template>\n');
    commitAll(repo, 'edit');
    config = parseConfig({ appUrl: 'http://localhost:1', baseRef: 'main' }, path.join(repo, 'sub'), {});

    expect((await finish()).failures).toEqual(['no frame at HEAD for /a']);
    await frame('/a');
    const result = await finish();
    expect(result.failures).toEqual([]);
    expect(result.routes.map((r) => r.route)).toEqual(['/a']);
  });

  it('fails when the frame PNG is gone', async () => {
    editAndCommit('src/pages/A.vue');
    await frame('/a');
    const timeline = new Timeline(dirs.scratchDir, config.maxFrames);
    fs.rmSync(timeline.pngPath(timeline.list()[0]!));
    expect((await finish()).failures[0]).toMatch(/^frame f-\d+ for \/a has no PNG on disk/);
  });

  it('fails clearly when HEAD has no commits', async () => {
    const empty = initRepo();
    config = parseConfig({ appUrl: 'http://localhost:1' }, empty, {});
    const result = await finish();
    expect(result.ok).toBe(false);
    expect(result.failures[0]).toContain('HEAD has no commits');
    expect(fs.readFileSync(result.proofBlockPath, 'utf8')).toContain('HEAD has no commits');
  });

  it('truncates when the budget is exhausted before any route is done', async () => {
    editAndCommit('src/pages/A.vue');
    await frame('/a');
    const result = await finish({
      budgetMs: 1,
      buildGraph: async () => {
        const until = Date.now() + 10;
        while (Date.now() < until) {
          // busy-wait so the deadline passes before the first route is looked at
        }
        return GRAPH;
      },
    });
    expect(result.truncated).toBe(true);
    expect(result.ok).toBe(false);
    expect(result.failures.some((f) => f.startsWith('truncated: finish budget of 1 ms exceeded'))).toBe(true);
    expect(fs.readFileSync(result.proofBlockPath, 'utf8')).toContain('truncated');
  });

  it('a budget that runs out while the replay is built skips the replay with a note, not the proof', async () => {
    resetFfmpegProbes();
    const bin = tmpDir('vp-finish-bin-');
    // An ffmpeg that takes longer to answer than the whole budget.
    fs.writeFileSync(path.join(bin, 'ffmpeg'), '#!/bin/bash\nsleep 3\necho "ffmpeg version 0.0-fake"\n', { mode: 0o755 });
    configure({ replay: { enabled: true } });
    editAndCommit('src/pages/A.vue');
    await frame('/a');
    const timeline = new Timeline(dirs.scratchDir, config.maxFrames);
    await png(timeline.pngPath(timeline.list().at(-1)!), 1280, 800);
    const t0 = Date.now();
    const result = await finish({ budgetMs: 800, env: { ...env, PATH: `${bin}:/bin:/usr/bin` } });
    expect(Date.now() - t0).toBeLessThan(2500);
    expect(result).toMatchObject({ ok: true, truncated: false, failures: [] });
    expect(result.replay).toBeUndefined();
    expect(result.notes).toContain('replay skipped: the finish budget of 800 ms ran out while it was being built');
    expect(result.routes).toEqual([expect.objectContaining({ route: '/a', status: 'clean' })]);
    resetFfmpegProbes();
  });

  it('truncates when a step never returns, within the budget', async () => {
    editAndCommit('src/pages/A.vue');
    const t0 = Date.now();
    const result = await finish({ budgetMs: 150, buildGraph: () => new Promise(() => {}) });
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(result.truncated).toBe(true);
    expect(result.failures).toEqual(['truncated: finish budget of 150 ms exceeded after 0 of 0 route(s)']);
    expect(fs.existsSync(result.proofBlockPath)).toBe(true);
  });

  it('reports a route-graph failure instead of throwing', async () => {
    editAndCommit('src/pages/A.vue');
    const result = await finish({ buildGraph: async () => Promise.reject(new Error('bad router file')) });
    expect(result.failures).toEqual(['could not build the route graph: bad router file']);
  });
});

describe('runFinish while the daemon is still working', () => {
  const writeStatus = (extra: Record<string, unknown>): void => {
    fs.mkdirSync(dirs.statusDir, { recursive: true });
    fs.writeFileSync(
      path.join(dirs.statusDir, 'status.json'),
      JSON.stringify({ state: 'ready', sessionId: 's-test', pid: process.pid, pending: false, lastEventAt: null, ...extra }),
    );
  };
  const quick = (opts: Parameters<typeof runFinish>[1] = {}) => finish({ pollMs: 15, ...opts });

  const age = (): void => {
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(path.join(repo, 'src/pages/A.vue'), old, old);
  };

  beforeEach(() => {
    editAndCommit('src/pages/A.vue');
  });

  it('waits for a capturing daemon and passes once the frame at HEAD appears', async () => {
    writeStatus({ state: 'capturing', pending: true });
    setTimeout(() => void frame('/a'), 300);
    const t0 = Date.now();
    const result = await quick({ budgetMs: 5000 });
    expect(result).toMatchObject({ ok: true, failures: [] });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(250);
  });

  it('waits on a pending batch even when the state is ready, and stops waiting once the daemon is idle', async () => {
    age();
    writeStatus({ pending: true });
    setTimeout(() => writeStatus({ pending: false }), 300); // idle, and still no frame for /a
    const t0 = Date.now();
    const result = await quick({ budgetMs: 5000 });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(250);
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(result.failures).toEqual(['no frame at HEAD for /a']);
  });

  it('gives up with "capture still in progress" inside the budget instead of a bare truncation', async () => {
    writeStatus({ state: 'capturing', pending: true, remaining: { claim: 0, headline: 1, impact: 31 } });
    const result = await quick({ budgetMs: 300, waitMs: 700 });
    expect(result.truncated).toBe(false);
    expect(result.failures).toHaveLength(2);
    expect(result.failures[0]).toMatch(/^capture still in progress after 0\.\d s \(waiting for \/a; headlines: 1 queued; impact: 31 queued\)$/);
    expect(result.failures[1]).toBe('no frame at HEAD for /a');
  });

  it('does not wait for an idle daemon, a stopped one, or a pid that no longer exists', async () => {
    age();
    for (const status of [{}, { state: 'stopped', pending: true }, { state: 'capturing', pending: true, pid: 2_000_000_000 }]) {
      writeStatus(status);
      const t0 = Date.now();
      expect((await quick({ budgetMs: 5000 })).failures).toEqual(['no frame at HEAD for /a']);
      expect(Date.now() - t0).toBeLessThan(1500);
    }
  });

  it('waits for a save the daemon has not heard about yet (file newer than its last event) while the tree is ahead of the last frame', async () => {
    writeStatus({ lastEventAt: new Date(Date.now() - 60_000).toISOString() });
    setTimeout(() => void frame('/a'), 300);
    const t0 = Date.now();
    expect((await quick({ budgetMs: 5000 })).ok).toBe(true);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(250);
  });

  it('does not wait on a recent event when HEAD is already what the daemon last captured', async () => {
    writeStatus({ lastEventAt: new Date(Date.now() - 500).toISOString() });
    await frame('/c'); // newest frame is at HEAD's tree, so there is nothing in flight for the working tree
    const t0 = Date.now();
    expect((await quick({ budgetMs: 5000 })).failures).toEqual(['no frame at HEAD for /a']);
    expect(Date.now() - t0).toBeLessThan(1500);
  });
});

describe('runFinish waiting for the watcher (v0.13)', () => {
  const writeStatus = (extra: Record<string, unknown>): void => {
    fs.mkdirSync(dirs.statusDir, { recursive: true });
    fs.writeFileSync(
      path.join(dirs.statusDir, 'status.json'),
      JSON.stringify({ state: 'capturing', sessionId: 's-test', pid: process.pid, pending: true, lastEventAt: null, ...extra }),
    );
  };

  it('waits past finishBudgetMs, up to finishWaitMs: the wait does not eat the budget', async () => {
    editAndCommit('src/pages/A.vue');
    writeStatus({});
    setTimeout(() => void frame('/a'), 600);
    const result = await finish({ pollMs: 15, budgetMs: 300, waitMs: 5000 });
    expect(result).toMatchObject({ ok: true, truncated: false });
  });

  it('asks the watcher for the claim screens while it waits, once, when the claim names screens', async () => {
    editAndCommit('src/pages/A.vue');
    writeStatus({});
    setTimeout(() => void frame('/a'), 200);
    await finish({ pollMs: 15, waitMs: 5000 });
    expect(fs.existsSync(path.join(dirs.statusDir, 'claim-request.json'))).toBe(false); // no claim: nothing to ask for
    fs.writeFileSync(path.join(dirs.statusDir, 'claim.md'), '- /a: the page\n');
    editAndCommit('src/pages/A.vue');
    setTimeout(() => void frame('/a'), 300);
    await finish({ pollMs: 15, waitMs: 5000 });
    const request = JSON.parse(fs.readFileSync(path.join(dirs.statusDir, 'claim-request.json'), 'utf8'));
    expect(request).toMatchObject({ from: 'finish' });
    expect(fs.readFileSync(path.join(dirs.statusDir, 'watcher.log'), 'utf8')).toMatch(/finish: waiting up to 5 s for 1 headline\(s\); asked the watcher for the claim screens first/);
  });

  it('does not wait for a headline whose earlier frame carries to HEAD, however busy the watcher is with impact routes', async () => {
    write(repo, 'src/pages/A.vue', '<template>A2</template>\n');
    write(repo, 'src/pages/C.vue', '<template>C2</template>\n');
    commitAll(repo, 'both');
    const first = (await headTree(repo))!;
    await frame('/a', 'clean', { tree: first });
    await frame('/c', 'clean', { tree: first });
    editAndCommit('README.md', '# docs only\n');
    writeStatus({ remaining: { claim: 0, headline: 0, impact: 31 } });
    const t0 = Date.now();
    const result = await finish({ pollMs: 15, waitMs: 5000 });
    expect(Date.now() - t0).toBeLessThan(1500);
    expect(result.ok).toBe(true);
    expect(result.routes.filter((r) => r.role !== 'impact').every((r) => r.carriedFrom === first)).toBe(true);
  });

  it('never waits for impact routes', async () => {
    editAndCommit('src/shared/S.vue');
    fs.mkdirSync(dirs.statusDir, { recursive: true });
    fs.writeFileSync(path.join(dirs.statusDir, 'claim.md'), '- /a: the shared part\n');
    await frame('/a');
    writeStatus({ remaining: { claim: 0, headline: 0, impact: 1 } });
    const t0 = Date.now();
    const result = await finish({ pollMs: 15, waitMs: 5000 });
    expect(Date.now() - t0).toBeLessThan(1500);
    expect(result.ok).toBe(true);
    expect(result.impact).toMatchObject({ total: 1, notCaptured: [{ route: '/c', reason: 'no frame at HEAD' }] });
  });
});

describe('runFinish when working directly on the base branch', () => {
  beforeEach(() => {
    git(repo, 'checkout', '-q', 'main'); // base...HEAD is empty here whatever gets committed
  });

  it('a screen change committed on main is still expected (HEAD~1..HEAD without an anchor)', async () => {
    editAndCommit('src/pages/A.vue');
    const result = await finish();
    expect(result.failures).toEqual(['no frame at HEAD for /a']);
    expect(result.range).toBe('HEAD~1..HEAD');
    expect(fs.readFileSync(result.proofBlockPath, 'utf8')).toContain('- diffed HEAD~1..HEAD');
    await frame('/a');
    expect((await finish()).ok).toBe(true);
  });

  it("uses the daemon's anchor from status.json: every commit since it started", async () => {
    const anchor = git(repo, 'rev-parse', 'HEAD');
    fs.mkdirSync(dirs.statusDir, { recursive: true });
    fs.writeFileSync(path.join(dirs.statusDir, 'status.json'), JSON.stringify({ state: 'stopped', anchor }));
    editAndCommit('src/pages/A.vue');
    editAndCommit('src/pages/C.vue');
    await frame('/c');
    const result = await finish();
    expect(result.range).toBe(`${anchor.slice(0, 8)}..HEAD`);
    expect(result.failures).toEqual(['no frame at HEAD for /a']);
    expect(fs.readFileSync(result.proofBlockPath, 'utf8')).toContain(`- diffed ${anchor.slice(0, 8)}..HEAD`);
  });

  it('with the anchor at HEAD and nothing uncommitted there is genuinely nothing to prove', async () => {
    fs.mkdirSync(dirs.statusDir, { recursive: true });
    fs.writeFileSync(path.join(dirs.statusDir, 'status.json'), JSON.stringify({ state: 'ready', anchor: git(repo, 'rev-parse', 'HEAD') }));
    expect(await finish()).toMatchObject({ ok: true, noScreenChanges: true });
  });
});

describe('remedy hints', () => {
  const writeStatus = (extra: Record<string, unknown>): void => {
    fs.mkdirSync(dirs.statusDir, { recursive: true });
    fs.writeFileSync(path.join(dirs.statusDir, 'status.json'), JSON.stringify({ state: 'ready', sessionId: 's-test', ...extra }));
  };

  it('a missing watcher: run visual-proof start (and no hints at all when everything passes)', async () => {
    editAndCommit('src/pages/A.vue');
    const result = await finish();
    expect(result.failures).toEqual(['no frame at HEAD for /a']);
    expect(result.hints.join('\n')).toContain('run visual-proof start');
    expect(fs.readFileSync(result.proofBlockPath, 'utf8')).toMatch(/\*\*Next steps\*\*\n\n- the watcher is not running.*run visual-proof start/);

    await frame('/a');
    expect(await finish()).toMatchObject({ ok: true, hints: [] });
  });

  it('no start hint while the watcher is alive; its last problem is quoted instead', async () => {
    editAndCommit('src/pages/A.vue');
    writeStatus({ pid: process.pid, lastError: 'stale: freshness marker missing, capture refused' });
    const result = await finish({ pollMs: 10 });
    expect(result.hints.join('\n')).not.toContain('visual-proof start');
    expect(result.hints).toContain("the watcher's last capture problem: stale: freshness marker missing, capture refused");
  });

  it('uncommitted changes: commit, then rerun finish', async () => {
    editAndCommit('src/pages/A.vue');
    write(repo, 'src/pages/A.vue', '<template>uncommitted</template>\n');
    const result = await finish();
    expect(result.hints.some((h) => /^working tree \([0-9a-f]{8}\) differs from HEAD \([0-9a-f]{8}\): commit your changes, then rerun finish$/.test(h))).toBe(true);
  });

  it('a newest frame from another tree: both short hashes are named', async () => {
    editAndCommit('src/pages/A.vue');
    await frame('/a', 'clean', { tree: 'abcdef0123456789'.repeat(2) + 'abcdef01'.repeat(1) });
    const head = (await headTree(repo))!;
    const result = await finish();
    expect(result.hints.some((h) => h.includes('the newest frame is at tree abcdef01 but HEAD is ' + head.slice(0, 8)))).toBe(true);
  });

  it('only failures other than "no frame" skip the capture-specific hints', async () => {
    editAndCommit('src/pages/A.vue');
    await frame('/a', 'error');
    const result = await finish();
    expect(result.failures).toEqual(['/a final frame is error: error reason']);
    expect(result.hints).toEqual([]);
  });
});

describe('dynamic route params (v0.8)', () => {
  const sessionFile = (): string => path.join(dirs.statusDir, 'session-params.json');
  const writeStatus = (extra: Record<string, unknown> = {}): void => {
    fs.mkdirSync(dirs.statusDir, { recursive: true });
    fs.writeFileSync(path.join(dirs.statusDir, 'status.json'), JSON.stringify({ state: 'stopped', sessionId: 's-test', ...extra }));
  };
  const setSession = (routeKey: string, routePath: string): void => {
    fs.mkdirSync(dirs.statusDir, { recursive: true });
    setSessionParams(sessionFile(), routeKey, { path: routePath, params: {}, at: new Date().toISOString() });
  };
  const at = new Date().toISOString();

  describe('a route the watcher fills by link discovery', () => {
    it('is expected by key, proven by the frame the watcher took, and reports where the id came from', async () => {
      configure({ routeParams: {} });
      editAndCommit('src/pages/B.vue');
      await frame('/b/77', 'clean', { routeKey: '/b/:id', paramsFrom: 'discovered', paramsFoundOn: '/b' });
      const result = await finish();
      expect(result).toMatchObject({ ok: true, failures: [], unfilled: [] });
      expect(result.routes.map((r) => [r.routeKey, r.route, r.paramsFrom, r.paramsFoundOn])).toEqual([['/b/:id', '/b/77', 'discovered', '/b']]);
      expect(result.seedCandidates).toEqual([{ routeKey: '/b/:id', route: '/b/77', params: { id: '77' }, paramsFrom: 'discovered', foundOn: '/b' }]);
      expect(result.notes).toContain('/b/77: params found by link discovery on /b');
      expect(fs.readFileSync(result.proofBlockPath, 'utf8')).toContain('- /b/77: params found by link discovery on /b');
    });

    it('fails with the discovery reason, the exact command, and the structured form in the result', async () => {
      configure({ routeParams: {} });
      writeStatus({ paramDiscovery: { '/b/:id': { error: 'no link matching /b/:id on /b', at } } });
      editAndCommit('src/pages/B.vue');
      const result = await finish();
      expect(result.ok).toBe(false);
      expect(result.failures).toEqual([
        "cannot capture /b/:id: params unfilled. Tried: session: none set; routeParams: no entry; routeParamsFile: not configured; paramSources: not configured; discovery: no link matching /b/:id on /b. Fix: npx visual-proof params set '/b/:id' id=<value>. If no record exists, create one first (e.g. with the app's factories or seeders) and use its id.",
      ]);
      expect(result.unfilled).toEqual([
        {
          routeKey: '/b/:id',
          params: ['id'],
          command: "npx visual-proof params set '/b/:id' id=<value>",
          advice: "If no record exists, create one first (e.g. with the app's factories or seeders) and use its id.",
          tiers: [
            { tier: 'session', tried: true, reason: 'none set' },
            { tier: 'routeParams', tried: true, reason: 'no entry' },
            { tier: 'routeParamsFile', tried: false, reason: 'not configured' },
            { tier: 'paramSources', tried: false, reason: 'not configured' },
            { tier: 'discovery', tried: true, reason: 'no link matching /b/:id on /b' },
          ],
        },
      ]);
      const block = fs.readFileSync(result.proofBlockPath, 'utf8');
      expect(block).toContain("npx visual-proof params set '/b/:id' id=<value>");
      expect(block).toContain('discovery: no link matching /b/:id on /b');
    });

    it('says discovery was not attempted when the watcher is not running, and points at starting it', async () => {
      configure({ routeParams: {} });
      editAndCommit('src/pages/B.vue');
      const result = await finish();
      expect(result.failures[0]).toContain('discovery: not attempted (the watcher is not running)');
      expect(result.hints.join(' ')).toContain('run visual-proof start');
    });

    it('says plain "not attempted" when a live watcher has not tried the route', async () => {
      configure({ routeParams: {} });
      writeStatus({ state: 'ready', pid: process.pid });
      editAndCommit('src/pages/B.vue');
      const result = await finish();
      expect(result.failures[0]).toContain('discovery: not attempted. Fix:');
    });

    it('fails immediately, without waiting for a frame, when discovery is off', async () => {
      configure({ routeParams: {}, paramDiscovery: 'off' });
      editAndCommit('src/pages/B.vue');
      const result = await finish();
      expect(result.failures[0]).toContain('discovery: off (paramDiscovery: "off")');
      expect(result.unfilled[0]!.tiers.at(-1)).toMatchObject({ tier: 'discovery', tried: false });
    });

    it('still fails a backend change that re-adds a captured param route nobody can fill', async () => {
      configure({ routeParams: {}, paramDiscovery: 'off' });
      await frame('/b/1', 'clean', { routeKey: '/b/:id', tree: 'a'.repeat(40) });
      editAndCommit('server/data.json', '{"v":2}\n');
      const result = await finish();
      expect(result.failures[0]).toMatch(/^cannot capture \/b\/:id: params unfilled\./);
      expect(result.unfilled.map((u) => u.routeKey)).toEqual(['/b/:id']);
    });

    it('expects a captured param route by key after a backend change when discovery is on', async () => {
      configure({ routeParams: {} });
      await frame('/b/1', 'clean', { routeKey: '/b/:id', tree: 'a'.repeat(40) });
      editAndCommit('server/data.json', '{"v":2}\n');
      await frame('/b/9', 'clean', { routeKey: '/b/:id', trigger: 'backend', paramsFrom: 'discovered', paramsFoundOn: '/b' });
      const result = await finish();
      expect(result).toMatchObject({ ok: true, failures: [] });
      expect(result.routes.map((r) => [r.route, r.via, r.paramsFrom])).toEqual([['/b/9', 'backend', 'discovered']]);
    });
  });

  describe('session params', () => {
    it('fill a route no other tier can, and the proof says so', async () => {
      configure({ routeParams: {}, paramDiscovery: 'off' });
      setSession('/b/:id', '/b/9');
      editAndCommit('src/pages/B.vue');
      await frame('/b/9', 'clean', { routeKey: '/b/:id', trigger: 'params', paramsFrom: 'session' });
      const result = await finish();
      expect(result).toMatchObject({ ok: true, failures: [], unfilled: [] });
      expect(result.routes.map((r) => [r.routeKey, r.route, r.paramsFrom])).toEqual([['/b/:id', '/b/9', 'session']]);
      expect(result.seedCandidates).toEqual([{ routeKey: '/b/:id', route: '/b/9', params: { id: '9' }, paramsFrom: 'session' }]);
      expect(result.notes).toContain('/b/9: params set with visual-proof params set');
    });

    it('outrank routeParams: finish expects the session path, not the configured one', async () => {
      configure({ routeParams: { '/b/:id': '/b/1' } });
      setSession('/b/:id', '/b/2');
      editAndCommit('src/pages/B.vue');
      await frame('/b/1', 'clean', { routeKey: '/b/:id', paramsFrom: 'config' });
      expect((await finish()).failures).toEqual(['no frame at HEAD for /b/2']);
      await frame('/b/2', 'clean', { routeKey: '/b/:id', trigger: 'params', paramsFrom: 'session' });
      const result = await finish();
      expect(result.ok).toBe(true);
      expect(result.routes.map((r) => r.route)).toEqual(['/b/2']);
    });

    it('turn an unfilled failure into a pass once set, with no watcher status to go on', async () => {
      configure({ routeParams: {} });
      editAndCommit('src/pages/B.vue');
      expect((await finish()).failures[0]).toMatch(/^cannot capture \/b\/:id: params unfilled\./);
      setSession('/b/:id', '/b/5');
      await frame('/b/5', 'clean', { routeKey: '/b/:id', trigger: 'params', paramsFrom: 'session' });
      expect(await finish()).toMatchObject({ ok: true, failures: [] });
    });

    it('a broken session file is a note, and the other tiers still apply', async () => {
      configure({ routeParams: { '/b/:id': '/b/1' } });
      fs.mkdirSync(dirs.statusDir, { recursive: true });
      fs.writeFileSync(sessionFile(), '{ nope');
      editAndCommit('src/pages/B.vue');
      await frame('/b/1', 'clean', { routeKey: '/b/:id' });
      const result = await finish();
      expect(result.ok).toBe(true);
      expect(result.notes.some((n) => n.startsWith('session params file is not valid JSON') && n.endsWith('ignoring session params'))).toBe(true);
    });
  });

  it('labels config and seed-file routes by tier, and keeps them out of the seed candidates', async () => {
    configure({ routeParams: { '/b/:id': '/b/1' }, routeParamsFile: '.vp/params.json' });
    write(repo, '.vp/params.json', JSON.stringify({ '/b/:id': '/b/2' }));
    editAndCommit('src/pages/B.vue');
    await frame('/b/2', 'clean', { routeKey: '/b/:id' }); // a frame without paramsFrom (older version): the tier comes from the config
    const result = await finish();
    expect(result.routes.map((r) => r.paramsFrom)).toEqual(['file']);
    expect(result.seedCandidates).toEqual([]);
    expect(result.notes.some((n) => n.includes('link discovery') || n.includes('params set'))).toBe(false);
  });

  it('gives a route without params no provenance at all', async () => {
    editAndCommit('src/pages/A.vue');
    await frame('/a');
    const result = await finish();
    expect(result.routes[0]).not.toHaveProperty('paramsFrom');
    expect(result).toMatchObject({ unfilled: [], seedCandidates: [] });
  });

  it('--json carries unfilled and seedCandidates', async () => {
    configure({ routeParams: {}, paramDiscovery: 'off' });
    editAndCommit('src/pages/B.vue');
    let stdout = '';
    const configPath = path.join(repo, 'visual-proof.config.json');
    fs.writeFileSync(configPath, JSON.stringify({ appUrl: 'http://localhost:1', screenGlobs: ['src/**/*.vue'], paramDiscovery: 'off', staticRoutes: { 'src/pages/B.vue': ['/b/:id'] } }));
    const code = await finishCommand({ configPath, hook: false, json: true, env, out: (t) => (stdout += t), err: () => {} });
    expect(code).toBe(1);
    const result = JSON.parse(stdout);
    expect(result.seedCandidates).toEqual([]);
    expect(result.unfilled).toEqual([expect.objectContaining({ routeKey: '/b/:id', params: ['id'], command: "npx visual-proof params set '/b/:id' id=<value>" })]);
  });
});

describe('finishCommand', () => {
  const blockPath = (): string => path.join(dirs.statusDir, 'proof-block.md');
  const writeConfig = (extra: Record<string, unknown> = {}, body?: string): string => {
    const file = path.join(repo, 'visual-proof.config.json');
    fs.writeFileSync(
      file,
      body ?? JSON.stringify({ appUrl: 'http://localhost:1', screenGlobs: ['src/**/*.vue'], backendGlobs: ['server/**'], ...extra }),
    );
    return file;
  };
  const lastFinish = () => JSON.parse(fs.readFileSync(path.join(dirs.statusDir, 'status.json'), 'utf8')).lastFinish;

  async function run(hook: boolean, configPath = writeConfig(), extra: { json?: boolean; env?: NodeJS.ProcessEnv } = {}) {
    let stdout = '';
    let stderr = '';
    const code = await finishCommand({
      configPath,
      hook,
      json: extra.json,
      env: extra.env ?? env,
      out: (t) => (stdout += t),
      err: (t) => (stderr += t),
    });
    return { code, stdout, stderr };
  }

  it('prints the proof block path even for "no screen changes", with the reason on stderr, and exits 0', async () => {
    editAndCommit('README.md', '# changed\n');
    expect(await run(false)).toEqual({
      code: 0,
      stdout: `${blockPath()}\n`,
      stderr: 'visual-proof finish: no screen changes (diffed main...HEAD)\n',
    });
    expect(fs.readFileSync(blockPath(), 'utf8')).toContain('no screen changes');
  });

  it('exits 1 on failure: block path on stdout, failures then hints on stderr', async () => {
    editAndCommit('src/pages/A.vue');
    const r = await run(false, writeConfig({ staticRoutes: { 'src/pages/A.vue': ['/a'] } }));
    expect(r.code).toBe(1);
    expect(r.stdout).toBe(`${blockPath()}\n`);
    const lines = r.stderr.trimEnd().split('\n');
    expect(lines[0]).toBe('visual-proof finish: no frame at HEAD for /a');
    expect(lines.slice(1).every((l) => l.startsWith('visual-proof finish: hint: '))).toBe(true);
    expect(r.stderr).toContain('run visual-proof start');
  });

  it('exits 1 when A.vue has no route: the block path on stdout, the way out on stderr', async () => {
    editAndCommit('src/pages/A.vue');
    const r = await run(false);
    expect(r.code).toBe(1);
    expect(r.stdout.trim()).toBe(blockPath());
    expect(r.stderr).toContain('no route for src/pages/A.vue (not reachable from routeFiles; add staticRoutes or ignoreScreenGlobs)');
  });

  it('--json prints the whole result on stdout (failures still on stderr)', async () => {
    editAndCommit('src/pages/A.vue');
    const r = await run(false, writeConfig({ staticRoutes: { 'src/pages/A.vue': ['/a'] } }), { json: true });
    expect(r.code).toBe(1);
    const result = JSON.parse(r.stdout);
    expect(result).toMatchObject({
      ok: false,
      failures: ['no frame at HEAD for /a'],
      noScreenChanges: false,
      proofBlockPath: blockPath(),
      range: 'main...HEAD',
    });
    expect(result.hints.length).toBeGreaterThan(0);
    expect(result.proofBlock).toBe(fs.readFileSync(blockPath(), 'utf8'));
    expect(r.stderr).toContain('no frame at HEAD for /a');
  });

  it('--hook prints exactly one line and exits 0, recording lastFinish (with the block path and summary) without clobbering status.json', async () => {
    fs.mkdirSync(dirs.statusDir, { recursive: true });
    fs.writeFileSync(path.join(dirs.statusDir, 'status.json'), JSON.stringify({ state: 'ready', sessionId: 's-1', frames: 7 }));
    const file = writeConfig({ staticRoutes: { 'src/pages/A.vue': ['/a'] } });
    editAndCommit('src/pages/A.vue');

    const r = await run(true, file);
    expect(r.code).toBe(0);
    expect(r.stderr).toBe('');
    expect(r.stdout).toBe(`visual-proof: 1 failure, see ${blockPath()}\n`);

    const status = JSON.parse(fs.readFileSync(path.join(dirs.statusDir, 'status.json'), 'utf8'));
    expect(status).toMatchObject({ state: 'ready', sessionId: 's-1', frames: 7 });
    expect(status.lastFinish).toMatchObject({
      ok: false,
      failures: ['no frame at HEAD for /a'],
      proofBlockPath: blockPath(),
      summary: `visual-proof: 1 failure, see ${blockPath()}`,
    });
    expect(Date.parse(status.lastFinish.at)).not.toBeNaN();
    expect(fs.readFileSync(path.join(dirs.statusDir, 'watcher.log'), 'utf8')).toMatch(/^\S+ finish failure: no frame at HEAD for \/a$/m);
  });

  it('--hook prints one calm line instead of failures while the watcher is still capturing, and exits 0', async () => {
    fs.mkdirSync(dirs.statusDir, { recursive: true });
    const statusFile = path.join(dirs.statusDir, 'status.json');
    fs.writeFileSync(statusFile, JSON.stringify({ state: 'capturing', pending: true, pid: process.pid, sessionId: 's-1', queue: 3 }));
    const file = writeConfig({ staticRoutes: { 'src/pages/A.vue': ['/a'] }, finishBudgetMs: 600, finishWaitMs: 600 });
    editAndCommit('src/pages/A.vue');

    const calm = 'visual-proof: capture in progress (3 routes queued); run `npx visual-proof finish` once the watcher is idle';
    const r = await run(true, file);
    expect(r).toEqual({ code: 0, stdout: `${calm}\n`, stderr: '' });
    expect(lastFinish()).toMatchObject({ ok: false, summary: calm });
    const log = fs.readFileSync(path.join(dirs.statusDir, 'watcher.log'), 'utf8');
    expect(log).toContain(`finish: ${calm}`);
    expect(log).not.toContain('finish failure');

    // Without --hook nothing changes: the failures are listed and the exit code is 1.
    const plain = await run(false, file);
    expect(plain.code).toBe(1);
    expect(plain.stdout).toBe(`${blockPath()}\n`);
    expect(plain.stderr).toMatch(/^visual-proof finish: (capture still in progress|truncated)/);
  });

  it('--hook says "capture in progress" without a count when the budget ran out waiting on a pending batch', async () => {
    fs.mkdirSync(dirs.statusDir, { recursive: true });
    fs.writeFileSync(path.join(dirs.statusDir, 'status.json'), JSON.stringify({ state: 'ready', pending: true, pid: process.pid, sessionId: 's-1' }));
    const file = writeConfig({ staticRoutes: { 'src/pages/A.vue': ['/a'] }, finishBudgetMs: 600, finishWaitMs: 600 });
    editAndCommit('src/pages/A.vue');
    const r = await run(true, file);
    expect(r).toEqual({ code: 0, stdout: 'visual-proof: capture in progress; run `npx visual-proof finish` once the watcher is idle\n', stderr: '' });
  });

  describe('a finish that cannot run still writes a failure block and records lastFinish', () => {
    it('missing config: exit 3, one line on stderr', async () => {
      const r = await run(false, path.join(repo, 'missing.json'));
      expect(r.code).toBe(3);
      expect(r.stderr).toMatch(/^visual-proof finish: config file not found: .*\n$/);
      expect(r.stdout).toBe(`${blockPath()}\n`);
      expect(fs.readFileSync(blockPath(), 'utf8')).toMatch(/\*\*Failures\*\*\n\n- config file not found/);
      expect(lastFinish()).toMatchObject({ ok: false, proofBlockPath: blockPath() });
      expect(lastFinish().failures[0]).toContain('config file not found');
    });

    it('invalid config: every invalid field is kept, on stderr and in the block', async () => {
      const file = writeConfig({}, JSON.stringify({ appUrl: 5, viewport: 'wide', maxFrames: -1 }));
      const r = await run(false, file);
      expect(r.code).toBe(3);
      for (const field of ['"appUrl"', '"viewport"', '"maxFrames"']) {
        expect(r.stderr).toContain(field);
        expect(fs.readFileSync(blockPath(), 'utf8')).toContain(field);
      }
      expect(r.stderr.trimEnd().split('\n')).toHaveLength(1);
      expect(lastFinish().failures[0]).toContain('"maxFrames"');
    });

    it('--hook: still one line, exit 0, block and lastFinish written', async () => {
      const r = await run(true, path.join(repo, 'missing.json'));
      expect(r.code).toBe(0);
      expect(r.stdout.trim().split('\n')).toHaveLength(1);
      expect(r.stdout).toContain('finish error: config file not found');
      expect(r.stdout).toContain(blockPath());
      expect(fs.existsSync(blockPath())).toBe(true);
      expect(lastFinish().ok).toBe(false);
    });

    it('not a git repository: setup error (3)', async () => {
      const plain = tmpDir('vp-plain-');
      fs.writeFileSync(path.join(plain, 'visual-proof.config.json'), JSON.stringify({ appUrl: 'http://localhost:1' }));
      const r = await run(false, path.join(plain, 'visual-proof.config.json'));
      expect(r.code).toBe(3);
      expect(r.stderr).toContain('is not a git repository');
      expect(fs.readFileSync(blockPath(), 'utf8')).toContain('is not a git repository');
    });

    it('an internal error: exit 4 (0 with --hook), block written', async () => {
      const blocker = path.join(tmpDir('vp-blocker-'), 'file');
      fs.writeFileSync(blocker, 'x');
      const broken = { ...env, VISUAL_PROOF_ARTIFACT_DIR: path.join(blocker, 'artifacts') }; // cannot be created
      editAndCommit('README.md', '# changed\n');
      const r = await run(false, writeConfig(), { env: broken });
      expect(r.code).toBe(4);
      expect(r.stderr).toContain('internal error:');
      expect(fs.readFileSync(blockPath(), 'utf8')).toContain('internal error');
      expect(lastFinish()).toMatchObject({ ok: false });

      const hook = await run(true, writeConfig(), { env: broken });
      expect(hook.code).toBe(0);
      expect(hook.stdout.trim().split('\n')).toHaveLength(1);
    });
  });

  it('creates status.json with a stopped state when no daemon ever ran', async () => {
    editAndCommit('README.md', '# changed\n');
    await run(true);
    const status = JSON.parse(fs.readFileSync(path.join(dirs.statusDir, 'status.json'), 'utf8'));
    expect(status).toMatchObject({ state: 'stopped', lastFinish: { ok: true, failures: [] } });
  });

  it('writes the block atomically: no temporary files are left behind', async () => {
    editAndCommit('README.md', '# changed\n');
    await run(false);
    expect(fs.readdirSync(dirs.statusDir).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });
});

describe('render check', () => {
  const RENDERED = (...files: string[]) => ({ renderedFiles: files });

  it('fails a changed .vue file that is not among the rendered components of any of its routes', async () => {
    editAndCommit('src/shared/S.vue');
    await frame('/a', 'clean', RENDERED('src/App.vue', 'src/pages/A.vue'));
    await frame('/c', 'clean', RENDERED('src/App.vue', 'src/pages/C.vue'));
    const result = await finish();
    expect(result.ok).toBe(false);
    expect(result.failures).toEqual([
      'src/shared/S.vue never rendered on /a, /c; seed the state that shows it (RecordsVisualProofRoutes) or add it to ignoreScreenGlobs',
    ]);
    const block = fs.readFileSync(result.proofBlockPath, 'utf8');
    expect(block).toContain('never rendered on /a, /c');
  });

  it('passes when at least one route rendered it, noting the routes where it did not', async () => {
    editAndCommit('src/shared/S.vue');
    await frame('/a', 'clean', RENDERED('src/App.vue', 'src/shared/S.vue'));
    await frame('/c', 'clean', RENDERED('src/App.vue'));
    const result = await finish();
    expect(result.failures).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.notes).toContain('src/shared/S.vue rendered on /a but not on /c');
  });

  it('counts a parent or layout in the tree as rendered', async () => {
    editAndCommit('src/pages/A.vue');
    await frame('/a', 'clean', RENDERED('src/App.vue', 'src/pages/A.vue', 'src/components/Deep.vue'));
    expect((await finish()).failures).toEqual([]);
  });

  it('skips frames without rendered-component data and says so', async () => {
    editAndCommit('src/pages/A.vue');
    await frame('/a', 'clean', { renderedFiles: null });
    const result = await finish();
    expect(result.failures).toEqual([]);
    expect(result.notes.some((n) => n.startsWith('render check skipped for src/pages/A.vue') && n.includes('/a'))).toBe(true);
  });

  it('treats frames from before the check existed (no field at all) as unknown', async () => {
    editAndCommit('src/pages/A.vue');
    await frame('/a');
    const result = await finish();
    expect(result.failures).toEqual([]);
    expect(result.notes.some((n) => n.startsWith('render check skipped for src/pages/A.vue'))).toBe(true);
  });

  it('does not let unknown frames hide a rendered one, nor fail a file the known frames lack', async () => {
    editAndCommit('src/shared/S.vue');
    await frame('/a', 'clean', RENDERED('src/shared/S.vue'));
    await frame('/c', 'clean', { renderedFiles: null });
    expect((await finish()).failures).toEqual([]);
  });

  it('warn mode turns the failure into a note; off mode ignores the check', async () => {
    editAndCommit('src/pages/A.vue');
    await frame('/a', 'clean', RENDERED('src/App.vue'));
    configure({ renderCheck: 'warn' });
    const warned = await finish();
    expect(warned.failures).toEqual([]);
    expect(warned.notes).toContain(
      'src/pages/A.vue never rendered on /a; seed the state that shows it (RecordsVisualProofRoutes) or add it to ignoreScreenGlobs',
    );

    configure({ renderCheck: 'off' });
    const off = await finish();
    expect(off.failures).toEqual([]);
    expect(off.notes.some((n) => n.includes('never rendered'))).toBe(false);
  });

  it('only checks files that can appear as components: .vue', async () => {
    configure({ screenGlobs: ['src/**'] });
    editAndCommit('src/pages/A.vue');
    write(repo, 'src/pages/helper.js', 'export const x = 1\n');
    commitAll(repo, 'helper');
    const noRoute = { ...GRAPH, fileToRoutes: new Map([...GRAPH.fileToRoutes, ['src/pages/helper.js', ['/a']]]) };
    await frame('/a', 'clean', RENDERED('src/pages/A.vue'));
    const result = await finish({ buildGraph: async () => noRoute });
    expect(result.failures).toEqual([]);
  });

  it('does not stack a "never rendered" failure on a route that has no clean frame', async () => {
    editAndCommit('src/pages/A.vue');
    await frame('/a', 'error', RENDERED('src/App.vue'));
    const result = await finish();
    expect(result.failures).toEqual(['/a final frame is error: error reason']);
  });

  it('does not apply to routes pulled in only by a backend change', async () => {
    editAndCommit('server/data.json', '{"changed":true}\n');
    await frame('/a', 'clean', RENDERED('src/App.vue'), );
    const result = await finish();
    expect(result.failures).toEqual([]);
  });
});

describe('sidecar scenarios in finish', () => {
  const SC = '.visual-proof/sidecars/refund.vp';
  const GRAPH_SC = graph({ 'src/pages/A.vue': ['/a'], 'src/shared/S.vue': ['/a', '/c'], 'src/pages/Home.vue': ['/'] });
  const finishSc = (opts: Parameters<typeof runFinish>[1] = {}) => finish({ buildGraph: async () => GRAPH_SC, ...opts });
  const stillFrame = (still: string, status: FrameStatus = 'clean', extra: Partial<NewFrame> & { tree?: string } = {}) =>
    frame(sidecarRoute(SC, still), status, { sourceFile: SC, trigger: 'sidecar', steps: [{ line: 1, text: 'goto /a' }], ...extra });
  const scenario = (body = 'goto /a\nclick [data-test=x]\nstill modal\nstill after\n') => write(repo, SC, body);

  it('a touched sidecar expects every still, which must be clean at HEAD; proof block lists them after route stills', async () => {
    scenario();
    editAndCommit('src/pages/A.vue');
    await frame('/a');
    await stillFrame('modal');
    await stillFrame('after');
    const result = await finishSc();
    expect(result.failures).toEqual([]);
    expect(result.routes.map((r) => [r.via, r.route])).toEqual([
      ['screen', '/a'],
      ['sidecar', sidecarRoute(SC, 'modal')],
      ['sidecar', sidecarRoute(SC, 'after')],
    ]);
    const block = fs.readFileSync(result.proofBlockPath, 'utf8');
    expect(block.indexOf('alt="/a"')).toBeLessThan(block.indexOf('alt="sidecar refund / modal"'));
    expect(block.indexOf('alt="sidecar refund / modal"')).toBeLessThan(block.indexOf('alt="sidecar refund / after"'));
    const short = result.treeHash!.slice(0, 8);
    expect(fs.existsSync(path.join(dirs.artifactDir, `sidecar-refund-modal-${short}.png`))).toBe(true);
  });

  it('a sidecar alone is a proof (no screen change needed)', async () => {
    scenario('goto /a\nstill modal\n');
    commitAll(repo, 'add sidecar');
    await stillFrame('modal');
    const result = await finishSc();
    expect(result).toMatchObject({ ok: true, failures: [], noScreenChanges: false });
    expect(result.routes).toHaveLength(1);
  });

  it('fails per still: no frame at HEAD, and a final frame that is not clean, quoting the step failure', async () => {
    scenario();
    commitAll(repo, 'add sidecar');
    await stillFrame('modal', 'error', { reasons: ['line 2 click [data-test=x]: selector not found'] });
    const result = await finishSc();
    expect(result.ok).toBe(false);
    expect(result.failures).toEqual([
      `sidecar ${SC} still modal: final frame is error: line 2 click [data-test=x]: selector not found`,
      `sidecar ${SC} still after: no frame at HEAD`,
    ]);
  });

  it('a frame at another tree is no frame at HEAD', async () => {
    scenario('goto /a\nstill modal\n');
    commitAll(repo, 'add sidecar');
    await stillFrame('modal', 'clean', { tree: 'f'.repeat(40) });
    expect((await finishSc()).failures).toEqual([
      `sidecar ${SC} still modal: no frame at HEAD (the last clean frame is at tree ffffffff, which git cannot compare with HEAD)`,
    ]);
  });

  it('a step that failed after the last still fails the scenario, unless a newer run passed', async () => {
    scenario('goto /a\nstill modal\nclick [x]\n');
    commitAll(repo, 'add sidecar');
    await stillFrame('modal');
    await frame(sidecarRoute(SC, '!failed'), 'error', { sourceFile: SC, trigger: 'sidecar', reasons: ['line 3 click [x]: selector not found'] });
    expect((await finishSc()).failures).toEqual([`sidecar ${SC}: final frame is error: line 3 click [x]: selector not found`]);
    await stillFrame('modal'); // a later run got through
    expect((await finishSc()).failures).toEqual([]);
  });

  it('parse errors fail with file:line and no frames are needed', async () => {
    scenario('goto /a\nclik [x]\nstill s\n');
    commitAll(repo, 'add sidecar');
    const result = await finishSc();
    expect(result.failures).toEqual([`sidecar ${SC}:2: unknown verb "clik" (the verbs are goto, click, fill, press, wait, still, login, viewport)`]);
    expect(result.routes).toEqual([]);
  });

  it('an untouched sidecar becomes expected when a route it visits is expected; one for another route stays out', async () => {
    scenario('goto /a\nstill modal\n');
    write(repo, '.visual-proof/sidecars/other.vp', 'goto /\nstill home\n');
    commitAll(repo, 'sidecars');
    git(repo, 'branch', '-f', 'main', 'HEAD');
    editAndCommit('src/pages/A.vue');
    await frame('/a');
    await stillFrame('modal');
    const result = await finishSc();
    expect(result.failures).toEqual([]);
    expect(result.routes.map((r) => r.route)).toEqual(['/a', sidecarRoute(SC, 'modal')]);
    expect(result.notes).toContain(`sidecar ${SC}: visits /a`);
  });

  it('a sidecar that is not at HEAD (uncommitted or deleted) is not expected', async () => {
    editAndCommit('src/pages/A.vue');
    scenario(); // written, not committed
    await frame('/a');
    expect((await finishSc()).failures).toEqual([]);
    expect((await finishSc()).routes.map((r) => r.via)).toEqual(['screen']);
  });

  describe('gitignored (v0.15)', () => {
    const BODY = 'goto /a\nstill modal\n';
    const claim = (text: string) => write(dirs.statusDir, 'claim.md', text);
    const localFrame = (body = BODY, extra: Partial<NewFrame> & { tree?: string } = {}) => stillFrame('modal', 'clean', { scenarioHash: scenarioHash(body), ...extra });
    const stills = (result: FinishResult) => result.routes.filter((r) => r.via === 'sidecar').map((r) => [r.route, r.role, r.headlineReason]);
    beforeEach(() => {
      write(repo, '.gitignore', '.visual-proof/\n');
      scenario(BODY);
    });

    it('is proven without being committed when the claim names its still, even if no expected route is visited', async () => {
      editAndCommit('src/pages/Home.vue');
      claim('- sidecar refund / modal: the modal\n');
      expect((await finishSc()).failures).toContain(`sidecar ${SC} still modal: no frame at HEAD`);
      await frame('/');
      await localFrame();
      const result = await finishSc();
      expect(result.failures).toEqual([]);
      expect(stills(result)).toEqual([[sidecarRoute(SC, 'modal'), 'headline', 'claim']]);
      expect(result.notes).toContain(`sidecar ${SC}: named by the claim (gitignored)`);
      expect(git(repo, 'ls-files', '.visual-proof')).toBe('');
    });

    it('a frame of an older version of the file does not count, at the same tree or carried', async () => {
      editAndCommit('src/pages/A.vue');
      claim('- sidecar refund / modal: the modal\n');
      await frame('/a');
      await localFrame();
      scenario('goto /a\nclick [x]\nstill modal\n'); // the tree does not move
      const failure = `sidecar ${SC} still modal: no frame at HEAD (the scenario changed since its last frame)`;
      expect((await finishSc()).failures).toEqual([failure]);
      write(repo, 'README.md', 'x\n');
      commitAll(repo, 'unrelated');
      expect((await finishSc()).failures).toEqual([failure]);
    });

    it('is a headline when saved this session, impact when only visited, and left out when neither visited nor claimed', async () => {
      write(repo, '.visual-proof/sidecars/other.vp', 'goto /c\nstill c\n');
      editAndCommit('src/pages/A.vue');
      await frame('/a');
      await localFrame(BODY, { trigger: 'screen' });
      expect(stills(await finishSc())).toEqual([[sidecarRoute(SC, 'modal'), 'impact', undefined]]);
      write(dirs.statusDir, 'status.json', JSON.stringify({ sessionId: 's-now', state: 'stopped' }));
      await localFrame(BODY, { sessionId: 's-now' });
      expect(stills(await finishSc())).toEqual([[sidecarRoute(SC, 'modal'), 'headline', 'sidecar']]);
    });

    it('a claimed still is expected even when no changed file is a screen; without the claim there is nothing to prove', async () => {
      claim('- sidecar refund / modal: the modal\n');
      commitAll(repo, 'ignore');
      git(repo, 'branch', '-f', 'main', 'HEAD');
      write(repo, 'src/useRefund.ts', 'export {};\n');
      commitAll(repo, 'composable');
      expect((await finishSc()).failures).toEqual([`sidecar ${SC} still modal: no frame at HEAD`]);
      await localFrame();
      expect(await finishSc()).toMatchObject({ ok: true, noScreenChanges: false, failures: [] });
      claim('- /a: the page\n');
      expect(await finishSc()).toMatchObject({ ok: true, noScreenChanges: true });
    });

    it('a claimed scenario that does not parse fails', async () => {
      scenario('goto /a\nclik x\nstill modal\n');
      editAndCommit('src/pages/A.vue');
      claim('- sidecar refund / modal: the modal\n');
      await frame('/a');
      expect((await finishSc()).failures.join()).toContain(`sidecar ${SC}:2: unknown verb`);
    });

    it('a tracked file that matches .gitignore is still read from HEAD', async () => {
      git(repo, 'add', '-f', SC);
      editAndCommit('src/pages/A.vue');
      scenario('goto /a\nstill edited\n'); // not committed
      await frame('/a');
      await stillFrame('modal');
      const result = await finishSc();
      expect(result.failures).toEqual([]);
      expect(stills(result)).toEqual([[sidecarRoute(SC, 'modal'), 'headline', 'sidecar']]);
    });
  });

  it('only a deleted sidecar changed: nothing to prove', async () => {
    scenario('goto /a\nstill modal\n');
    commitAll(repo, 'add');
    git(repo, 'branch', '-f', 'main', 'HEAD');
    fs.rmSync(path.join(repo, SC));
    commitAll(repo, 'delete');
    expect(await finishSc()).toMatchObject({ ok: true, noScreenChanges: true });
  });

  it('login with an unknown role is a parse-style failure naming the role', async () => {
    configure({ login: { type: 'http-hook', url: '/l', email: 'a@b.test' }, roles: { finance: 'f@b.test' } });
    scenario('goto /a\nlogin ghost\nstill s\n');
    commitAll(repo, 'add sidecar');
    const result = await finishSc();
    expect(result.failures).toEqual([`sidecar ${SC}:2: unknown role "ghost" (known: default, finance; add it to "roles")`]);
  });

  it('backend changes do not treat sidecar frames as routes to re-prove', async () => {
    scenario('goto /a\nstill modal\n');
    write(repo, 'server/data.json', '{"n":1}\n');
    commitAll(repo, 'backend + sidecar');
    await frame('/a');
    await stillFrame('modal');
    const result = await finishSc();
    expect(result.failures).toEqual([]);
    expect(result.notes.filter((n) => n.includes('no longer resolves'))).toEqual([]);
  });

  describe('the render check', () => {
    const MODAL_GRAPH = graph({ 'src/pages/A.vue': ['/a'], 'src/components/Modal.vue': ['/a'] });
    it('counts a sidecar still that rendered the changed component', async () => {
      scenario('goto /a\nstill modal\n');
      write(repo, 'src/components/Modal.vue', '<template>m</template>\n');
      commitAll(repo, 'modal + sidecar');
      await frame('/a', 'clean', { renderedFiles: ['src/pages/A.vue'] });
      await stillFrame('modal', 'clean', { renderedFiles: ['src/pages/A.vue', 'src/components/Modal.vue'] });
      const result = await finish({ buildGraph: async () => MODAL_GRAPH });
      expect(result.failures).toEqual([]);
      expect(result.notes).toContain(`src/components/Modal.vue rendered in sidecar ${SC} still modal`);
    });

    it('still fails when neither the route nor any sidecar still rendered it', async () => {
      scenario('goto /a\nstill modal\n');
      write(repo, 'src/components/Modal.vue', '<template>m</template>\n');
      commitAll(repo, 'modal + sidecar');
      await frame('/a', 'clean', { renderedFiles: ['src/pages/A.vue'] });
      await stillFrame('modal', 'clean', { renderedFiles: ['src/pages/A.vue'] });
      const result = await finish({ buildGraph: async () => MODAL_GRAPH });
      expect(result.failures).toEqual([expect.stringContaining('src/components/Modal.vue never rendered on /a')]);
    });
  });
});

describe('carrying frames forward (an earlier clean frame stands when nothing it depends on changed)', () => {
  const SC = '.visual-proof/sidecars/refund.vp';
  const tree = async () => (await headTree(repo))!;
  /** Commit a change and return the new tree. */
  const commitEdit = async (file: string, body?: string): Promise<string> => {
    editAndCommit(file, body);
    return tree();
  };
  const finishGraph = (g: ImportGraph = GRAPH, opts: Parameters<typeof runFinish>[1] = {}) => finish({ buildGraph: async () => g, ...opts });

  it('two edits in a row: the first page keeps its frame from the first tree', async () => {
    const t1 = await commitEdit('src/pages/A.vue');
    await frame('/a', 'clean', { tree: t1 });
    const t2 = await commitEdit('src/pages/Home.vue');
    await frame('/', 'clean', { tree: t2 });

    const result = await finish();
    expect(result.failures).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.routes.map((r) => [r.route, r.status, r.carriedFrom])).toEqual([
      ['/', 'clean', undefined],
      ['/a', 'clean', t1],
    ]);
    expect(result.notes).toContain(`/a carried forward from tree ${t1.slice(0, 8)}: nothing it depends on changed since`);
    // The still is the carried frame's, copied like any headline; the proof block has both images.
    const short = t2.slice(0, 8);
    expect(fs.existsSync(path.join(dirs.artifactDir, `a-${short}.png`))).toBe(true);
    expect(fs.readFileSync(result.proofBlockPath, 'utf8').match(/<img /g)).toHaveLength(2);
  });

  it('files outside screenGlobs, backendGlobs and sidecars do not invalidate (docs, config, tests)', async () => {
    const t1 = await commitEdit('src/pages/A.vue');
    await frame('/a', 'clean', { tree: t1 });
    write(repo, 'README.md', '# changed\n');
    write(repo, 'docs/notes.txt', 'n\n');
    write(repo, 'visual-proof.config.json', '{}\n');
    commitAll(repo, 'docs');
    const result = await finish();
    expect(result.failures).toEqual([]);
    expect(result.routes[0]).toMatchObject({ route: '/a', carriedFrom: t1 });
  });

  it('a later edit to a component the first route shares fails it, naming the file, while the recaptured route passes', async () => {
    const t1 = await commitEdit('src/pages/A.vue');
    await frame('/a', 'clean', { tree: t1 });
    const t2 = await commitEdit('src/shared/S.vue'); // renders on /a and /c
    await frame('/c', 'clean', { tree: t2 });

    const result = await finish();
    expect(result.ok).toBe(false);
    expect(result.failures).toEqual([`no frame at HEAD for /a (the last clean frame, at tree ${t1.slice(0, 8)}, is stale: src/shared/S.vue changed since)`]);
    expect(result.routes.find((r) => r.route === '/c')).toMatchObject({ status: 'clean' });
    expect(result.routes.find((r) => r.route === '/a')!.carriedFrom).toBeUndefined();
  });

  it('a page file edited again after its frame is stale', async () => {
    const t1 = await commitEdit('src/pages/A.vue');
    await frame('/a', 'clean', { tree: t1 });
    await commitEdit('src/pages/A.vue');
    expect((await finish()).failures).toEqual([expect.stringContaining('src/pages/A.vue changed since')]);
  });

  it('a screen file no route renders makes every earlier frame stale', async () => {
    const t1 = await commitEdit('src/pages/A.vue');
    await frame('/a', 'clean', { tree: t1 });
    const t2 = await commitEdit('src/pages/Orphan.vue');
    await frame('/', 'clean', { tree: t2 });
    write(repo, 'src/pages/Home.vue', '<template>home2</template>\n');
    commitAll(repo, 'home');
    const t3 = await tree();
    await frame('/', 'clean', { tree: t3 });
    const result = await finish();
    // (the unmapped file itself fails finish as well, as before)
    expect(result.failures).toContainEqual(expect.stringContaining('no frame at HEAD for /a (the last clean frame, at tree'));
    expect(result.failures).toContainEqual(expect.stringContaining('src/pages/Orphan.vue (no route renders it) changed since'));
  });

  it('a route file change makes every earlier frame stale (the graph cannot be trusted for it)', async () => {
    const t1 = await commitEdit('src/pages/A.vue');
    await frame('/a', 'clean', { tree: t1 });
    write(repo, 'src/router/index.js', 'export default []\n');
    commitAll(repo, 'router');
    const t2 = await tree();
    await frame('/', 'clean', { tree: t2 });
    write(repo, 'src/pages/Home.vue', '<template>h</template>\n');
    commitAll(repo, 'home');
    await frame('/', 'clean', { tree: await tree() });
    configure({ routeFiles: ['src/router/**/*.js'] });
    expect((await finish()).failures).toEqual([expect.stringContaining('src/router/index.js (a route file) changed since')]);
  });

  describe('backend changes', () => {
    it('a backend change after a frame makes it stale', async () => {
      const t1 = await commitEdit('src/pages/A.vue');
      await frame('/a', 'clean', { tree: t1 });
      await commitEdit('server/data.json', '{"v":2}\n');
      const result = await finish();
      expect(result.ok).toBe(false);
      expect(result.failures).toEqual([
        `no frame at HEAD for /a (the last clean frame, at tree ${t1.slice(0, 8)}, is stale: server/data.json (a backend file) changed since)`,
      ]);
    });

    it('a backend change before the frame does not: the frame was captured with it', async () => {
      await commitEdit('server/data.json', '{"v":2}\n');
      const t1 = await commitEdit('src/pages/A.vue');
      await frame('/a', 'clean', { tree: t1, trigger: 'backend' });
      write(repo, 'README.md', 'x\n');
      commitAll(repo, 'docs');
      const result = await finish();
      expect(result.failures).toEqual([]);
      expect(result.routes[0]).toMatchObject({ route: '/a', carriedFrom: t1 });
    });

    it('when the watcher recaptured after the backend change, the frame at HEAD is used as before', async () => {
      const t1 = await commitEdit('src/pages/A.vue');
      await frame('/a', 'clean', { tree: t1 });
      const t2 = await commitEdit('server/data.json', '{"v":2}\n');
      await frame('/a', 'clean', { tree: t2, trigger: 'backend' });
      const result = await finish();
      expect(result.failures).toEqual([]);
      expect(result.routes[0]!.carriedFrom).toBeUndefined();
    });
  });

  it('rendered components count as dependencies: a file in the frame\'s renderedFiles that changed makes it stale', async () => {
    const t1 = await commitEdit('src/pages/A.vue');
    await frame('/a', 'clean', { tree: t1, renderedFiles: ['src/pages/A.vue', 'src/pages/C.vue'] });
    const t2 = await commitEdit('src/pages/C.vue'); // /c's page, but /a rendered it
    await frame('/c', 'clean', { tree: t2 });
    expect((await finish()).failures).toEqual([expect.stringContaining('src/pages/C.vue (rendered in it) changed since')]);
  });

  it('only a clean frame is carried: an earlier error frame is not', async () => {
    const t1 = await commitEdit('src/pages/A.vue');
    await frame('/a', 'error', { tree: t1 });
    await commitEdit('src/pages/Home.vue');
    await frame('/', 'clean');
    expect((await finish()).failures).toEqual(['no frame at HEAD for /a']);
  });

  it('the latest frame decides: a clean frame older than a later error frame is not carried', async () => {
    const t1 = await commitEdit('src/pages/A.vue');
    await frame('/a', 'clean', { tree: t1 });
    await frame('/a', 'error', { tree: t1 });
    await commitEdit('src/pages/Home.vue');
    await frame('/', 'clean');
    expect((await finish()).failures).toEqual(['no frame at HEAD for /a']);
  });

  it('does not carry without an import graph', async () => {
    const t1 = await commitEdit('src/pages/A.vue');
    await frame('/a', 'clean', { tree: t1 });
    await commitEdit('README.md', '# r\n');
    const result = await finish({
      buildGraph: async () => {
        throw new Error('boom');
      },
    });
    expect(result.ok).toBe(false);
    expect(result.routes).toEqual([]);
  });

  describe('sidecar frames', () => {
    const stillFrame = (still: string, extra: Partial<NewFrame> & { tree?: string } = {}) =>
      frame(sidecarRoute(SC, still), 'clean', { sourceFile: SC, trigger: 'sidecar', ...extra });
    const addScenario = async (body = 'goto /a\nstill modal\n') => {
      write(repo, SC, body);
      commitAll(repo, 'sidecar');
      return tree();
    };

    it('a sidecar added after the route frames: the route frames are carried and the scenario has its own', async () => {
      const t1 = await commitEdit('src/pages/A.vue');
      await frame('/a', 'clean', { tree: t1 });
      const t2 = await addScenario();
      await stillFrame('modal', { tree: t2 });
      const result = await finishGraph();
      expect(result.failures).toEqual([]);
      expect(result.routes.map((r) => [r.route, r.carriedFrom])).toEqual([
        ['/a', t1],
        [sidecarRoute(SC, 'modal'), undefined],
      ]);
    });

    it('a sidecar frame carries over a later unrelated edit; editing its own file makes it stale; another sidecar does not', async () => {
      const t0 = await addScenario();
      await stillFrame('modal', { tree: t0, renderedFiles: ['src/pages/A.vue'] });
      write(repo, '.visual-proof/sidecars/other.vp', 'goto /\nstill home\n');
      commitAll(repo, 'other sidecar');
      const t1 = await tree();
      await frame(sidecarRoute('.visual-proof/sidecars/other.vp', 'home'), 'clean', { tree: t1, sourceFile: '.visual-proof/sidecars/other.vp', trigger: 'sidecar' });
      await commitEdit('src/pages/C.vue'); // /c: not on the scenario's route
      await frame('/c', 'clean');

      let result = await finishGraph();
      expect(result.failures).toEqual([]);
      expect(result.routes.find((r) => r.route === sidecarRoute(SC, 'modal'))!.carriedFrom).toBe(t0);

      await addScenario('# edited\ngoto /a\nstill modal\n');
      result = await finishGraph();
      expect(result.failures).toEqual([
        expect.stringContaining(`sidecar ${SC} still modal: no frame at HEAD (the last clean frame, at tree ${t0.slice(0, 8)}, is stale: ${SC} changed since)`),
      ]);
    });

    it('a sidecar frame goes stale when a page on a route it visits changes', async () => {
      const t0 = await addScenario();
      await stillFrame('modal', { tree: t0 });
      await commitEdit('src/pages/A.vue');
      await frame('/a', 'clean');
      const result = await finishGraph();
      expect(result.failures).toEqual([
        expect.stringContaining(`sidecar ${SC} still modal: no frame at HEAD (the last clean frame, at tree ${t0.slice(0, 8)}, is stale: src/pages/A.vue changed since)`),
      ]);
    });
  });
});

describe('v0.15: waiting only for what can still come', () => {
  const requestFile = () => path.join(dirs.statusDir, 'claim-request.json');
  const readRequest = () => JSON.parse(fs.readFileSync(requestFile(), 'utf8'));
  const writeStatus = (extra: Record<string, unknown>): void => {
    fs.mkdirSync(dirs.statusDir, { recursive: true });
    fs.writeFileSync(path.join(dirs.statusDir, 'status.json'), JSON.stringify({ state: 'capturing', sessionId: 's-test', pid: process.pid, pending: true, lastEventAt: null, askedLeft: 1, ...extra }));
  };

  it('lists the headlines without a frame in its request, and stops once the watcher answered with nothing left, however long its queue', async () => {
    editAndCommit('src/pages/A.vue');
    writeStatus({});
    setTimeout(() => writeStatus({ askedLeft: 0, remaining: { claim: 0, headline: 0, impact: 90 }, claim: { request: readRequest().rev } }), 150);
    const t0 = Date.now();
    const result = await finish({ pollMs: 15, waitMs: 10_000 });
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(readRequest()).toMatchObject({ from: 'finish', routes: ['/a'] });
    expect(result.failures).toEqual(['no frame at HEAD for /a']);
  });

  it('asks an idle watcher too when the working tree is what HEAD has, and takes the frame', async () => {
    editAndCommit('src/pages/A.vue');
    writeStatus({ state: 'ready', pending: false, askedLeft: 0 });
    setTimeout(() => void frame('/a'), 150);
    expect((await finish({ pollMs: 15, waitMs: 10_000 })).ok).toBe(true);
    write(repo, 'src/pages/C.vue', 'dirty'); // now a capture could not be at HEAD
    editAndCommit('src/pages/A.vue');
    write(repo, 'src/pages/C.vue', 'dirty again');
    fs.rmSync(requestFile());
    await finish({ pollMs: 15, waitMs: 500 });
    expect(fs.existsSync(requestFile())).toBe(false);
  });
});

describe('v0.15: a proof says what it does not show', () => {
  const claim = (text: string): void => {
    fs.mkdirSync(dirs.statusDir, { recursive: true });
    fs.writeFileSync(path.join(dirs.statusDir, 'claim.md'), text);
  };

  it('needs a frame for a claimed route the diff does not lead to, and fails on one the app does not have', async () => {
    editAndCommit('src/pages/A.vue');
    await frame('/a');
    claim('- /c: the list\n- /nope: a page\n- sidecar ghost / open: a modal\n- Note: just prose\n');
    const result = await finish();
    expect(result.failures).toEqual([
      'the claim names /nope, which is not a route of the app; fix the claim, or add the route to staticRoutes',
      'the claim names "sidecar ghost / open", but no scenario at HEAD has that name or still',
      'no frame at HEAD for /c',
    ]);
    expect(result.notes).toContainEqual(expect.stringContaining('nothing was checked for them: "Note"'));
    await frame('/c');
    claim('- /c: the list\n');
    expect(await finish()).toMatchObject({ ok: true });
  });

  it('shows where a route redirected to', async () => {
    editAndCommit('src/pages/A.vue');
    await frame('/a', 'clean', { finalPath: '/c' });
    const result = await finish();
    expect(result.routes[0]!.redirectedTo).toBe('/c');
    expect(result.proofBlock).toContain('redirected to `/c`');
  });

  it('does not count a hidden component as shown', async () => {
    editAndCommit('src/pages/A.vue');
    await frame('/a', 'clean', { renderedFiles: ['src/pages/A.vue'], hiddenFiles: ['src/pages/A.vue'] });
    expect((await finish()).failures).toEqual([expect.stringContaining('src/pages/A.vue is on /a but hidden')]);
  });

  it('does not hold console errors against a change when the merge-base logged the same ones, only those', async () => {
    editAndCommit('src/pages/A.vue');
    const baseTree = git(repo, 'rev-parse', 'main^{tree}').trim();
    const before = new Timeline(path.join(dirs.scratchDir, 'before'), 50);
    const bad = (message: string) => ({ reasons: [`console error: ${message}`], onlyConsoleErrors: true as const });
    before.append({ sessionId: 'b', route: '/a', routeKey: '/a', at: new Date().toISOString(), treeHash: baseTree, trigger: 'before' as never, status: 'error', ...bad('GET /x/12 failed') }, Buffer.from('b'));
    await frame('/a', 'error', bad('GET /x/99 failed'));
    const same = await finish();
    expect(same.failures).toEqual([]);
    expect(same.notes).toContainEqual(expect.stringContaining('also logged at the merge-base'));
    await frame('/a', 'error', bad('undefined is not a function'));
    expect((await finish()).failures).toEqual([expect.stringContaining('/a final frame is error')]);
  });

  it('says when a changed file that routes use is outside screenGlobs', async () => {
    write(repo, 'src/api.ts', 'export {}\n');
    commitAll(repo, 'api');
    const g = graph({ 'src/api.ts': ['/a', '/c'] });
    const result = await finish({ buildGraph: async () => g });
    expect(result).toMatchObject({ ok: true, noScreenChanges: true });
    expect(result.notes).toContainEqual(expect.stringContaining('src/api.ts (2 routes)'));
  });
});
