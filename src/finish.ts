import fs from 'node:fs';
import path from 'node:path';
import picomatch from 'picomatch';
import { CONFIG_FILE_NAME, ConfigError, loadConfig, type Config } from './config.js';
import { EXIT } from './exit.js';
import { changeSet, headFiles, headTree, ignoredFiles, isGitRepo, showManyAtHead, workingTreeHash } from './git.js';
import { classifier } from './globs.js';
import { ensureDirs, resolveDirs, statusFiles, type Dirs } from './paths.js';
import { buildImportGraph, type ImportGraph } from './resolve/import-graph.js';
import { Carrier } from './carry.js';
import { buildReplay, type ReplayResult, type ReplayScreen } from './replay.js';
import { concretePath, resolveRoutes } from './resolve/routes.js';
import {
  FAILED_STILL,
  findSidecarFiles,
  formatSidecarError,
  isSidecarRoute,
  loadSidecar,
  parseSidecar,
  gotoRouteKeys,
  scenarioRouteKeys,
  sidecarRoute,
  validateSidecar,
} from './sidecar.js';
import { readStatusFile, watcherPid, writeFileAtomic, type Status } from './status.js';
import { outstanding, requestClaimCapture, type ClaimStatus } from './claim-status.js';
import { describeError } from './text.js';
import { Timeline, type Frame, type ParamsFrom } from './timeline.js';
import type { FrameStatus } from './triage.js';
// A4 decisions hooks (v0.6): everything else lives in src/decisions/**.
import { claimPath, readClaim, type ClaimReport } from './decisions/claim.js';
import type { DecisionsApi } from './decisions/client.js';
import {
  escapeCaption,
  pruneForFinish,
  renderClaimSection,
  renderFooter,
  runFinishDecisions,
  stillLine,
  summarize,
  type DecisionsSummary,
} from './decisions/finish.js';
import type { ImageCheck } from './decisions/image-check.js';
import { DecisionRuntime } from './decisions/runtime.js';
// v0.8 dynamic params hooks: tiers, provenance and the unfilled-route message live in src/resolve/param-tiers.ts.
import { explainUnfilled, loadLayeredParams, seedCandidates, unfilledMessage, type LayeredParams, type SeedCandidate, type UnfilledRoute } from './resolve/param-tiers.js';
import { hasParams } from './resolve/route-pattern.js';
// Focus and before/after (v0.11): which routes are headlines, and the merge-base frames shown beside them.
import { normalizeScreen, parseExpectations, screenLabels, selectHeadlines, type HeadlineReason } from './focus.js';
import type { CompareCheck } from './decisions/compare.js';

export { parseExpectations };
import { BEFORE_SCRATCH, mergeBase, type MergeBase } from './before-base.js';

export interface FinishOptions {
  env?: NodeJS.ProcessEnv;
  /** Override the status/artifact/scratch dirs (default: resolved from `env`). */
  dirs?: Dirs;
  /** Overrides `config.finishBudgetMs`. */
  budgetMs?: number;
  /** Overrides `config.finishWaitMs` (v0.13): how long to wait for the watcher, on top of the budget. */
  waitMs?: number;
  now?: () => number;
  buildGraph?: (config: Config) => Promise<ImportGraph>;
  /** How often to re-check a daemon that is still capturing. Default 200 ms. */
  pollMs?: number;
  /** Replaces the OpenRouter Decisions client (tests). */
  decisionsClient?: DecisionsApi;
  /**
   * Stop once the expected routes are split into headlines and impact routes: no waiting, no frames read, no proof
   * block written. `visual-proof before` uses it to capture exactly the headlines `finish` will show.
   */
  planOnly?: boolean;
}

/** One expected route and what `finish` found for it. */
export interface RouteProof {
  /** Concrete path that was (or should have been) captured. */
  route: string;
  routeKey: string;
  /** Changed files that led here; backend-triggered routes list the backend files. */
  sourceFiles: string[];
  via: 'screen' | 'backend' | 'sidecar';
  /** Sidecar stills only: the scenario file and name, and the still. `route` and `routeKey` are `sidecar:<file>#<still>`. */
  scenario?: { file: string; name: string; still: string };
  /** Set when the frame is not from HEAD's tree but was carried forward: nothing it depends on changed since (see `src/carry.ts`). The frame's own tree. */
  carriedFrom?: string;
  /** Set when a frame at HEAD's tree exists. */
  status?: FrameStatus;
  reasons: string[];
  frameId?: string;
  sessionId?: string;
  /** Absolute path of the copied headline PNG. */
  artifact?: string;
  /** A4: what the image check made of the still (absent when decisions did not run for it). */
  imageCheck?: ImageCheck;
  /** A4: the caption shown under the still (chosen by the model, else the first template). */
  caption?: string;
  /** v0.11: whether the after shows the claimed change where the before did not (advisory). */
  compare?: CompareCheck;
  /** v0.8: which tier filled the route's params (session, config, file, source, discovered); absent for a route without params. */
  paramsFrom?: ParamsFrom;
  /** v0.8: with `paramsFrom: "discovered"`, the page whose links gave the id. */
  paramsFoundOn?: string;
  /** v0.11: `headline` routes get a still in the proof block; `impact` routes are only smoke-checked. */
  role?: 'headline' | 'impact';
  /** v0.11, headlines only: why the route is one. */
  headlineReason?: HeadlineReason;
  /** v0.15: the path the page redirected to: the still shows that page. */
  redirectedTo?: string;
  /** v0.11, headlines only: the frame captured with the frontend at the merge-base (`visual-proof before`). */
  before?: BeforeProof;
}

/** The before half of a before/after pair. */
export interface BeforeProof {
  /** Absolute path of the copied PNG. */
  artifact: string;
  status: FrameStatus;
  reasons: string[];
  frameId: string;
  /** Merge-base commit the frontend was served from. */
  commit: string;
}

/** What the impact routes (smoke-checked, no stills) came to. */
export interface ImpactSummary {
  total: number;
  clean: number;
  /** Clean frames whose mounted components include a changed file. */
  rendered: number;
  /** Not clean, on a page where no changed file rendered (or that could not say): not counted against the change. */
  unrelated: Array<{ route: string; status: string; reason: string }>;
  /** Not captured: params unfilled, over `focus.maxImpact`, or no frame at HEAD. */
  notCaptured: Array<{ route: string; reason: string }>;
}

export interface FinishResult {
  ok: boolean;
  failures: string[];
  /** What to do about the failures (start the watcher, commit, ...); empty when `ok`. */
  hints: string[];
  notes: string[];
  routes: RouteProof[];
  noScreenChanges: boolean;
  truncated: boolean;
  /** `HEAD^{tree}`, or null when HEAD has no commits. */
  treeHash: string | null;
  /** The committed range diffed to find the changed files (`main...HEAD`, `a1b2c3d4..HEAD`, `HEAD~1..HEAD`), or null for uncommitted changes only. */
  range: string | null;
  /** The replay video, when ffmpeg was available and the build fitted the budget; absent otherwise (the notes say why). */
  replay?: ReplayResult;
  proofBlockPath: string;
  proofBlock: string;
  /** Exactly the line `--hook` prints. */
  summary: string;
  /** A4: requests, time and cost of the decisions this finish made; absent when decisions were not active. */
  decisions?: DecisionsSummary;
  /** A4: the advisory claim check; absent when there was no claim or it was skipped. */
  claim?: ClaimReport;
  /** v0.8: routes that stayed unfilled, each with the exact `params set` command and what every tier did. Empty when none. */
  unfilled: UnfilledRoute[];
  /** v0.8: routes filled by session params or link discovery; candidates for the app's seeder. Empty when none. */
  seedCandidates: SeedCandidate[];
  /** v0.11: the smoke check of the impact routes; absent when every route was a headline. */
  impact?: ImpactSummary;
  /** v0.11: the merge-base commit before frames are expected from; absent when `before.mode` is off or it is unknown. */
  baseCommit?: string;
}

/** `/manage/invoices/1` -> `manage-invoices-1`; the root route is `root`. Only `[A-Za-z0-9._-]` survive. */
export function routeSlug(route: string): string {
  const slug = route
    .replace(/^\/+|\/+$/g, '')
    .replace(/\//g, '-')
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .slice(0, 80);
  return slug === '' ? 'root' : slug;
}

const SHORT_TREE = 8;
const EMPTY_GRAPH: ImportGraph = { fileToRoutes: new Map(), routes: [], unresolved: [] };

/** Something is wrong with the setup (not a git repo, ...), as opposed to the proof being incomplete. */
export class SetupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SetupError';
  }
}

interface State {
  tree: string | null;
  range: string | null;
  failures: string[];
  hints: string[];
  notes: string[];
  routes: RouteProof[];
  expectedCount: number;
  noScreenChanges: boolean;
  truncated: boolean;
  replay?: ReplayResult;
  /** Set while the replay is built: everything else is done, so running out of budget then costs only the replay. */
  replaying?: boolean;
  /** Set once the result is final; a late-finishing step must not touch anything after that. */
  closed: boolean;
  /** A4 decisions: the summary footer and the advisory claim check, set once the decision phase is over. */
  decisions?: DecisionsSummary;
  claim?: ClaimReport;
  /** Text of claim.md, for the per-screen expectation lines of the self-review table. */
  claimText?: string;
  /** v0.8: routes left unfilled (see {@link FinishResult.unfilled}). */
  unfilled: UnfilledRoute[];
  impact?: ImpactSummary;
  baseCommit?: string;
  /** Set when no route qualified as a headline and every route became one (the focus fallback). */
  focusFallback?: boolean;
}

/**
 * Assemble the headline stills and proof block for HEAD. Never launches a browser and does not
 * need the daemon: it reads the timeline the daemon left in the scratch dir.
 */
export async function runFinish(config: Config, opts: FinishOptions = {}): Promise<FinishResult> {
  const dirs = opts.dirs ?? resolveDirs(opts.env);
  ensureDirs(dirs);
  const now = opts.now ?? Date.now;
  const budgetMs = opts.budgetMs ?? config.finishBudgetMs;
  // v0.13: the budget is for finish's own work; time spent waiting for the watcher (up to finishWaitMs) moves it out.
  const clock: Clock = { deadline: now() + budgetMs, waited: 0, waitingSince: null };

  const state: State = {
    tree: null,
    range: null,
    failures: [],
    hints: [],
    notes: [],
    routes: [],
    expectedCount: 0,
    noScreenChanges: false,
    truncated: false,
    closed: false,
    unfilled: [],
  };
  const claimFile = readClaim(claimPath(config.claimFile, config.repoDir, dirs.statusDir));
  if ('text' in claimFile) state.claimText = claimFile.text;
  const runtime = new DecisionRuntime({
    config: config.decisions,
    env: opts.env ?? process.env,
    configDir: config.repoDir,
    client: opts.decisionsClient,
    capAt: () => clock.deadline - 250, // finish's own deadline wins over the decision budget
    now,
    log: (message) => logLine(dirs, message),
  });

  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<'expired'>((resolve) => {
    // Re-armed while the deadline moves (waiting for the watcher does not eat the budget).
    const arm = (): void => {
      const left = clock.deadline + (clock.waitingSince === null ? 0 : now() - clock.waitingSince) - now();
      if (left <= 0) resolve('expired');
      else timer = setTimeout(arm, left);
    };
    timer = setTimeout(arm, budgetMs);
  });
  const core = collect(config, dirs, opts, state, clock, now, runtime);
  core.catch(() => {}); // after an expiry its rejection must not go unhandled
  try {
    const outcome = await Promise.race([core.then(() => 'done' as const), expired]);
    // The replay is optional and comes last: a budget that runs out while it is built leaves a complete proof block.
    if (outcome === 'expired' && state.replaying) state.notes.push(`replay skipped: the finish budget of ${budgetMs} ms ran out while it was being built`);
    else if (outcome === 'expired') state.truncated = true;
  } finally {
    clearTimeout(timer);
    state.closed = true;
  }
  if (state.truncated) {
    const waited = clock.waited > 0 ? ` (plus ${Math.round(clock.waited)} ms waiting for the watcher)` : '';
    state.failures.push(
      `truncated: finish budget of ${budgetMs} ms${waited} exceeded after ${state.routes.length} of ${state.expectedCount} route(s)`,
    );
  }
  return finalize(dirs, state, !opts.planOnly);
}

/** finish's deadline, which moves out by the time spent waiting for the watcher. */
interface Clock {
  deadline: number;
  /** Time spent waiting so far. */
  waited: number;
  /** Set while finish waits for the watcher: the deadline is on hold. */
  waitingSince: number | null;
}

async function collect(
  config: Config,
  dirs: Dirs,
  opts: FinishOptions,
  state: State,
  clock: Clock,
  now: () => number,
  runtime: DecisionRuntime,
): Promise<void> {
  await gather(config, dirs, opts, state, clock, now, runtime);
  if (!state.closed && state.failures.length > 0) await addHints(config, dirs, state);
}

async function gather(
  config: Config,
  dirs: Dirs,
  opts: FinishOptions,
  state: State,
  clock: Clock,
  now: () => number,
  runtime: DecisionRuntime,
): Promise<void> {
  if (!(await isGitRepo(config.repoDir))) throw new SetupError(`${config.repoDir} is not a git repository`);
  if (state.closed) return;
  const tree = await headTree(config.repoDir);
  if (state.closed) return;
  if (tree === null) {
    state.failures.push('HEAD has no commits: commit your changes before running finish');
    return;
  }
  state.tree = tree;

  const status = readStatusFile(statusFiles(dirs).status);
  const { files: changed, range } = await changeSet(config.repoDir, config.baseRef, { anchor: status?.anchor });
  if (state.closed) return;
  state.range = range;
  state.notes.push(`diffed ${describeRange(range)}`);
  const { isScreen, isBackend, isSidecar } = classifier(config);
  const screenFiles = changed.filter((f) => isScreen(f));
  const backendFiles = changed.filter((f) => !isScreen(f) && isBackend(f));
  const claimScreens = [...parseExpectations(state.claimText).keys()];
  // A gitignored scenario (v0.15) never shows in the diff, so the claim naming one is what says there is something to prove.
  const local = await ignoredFiles(config.repoDir, findSidecarFiles(config.repoDir, config.sidecars));
  const claimedLocal = claimedSidecars(config, local, claimScreens);
  if (state.closed) return;
  if (screenFiles.length === 0 && backendFiles.length === 0 && !changed.some((f) => isSidecar(f)) && (changed.length === 0 || claimedLocal.size === 0)) {
    state.noScreenChanges = true;
    if (changed.some((f) => LOOKS_LIKE_SOURCE.test(f))) {
      const graph = await (opts.buildGraph ?? ((c: Config) => buildImportGraph(c)))(config).catch(() => EMPTY_GRAPH);
      if (!state.closed) noteUnwatched(config, state, changed, graph);
    }
    return;
  }

  let graph = EMPTY_GRAPH;
  let graphFailed = false;
  try {
    graph = await (opts.buildGraph ?? ((c: Config) => buildImportGraph(c)))(config);
  } catch (err) {
    graphFailed = true;
    state.failures.push(`could not build the route graph: ${(err as Error).message.split('\n')[0]}`);
  }
  if (state.closed) return;

  noteUnwatched(config, state, changed, graph);

  const timeline = new Timeline(dirs.scratchDir, config.maxFrames);
  const expected = new Map<string, RouteProof>();

  const seed = loadLayeredParams(config, statusFiles(dirs).sessionParams); // v0.8: session params over the seed file over routeParams
  if (seed.seed.error) state.notes.push(`${seed.seed.error}; using routeParams from the config only`);
  for (const warning of seed.seed.warnings) state.notes.push(warning);
  if (seed.session.error) state.notes.push(`${seed.session.error}; ignoring session params`);
  for (const warning of seed.session.warnings) state.notes.push(warning);
  if (runtime.missingKey) state.notes.push(runtime.missingKeyNote);
  let resolution = resolveRoutes(screenFiles, graph, { ...config, routeParams: seed.params });
  // A4 hook: the same pruned route set the watcher captured (its decision is cached in the status dir).
  if (!graphFailed) {
    const pruned = await pruneForFinish(config, runtime, dirs.statusDir, screenFiles, resolution, graph, range);
    if (state.closed) return;
    state.notes.push(...pruned.notes);
    if (pruned.dropped.size > 0) {
      resolution = {
        ...resolution,
        routes: resolution.routes.filter((r) => !pruned.dropped.has(r.routeKey)),
        skipped: resolution.skipped.filter((r) => !pruned.dropped.has(r.routeKey)),
      };
    }
  }
  for (const route of resolution.routes) {
    expected.set(route.routeKey, {
      route: route.path,
      routeKey: route.routeKey,
      sourceFiles: route.sourceFiles,
      via: 'screen',
      reasons: [],
    });
  }
  // A changed screen that cannot be tied to a capturable route is unproven: a failure for a headline, a note for an
  // impact route (decided once the claim and the sidecars are known).
  const unfilledKeys: RouteProof[] = [];
  for (const skip of resolution.skipped) {
    if (watcherFills(config, skip.routeKey)) {
      // The watcher fills this one from a list endpoint or the links of its parent page; its frame (or why not) tells what happened.
      expected.set(skip.routeKey, { route: skip.routeKey, routeKey: skip.routeKey, sourceFiles: skip.sourceFiles, via: 'screen', reasons: [] });
      continue;
    }
    unfilledKeys.push({ route: skip.routeKey, routeKey: skip.routeKey, sourceFiles: skip.sourceFiles, via: 'screen', reasons: [] });
  }
  for (const file of graphFailed ? [] : resolution.unmapped) {
    // (with no graph every file is unmapped; the graph failure above already says why)
    if (!fs.existsSync(path.join(config.repoDir, file))) {
      state.notes.push(`${file} was deleted on this branch: nothing renders it, so there is no screen to prove; skipped`);
      continue;
    }
    state.failures.push(`no route for ${file} (not reachable from routeFiles; add staticRoutes or ignoreScreenGlobs)`);
  }

  if (backendFiles.length > 0) {
    const knownKeys = new Set([...graph.routes.map((r) => r.path), ...Object.values(config.staticRoutes).flat()]);
    // Only what the current daemon session captured counts; without a session, every frame does.
    const sessionId = typeof status?.sessionId === 'string' && status.sessionId !== '' ? status.sessionId : undefined;
    const captured = new Map<string, string>();
    for (const frame of timeline.list({ sessionId })) if (!isSidecarRoute(frame.routeKey)) captured.set(frame.routeKey, frame.route);
    if (captured.size === 0) {
      state.failures.push(
        `backend change (${backendFiles.join(', ')}) has no captured route to prove; open a page so the watcher captures it, or add staticRoutes`,
      );
    }
    for (const [routeKey, lastRoute] of [...captured].sort(([a], [b]) => (a < b ? -1 : 1))) {
      if (expected.has(routeKey)) continue;
      if (!knownKeys.has(routeKey)) {
        state.notes.push(`captured route ${lastRoute} no longer resolves to a route; skipped`);
        continue;
      }
      const concrete = concretePath(routeKey, seed.params);
      if (!concrete.ok && !watcherFills(config, routeKey)) {
        unfilledKeys.push({ route: routeKey, routeKey, sourceFiles: backendFiles, via: 'backend', reasons: [] });
        continue;
      }
      expected.set(routeKey, {
        route: concrete.ok ? concrete.path : routeKey,
        routeKey,
        sourceFiles: backendFiles,
        via: 'backend',
        reasons: [],
      });
    }
  }

  // v0.15: a route the claim names is proved even when the diff does not lead to it.
  if (!graphFailed) expectClaimedRoutes(config, state, claimScreens, graph, seed.params, expected, unfilledKeys);

  // Sidecar scenarios at HEAD that were touched, or the claim names, or visit a route that is expected anyway, each still of which is expected
  // too. A gitignored one (v0.15) is read from disk and has no diff to be touched in: it is expected when the claim names
  // one of its stills or it visits an expected route, and counts as touched when it was saved in this watcher session.
  const knownKeys = new Set([...graph.routes.map((r) => r.path), ...Object.values(config.staticRoutes).flat(), ...expected.keys()]);
  const scenarios: ExpectedScenario[] = [];
  const sidecarStills: RouteProof[] = [];
  const scenarioHashes = new Map<string, string>();
  const savedNow = new Set(
    local.size > 0 && status?.sessionId ? timeline.list({ sessionId: status.sessionId }).flatMap((f) => (f.trigger === 'sidecar' && f.sourceFile ? [f.sourceFile] : [])) : [],
  );
  const touchedLocal: string[] = [];
  const committed = config.sidecars.length > 0 ? (await headFiles(config.repoDir)).filter((f) => isSidecar(f)) : [];
  const texts = await showManyAtHead(config.repoDir, committed);
  if (state.closed) return;
  const claimed = new Set(claimScreens.map(normalizeScreen));
  for (const file of [...committed, ...local].sort()) {
    const isLocal = local.has(file);
    const text = texts.get(file);
    if (!isLocal && text === undefined) continue;
    const sidecar = text === undefined ? loadSidecar(config.repoDir, file) : parseSidecar(text, file);
    scenarioHashes.set(file, sidecar.hash);
    const named = claimedLocal.has(file) || stillsNamed(sidecar, claimed);
    const touched = changed.includes(file) || named;
    const visits = scenarioRouteKeys(sidecar, knownKeys).filter((key) => expected.has(key));
    if (!touched && visits.length === 0) continue;
    if (isLocal && savedNow.has(file)) touchedLocal.push(file);
    const errors = validateSidecar(sidecar, config);
    if (errors.length > 0) {
      for (const error of errors) state.failures.push(`sidecar ${formatSidecarError(file, error)}`);
      continue;
    }
    scenarios.push({ file, name: sidecar.name, stills: sidecar.stills, keys: scenarioRouteKeys(sidecar, knownKeys) });
    state.notes.push(`sidecar ${file}: ${named ? 'named by the claim' : touched ? 'changed' : `visits ${visits.join(', ')}`}${isLocal ? ' (gitignored)' : ''}`);
    for (const still of sidecar.stills) {
      const route = sidecarRoute(file, still);
      sidecarStills.push({ route, routeKey: route, sourceFiles: [file], via: 'sidecar', reasons: [], scenario: { file, name: sidecar.name, still } });
    }
  }
  noteUnmatchedClaims(state, claimScreens, [...expected.values(), ...sidecarStills, ...unfilledKeys]);
  if (expected.size === 0 && sidecarStills.length === 0 && unfilledKeys.length === 0 && state.failures.length === 0 && screenFiles.length === 0 && backendFiles.length === 0) {
    // Only sidecar files changed, and none of them exists at HEAD any more (deleted): nothing to prove.
    state.noScreenChanges = true;
    return;
  }

  // v0.11 focus: claim screens, changed pages and touched sidecars are headlines; every other route is impact.
  const selection = selectHeadlines([...expected.values(), ...sidecarStills, ...unfilledKeys], {
    focus: config.focus,
    claimScreens,
    graph,
    changed: [...changed, ...touchedLocal],
  });
  if (selection.fallback) {
    state.focusFallback = true;
    state.notes.push(
      `focus: no claim screen, changed page or touched sidecar matched a route, so every route is a headline; name the screens that show the change in the claim (\`<route>: <what must be visible>\` lines in ${claimPath(config.claimFile, config.repoDir, dirs.statusDir)})`,
    );
  }
  for (const route of selection.headlines) {
    route.role = 'headline';
    route.headlineReason = selection.reasons.get(route);
  }
  for (const route of selection.impact) route.role = 'impact';
  const unfilledSet = new Set(unfilledKeys);
  for (const route of unfilledKeys) if (route.role === 'headline') failUnfilled(config, dirs, state, seed, route.routeKey, status);
  const list = selection.headlines.filter((r) => !unfilledSet.has(r));
  const impactList = selection.impact.filter((r) => !unfilledSet.has(r));
  const impact: ImpactSummary | undefined =
    selection.impact.length > 0
      ? {
          total: selection.impact.length,
          clean: 0,
          rendered: 0,
          unrelated: [],
          notCaptured: selection.impact.filter((r) => unfilledSet.has(r)).map((r) => ({ route: r.routeKey, reason: 'params unfilled' })),
        }
      : undefined;
  if (impact) state.impact = impact;
  if (opts.planOnly) {
    state.routes.push(...selection.headlines, ...impactList);
    return;
  }

  state.expectedCount = list.length;
  // The tree hash does not cover a gitignored scenario, so its frames count only while the file is the one they ran.
  const outdated = (frame: Frame, file: string | undefined): boolean => file !== undefined && local.has(file) && frame.scenarioHash !== scenarioHashes.get(file);
  const frameAtHead = (route: string, file?: string): Frame | undefined => {
    const frame = timeline.latestAtTree(route, tree);
    return frame && !outdated(frame, file) ? frame : undefined;
  };
  const carrier = new Carrier({ config, graph: graphFailed ? null : graph, headTree: tree });
  const scenarioKeys = new Map(scenarios.map((sc) => [sc.file, sc.keys]));
  const carryTarget = (route: RouteProof) => (route.scenario ? { keys: scenarioKeys.get(route.scenario.file) ?? [], sidecarFile: route.scenario.file } : { keys: [route.routeKey] });
  await waitForDaemon({
    config,
    dirs,
    tree,
    list,
    timeline,
    changed: [...changed, ...scenarios.map((sc) => sc.file).filter((f) => local.has(f))],
    local,
    atHead: (route) => frameAtHead(route.route, route.scenario?.file) !== undefined,
    state,
    clock,
    waitMs: opts.waitMs ?? config.finishWaitMs,
    now,
    pollMs: opts.pollMs ?? 200,
    claimed: claimScreens.length > 0,
    carried: async (route) => {
      const older = timeline.latest(route.route);
      return older !== undefined && !outdated(older, route.scenario?.file) && (await carrier.check(older, carryTarget(route))).ok;
    },
  });
  if (state.closed) return;
  const shortTree = tree.slice(0, SHORT_TREE);
  const used = new Set<string>();
  const headlines = new Map<RouteProof, Frame>();
  const base = config.before.mode === 'off' ? null : await mergeBase(config.repoDir, config.baseRef, status?.anchor);
  if (state.closed) return;
  if (base) state.baseCommit = base.commit;
  else if (config.before.mode !== 'off') state.notes.push(`before/after: no merge-base with ${config.baseRef}, so there is nothing to compare against`);
  const beforeTimeline = base ? new Timeline(path.join(dirs.scratchDir, BEFORE_SCRATCH), config.maxFrames) : null;
  for (const route of list) {
    if (state.closed) return;
    if (now() >= clock.deadline) {
      state.truncated = true;
      return;
    }
    state.routes.push(route);
    const scenario = route.scenario;
    let frame = frameAtHead(route.route, scenario?.file);
    let staleNote = '';
    if (!frame) {
      // The watcher only re-captures what a save affects: an earlier clean frame stands when nothing it depends on changed since.
      const older = timeline.latest(route.route);
      if (older && outdated(older, scenario?.file)) {
        staleNote = ' (the scenario changed since its last frame)';
      } else if (older) {
        const carried = await carrier.check(older, carryTarget(route));
        if (state.closed) return;
        if (carried.ok) {
          frame = older;
          route.carriedFrom = carried.fromTree;
          state.notes.push(`${scenario ? `sidecar ${scenario.file} still ${scenario.still}` : route.route} carried forward from tree ${carried.fromTree.slice(0, SHORT_TREE)}: nothing it depends on changed since`);
        } else if (carried.reason) {
          staleNote = ` (${carried.reason})`;
        }
      }
    }
    if (!frame && scenario) {
      state.failures.push(`sidecar ${scenario.file} still ${scenario.still}: no frame at HEAD${staleNote}`);
      continue;
    }
    if (!frame) {
      if (route.route === route.routeKey && hasParams(route.routeKey)) {
        // Expected by key: the watcher was to fill it from a list endpoint or by discovery. A configured source that
        // neither it nor discovery has complained about yet is just "not captured" (the v0.4 behaviour).
        const complained = status?.paramSources?.[route.routeKey]?.error !== undefined || status?.paramDiscovery?.[route.routeKey]?.error !== undefined;
        if (config.paramSources[route.routeKey] && !complained) state.failures.push(`no frame at HEAD for ${route.route}${staleNote}`);
        else failUnfilled(config, dirs, state, seed, route.routeKey, status);
      } else {
        state.failures.push(`no frame at HEAD for ${route.route}${staleNote}`);
      }
      continue;
    }
    if (route.route === route.routeKey) route.route = frame.route; // filled from a list endpoint or by discovery: the frame knows the id
    const origin = hasParams(route.routeKey) ? (frame.paramsFrom ?? seed.origin[route.routeKey]) : undefined;
    if (origin) route.paramsFrom = origin;
    if (frame.paramsFoundOn) route.paramsFoundOn = frame.paramsFoundOn;
    route.status = frame.status;
    route.reasons = frame.reasons;
    route.frameId = frame.id;
    route.sessionId = frame.sessionId;
    if (frame.finalPath !== undefined) {
      route.redirectedTo = frame.finalPath;
      state.notes.push(`**${route.route} redirected to ${frame.finalPath}**: its still shows ${frame.finalPath}, not the page that was asked for`);
    }

    const source = timeline.pngPath(frame);
    if (!fs.existsSync(source)) {
      state.failures.push(`frame ${frame.id} for ${scenario ? `sidecar ${scenario.file} still ${scenario.still}` : route.route} has no PNG on disk (evicted?)`);
      continue;
    }
    const slug = scenario ? routeSlug(`sidecar-${scenario.name}-${scenario.still}`) : routeSlug(route.route);
    let name = `${slug}-${shortTree}`;
    for (let n = 2; used.has(name); n++) name = `${slug}-${n}-${shortTree}`;
    used.add(name);
    const target = path.join(dirs.artifactDir, `${name}.png`);
    fs.copyFileSync(source, target);
    route.artifact = target;
    if (base) attachBefore(route, base, beforeTimeline!, scenario ? scenarioHashes.get(scenario.file) : undefined, slug, used, dirs);

    if (sameErrorsBefore(frame, route.before)) {
      state.notes.push(`${stillLabel(route)}: ${plural(frame.reasons.length, 'console error')}, all of them also logged at the merge-base, so not held against this change: ${clip(frame.reasons.join('; '))}`);
      headlines.set(route, frame);
    } else if (frame.status !== 'clean') {
      const why = frame.reasons.length > 0 ? `: ${frame.reasons.join('; ')}` : '';
      state.failures.push(`${scenario ? `sidecar ${scenario.file} still ${scenario.still}:` : route.route} final frame is ${frame.status}${why}`);
    } else {
      headlines.set(route, frame);
    }
  }
  if (state.closed || state.truncated) return;

  // A step that failed after the scenario's last `still` leaves a synthetic error frame; it only counts when it is
  // newer than the scenario's own stills at HEAD (a later, passing run replaces it).
  for (const scenario of scenarios) {
    const failed = frameAtHead(sidecarRoute(scenario.file, FAILED_STILL), scenario.file);
    if (!failed) continue;
    const newest = Math.max(0, ...list.filter((r) => r.scenario?.file === scenario.file).map((r) => frameNumber(r.frameId)));
    if (frameNumber(failed.id) > newest) {
      const why = failed.reasons.length > 0 ? `: ${failed.reasons.join('; ')}` : '';
      state.failures.push(`sidecar ${scenario.file}: final frame is ${failed.status}${why}`);
    }
  }

  const cleanFrames = new Map(headlines);
  if (impact) smokeImpact({ state, impact, impactList, frameAtHead, screenFiles, cleanFrames, base, beforeTimeline, backendScope: config.backendScope });
  if (base && config.before.mode !== 'off') checkBefore(config, state, list, base);

  noteProvenance(state, list);
  checkRendered(config, state, [...list, ...impactList], cleanFrames);
  if (!state.closed && !state.truncated) await decide(config, dirs, state, runtime, graph, timeline, headlines);
  if (!state.closed && state.failures.length === 0 && list.length > 0) await addReplay(config, dirs, opts, state, timeline, headlines, shortTree, clock.deadline, now);
}

// ---- focus and before/after (v0.11) ---------------------------------------------

/** Copy the merge-base frame of a headline next to its HEAD still, when `visual-proof before` captured one. */
function attachBefore(route: RouteProof, base: MergeBase, timeline: Timeline, hash: string | undefined, slug: string, used: Set<string>, dirs: Dirs): void {
  const frame = timeline.latestAtTree(route.route, base.tree) ?? timeline.latestAtTree(route.routeKey, base.tree);
  if (!frame || (route.scenario && frame.scenarioHash !== hash)) return;
  const source = timeline.pngPath(frame);
  if (!fs.existsSync(source)) return;
  const short = base.commit.slice(0, SHORT_TREE);
  let name = `${slug}-before-${short}`;
  for (let n = 2; used.has(name); n++) name = `${slug}-before-${n}-${short}`;
  used.add(name);
  const target = path.join(dirs.artifactDir, `${name}.png`);
  fs.copyFileSync(source, target);
  route.before = { artifact: target, status: frame.status, reasons: frame.reasons, frameId: frame.id, commit: base.commit };
}

/** Headline stills without a before frame: a failure with `before.mode: "require"`, else a note. */
function checkBefore(config: Config, state: State, list: RouteProof[], base: MergeBase): void {
  const missing = list.filter((r) => r.artifact && !r.before).map((r) => `\`${stillLabel(r)}\``);
  if (missing.length === 0) return;
  const message = `no before frame at merge-base ${base.commit.slice(0, SHORT_TREE)} for ${missing.join(', ')}`;
  const hint = 'run `npx visual-proof before` to capture the headlines with the frontend at the merge-base, then rerun finish';
  if (config.before.mode === 'require') {
    state.failures.push(message);
    state.hints.push(hint);
  } else {
    state.notes.push(`${message}; ${hint}`);
  }
}

interface SmokeContext {
  state: State;
  impact: ImpactSummary;
  impactList: RouteProof[];
  /** A route's frame at HEAD's tree (for a gitignored scenario, one of its current text). */
  frameAtHead: (route: string, file?: string) => Frame | undefined;
  screenFiles: string[];
  /** Clean frames by route, for the render check; impact routes are added here. */
  cleanFrames: Map<RouteProof, Frame>;
  base: MergeBase | null;
  beforeTimeline: Timeline | null;
  backendScope: Config['backendScope'];
}

/**
 * Impact routes are smoke-checked: no still, and a frame that is not clean only fails `finish` when a changed file
 * rendered on it and the merge-base frame (when there is one) was clean. Everything else is counted in the summary.
 */
function smokeImpact(ctx: SmokeContext): void {
  const { state, impact, frameAtHead, base, beforeTimeline } = ctx;
  let hinted = false;
  for (const route of ctx.impactList) {
    state.routes.push(route);
    const frame = frameAtHead(route.route, route.scenario?.file);
    if (!frame) {
      const reason = route.via === 'backend' && ctx.backendScope === 'claim' ? 'not re-captured after the backend change (backendScope "claim")' : 'no frame at HEAD';
      impact.notCaptured.push({ route: route.route, reason });
      continue;
    }
    if (route.route === route.routeKey) route.route = frame.route;
    route.status = frame.status;
    route.reasons = frame.reasons;
    route.frameId = frame.id;
    route.sessionId = frame.sessionId;
    const rendered = Array.isArray(frame.renderedFiles)
      ? route.sourceFiles.filter((f) => ctx.screenFiles.includes(f) && frame.renderedFiles!.includes(f))
      : [];
    if (frame.status === 'clean') {
      impact.clean++;
      if (rendered.length > 0) impact.rendered++;
      ctx.cleanFrames.set(route, frame);
      continue;
    }
    const why = frame.reasons.join('; ');
    if (rendered.length === 0) {
      impact.unrelated.push({ route: route.route, status: frame.status, reason: why });
      continue;
    }
    const before = base && beforeTimeline ? (beforeTimeline.latestAtTree(route.route, base.tree) ?? null) : null;
    const short = base?.commit.slice(0, SHORT_TREE) ?? '';
    if (before && before.status !== 'clean') {
      impact.unrelated.push({ route: route.route, status: frame.status, reason: `also ${before.status} at merge-base ${short}; ${why}` });
      continue;
    }
    state.failures.push(`${route.route} final frame is ${frame.status} where ${rendered.join(', ')} renders${before ? ` (clean at merge-base ${short})` : ''}: ${why}`);
    if (!before && !hinted) {
      hinted = true;
      state.hints.push('an impact route fails where the change renders: run `npx visual-proof before` to check it at the merge-base too (failing there as well makes it a note), or fix it');
    }
  }
}

// ---- dynamic params (v0.8) ----------------------------------------------------

/** The watcher, not `finish`, fills this route's params: from a list endpoint, or by discovery. */
function watcherFills(config: Config, routeKey: string): boolean {
  return Object.hasOwn(config.paramSources, routeKey) || config.paramDiscovery === 'links';
}

/** A route stayed unfilled: one failure that says what every tier did and exactly how to fix it, plus the structured form. */
function failUnfilled(config: Config, dirs: Dirs, state: State, layered: LayeredParams, routeKey: string, status: Partial<Status> | null): void {
  if (state.unfilled.some((u) => u.routeKey === routeKey)) return;
  const live = status !== null && status.state !== 'stopped' && status.state !== 'error' && watcherPid(dirs, status) !== null;
  const unfilled = explainUnfilled({ routeKey, config, layered, status, watcherLive: live });
  state.unfilled.push(unfilled);
  state.failures.push(unfilledMessage(unfilled));
}

/** A short note for routes whose params the agent set or the watcher discovered; the other tiers need no comment. */
function noteProvenance(state: State, list: RouteProof[]): void {
  for (const route of list) {
    if (route.paramsFrom === 'discovered') {
      state.notes.push(`${route.route}: params found by link discovery${route.paramsFoundOn ? ` on ${route.paramsFoundOn}` : ''}`);
    } else if (route.paramsFrom === 'session') {
      state.notes.push(`${route.route}: params set with visual-proof params set`);
    }
  }
}

/** A4 hook: image check, claim verdict and captions for the clean headline frames, within the decision budget. */
async function decide(
  config: Config,
  dirs: Dirs,
  state: State,
  runtime: DecisionRuntime,
  graph: ImportGraph,
  timeline: Timeline,
  headlines: Map<RouteProof, Frame>,
): Promise<void> {
  if (!runtime.active) return;
  const expected = parseExpectations(state.claimText);
  const result = await runFinishDecisions({
    config,
    runtime,
    statusDir: dirs.statusDir,
    range: state.range,
    graph,
    headlines: [...headlines].map(([route, frame]) => ({
      route: route.route,
      routeKey: route.routeKey,
      sourceFiles: route.sourceFiles,
      via: route.via,
      png: timeline.pngPath(frame),
      renderedFiles: frame.renderedFiles ?? null,
      ...(route.before ? { beforePng: route.before.artifact } : {}),
      ...(expectationFor(route, expected) ? { expected: expectationFor(route, expected) } : {}),
    })),
  });
  if (state.closed) return; // finish gave up while the decisions were running: the result is already final
  for (const route of headlines.keys()) {
    const entry = result.routes.get(route.route);
    if (entry?.imageCheck) route.imageCheck = entry.imageCheck;
    if (entry?.caption) route.caption = entry.caption;
    if (entry?.compare) route.compare = entry.compare;
  }
  state.failures.push(...result.failures);
  state.notes.push(...result.notes);
  if (result.claim) state.claim = result.claim;
  state.decisions = summarize(runtime);
}

/** The files among `files` with a still the claim names. */
function claimedSidecars(config: Config, files: Iterable<string>, claimScreens: string[]): Set<string> {
  const claimed = new Set(claimScreens.map(normalizeScreen));
  return new Set(claimed.size === 0 ? [] : [...files].filter((file) => stillsNamed(loadSidecar(config.repoDir, file), claimed)));
}

/** Whether one of the claimed screens (normalized) is a still of the scenario. */
function stillsNamed({ file, name, stills }: { file: string; name: string; stills: string[] }, claimed: ReadonlySet<string>): boolean {
  return stills.some((still) =>
    screenLabels({ route: '', routeKey: '', sourceFiles: [], via: 'sidecar', scenario: { file, name, still } }).some((label) => claimed.has(normalizeScreen(label))),
  );
}

/** A claim line's screen that can only be meant as a route: a path without spaces. */
const ROUTE_CLAIM = /^\/\S*$/;

/** Expect a frame for every claimed route that the changes do not lead to (v0.15); one the app does not have is a failure. */
function expectClaimedRoutes(
  config: Config,
  state: State,
  claimScreens: string[],
  graph: ImportGraph,
  params: Record<string, string>,
  expected: Map<string, RouteProof>,
  unfilled: RouteProof[],
): void {
  const known = new Set([...graph.routes.map((r) => r.path), ...Object.values(config.staticRoutes).flat()]);
  const have = new Set([...expected.values(), ...unfilled].flatMap((r) => screenLabels(r).map(normalizeScreen)));
  for (const screen of new Set(claimScreens.map(normalizeScreen))) {
    if (!ROUTE_CLAIM.test(screen) || have.has(screen)) continue;
    const routeKey = gotoRouteKeys(screen, known)[0] ?? screen;
    if (!known.has(routeKey)) {
      state.failures.push(`the claim names ${screen}, which is not a route of the app; fix the claim, or add the route to staticRoutes`);
      continue;
    }
    const concrete = concretePath(screen, params);
    const proof: RouteProof = { route: concrete.ok ? concrete.path : screen, routeKey, sourceFiles: [], via: 'screen', reasons: [] };
    if (concrete.ok || watcherFills(config, routeKey)) expected.set(screen, proof);
    else unfilled.push(proof);
  }
}

/** Say which claim lines name nothing that is checked (v0.15): a scenario that does not exist fails, other prose is a note. */
function noteUnmatchedClaims(state: State, claimScreens: string[], proofs: RouteProof[]): void {
  const have = new Set(proofs.flatMap((r) => screenLabels(r).map(normalizeScreen)));
  const unmatched = [...new Set(claimScreens.map(normalizeScreen))].filter((screen) => !have.has(screen) && !ROUTE_CLAIM.test(screen));
  const missing = unmatched.filter((screen) => /^sidecar\s/.test(screen));
  for (const screen of missing) state.failures.push(`the claim names "${screen}", but no scenario at HEAD has that name or still`);
  const prose = unmatched.filter((screen) => !missing.includes(screen)).map((screen) => `"${clip(screen)}"`);
  if (prose.length > 0) state.notes.push(`claim lines that name no route or still, so nothing was checked for them: ${prose.slice(0, 5).join(', ')}${prose.length > 5 ? ` and ${prose.length - 5} more` : ''}`);
}

const OUTSIDE_GLOBS = 'changed, used by routes, but outside screenGlobs';
const LOOKS_LIKE_SOURCE = /\.(vue|[cm]?[jt]sx?|css|scss|less)$/;

/** Changed source files that pages import but that `screenGlobs` leaves out (v0.15): their effect is not proved, so say so. */
function noteUnwatched(config: Config, state: State, changed: string[], graph: ImportGraph): void {
  const { isScreen, isBackend, isSidecar } = classifier(config);
  const ignored = picomatch(config.ignoreScreenGlobs, { dot: true });
  const files = changed.filter((f) => !isScreen(f) && !isBackend(f) && !isSidecar(f) && !ignored(f) && (graph.fileToRoutes.get(f)?.length ?? 0) > 0);
  if (files.length === 0) return;
  const shown = files.slice(0, 5).map((f) => `${f} (${plural(graph.fileToRoutes.get(f)!.length, 'route')})`);
  state.notes.push(`${OUTSIDE_GLOBS}, so nothing was captured for: ${shown.join(', ')}${files.length > 5 ? ` and ${files.length - 5} more` : ''}`);
}

/** An error frame whose only problems are console errors that the page also logged at the merge-base (v0.15). */
function sameErrorsBefore(frame: Frame, before: BeforeProof | undefined): boolean {
  if (!frame.onlyConsoleErrors || !before) return false;
  // Ids, ports and hashes differ between two loads of the same page.
  const plain = (reason: string): string => reason.replace(/\b(?=[0-9a-f-]*\d)[0-9a-f-]{8,}\b|\d+/gi, '#');
  const known = new Set(before.reasons.map(plain));
  return frame.reasons.every((reason) => known.has(plain(reason)));
}

interface ExpectedScenario {
  file: string;
  name: string;
  stills: string[];
  /** Route keys its `goto` steps visit. */
  keys: string[];
}

function frameNumber(id: string | undefined): number {
  const n = Number(id?.slice(2));
  return Number.isFinite(n) ? n : 0;
}

/** The replay video of the headlines, when ffmpeg is on PATH and the budget allows. Only ever adds notes. */
async function addReplay(
  config: Config,
  dirs: Dirs,
  opts: FinishOptions,
  state: State,
  timeline: Timeline,
  headlines: Map<RouteProof, Frame>,
  shortTree: string,
  deadline: number,
  now: () => number,
): Promise<void> {
  if (!config.replay.enabled) return;
  const expected = parseExpectations(state.claimText);
  // The replay tells the change: the headlines as the proof block has them. Impact routes are smoke-checked, not shown.
  const screens: ReplayScreen[] = [];
  for (const [route, frame] of headlines) {
    if (!route.artifact) continue;
    screens.push({
      label: stillLabel(route),
      text: expectationFor(route, expected) ?? route.caption,
      after: route.artifact,
      // A before frame that is not clean shows an error page, not the screen as it was.
      before: route.before?.status === 'clean' ? route.before.artifact : undefined,
      clip: timeline.clipPath(frame),
    });
  }
  state.replaying = true;
  const outcome = await buildReplay({
    screens,
    summary: replaySummary(state, screens.length),
    config,
    artifactDir: dirs.artifactDir,
    scratchDir: dirs.scratchDir,
    shortTree,
    env: opts.env,
    remainingMs: deadline - now(),
  });
  if (state.closed) return;
  state.replaying = false;
  state.notes.push(...outcome.notes);
  if (outcome.result) state.replay = outcome.result;
}

/** The replay's closing card: how many screens it showed, and what the smoke check of the other routes came to. */
function replaySummary(state: State, screens: number): string[] {
  const lines = [`Visual proof: ${plural(screens, 'screen')} at tree ${state.tree ? state.tree.slice(0, SHORT_TREE) : 'none'}`];
  const impact = state.impact;
  if (impact) {
    const rest = impact.total - impact.clean;
    lines.push(`${plural(impact.total, 'other route')} smoke-checked: ${impact.clean} clean${rest > 0 ? `, ${rest} not clean or not captured` : ''}`);
  }
  return lines;
}

/** Only Vue single-file components carry the `__file` the render check reads. */
const RENDER_CHECKED = /\.vue$/;

/**
 * A clean still proves nothing about a changed component that never made it into the page (behind a `v-if`,
 * or the seeded data does not reach it). For each changed `.vue` screen with routes, at least one of its
 * routes must have a clean headline frame that lists the file among its rendered components. Parents and
 * layouts count: they are in the mounted tree. Frames without the data (production build, non-Vue app, older
 * frames) cannot say either way, so they never fail a file; the skip is noted.
 */
/** The changed-component check's view of a frame: components that are on the page but hidden do not count (v0.15). */
function showsFile(frame: Frame, file: string): boolean {
  return frame.renderedFiles!.includes(file) && !frame.hiddenFiles?.includes(file);
}

function checkRendered(config: Config, state: State, list: RouteProof[], headlines: Map<RouteProof, Frame>): void {
  if (config.renderCheck === 'off') return;
  const files = new Set<string>();
  for (const route of list) if (route.via === 'screen') for (const f of route.sourceFiles) if (RENDER_CHECKED.test(f)) files.add(f);

  for (const file of [...files].sort()) {
    const routes = list.filter((r) => r.via === 'screen' && r.sourceFiles.includes(file));
    const seen = routes.filter((r) => headlines.has(r));
    if (seen.length === 0) continue; // no clean frame to look at; the failure for that is already recorded
    const known = seen.filter((r) => Array.isArray(headlines.get(r)!.renderedFiles));
    const unknown = seen.filter((r) => !Array.isArray(headlines.get(r)!.renderedFiles));
    const rendered = known.filter((r) => showsFile(headlines.get(r)!, file));
    // A scenario can show what the route's own still does not (an open modal): any of its stills counts.
    const viaSidecar = [...headlines].find(([r, f]) => r.via === 'sidecar' && Array.isArray(f.renderedFiles) && showsFile(f, file))?.[0];

    if (rendered.length === 0 && viaSidecar?.scenario) {
      state.notes.push(`${file} rendered in sidecar ${viaSidecar.scenario.file} still ${viaSidecar.scenario.still}`);
      continue;
    }
    if (rendered.length > 0) {
      const missing = known.filter((r) => !rendered.includes(r));
      if (missing.length > 0) {
        state.notes.push(`${file} rendered on ${rendered.map((r) => r.route).join(', ')} but not on ${missing.map((r) => r.route).join(', ')}`);
      }
      continue;
    }
    if (unknown.length > 0) {
      state.notes.push(
        `render check skipped for ${file}: no rendered-component data for ${unknown.map((r) => r.route).join(', ')} (production build or not a Vue 3 dev app)`,
      );
      continue;
    }
    if (known.some((r) => headlines.get(r)!.hiddenFiles?.includes(file))) {
      const hidden = `${file} is on ${routes.map((r) => r.route).join(', ')} but hidden, so no still shows it; open it in a sidecar scenario, or add it to ignoreScreenGlobs`;
      if (config.renderCheck === 'warn') state.notes.push(hidden);
      else state.failures.push(hidden);
      continue;
    }
    const message = `${file} never rendered on ${routes.map((r) => r.route).join(', ')}; seed the state that shows it (RecordsVisualProofRoutes) or add it to ignoreScreenGlobs`;
    if (config.renderCheck === 'warn') state.notes.push(message);
    else state.failures.push(message);
  }
}

/**
 * Remedies for the failures, from what is observable: the watcher's state, why its last capture was
 * refused, whether the commit matches the working tree, and which tree the newest frame is from.
 * The failure strings themselves stay as they are.
 */
async function addHints(config: Config, dirs: Dirs, state: State): Promise<void> {
  const tree = state.tree;
  if (tree === null) return;
  const short = tree.slice(0, SHORT_TREE);
  const hints: string[] = [];
  const status = readStatusFile(statusFiles(dirs).status);
  const live = status !== null && status.state !== 'stopped' && status.state !== 'error' && watcherPid(dirs, status) !== null;
  const noFrame = state.failures.some((f) => f.startsWith('no frame at HEAD for ') || /: no frame at HEAD( \(|$)/.test(f)) || state.unfilled.length > 0;

  if (noFrame && !live) {
    hints.push('the watcher is not running, so nothing was captured while you edited: run visual-proof start');
  }
  if (noFrame && typeof status?.lastError === 'string' && status.lastError !== '') {
    hints.push(`the watcher's last capture problem: ${status.lastError}`);
  }
  if (noFrame && state.focusFallback) {
    hints.push(
      `no route qualified as a headline, so every route the change reaches needs a frame, and the watcher captures at most focus.maxImpact (${config.focus.maxImpact}) of them until the claim names screens: write \`<screen>: <what must be visible>\` lines to ${claimPath(config.claimFile, config.repoDir, dirs.statusDir)}; the watcher captures those screens, the rest become impact routes, then rerun finish`,
    );
  }
  if (state.failures.some((f) => /: no frame at HEAD( \(|$)/.test(f))) {
    hints.push('a sidecar scenario has no frame at HEAD: save the sidecar file (or a screen file it visits) with the watcher running to replay it, then rerun finish');
  }
  try {
    const working = await workingTreeHash(config.repoDir, dirs.scratchDir);
    if (working !== tree) {
      hints.push(`working tree (${working.slice(0, SHORT_TREE)}) differs from HEAD (${short}): commit your changes, then rerun finish`);
    }
  } catch {
    // The hint is a convenience; the failures already say what is wrong.
  }
  if (noFrame) {
    const newest = new Timeline(dirs.scratchDir, config.maxFrames).list().at(-1);
    if (newest && newest.treeHash !== tree) {
      hints.push(
        `the newest frame is at tree ${newest.treeHash.slice(0, SHORT_TREE)} but HEAD is ${short}: the committed state was never captured; save the changed files again with the watcher running, then rerun finish`,
      );
    }
  }
  if (!state.closed) state.hints.push(...hints);
}

interface WaitContext {
  config: Config;
  dirs: Dirs;
  tree: string;
  list: RouteProof[];
  timeline: Timeline;
  /** Changed files (config-relative), whose mtimes show edits the daemon may not have heard about yet. */
  changed: string[];
  /** Gitignored sidecar files: an edit to one does not move the working tree. */
  local: ReadonlySet<string>;
  /** Whether a route has a frame at HEAD's tree. */
  atHead: (route: RouteProof) => boolean;
  state: State;
  /** Moved out by the time spent waiting: the wait does not eat finish's own budget. */
  clock: Clock;
  /** Most time to wait for the watcher (`finishWaitMs`). */
  waitMs: number;
  now: () => number;
  pollMs: number;
  /** v0.13: whether a route's last clean frame, from an earlier tree, still stands at HEAD; such a route is not waited for. */
  carried: (route: RouteProof) => Promise<boolean>;
  /** v0.13: the claim names screens, so asking the watcher for them first is worth it. */
  claimed: boolean;
}

/** A save this recent may still be on its way through the watcher's debounce, barrier and capture. */
const RECENT_EVENT_MS = 2000;

/**
 * `finish` can run right after the last save and commit, while the watcher is still debouncing,
 * waiting on the HMR barrier or capturing. Reading the timeline then would report "no frame at HEAD"
 * for a frame that is a second away. So while a live daemon is busy (capturing, a batch pending, or
 * a change newer than the last frame it heard about), poll until every headline has a frame at HEAD's
 * tree (or one that carries to it) or the daemon goes idle, for at most `finishWaitMs`. Impact routes are
 * never waited for. While it waits, it asks the watcher to capture the claim screens ahead of whatever impact
 * routes it is busy with (`claim-request.json`). An idle daemon, or none, means the timeline is final.
 *
 * v0.15: the request lists the headlines without a frame, and `status.askedLeft` says how much of what was asked for can
 * still arrive. Once the watcher has answered and nothing is left, waiting is over, however long its queue: a route whose
 * params nothing fills, or whose capture failed, is reported at once. An idle watcher is asked too, when the working tree
 * is what HEAD has (its frame at HEAD may have been evicted, or never asked for).
 */
async function waitForDaemon(ctx: WaitContext): Promise<void> {
  const { config, dirs, list, timeline, state } = ctx;
  const files = statusFiles(dirs);
  const startedAt = ctx.now();
  ctx.clock.waitingSince = startedAt;
  const settled = new Set<RouteProof>();
  let asked = false;
  let rev = 0;
  let last = false;
  try {
    for (;;) {
      if (state.closed) return;
      for (const route of list) {
        if (!settled.has(route) && (ctx.atHead(route) || (await ctx.carried(route)))) settled.add(route);
      }
      if (state.closed || last || settled.size === list.length) return;
      const status = readStatusFile(files.status);
      if (!status || status.state === 'stopped' || status.state === 'error' || watcherPid(dirs, status) === null) return;
      const missing = list.filter((r) => !settled.has(r));
      if (typeof status.askedLeft === 'number') {
        const claim = status.claim as ClaimStatus | undefined;
        if (!asked) {
          asked = true;
          const busy = status.state !== 'ready' || status.pending === true;
          if (busy || (await workingTreeHash(config.repoDir, dirs.scratchDir).catch(() => null)) === ctx.tree) {
            rev = requestClaimCapture(files.claimRequest, 'finish', Date.now(), {
              routes: missing.filter((r) => !r.scenario).map((r) => r.route),
              sidecars: [...new Set(missing.flatMap((r) => (r.scenario ? [r.scenario.file] : [])))],
            });
          }
          if (rev > 0) logLine(dirs, `waiting up to ${Math.round(ctx.waitMs / 1000)} s for ${missing.length} headline(s); asked the watcher for them first`);
        } else if (rev > 0 && (claim?.request ?? 0) >= rev && status.askedLeft === 0) {
          last = true; // nothing more is coming; look at the timeline once more, for a frame recorded since
          continue;
        }
      }
      if (rev === 0 && !(await daemonBusy(config, dirs, ctx.changed, status, timeline, list.some((r) => !settled.has(r) && r.scenario !== undefined && ctx.local.has(r.scenario.file))))) return;
      if (!asked && ctx.claimed) {
        asked = true;
        requestClaimCapture(files.claimRequest, 'finish');
        logLine(dirs, `waiting up to ${Math.round(ctx.waitMs / 1000)} s for ${list.length - settled.size} headline(s); asked the watcher for the claim screens first`);
      }
      if (ctx.now() - startedAt >= ctx.waitMs) {
        const seconds = ((ctx.now() - startedAt) / 1000).toFixed(1);
        const left = outstanding(status as Record<string, unknown>);
        const waitingFor = `waiting for ${missing.slice(0, 3).map(stillLabel).join(', ')}${missing.length > 3 ? ` and ${missing.length - 3} more` : ''}`;
        state.failures.push(`capture still in progress after ${seconds} s (${[waitingFor, left].filter(Boolean).join('; ')})`);
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, ctx.pollMs));
    }
  } finally {
    const waited = ctx.now() - startedAt;
    ctx.clock.waitingSince = null;
    ctx.clock.waited += waited;
    ctx.clock.deadline += waited;
  }
}

async function daemonBusy(
  config: Config,
  dirs: Dirs,
  changed: string[],
  status: Partial<Status>,
  timeline: Timeline,
  localMissing: boolean,
): Promise<boolean> {
  if (status.state === 'capturing' || status.pending === true) return true;

  const lastEventAt = status.lastEventAt ? Date.parse(status.lastEventAt) : NaN;
  const recentEvent = Number.isFinite(lastEventAt) && Date.now() - lastEventAt < RECENT_EVENT_MS;
  const unheard = changed.some((file) => {
    try {
      const mtime = fs.statSync(path.join(config.repoDir, file)).mtimeMs;
      return Date.now() - mtime < RECENT_EVENT_MS && !(mtime <= lastEventAt);
    } catch {
      return false; // deleted or unreadable: nothing to hear about
    }
  });
  if (!recentEvent && !unheard) return false;
  if (localMissing) return true; // a gitignored scenario waits for its frame, and the tree cannot show that

  // Recent activity only matters while the working tree has moved past what was last captured.
  const newest = timeline.list().at(-1);
  try {
    return (await workingTreeHash(config.repoDir, dirs.scratchDir)) !== newest?.treeHash;
  } catch {
    return false;
  }
}

function finalize(dirs: Dirs, state: State, write = true): FinishResult {
  const proofBlockPath = statusFiles(dirs).proofBlock;
  let proofBlock = state.noScreenChanges
    ? `<!-- visual-proof: no screen changes (diffed ${describeRange(state.range)}) -->\n`
    : renderProofBlock(state);
  try {
    if (write) writeProofBlock(proofBlockPath, proofBlock);
  } catch (err) {
    // A proof nobody can read is not a proof.
    state.failures.push(`could not write the proof block to ${proofBlockPath}: ${describeError(err)}`);
    proofBlock = renderProofBlock(state);
  }
  const ok = state.failures.length === 0;

  let summary: string;
  if (state.noScreenChanges && ok) summary = 'visual-proof: no screen changes';
  else if (!ok) summary = `visual-proof: ${plural(state.failures.length, 'failure')}, see ${proofBlockPath}`;
  else summary = `visual-proof: ${plural(state.routes.filter((r) => r.role !== 'impact').length, 'route')} ok${state.impact ? `, ${state.impact.total} impact` : ''}`;

  return {
    ok,
    failures: state.failures,
    hints: state.hints,
    notes: state.notes,
    routes: state.routes,
    noScreenChanges: state.noScreenChanges && ok,
    truncated: state.truncated,
    ...(state.replay ? { replay: state.replay } : {}),
    treeHash: state.tree,
    range: state.range,
    proofBlockPath,
    proofBlock,
    summary,
    ...(state.decisions ? { decisions: state.decisions } : {}),
    ...(state.claim ? { claim: state.claim } : {}),
    unfilled: state.unfilled,
    seedCandidates: seedCandidates(state.routes.filter((r) => r.status !== undefined)),
    ...(state.impact ? { impact: state.impact } : {}),
    ...(state.baseCommit ? { baseCommit: state.baseCommit } : {}),
  };
}

/** Atomic (tmp + rename) so an agent reading the block never sees half of one. */
function writeProofBlock(file: string, content: string): void {
  try {
    writeFileAtomic(file, content);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    writeFileAtomic(file, content);
  }
}

/**
 * The result for a finish that could not even look at the timeline (bad config, not a git repo, an
 * internal error): a failure block is still written, so the proof-block path is always valid.
 */
export function errorResult(dirs: Dirs, failure: string, hints: string[] = []): FinishResult {
  const state: State = {
    tree: null,
    range: null,
    failures: [failure],
    hints,
    notes: [],
    routes: [],
    expectedCount: 0,
    noScreenChanges: false,
    truncated: false,
    closed: true,
    unfilled: [],
  };
  const result = finalize(dirs, state);
  result.summary = `visual-proof: finish error: ${failure}, see ${result.proofBlockPath}`;
  return result;
}

/** Best-effort line in watcher.log (decisions log here too: the image-token guard must be loud). */
function logLine(dirs: Dirs, message: string): void {
  try {
    fs.appendFileSync(statusFiles(dirs).log, `${new Date().toISOString()} finish: ${message}\n`);
  } catch {
    // The log is a convenience.
  }
}

function describeRange(range: string | null): string {
  return range ?? 'uncommitted changes only (no base ref, watcher anchor or parent commit)';
}

function plural(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? '' : 's'}`;
}

function renderProofBlock(state: State): string {
  const short = state.tree ? state.tree.slice(0, SHORT_TREE) : 'none';
  const sessions = [...new Set(state.routes.map((r) => r.sessionId).filter((s): s is string => !!s))];
  const lines: string[] = [
    `**Visual proof** · tree \`${short}\` · session ${sessions.length > 0 ? sessions.map((s) => `\`${s}\``).join(', ') : 'none'}`,
  ];

  if (state.failures.length > 0) {
    lines.push('', '**Failures**', '');
    for (const failure of state.failures) lines.push(`- ${failure}`);
    if (state.hints.length > 0) {
      lines.push('', '**Next steps**', '');
      for (const hint of state.hints) lines.push(`- ${hint}`);
    }
  }

  for (const route of state.routes) {
    if (!route.artifact || !route.status) continue;
    // Sidecar stills come after the route stills (the list is built in that order), labeled scenario / still.
    const label = route.scenario ? `sidecar ${route.scenario.name} / ${route.scenario.still}` : route.route;
    const after = `<img src="${escapeAttr(route.artifact)}" alt="${escapeAttr(label)}">`;
    if (route.before) {
      const base = route.before.commit.slice(0, SHORT_TREE);
      const before = `<img src="${escapeAttr(route.before.artifact)}" alt="${escapeAttr(`${label} (before)`)}">`;
      lines.push('', `**\`${label}\`**`, '', `| Before · merge-base \`${base}\` · ${route.before.status} | After · tree \`${short}\` · ${route.status} |`, '| --- | --- |', `| ${before} | ${after} |`, '');
    } else {
      lines.push('', after, '');
    }
    if (route.caption) lines.push(`_${escapeCaption(route.caption)}_`, '');
    lines.push(stillLine(`\`${label}\` · ${route.status}${route.redirectedTo ? ` · redirected to \`${route.redirectedTo}\`` : ''} · tree ${short}${route.scenario ? ` · ${route.scenario.file}` : ''}`, route));
  }
  if (state.baseCommit && state.routes.some((r) => r.before)) {
    lines.push('', `_Before: the frontend at merge-base \`${state.baseCommit.slice(0, SHORT_TREE)}\`, against the current backend and seed data._`);
  }

  if (state.impact) lines.push('', ...renderImpact(state.impact));

  lines.push(...renderSelfReview(state));

  if (state.claim) lines.push('', ...renderClaimSection(state.claim));

  if (state.replay) {
    // A plain markdown link to an absolute path, like the stills, so the PR tool can rewrite it.
    const motion = state.replay.clips > 0 ? `, ${state.replay.clips} motion clip(s)` : '';
    lines.push('', `[Replay](${linkTarget(state.replay.path)}) · ${state.replay.screens} screen(s), ${state.replay.seconds} s${motion}`);
  }

  if (state.notes.length > 0) {
    lines.push('', '**Notes**', '');
    for (const note of state.notes) lines.push(`- ${note}`);
  }
  if (state.decisions) lines.push('', renderFooter(state.decisions));
  return `${lines.join('\n')}\n`;
}

/** Most impact lines the proof block lists; the rest are counted. */
const IMPACT_LINES = 25;
const IMPACT_REASON_CHARS = 160;

/** One summary line for the impact routes, then the ones that were not clean or have no frame, folded away. */
function renderImpact(impact: ImpactSummary): string[] {
  const lines = [
    `**Impact smoke** · ${plural(impact.total, 'other route')} ${impact.total === 1 ? 'reaches' : 'reach'} the change · ${impact.clean} clean (${impact.rendered} rendered a changed file) · ${impact.unrelated.length} not clean where the change did not render or also failed at the merge-base · ${impact.notCaptured.length} without a frame`,
  ];
  const detail = [
    ...impact.unrelated.map((u) => `- \`${u.route}\` ${u.status}: ${clip(u.reason)}`),
    ...impact.notCaptured.map((n) => `- \`${n.route}\` without a frame: ${n.reason}`),
  ];
  if (detail.length === 0) return lines;
  const shown = detail.slice(0, IMPACT_LINES);
  if (detail.length > shown.length) shown.push(`- and ${detail.length - shown.length} more (finish --json lists them all)`);
  return [...lines, '', '<details><summary>Impact routes not clean or without a frame</summary>', '', ...shown, '', '</details>'];
}

function clip(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > IMPACT_REASON_CHARS ? `${flat.slice(0, IMPACT_REASON_CHARS - 1)}…` : flat;
}

function stillLabel(route: RouteProof): string {
  return route.scenario ? `sidecar ${route.scenario.name} / ${route.scenario.still}` : route.route;
}


function cell(value: string): string {
  return value.replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim();
}

/** The agent self-review table: one row per still; Seen and PASS/FAIL are left for the agent. */
function renderSelfReview(state: State): string[] {
  const stills = state.routes.filter((r) => r.artifact && r.status);
  if (stills.length === 0) return [];
  const expected = parseExpectations(state.claimText);
  const lines = ['', '**Agent self-review**', '', '| Screen | Expected | Seen | PASS/FAIL |', '| --- | --- | --- | --- |'];
  for (const route of stills) {
    const exp = expectationFor(route, expected) ?? '';
    lines.push(`| ${cell(`\`${stillLabel(route)}\``)} | ${cell(exp)} | _TODO_ | _TODO_ |`);
  }
  return lines;
}

/** The claim line for a still: by its label, `name / still` or still name for a sidecar, by path or key for a route. */
function expectationFor(route: RouteProof, expected: Map<string, string>): string | undefined {
  const keys = route.scenario
    ? [stillLabel(route), `${route.scenario.name} / ${route.scenario.still}`, route.scenario.still]
    : [route.route, route.routeKey];
  const normalized = new Map([...expected].map(([k, v]) => [normalizeScreen(k), v]));
  return keys.map((k) => normalized.get(normalizeScreen(k))).find((v) => v !== undefined);
}

/** A path as a markdown link target: spaces and parentheses would end the link early. */
function linkTarget(file: string): string {
  return file.replace(/ /g, '%20').replace(/\(/g, '%28').replace(/\)/g, '%29');
}

function escapeAttr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// ---- status.json / watcher.log ----------------------------------------------

export interface LastFinish {
  at: string;
  ok: boolean;
  failures: string[];
  proofBlockPath: string;
  summary: string;
}

/**
 * Record the outcome for agents that read files, not processes: read-modify-write `lastFinish`
 * into status.json (the daemon's other fields are kept) and append to watcher.log.
 */
export function recordFinish(
  dirs: Dirs,
  result: Pick<FinishResult, 'ok' | 'failures' | 'summary' | 'proofBlockPath'>,
  at = new Date(),
  options: { logFailures?: boolean } = {},
): void {
  const files = statusFiles(dirs);
  const lastFinish: LastFinish = {
    at: at.toISOString(),
    ok: result.ok,
    failures: result.failures,
    proofBlockPath: result.proofBlockPath,
    summary: result.summary,
  };
  try {
    const current: Record<string, unknown> = readStatusFile(files.status) ?? { state: 'stopped' };
    writeFileAtomic(files.status, `${JSON.stringify({ ...current, lastFinish }, null, 2)}\n`);
  } catch {
    // Recording is best-effort; finish's own result is what matters.
  }
  try {
    const stamp = at.toISOString();
    const lines = result.ok || options.logFailures === false
      ? [`${stamp} finish: ${result.summary}`]
      : [`${stamp} finish: ${result.summary}`, ...result.failures.map((f) => `${stamp} finish failure: ${f}`)];
    fs.appendFileSync(files.log, `${lines.join('\n')}\n`);
  } catch {
    // See above.
  }
}

// ---- CLI --------------------------------------------------------------------

/**
 * The calm `--hook` line when the watcher is still busy with the change (capturing, a batch pending, or `finish`
 * gave up waiting for it), else null.
 */
export function captureInProgress(dirs: Dirs, result: Pick<FinishResult, 'failures'>): string | null {
  const status = readStatusFile(statusFiles(dirs).status);
  const live = status !== null && status.state !== 'stopped' && status.state !== 'error' && watcherPid(dirs, status) !== null;
  const busy = live && (status.state === 'capturing' || status.pending === true);
  const waited = result.failures.some((f) => f.startsWith('capture still in progress'));
  if (!busy && !waited) return null;
  const queued = live && typeof status.queue === 'number' && status.queue > 0 ? ` (${plural(status.queue, 'route')} queued)` : '';
  return `visual-proof: capture in progress${queued}; run \`npx visual-proof finish\` once the watcher is idle`;
}

export interface FinishCommandContext {
  configPath?: string;
  hook: boolean;
  /** Print the {@link FinishResult} as JSON instead of the proof block path and claim markdown. */
  json?: boolean;
  env: NodeJS.ProcessEnv;
  cwd?: string;
  out?: (text: string) => void;
  err?: (text: string) => void;
}

/**
 * `visual-proof finish [--hook] [--json]`; returns the process exit code: 0 ok, 1 proof failures,
 * 3 setup or config error, 4 internal error (`--hook` always returns 0). Whatever happens, a proof
 * block is written and `lastFinish` recorded.
 */
export async function finishCommand(ctx: FinishCommandContext): Promise<number> {
  const out = ctx.out ?? ((t) => process.stdout.write(t));
  const err = ctx.err ?? ((t) => process.stderr.write(t));
  const dirs = resolveDirs(ctx.env);

  let result: FinishResult;
  let code: number;
  try {
    const cwd = ctx.cwd ?? process.cwd();
    const config = loadConfig({ configPath: path.resolve(cwd, ctx.configPath ?? CONFIG_FILE_NAME), cwd, env: ctx.env });
    // A pre-push hook must not hold the push for minutes: it waits no longer than finish's own budget.
    result = await runFinish(config, { env: ctx.env, dirs, ...(ctx.hook ? { waitMs: Math.min(config.finishWaitMs, config.finishBudgetMs) } : {}) });
    code = result.ok ? EXIT.OK : EXIT.FAILURES;
  } catch (e) {
    const setup = e instanceof ConfigError || e instanceof SetupError;
    try {
      ensureDirs(dirs);
    } catch {
      // writing the block below may then fail too; that is reported by the throw it causes
    }
    result = errorResult(dirs, setup ? describeError(e) : `internal error: ${describeError(e)}`);
    code = setup ? EXIT.SETUP : EXIT.INTERNAL;
  }

  if (ctx.hook) {
    // A pre-push hook runs seconds after the commit, often while the watcher is still capturing it: what is missing
    // then is not a failure yet, and listing it sends agents after problems that are about to resolve themselves.
    const busy = !result.ok ? captureInProgress(dirs, result) : null;
    if (busy) result.summary = busy;
    recordFinish(dirs, result, undefined, { logFailures: busy === null });
    out(`${result.summary}\n`);
    return EXIT.OK;
  }
  recordFinish(dirs, result);
  if (ctx.json) out(`${JSON.stringify(result, null, 2)}\n`);
  else {
    out(`${result.proofBlockPath}\n`);
    if (result.claim) out(`\n${renderClaimSection(result.claim).join('\n')}\n`);
  }
  if (result.noScreenChanges) err(`visual-proof finish: no screen changes (diffed ${describeRange(result.range)})\n`);
  if (result.noScreenChanges) for (const note of result.notes.filter((n) => n.startsWith(OUTSIDE_GLOBS))) err(`visual-proof finish: note: ${note}\n`);
  for (const failure of result.failures) err(`visual-proof finish: ${failure}\n`);
  for (const hint of result.hints) err(`visual-proof finish: hint: ${hint}\n`);
  return code;
}
