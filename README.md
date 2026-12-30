# visual-proof

Visual proof for agent-made UI changes. A background watcher keeps a headless Chromium
warm, re-captures the affected screens of a Vite dev app every time you save, and
`finish` turns the result into a proof block (headline stills plus a markdown summary)
for HEAD. It fails loudly when a changed screen has no clean frame at HEAD.

Status: A1 (capture core), the v0.3 capture-quality work, the v0.4 robustness and latency work (list-endpoint params, flake controls, tunable settle) the v0.6 model decisions (A4: image check, route pruning, claim verdict, captions, via OpenRouter) the v0.7 interaction work (sidecar scenarios, replay video) the v0.8 dynamic route params (session params, link discovery) the v0.9 motion replay (sidecar scenarios recorded as they run) the v0.11 focus and before/after work (claim-driven headlines, impact smoke, merge-base stills, one model for every decision) the v0.12 run-friction fixes (an impact cap before the claim exists, claim screens captured when the claim is written, frames kept through unrelated mid-capture changes, a quiet `finish --hook` while capture runs) and the v0.13 claim-first work (claim screens captured and reported before impact routes, `ready --claim`, a separate `finishWaitMs`, saves that change nothing ignored, `backendScope`, `sidecar try`, `before --claim`, `classify`, impact routes captured side by side) and the v0.14 replay (one scene per headline: before, then after, on the part of the page that changed). Vite apps only; Chromium only.

## Install

Pin a tag or commit as a git devDependency. The package builds itself on install
(`prepare` runs `tsc`).

```json
{
  "devDependencies": {
    "visual-proof": "github:communal-hub/visual-proof#<tag-or-sha>",
    "playwright": "^1.57.0"
  }
}
```

`playwright` is a peer dependency (`>=1.57.0 <2`): the app's own copy is used, so there
is a single Playwright install. Then fetch the browser once:

```sh
npx playwright install chromium
```

Requires Node 20+.

## Configure

Create `visual-proof.config.json` in the app repo root (or pass `--config <path>`).
Only `appUrl` is required.

```json
{
  "appUrl": "http://localhost:5173",
  "routeFiles": ["src/router/**/*.{js,ts}"],
  "screenGlobs": ["src/**/*.vue"],
  "backendGlobs": ["server/**"],
  "routeParams": { "/invoices/:id": "/invoices/1" }
}
```

| Field | Default | Meaning |
| --- | --- | --- |
| `appUrl` | required | where pages are loaded |
| `viteUrl` | `appUrl` | Vite dev server, source of HMR messages |
| `freshnessMarker` | none | file that must exist before a capture (e.g. a "hot" file written by the dev server) |
| `ignoreHTTPSErrors` | `false` | accept self-signed certificates |
| `viewport` | `1280x800` | `{ width, height }` |
| `routeFiles` | `src/router/**/*.{js,ts}` | roots of the static import graph that maps screen files to routes |
| `srcRoots`, `aliases` | `["src"]`, `{ "@": "src" }` | how imports resolve |
| `staticRoutes` | `{}` | file to routes, for screens the graph cannot reach |
| `routeParams` | `{}` | concrete URL for a parametrised route |
| `routeParamsFile` | none | JSON file of route params the app writes at runtime (e.g. a seeder), relative to the config dir; see below |
| `paramSources` | `{}` | route key to `{ url, pick }`: fill a route's params from a list endpoint when nothing above has them; see below |
| `paramDiscovery` | `"links"` | `links` or `off`: last tier for a route with params nothing else fills; take an id from a link on its parent page; see "Dynamic route params" |
| `sidecars` | `[".visual-proof/sidecars/*.vp"]` | globs (relative to the config dir) of sidecar scenario files; see "Sidecar scenarios" |
| `roles` | `{}` | role name to login email, for `login <role>` in a sidecar (`login default` is `login.email`) |
| `replay` | `{ "enabled": true, "maxFrames": 60, "secondsPerFrame": 1.2, "motion": true }` | the replay video `finish` builds when ffmpeg is on PATH: at most `maxFrames` headlines, paced by `secondsPerFrame`; `motion` records sidecar scenarios as clips for it; see "Replay video" |
| `screenGlobs` | `src/**/*.vue` | files whose changes trigger a capture |
| `ignoreScreenGlobs` | `[]` | files that match `screenGlobs` but are not screens |
| `backendGlobs` | `[]` | backend files; a change re-captures routes already captured this session (as does a screen file with no route); see `backendScope` |
| `backendScope` | `"session"` | `session` or `claim`: what a backend change re-captures. `claim` re-captures the claim screens (and the batch's own routes) instead of every route of the session; see "Claim first" |
| `login` | `{ "type": "none" }` | `http-hook`: `url`, `email`, `tokenHeader`, `tokenFile` |
| `appRoot` | `#app` | element that must have children, else the frame is `blank` |
| `spinnerSelectors` | `[".spinner", "[aria-busy=true]"]` | a visible match marks the frame `loading` |
| `warmupRoutes` | first graph route without unfilled params, else `/` | routes visited before `ready` so Vite compiles and optimizes first; route keys or concrete paths; `[]` disables; see below |
| `warmupBudgetMs` | `60000` | total time the warm-up may take |
| `scrollContainer` | auto-detected | CSS selector of the element that scrolls inside the page |
| `maxCaptureHeight` | `6000` | stills taller than this (CSS px) are cut off here |
| `hideSelectors` | see below | extra selectors hidden (`visibility: hidden`) in stills; added to the defaults |
| `hideSelectorsReplace` | `false` | `true`: `hideSelectors` replaces the defaults instead of extending them |
| `renderCheck` | `"fail"` | `fail`, `warn` or `off`: whether a changed `.vue` file must have rendered; see below |
| `settle` | `{ "networkIdleMs": 250, "maxWaitMs": 5000 }` | when a page counts as loaded: no request in flight for `networkIdleMs`, waiting at most `maxWaitMs`; see "Settle and latency" |
| `pace` | `"fast"` | `fast` skips the page's own waiting (timers, fixed waits, animations) and falls back to `real` when the result is not clean; `real` always waits; see "Fast time" |
| `fixedTime` | none (time is not frozen) | ISO timestamp the page clock is frozen at; see "Flake controls" |
| `maskSelectors` | `[]` | Playwright selectors covered by a solid box in stills |
| `blockHosts` | analytics and trackers, see below | hostname globs the browser cannot reach (replaces the default list; `[]` blocks nothing) |
| `allowHosts` | `[]` | hostname globs exempt from `blockHosts` |
| `maxFrames` | `200` | oldest frames are evicted beyond this; a route's newest frame goes last |
| `finishBudgetMs` | `25000` | time `finish` has for its own work: reading frames, model decisions, the replay video. Waiting for the watcher is not counted (v0.13). Running out while the replay is built only skips the replay |
| `finishWaitMs` | `150000` | how long `finish` waits for the watcher to capture the headlines (impact routes are never waited for). With the default budget, `finish` stays under a 280 s agent shell limit |
| `baseRef` | `main` | branch that `finish` diffs against |
| `decisions` | see "Model decisions" | OpenRouter-backed checks at bounded decision points: `enabled`, `model`, `triage`, `prune`, `verdict`, `captions`, `budgetMs` |
| `focus` | `{ "mode": "claim", "maxImpact": 40, "maxScenarios": 3, "impactConcurrency": <half the cores, 1 to 4> }` | which routes get stills (headlines) and which are only smoke-checked (impact); at most `maxScenarios` scenarios the claim does not name are replayed per batch; `impactConcurrency` (1 to 4) routes are captured side by side; see "Focus: headlines and impact" and "Claim first" |
| `before` | `{ "mode": "warn", "links": ["node_modules", ".env"] }` | before/after pairs from the merge-base frontend: `mode` (`require`, `warn`, `off`), `links`, `viteConfig`, `startTimeoutMs`; see "Before / after" |
| `claimFile` | `<statusDir>/claim.md` | the claim the change should prove (bullet or numbered lines are criteria); relative to the config dir |

### Route params from a seed file

When the ids of a parametrised route only exist after the app seeds its data, point
`routeParamsFile` at a JSON file the seeder writes. Either shape works:

```json
{ "routes": { "/manage/invoices/:id": "/manage/invoices/42" } }
```

```json
{ "/manage/invoices/:id": "/manage/invoices/42" }
```

- Entries from the file override `routeParams` for the same key; other keys merge.
- The file is re-read whenever params are needed (watch batches, `finish`, `doctor`), so a
  file written after the watcher started is picked up without a restart.
- A missing file counts as empty (`doctor` warns `routeParamsFile not found: <path>`).
  Invalid JSON or a wrong shape is an error in `doctor`, a one-line warning in
  `watcher.log`, and a note in the `finish` proof block; `routeParams` from the config
  still apply.
- Values must be strings starting with `/`; others are ignored with a warning.
- `doctor` reports the `params` capability as `seed-file`, `config`, or `none`. It is
  never required.

### Route params from list endpoints

Third tier, after `routeParams` and `routeParamsFile`: for a parametrised route that neither of them
fills, the watcher asks the app for a real id.

```json
{
  "paramSources": {
    "/manage/invoices/:id": { "url": "/api/invoices", "pick": "data.0.id" },
    "/accounts/:id/:tab": { "url": "/api/accounts", "pick": { "id": "0.uuid", "tab": "'invoices'" } }
  }
}
```

- `url` is an app-relative API path (starts with `/`), fetched with the watcher's logged-in browser
  context: the same cookies and `ignoreHTTPSErrors` as captures, re-logging in once on a 401/403.
- `pick` is a dot path into the JSON: object keys and array indexes (`data.0.id`, `0.uuid`). A quoted
  value (`'invoices'`, `"invoices"`) is a literal. A route with one param takes a string; any route
  may take an object of param name to pick, and a route with several params must (all of them, no
  extras). The picked value must be a non-empty string or a finite number, and is URL-encoded into the path.
- Resolved lazily, when a route needs params and `routeParams` / the seed file have none (the
  warm-up does the same for explicit `warmupRoutes` entries). A successful lookup is cached for the
  session; a backend-triggered recapture drops the cache, so a re-seeded database gives the new id.
  A failed lookup is not cached: the next batch tries again.
- A failure (connection error, non-2xx status, body that is not JSON, path that is missing, value
  that is not a string or number) skips that route. The reason is logged as
  `warning: paramSources /api/invoices failed: HTTP 500 (route /manage/invoices/:id)` and kept in
  `status.json` under `paramSources`. If the route then has no frame at HEAD, `finish` fails with the
  `cannot capture <route key>: params unfilled. Tried: ...` failure (see "Dynamic route params") carrying that
  reason; with a frame at HEAD it proves that frame, whichever id it used. A failing source no longer ends the
  search: link discovery gets its turn.
- `doctor` has a `paramTiers` row (never required): how many routes with params each tier covers
  (`session`, `config`, `seed-file`, `list-endpoint`, `discovery`, `uncovered`), and one bounded probe of each source, as the
  logged-in user, when the app answers (`probe /api/invoices -> /manage/invoices/1`). With the app
  down it says the sources were not probed.

## Dynamic route params (v0.8)

A route like `/invoices/:id` is captured only with an id. The sources, first match wins:

1. **session params**, set by the agent with `params set` (below);
2. `routeParamsFile`, written by app seeders (it has always overridden `routeParams`);
3. `routeParams`, in the config;
4. `paramSources`, a list endpoint;
5. **link discovery**, new in v0.8 and on by default (`paramDiscovery: "links"`).

When none fills a route, `finish` fails and says what to do. Nothing in the shared config needs editing for a one-off.

### Session params: `params set | list | clear`

```sh
npx visual-proof params set '/invoices/:id' id=42
npx visual-proof params set '/clubs/:clubId/teams/:teamId' clubId=1 teamId=10
npx visual-proof params list [--json]
npx visual-proof params clear ['/invoices/:id']
```

- `set` validates the route key against the route table (the import graph of `routeFiles` plus the
  `staticRoutes` values) and the values against the pattern. Exit 2 for an unknown key (the message names the
  closest keys, and the route key a concrete path fits), for missing params, for extra ones, for a value that does
  not fit (`:id(\d+)` with `abc`, a `/` in a plain param), a malformed `param=value`, or a repeated param.
  Optional params (`:slug?`) may be left out; a repeatable one (`:path+`) takes `a/b`.
- The values are stored in `session-params.json` in the status dir (`{ version, rev, routes: { <key>: { path, params,
  at } } }`). It is never committed, outranks every other source, and stays until `params clear` (a restarted watcher
  keeps using it, but does not capture it by itself).
- **With the watcher running, `set` captures the route at once**, at the current tree, even when no changed file
  leads to it, so the agent can fix an unfilled-params failure and rerun `finish`. Mechanism: the watcher watches
  `session-params.json`; on a change it queues the routes whose entry changed as a batch (frame `trigger: "params"`),
  marks itself `pending`, and acknowledges the file revision in `status.json` as `sessionParamsRev` once the batch is
  handled. `set` waits for that acknowledgement (up to `--timeout <s>`, default 20), then prints
  `captured /invoices/42: clean (frame f-000012, tree abcd1234)`. Exit 1 when the frame is not clean or no capture
  was confirmed in time (the params stay stored); exit 0 with a note on stderr when no watcher is running.
- `list` prints the session params, the ids discovery found this watcher session (from `param-discovery.json`),
  and the **seed candidates**: routes filled by `session` or `discovered`, the records the app's seeder could create
  so no param step is needed. `--json`: `{ session: [{ routeKey, path, params, at }], discovered: [{ routeKey, path,
  foundOn, at }], seedCandidates: [{ routeKey, route, params, paramsFrom, foundOn? }], files, problems }`.

### Link discovery

For a route nothing else fills, the watcher finds the nearest parent route that is in the route table
(`/invoices/:id` -> `/invoices`, `/clubs/:clubId/teams/:teamId` -> `/clubs/:clubId/teams`), loads it in the
logged-in browser with a fresh page and the normal settle logic, and reads every `a[href]` in DOM order. The first
href that is same-origin, normalised to a path (query, hash, trailing slash and the app's base path dropped) and
fits the route's pattern wins.

- Patterns follow Vue Router: custom regex (`:id(\d+)`), optional (`?`), repeatable (`+`, `*`), params next to
  static text. A route key in the route file may write the backslash as `\\d` (it is decoded). A pattern the
  parser cannot read is not discovered.
- A candidate that is really a more specific route is skipped: `/invoices/create` is not an invoice.
- A parent with params of its own is filled through the same tiers, recursively (so discovery can go through
  `/clubs` -> `/clubs/1/teams` -> `/clubs/1/teams/10`), up to 3 ancestors deep.
- Results are cached per watcher session and dropped by a backend change, like `paramSources`, since a re-seed may
  change the ids. Failures are not cached. The cache is mirrored to `param-discovery.json` (`{ sessionId, routes: {
  <key>: { path, foundOn, at } } }`); the latest outcome per key, including the reason it failed, is in `status.json`
  under `paramDiscovery`.
- Time is bounded by the capture timeouts (30 s navigation, `settle.maxWaitMs`). The frame's `timing` gains
  `discoveryMs`.
- It finds nothing when the list is empty, when rows navigate by click handler (no `href`), or when the route has
  no parent route; the route then stays unfilled. Hash-mode routers (`/#/invoices/1`) are not supported.
- `paramDiscovery: "off"` switches it off; any other value than `links` or `off` is a config error.

Sidecar `goto <route key>` steps use the same chain, session params and discovery included.

### An unfilled route

`finish` fails with one line that names the command, the advice and what each source did:

```
cannot capture /manage/projects/:id: params unfilled. Tried: session: none set; routeParams: no entry; routeParamsFile: not configured; paramSources: not configured; discovery: no link matching /manage/projects/:id on /manage/projects. Fix: npx visual-proof params set '/manage/projects/:id' id=<value>. If no record exists, create one first (e.g. with the app's factories or seeders) and use its id.
```

`finish --json` carries the same in `unfilled: [{ routeKey, params, command, advice, tiers: [{ tier, tried, reason }] }]`.
Without a recorded discovery attempt the discovery reason is `not attempted` (or `not attempted (the watcher is not
running)`); with `paramDiscovery: "off"` it is `off (paramDiscovery: "off")`.

### Provenance and seed candidates

Every frame of a route with params records `paramsFrom`: `session`, `config`, `file`, `source` or `discovered` (and
`paramsFoundOn`, the page whose link gave the id, for `discovered`). `finish` copies both onto each route
(`routes[].paramsFrom`, `routes[].paramsFoundOn`), adds `seedCandidates` (the `session` and `discovered` routes, with
the param values) to its result, and puts one short note in the proof block for each such route
(`/manage/invoices/1: params found by link discovery on /manage/invoices`, or
`...: params set with visual-proof params set`).

## Capture quality

**Warm-up.** A cold Vite dev server compiles pages and optimizes dependencies on first load, which
can take many seconds and reloads the page while it does. After login and before reporting `ready`
the watcher visits the warm-up routes (no stills), loads them again once if Vite reloaded the page,
and logs `warmup: done in <ms> ms (...)`. `status.json` has `state: "starting"` and
`warmup.state: "running"` meanwhile. The warm-up is bounded by `warmupBudgetMs`; any failure is
logged and startup carries on. Saves during the warm-up are queued and captured once `ready`.
`warmupRoutes` entries are route keys (`/invoices/:id`, resolved through `routeParams` and
`routeParamsFile`) or concrete paths; an entry whose params cannot be filled is skipped.

**Full-page stills of inner scroll containers.** Many apps scroll inside their own element while
`html` and `body` stay put, so a plain full-page screenshot ends at the fold. Before the screenshot
the page is prepared: the element that really scrolls (`scrollContainer`, else the largest element
with `overflow-y: auto|scroll` whose overflow is larger than the document's and that covers at
least half the viewport width and a quarter of its height) and its ancestors are set to
`height: auto; max-height: none; overflow: visible` (fixed or absolute ancestors become `relative`),
so the document grows to the content. Sticky headers appear once, at the top. The still keeps the
viewport width and is cut off at `maxCaptureHeight`. The pages are closed afterwards, so nothing is
restored.

**Hidden dev overlays.** These selectors are set to `visibility: hidden !important` (with their
descendants) right before the screenshot; add your own with `hideSelectors` or start from scratch
with `hideSelectorsReplace: true`:

| Selector | What it is |
| --- | --- |
| `#__vue-devtools-container__` | root element of the vite-plugin-vue-devtools overlay (pill, panel, handles) |
| `.vue-devtools__anchor`, `.vue-devtools-frame` | the floating pill and the panel, by class |
| `#vue-devtools-anchor` | the pill's id in older vite-plugin-vue-devtools releases |
| `#__vue-devtools-component-inspector__` | @vue/devtools-kit component-inspector highlight |
| `.vue-inspector-container` | vite-plugin-vue-inspector's floating toggle |

`vite-error-overlay` is never hidden: an error on screen is evidence. Do not hide
`[data-v-inspector]`: vite-plugin-vue-inspector puts that attribute on every element of the app.

## Sidecar scenarios

A route still shows what a page renders on load. An open modal, step 2 of a form or another role's view needs
steps. A sidecar is a short script, one file per scenario (named by its filename), that ends in stills:

```
# .visual-proof/sidecars/refund.vp
goto /manage/invoices/:id
click [data-test=invoice-refund]
wait [data-test=refund-modal]
still refund-modal
```

| Verb | Meaning |
| --- | --- |
| `goto <route key or path>` | load a page. A route key (`/manage/invoices/:id`) is filled through `routeParams`, then `routeParamsFile`, then `paramSources`; a concrete path (`/manage/invoices/1?tab=2`) is used as is. Must start with `/` |
| `click <selector>` | click the first match once it is visible. The rest of the line is the selector, spaces included |
| `fill <selector> <text...>` | fill an input. The selector is the first word, where spaces inside `[...]` or `(...)` do not end it (`[data-test="a b"]`), or a quoted string; the text is the rest of the line, or one quoted string. `""` is empty text |
| `press <key>` | press a key on the page (`Enter`, `Escape`, `Control+A`) |
| `wait <selector \| ms>` | wait until the selector is visible, or sleep `ms` (1 to 30000, `wait 500` or `wait 500ms`) |
| `still <name>` | settle the page and take a still. Names are letters, digits, `.`, `_`, `-`, unique in the file |
| `login <role>` | switch the session to that role's login email (`roles` in the config; `default` is `login.email`). A fresh session: cookies are cleared first |
| `viewport <phone \| tablet \| width height>` | resize the page for the steps after it: `phone` is 375 by 812, `tablet` 768 by 1024, or give a width and height (240 to 3840, `viewport 414 896`). Stills are as wide as the viewport. The next scenario starts at the configured size again. A scenario with a `viewport` step gets stills but no motion clip, since a clip has one size |

Nothing else. Blank lines and lines starting with `#` are skipped (a `#` later in a line belongs to the line:
`click #submit` is an id selector). Quotes use `"..."` or `'...'` with the escapes `\\ \" \' \n \t`. A scenario
needs at least one `still`. Every problem is reported with its line (`refund.vp:3: unknown verb "clik" ...`).

**Running.** Scenarios run in the warm browser context on one fresh page, through the same settle, triage,
overlay hiding, mask and rendered-component machinery as route stills; the page is left as it was after each
still so the scenario goes on. Each `still` is a frame with `route` and `routeKey` `sidecar:<file>#<name>`,
`sourceFile` the sidecar file, and `steps` (the lines run so far). `login <role>` switches the shared session and
the default login is restored afterwards. Waits for a selector are bounded (5 s) and the whole scenario is
bounded (60 s), so a scenario never hangs.

**A failing step** stops the scenario. It becomes an `error` frame for the next `still` that was not reached
(or, when none is left, a frame named `!failed`), showing the page as the step left it, with the reason
`line 3 click [data-test=x]: selector not found`. The other reasons are `selector not visible`,
`invalid selector: ...`, `navigation failed: ...`, `cannot fill <route key>: ... (add routeParams)`,
`unknown role "..."` and `scenario exceeded 60 s`.

**When the watcher replays a scenario:** when its file changes (that scenario only: a sidecar edit never makes a
route frame stale); when a batch touches a screen file that renders one of its `goto` routes (through the import
graph, as for route stills); and, on a backend change or a screen file with no route, when it has run this session
(with `backendScope: "claim"`, only when the claim names one of its stills). It goes through the same serialized
queue and the same tree-hash check as route captures. A scenario with a still the claim names runs right after the
claim's routes, before any other capture (v0.13); a changed one runs with the other headlines; the rest after the
impact routes. A scenario that does not parse is skipped with a `warning: sidecar ...` line in `watcher.log`.

**Trying a scenario (v0.13).** `npx visual-proof sidecar try <file>` replays one scenario now, in a browser of its
own against the running app: no watcher, no commit, no frame record. `goto` route keys are filled from session
params, the seed file and `routeParams`, then from what the watcher filled before. It prints every step with its
line and time, the stills (written to `<scratch>/try/<scenario>-<still>.png`) and a summary, and exits 1 when a
step failed or a still is not clean (0 otherwise; `--json` prints the result):

```
sidecar .visual-proof/sidecars/refund.vp (refund) against http://localhost:5173
  ok   line 2  goto /manage/invoices/:id (812 ms)
  ok   line 3  click [data-test=invoice-refund] (264 ms)
  FAIL line 4  wait [data-test=refund-modal] (5002 ms): selector not found
  skip line 5  still refund-modal
  still refund-modal (step failed): error (line 4 wait [data-test=refund-modal]: selector not found) -> /tmp/.../try/refund-failed.png
failed at .visual-proof/sidecars/refund.vp:4 wait [data-test=refund-modal]: selector not found (2/4 steps passed, 7.1 s)
```

A file that does not parse is reported line by line without starting a browser. The file need not match the
`sidecars` globs, so a scenario can be tried before it is put where the watcher sees it.

**finish.** A sidecar file that exists at HEAD and was touched in the diff, or visits a route that is expected
anyway, becomes expected: each of its stills needs a clean frame at HEAD's tree.

```
sidecar .visual-proof/sidecars/refund.vp still refund-modal: no frame at HEAD
sidecar .visual-proof/sidecars/refund.vp still refund-modal: final frame is error: line 3 click [data-test=x]: selector not found
sidecar .visual-proof/sidecars/refund.vp: final frame is error: line 5 click [x]: selector not found   (a step after the last still)
sidecar .visual-proof/sidecars/refund.vp:3: unknown verb "clik" (the verbs are ...)                    (does not parse)
```

The render check counts sidecar stills: a changed `.vue` file that only mounts after a click passes when a
sidecar still rendered it (`<file> rendered in sidecar <file> still <name>` note). In the proof block the stills
come after the route stills, labeled `sidecar <scenario> / <still>`. `.visual-proof/` is usually gitignored for
the token and the freshness marker, and the scenarios can be ignored with it.

**Gitignored or committed.** Both work. A gitignored scenario is read from disk, so nothing about it is in the PR. It
has no diff, so `finish` expects it when the claim names one of its stills or it visits an expected route; it is a
headline when claimed, or when it was saved in this watcher session. A claimed one is expected even when no changed
file is a screen, so name the still in the claim to be sure it is proven. Its frames record a hash of the scenario
they ran, and stop counting once the file changes. To share scenarios with the team, commit them: `.visual-proof/*`
then `!.visual-proof/sidecars/`. One that is neither committed nor ignored is not expected.

## Replay video

At `finish`, when `ffmpeg` is on PATH, the headlines are put into `replay-<shortTree>.mp4` in the artifact dir: one
scene per headline, in the order of the proof block (the first `replay.maxFrames`, default 60). The video is about
the change, not the session: a screen shows once, as it is at HEAD, however often the watcher captured it (v0.14;
until then the replay was every frame of the session in the order captured).

**A scene.** What a screen shows depends on its merge-base still (see "Before / after"):

| The screen has | The scene |
| --- | --- |
| a before still that differs | `BEFORE` for `replay.secondsPerFrame` (default 1.2 s), then `AFTER` for one and a half times that, both on the same part of the page; a small change gets `AFTER 2x`, a closer look, for another `secondsPerFrame` |
| a before still with no pixel changed | one shot of the top of the page, marked `NO VISIBLE CHANGE` |
| no before still (a new screen, `before` not run, or a before frame that is not clean) | one shot of the top of the page, marked `NEW` |
| a recorded sidecar run | its motion clip (below); a still of it that differs from its before still comes again after the clip, as a pair |

**The part that changed.** The two stills are laid over each other and compared at a quarter of their size (a
one-pixel rendering wobble averages out). The picture is the page at full size, the width of the viewport and its
height around the change: nothing is scaled down to fit, so a change far down a long page is as readable as one at
the top. The change is ringed and the rest dimmed a little, in the before shot too, so the eye is in the right place
when the picture flips. A change that pushes the rest of the page down marks everything below it; then the picture
starts where the change starts and nothing is ringed. Rows only one still has (the page got longer or shorter) count
as the change only when nothing else differs.

**The bar.** Under the picture, drawn by ffmpeg (`drawtext`): which screen this is and its place (`2/5
/facilities/3` or `2/5  sidecar booking / open`), under it what the change should show there (the screen's line in
the claim, else its caption), and at the right end the badge. The video ends on a card with the number of screens
and what the impact smoke check came to. Text is ASCII (typographic quotes and dashes are replaced) and cut to the
width.

H.264, `yuv420p`, `faststart`, the viewport's size plus the 64 px bar, 10 fps (25 with motion clips), so it plays
inline in a PR. The proof block links it with a plain markdown link to the absolute path, like the stills:
`[Replay](/opt/cursor/artifacts/replay-1a2b3c4d.mp4) · 3 screen(s), 9 s`. `finish --json` has it as `replay`:
`screens`, `changed` (screens whose stills differ), `frames` (shots), `seconds`, `clips`, `captions`, `ms`.

It only ever adds a note, never a failure: `replay skipped: ffmpeg not found`; `replay built without captions:
...` when ffmpeg has no `drawtext` filter or no font (Homebrew's default `ffmpeg` has none; `ffmpeg-full` does):
the video then has no bar, no badges and no closing card, only the pictures and the ring; `replay skipped: ...`
when there is no libx264, no headline with a still, or the build does not fit in what is left of `finishBudgetMs`
(ffmpeg is killed when it overruns), or the budget runs out while it is built (`replay skipped: the finish budget of
25000 ms ran out while it was being built`: the proof block is already complete, and passes without the video);
`replay failed: <ffmpeg's last line>`. It is built only when the proof has no
failures. `replay.enabled: false` turns it off. `replay.maxHeight` is no longer used (the canvas is the viewport)
and is ignored. `doctor` has a `sidecars` row (scenarios found, parse errors) and a `replay` row (ffmpeg found,
version, drawtext).

### Motion clips (v0.9)

With `replay.motion` (on by default) the watcher records every sidecar scenario as it runs, and the replay shows
the flow itself instead of only the stills it ends in: a drawn cursor glides to what each `click` and `fill`
targets, a ring marks the click, `fill` values are typed a character at a time, and the page reacts as it would
for a person. Each `still` holds for `replay.secondsPerFrame`, and the clip ends on one more hold. Route
captures have no interaction to show and stay stills between the clips.

How it is recorded: Chromium's screencast of the scenario's own page, in the warm context (the login, blocked
hosts and `fixedTime` are unchanged). The page drops `reducedMotion` so the app's own transitions show. What the
stills hide stays hidden for the whole clip (dev overlays), and `maskSelectors` that are plain CSS get the same
magenta box (Playwright-only ones such as `text=...` cannot be applied there; the watcher logs them once). While
a still is taken (overlays hidden, scrollers grown, the full-page screenshot) the frames are dropped and that
time is cut from the clip, so the viewer never sees the page being prepared. Stills never show the cursor.

What changes in the run: the pacing (short glides and typing, under a second per step; since v0.15 the rest after
each action is added to the clip only, the scenario does not wait for it),
and how a `fill` gets its value: the field is focused and typed into, and when typing does not end in the value
(masked or date inputs) a plain fill finishes it, so the page ends where a fill would leave it. `click` is still
Playwright's click, after the glide.

Clips live in the scratch dir (`clips/<id>/`: the JPEGs and a `manifest.json`), are pointed to by the stills of
the run (`clip` on the frame), and go when the last frame using them is evicted. At `finish` the clip of each
headline scenario's run at HEAD and each run of shots is encoded at 25 fps on the same canvas, and the parts are
joined without re-encoding. The clip's bar names the scenario and the step being run (`2/5  sidecar booking`, then
`click [data-test=next]`). The clip stands for the scenario's stills: it ends on them, so they are not shown again,
except one that differs from its before still, which follows as a before/after pair. When clips would add up to
more than 120 s the first ones play and later scenarios show as their stills. The proof block line says how many:
`· 4 screen(s), 21.3 s, 2 motion clip(s)`. When the motion encode would not fit the finish budget the replay is
built from stills, with the note `replay shows stills only: ...`. Without an ffmpeg that has libx264 the watcher
does not record at all (it logs `motion clips off: ...`). `replay.motion: false` brings back the stills-only replay
and the unpaced runs.

## Rendered-component check

A clean still can still miss the change: the route loads, but the changed component sits behind a
`v-if`, or the seeded data does not reach it. At capture time the watcher reads the mounted
Vue 3 component tree (`<appRoot>.__vue_app__`, through `subTree`, children, Suspense, KeepAlive and
Teleport) and stores each component's `__file` (set by `@vitejs/plugin-vue` in dev), made
repo-relative, as `renderedFiles` on the frame (at most 2000). With no Vue 3 app or no `__file`
(production build, non-Vue app) it stores `null`.

`finish` then requires, for each changed `.vue` screen file that resolved to routes, at least one
of those routes to have a clean headline frame whose `renderedFiles` contains it (a parent or
layout in the tree counts). Otherwise it fails:

```
src/components/Foo.vue never rendered on /foo; seed the state that shows it (RecordsVisualProofRoutes) or add it to ignoreScreenGlobs
```

A file that rendered on some routes but not others gets a note. Frames with `renderedFiles: null`
(or frames from older versions) skip the check with a note. `renderCheck: "warn"` turns the failure
into a note, `"off"` disables the check and the capture-time walk. Since v0.15 a component that is mounted but hidden everywhere
(`display: none`, `visibility: hidden`, such as a closed panel kept in the page) does not count as rendered: open it in
a sidecar scenario. `doctor` reports the mode as
the `renderCheck` capability.

## Flake controls

Everything here is opt-in or conservative by default, because each one changes what the still shows.

**Fixed clock.** `fixedTime` (ISO, e.g. `"2026-01-15T09:00:00Z"`) freezes `Date.now()` and `new Date()` in
every page, from before the first script runs, with Playwright's `clock.setFixedTime`; timers and
animation frames keep running. It is off by default: relative dates ("3 days ago") are part of what
you may want to see. A Playwright without the clock API (older than 1.45, below this package's
peer floor) logs `fixedTime ignored` once and carries on.

**Masks.** `maskSelectors` are Playwright selectors (CSS, `text=...`, ...); each match is covered by a
solid magenta box in the still. The element keeps taking part in the layout, so nothing moves. A
selector that matches nothing is ignored; one Playwright cannot parse is logged once and skipped.

**Third-party blocking.** Blocked hosts do not resolve in the capture browser, so late trackers cannot
change a still or add noise. (Since v0.15; before, and still behind an HTTP proxy, requests are intercepted, which
switches the browser's cache off and downloads every module of the app again for each capture.) Chromium's resulting
"Failed to load resource" line is not counted as a console error. (A script that depends on the blocked one can
still throw its own error, which does count.) The default `blockHosts` is analytics and trackers only:

```
*.google-analytics.com  *.googletagmanager.com  *.posthog.com  *.segment.io
*.hotjar.com            *.intercom.io           *.sentry.io
```

Stripe, maps, fonts and CDNs are deliberately not blocked: they shape the layout. Globs match the
hostname: `*` is any run of characters, and `*.example.com` also matches `example.com`. The app's own
hosts (`appUrl`, `viteUrl`) are never blocked. To block more, list the defaults you want plus the new
hosts (a configured `blockHosts` replaces the defaults):

```json
{
  "blockHosts": ["*.google-analytics.com", "*.googletagmanager.com", "*.sentry.io", "js.stripe.com", "maps.googleapis.com"],
  "allowHosts": ["browser.sentry.io"]
}
```

`allowHosts` carves exceptions out of the list; `"blockHosts": ["*"]` with an `allowHosts` list blocks
everything but the app and the listed hosts; `"blockHosts": []` blocks nothing.

## Console noise

`console.ignore` rules apply wherever browser console errors are collected, including watcher captures and
sidecar replays in separate processes. No `NODE_OPTIONS` preload is needed. Each rule has a JavaScript regex
string `message` and an optional regex string `sourceUrl` matching Playwright's console source location:

```json
{
  "console": {
    "ignore": [{ "message": "^Known vendor warning", "sourceUrl": "^https://cdn\\.example\\.com/" }],
    "ignoreThirdPartyCsp": true
  }
}
```

By default only third-party inline-style CSP violations with a known HTTP(S) source outside `appUrl`'s origin
are ignored. Errors from the app origin, unknown sources, CSP script violations and uncaught page exceptions
remain failures. Set `console.ignoreThirdPartyCsp: false` to disable the built-in rule. Additional rules should
match specific known noise; no new console config is required for community-management's third-party CSP noise.

## Settle and latency

A page counts as loaded when `load` has fired, no request has been in flight for `settle.networkIdleMs`
(default 250), fonts are ready and two frames have painted. `settle.maxWaitMs` (default 5000) caps the
wait for a page that never goes quiet (long polling, event streams). The same window is used again
after the page was grown for a full-page still, capped at 1.5 s.

The window dominates the save-to-still time. Measured on the fixture (`test/integration/settle-bench.test.ts`,
5 warm samples each, median save-to-still): 500 ms, 955 ms; 250 ms, 708 ms; 150 ms, 598 ms, with no
non-clean capture at any of them. The default is 250. An app that chains requests with a gap longer
than that (a debounced search, a fetch started from a timer) can settle too early: raise
`networkIdleMs` for it. A page caught mid-load shows a spinner or a blank root and fails `finish` as
`loading` or `blank`; content that is simply not there yet cannot be told apart, so prefer the longer
window when in doubt.

Every frame record carries `timing: { settleMs, screenshotMs }` (see the brief) to show where a slow
capture spent its time. Since v0.13 a frame that waited the whole `settle.maxWaitMs` also has
`settleCapped: true`, and the log says once per distinct set of requests what was still in flight:
`capture <url>: the network was still busy after settle.maxWaitMs (5000 ms); in flight: GET api.example.test/notifications/poll`.
That is the usual reason a route takes many seconds: every capture of such a page pays the whole window.
Block a poll's host (`blockHosts`) or lower `settle.maxWaitMs` for it. Event streams (`EventSource`) never
finish and no longer count as loading.

**Where a capture's time goes (v0.13).** One capture on the 200-route fixture, alone: 444 ms, of which
the network-idle window 236, navigation to `load` 114, the screenshot 41, opening the page 31, fonts and two
frames 14; reading the DOM, the rendered-component walk and preparing the page 1 to 2 ms each. Most of it is
waiting, so impact routes are captured side by side. Save of a component shared by 200 routes, the claim
screen plus 40 impact routes (`scripts/bench-impact.sh`, `test/integration/impact-bench.test.ts`, median of 3
saves on a 10-core machine):

| | claim screen captured after the save | whole batch |
| --- | --- | --- |
| v0.12 (one at a time, frames recorded at the end of the batch) | 18.2 s | 18.2 s |
| v0.13, `impactConcurrency` 1 | 0.7 s | 18.4 s |
| v0.13, 2 | 0.7 s | 9.6 s |
| v0.13, 3 | 0.7 s | 7.8 s |
| v0.13, 4 (the default on this machine) | 0.7 s | 6.5 s |

Set `focus.impactConcurrency: 1` for an app that rotates a session or CSRF cookie on every page load: side-by-side
pages share one cookie jar. Past 4 the dev server becomes the bottleneck (every navigation asks Vite for the app's whole module graph) and
screenshots slow down: 6 measured 5.7 s with the screenshot time doubled. On a real app every page also loads the
backend, so the cap stays at 4, and the default is half the cores so a small agent VM keeps room for the dev server
and the backend.

Environment: `VISUAL_PROOF_STATUS_DIR` (default `/tmp/cursor/visual-proof`),
`VISUAL_PROOF_ARTIFACT_DIR` (default `/opt/cursor/artifacts`), `VISUAL_PROOF_SCRATCH_DIR`,
`VISUAL_PROOF_APP_URL`, `VISUAL_PROOF_VITE_URL`.

## Focus: headlines and impact (v0.11)

A change to a shared component reaches every route that imports it, often hundreds. Proof is about the change, not
the import graph, so `finish` splits the routes:

- **Headlines** get a still (and a before/after pair, below) in the proof block and the self-review table: the
  screens the claim names (`<route>: <what must be visible>` or `sidecar <name> / <still>` lines), routes whose own
  page component or layout changed, and the stills of sidecar scenarios the branch touched.
- **Impact routes** are every other route the change reaches. They are smoke-checked, never shown: one summary line,
  plus a folded list of the ones that were not clean or have no frame. An impact route fails `finish` only when it is
  not clean *and* a changed file rendered on it (`renderedFiles`) *and* it was clean at the merge-base (or there is no
  merge-base frame yet; `visual-proof before` captures up to 10 such routes, and one that fails there too becomes a
  note). Unfilled params, pages broken for unrelated reasons and anything not captured are counted, not failures.

When nothing qualifies as a headline (no claim screen matched, no page changed, no sidecar touched), every route is a
headline as before, with a note saying to name the screens in the claim; when some of them have no frame, a hint
says the same and gives the claim file's path. `focus.mode: "all"` turns focus off.

The watcher follows the same split: claim screens are captured (and reported) first, then changed pages, then at
most `focus.maxImpact` (default 40) impact routes per batch; the rest are logged as not captured. See "Claim first". Since v0.12 the cap
holds before the claim exists too (agents often write it after their first save, and a shared component could
otherwise queue hundreds of routes): only changed pages are headlines then, and the watcher logs once
`focus: no claim screens yet (<claim path>); capturing changed pages first and at most N other routes`.

The watcher also watches the claim file. When it names a screen it did not name before, the claim screens without a
clean frame at the current tree are captured (trigger `claim`): a route key (`/facilities/:id`, filled through the
params chain), a concrete path (`/facilities/3`) or a `sidecar <name> / <still>` line, whose scenario is replayed.
Screens that already have a clean frame (at the current tree, or an earlier one nothing changed since can reach) are
not captured again, and an edit that names no new screen captures nothing.

## Claim first (v0.13)

Agents waited on captures that decided nothing: a shared component reaches hundreds of routes, the watcher captured
the whole batch, and `ready` and `finish` waited for all of it. Since v0.13 the claim screens go first and are
reported as soon as they are captured.

**Order.** A batch is captured in rounds, and a round's frames are recorded as soon as it ends. The claimed routes are
the first round, then each sidecar scenario with a still the claim names is a round of its own. They start before the
rest of the batch is even worked out (v0.15): route pruning and filling other routes' params come later. Then come the other headlines (changed pages, `params set`
routes, changed sidecars), then the impact routes and the scenarios replayed for them, at most `focus.maxScenarios` (default 3)
of those per batch, without a recording: a shared component can reach more than a hundred scenarios of many seconds
each. Routes run `focus.impactConcurrency` at a time (default: half the machine's cores, 1 to 4) as pages of one
browser context; scenarios run as many at a time, each in its own session (v0.16), and never next to a route.

**Preemption.** What the claim does not name stops between captures as soon as new work is queued (a save, a claim that names a
new screen, a claim request). What it did not start goes to the next batch, which captures its own claim screens
first. A claimed capture is put off only when the new save changes what it shows; a scenario then stops at its
next step instead of running to the end (v0.15). Nothing is lost; the log says
`preempted: N capture(s) of this batch moved behind new work (claim screens first)`.

**`ready --claim`** (also `status --wait --claim`) returns once every screen the claim names has a clean frame that
stands at the current tree: one at that tree, or an earlier clean one that nothing changed since can reach (the
rules `finish` carries frames by). Impact routes and later batches do not matter. It first writes
`claim-request.json`, which makes the watcher look at the claim screens at once (capturing those without such a
frame ahead of anything else), and it only trusts an answer given after that request, with no file event since, so
a save made just before it is accounted for. It fails fast, with the reason on stderr, when the claim names no
screens, a claim screen's frame is not clean, its params are unfilled, the freshness marker is missing, or the
watcher is older than v0.13. On a timeout it says what is outstanding:

```
visual-proof status: not ready: not ready after 300 s: claim: 1/2 captured (/facilities/:id queued); impact: 31 queued (status: ..., log: ...)
```

Plain `ready` names the outstanding work the same way when it times out.

**Claim status.** `status.json` has a `claim` object, kept current by the watcher:

```json
{
  "claim": {
    "file": "/tmp/cursor/visual-proof/claim.md",
    "tree": "4be5…", "current": true, "ready": false, "total": 2, "captured": 1, "request": 1760530000000,
    "screens": [
      { "screen": "/facilities/:id", "kind": "route", "target": "/facilities/3", "state": "clean", "frameId": "f-41" },
      { "screen": "sidecar booking / open", "kind": "sidecar", "target": ".visual-proof/sidecars/booking.vp", "state": "queued" },
      { "screen": "Note", "kind": "unmatched", "state": "unmatched" }
    ]
  },
  "remaining": { "claim": 1, "headline": 0, "impact": 31 }
}
```

`state` is `clean`, `carried` (an earlier clean frame stands), `not-clean`, `queued`, `missing`, `unfilled` (a route
key nothing fills) or `unmatched` (a claim line that names neither a route nor a sidecar still; not waited on).
`current` turns false at the first file event after `tree` was hashed. `remaining` counts what is left of the batch
being captured, by tier.

**`finish`** waits only for the headlines, never for impact routes, and a headline whose earlier frame carries to
HEAD is not waited for either. It writes a claim request that lists the headlines without a frame, so those jump ahead
of whatever the watcher is busy with; an idle watcher is asked too when the working tree is what HEAD has. The watcher
says in `status.json` how much of what was asked for can still arrive (`askedLeft`): at 0 `finish` stops waiting, so a
route that cannot be opened is reported at once, not after the full wait (v0.15). The wait is bounded by `finishWaitMs` (default 150 s), and it does not eat
`finishBudgetMs` (default 25 s), which is for `finish`'s own work: reading frames, decisions, the replay video. When
the wait runs out, the failure names what was missing:
`capture still in progress after 150.0 s (waiting for /facilities/3; claim: 0/1 captured; impact: 31 queued)`.
`finish --hook` waits at most `finishBudgetMs`.

**`backendScope: "claim"`.** A backend change re-captures every route and sidecar captured this session, because any
page may show the data. With `"claim"` it re-captures the claim screens (forced, even when their frames look clean:
a gitignored backend file does not change the tree) plus the routes of the batch itself. Until the claim names
screens it behaves like `"session"`, and says so in the log. At `finish` the impact routes it skipped are listed as
`not re-captured after the backend change (backendScope "claim")`, not as failures. Use it when `backendGlobs`
includes generated or broad files (`lang/**`).

**What the proof says it does not show (v0.15).** A route the claim names needs a frame even when the diff does not
lead to it; one the app does not have, or a `sidecar ...` line that matches no scenario, is a failure. Other claim lines
that match nothing are a note. A route that redirected is marked with where it ended, and a redirect to a login page is
an error whatever the login type. Console errors that the merge-base frame of the same headline logged too are a note,
not a failure (it needs a before frame, and nothing else may be wrong with the page). Changed files that routes import
but `screenGlobs` leaves out are named in a note, since nothing was captured for them.

## Fast time (v0.16)

A scenario spends most of its time waiting for clocks rather than for work: `wait 1000` steps, a quiet window after every
action, debounces, transitions. With `pace: "fast"` (the default) the page's clock jumps to its next timer instead. One
save under eight claimed 20-step scenarios on the fixture app (`test/integration/scenario-bench.test.ts`, 10-core
machine) took 6.2 to 7.0 s instead of 98.6 s, with byte-identical stills.

- **Nothing real is skipped.** Every step runs, against the real backend. Time never jumps while a request is in flight.
- **A result that is not clean is not believed.** A failed step, an error, a spinner or a blank page in fast time is run
  again at real pace, and that result counts. If the fast run had written to the backend, that write happens twice
  this once; from then on the scenario goes straight to real pace until the watcher restarts.
- **After a write, waits are real.** When a click, fill or key press sends anything but GET, HEAD or OPTIONS, the
  `wait <ms>` steps before the next action take their full time: they may be for a queued job.
- **Scenarios run side by side**, `focus.impactConcurrency` at a time, each with its own session. One that wrote to the
  backend runs by itself from then on, and those that ran beside it run again.
- Clips are recorded in the same run: the time skipped is shown as a rest, and the cursor takes fewer steps.

What it cannot see: a result that arrives by itself without a request (a WebSocket push, a worker) and looks clean before
it does. Name what to wait for (`wait .selector`), which waits up to the step timeout in page time only, or set
`pace: "real"`. `fixedTime` also turns it off, since a debounce that compares times never fires while the clock stands still.

## Before / after (v0.11)

A still of the change is easier to judge next to the same screen without it. `npx visual-proof before` (after
committing, with the app running) captures every headline again with the frontend at the merge-base of `baseRef` and
HEAD:

1. a git worktree at the merge-base in the scratch dir (reused next time), with `before.links` (default `node_modules`
   and `.env`) symlinked from the checkout;
2. its own Vite on a free port, from the app's Vite config (`before.viteConfig`, else the first `vite.config.*`),
   with HMR off and `server.origin` set to `viteUrl`, so module URLs match the running app's;
3. a browser whose requests to `viteUrl`'s host are answered by that server (the login hook excepted), against the
   same backend, data and login. Sidecar stills replay the scenario as it is at HEAD (on disk when gitignored).

Frames go to their own timeline keyed by the merge-base tree; a sidecar's before frame also records a hash of the
scenario, so an edited scenario needs a new `before`. `finish` then shows each headline as a two-column
Before | After table (the before image's alt is `<label> (before)`), and with decisions on asks the model whether the
after shows the claim line where the before did not (advisory; see "Model decisions").

A headline without a before frame is a note (`before.mode: "warn"`, the default) or a failure (`"require"`).
`"off"` shows no before column. A before frame that shows an error is still shown: the screen may not have existed
yet. Exit codes: 0 every headline captured, 1 one could not be, 3 setup (no merge-base, no Vite config).

**Before the edits (v0.13).** `npx visual-proof before --claim` captures the screens the claim names (route lines,
and the scenarios of `sidecar <name> / <still>` lines) instead of the headlines of the diff, so it works with an
empty diff, before any commit. Write the claim, start it in the background, and code meanwhile: it is off the
critical path. A screen that already has a clean before frame at the merge-base tree is not captured again (by `before
--claim` or by `before`; the merge-base does not move with your commits), and when all of them have one no server is
started (`before /a at merge-base 1a2b3c4d: clean (captured earlier)`). A before frame that is not clean (an error, a
blank page captured while the merge-base Vite was cold, a sidecar whose step failed) is taken again on the next run,
so rerunning `before` is the way to retry it. Sidecars are replayed as committed; a gitignored one is replayed as it is
on disk; any other uncommitted one is skipped with a note, or replayed from disk with `--working-tree-sidecars`. A claim line
that names neither a route nor a sidecar still is noted. Because it does not diff anything, it is also the way to
capture before frames on a branch with no commits of its own yet.

## Commands

```sh
npx visual-proof doctor     # check browser, trigger, HMR barrier, login, routes, param tiers, decisions, sidecars, replay
npx visual-proof start      # start the watcher (reattaches if running); prints status JSON
npx visual-proof status     # status JSON; a dead watcher is reported as stale
npx visual-proof status --wait [--timeout <s>]   # block until ready (alias: npx visual-proof ready)
npx visual-proof ready --claim [--timeout <s>]   # block until the claim screens are captured, not the impact routes
npx visual-proof before     # capture the headlines with the frontend at the merge-base (before/after pairs)
npx visual-proof before --claim [--working-tree-sidecars]   # the claim screens at the merge-base, before any edit
npx visual-proof finish     # after committing: write the proof block, print its path
npx visual-proof params set '<routeKey>' key=value ...   # use these route params now (captures at once); also: params list, params clear
npx visual-proof sidecar try <file>   # replay one sidecar scenario now: each step's pass/fail, the stills, the time
npx visual-proof classify [paths...]  # do these files (default: the branch's changes) need proof, and which screens
npx visual-proof stop
npx visual-proof watch      # run the watcher in the foreground
```

Options: `--config <path>`, `--json` (finish, before, doctor, params list, classify, sidecar try), `--normalize` (doctor --json), `--probe-decisions` (doctor), `--hook` (finish: quiet,
time-capped, always exits 0), `--wait` and `--timeout <s>` (status; params set), `--claim` (status --wait, ready,
before), `--working-tree-sidecars` (before). Run `npx visual-proof --help` for details.

A run that keeps proof off the critical path:

```sh
npx visual-proof start
echo '- /facilities/:id: the booking calendar shows the new legend' > /tmp/cursor/visual-proof/claim.md
npx visual-proof before --claim &       # the claim screens at the merge-base, while you code
# ... edit, save ...
npx visual-proof ready --claim          # seconds after the save, whatever the impact routes are doing
git commit -am '...' && npx visual-proof finish
```

**`classify`** says whether files need visual proof, by the rules the watcher and `finish` use (`screenGlobs` minus
`ignoreScreenGlobs`, `backendGlobs`, `sidecars`), and which screens each one reaches through the import graph (route
keys; `sidecar <name> / <still>` for a scenario file). Without paths it classifies the files changed on the branch,
as `finish` would diff them. A PR gate can use it instead of keeping its own copy of the rules:

```
$ npx visual-proof classify src/components/FormDatePickerBase.vue lang/en-CA.json docs/notes.md
src/components/FormDatePickerBase.vue  screen         -> /bookings, /bookings/:id, /events, /events/:id, /facilities, /facilities/:id (+236 more)
lang/en-CA.json                        backend        -> any page (the routes captured this session)
docs/notes.md                          none
needs proof: yes (1 screen, 1 backend, 0 sidecar file(s); 242 screen(s) reached)
```

`--json` prints `{ needsProof, files: [{ path, kinds, screens, unmapped }], screens, backend, range }`; a screen file
no route renders has `unmapped: true` (`finish` fails on it). It always exits 0 (3 on a bad config).

`finish --hook` is meant for a pre-push hook, which runs seconds after the commit, often while the watcher is still
capturing it. When the watcher is capturing or has a batch pending (or the budget ran out waiting for it), the hook
prints one line, `visual-proof: capture in progress (N routes queued); run \`npx visual-proof finish\` once the
watcher is idle`, instead of the failures, and `watcher.log` gets no `finish failure` lines for that run. Without
`--hook` nothing changes.

`doctor --json --normalize` prints the report with everything that varies between runs and machines
replaced: `at` becomes `<timestamp>`; the repo, status, scratch and artifact dirs, the temp dir and the home
dir become `<repo>`, `<status-dir>`, `<scratch-dir>`, `<artifact-dir>`, `<tmp>`, `<home>`; ports after a host
become `<port>`; 7 to 40 hex digits become `<hash>`; `123 ms` becomes `<n> ms`; `Chromium 130.0.1`
becomes `Chromium <version>`. Check the output into your repo as a golden file and diff it in CI. (The
`doctor.json` on disk keeps the real values.)

`start` returns once the watcher is `ready`, or after 15 s if it is still warming up (status
`starting`, `warmup.state: "running"`). To block until the first capture can be trusted, run
`status --wait` (or `ready`): it exits 0 when the state is `ready` with `pending: false`, and 1
with a one-line reason on stderr (plus the `status.json` and `watcher.log` paths) when the state is
`error`, the watcher died or was stopped, or `--timeout` (default 300 s) passed; on a timeout the
reason says what is still queued. stdout is always the status JSON. To wait for the claim screens
only, use `ready --claim` (see "Claim first").

| Exit | Meaning |
| --- | --- |
| 0 | ok (`finish`: every changed screen has a clean frame at HEAD, or none changed) |
| 1 | `finish`: proof failures; `params set`: the capture was not clean or not confirmed; `doctor`: browser or trigger missing; `status --wait` / `ready`: not ready; `sidecar try`: a step failed or a still is not clean |
| 2 | usage error |
| 3 | setup or config error (invalid config, not a git repo, watcher cannot start) |
| 4 | internal error |

`finish` carries an earlier frame forward only when nothing it depends on has changed since (edit page A, then page
B, then commit: A keeps its frame from before B's edit). The frame's tree is diffed with HEAD's; the frame goes
stale when a changed file is a backend file (`backendGlobs`), a route file (`routeFiles`), a screen file no route
renders, a screen file on one of the frame's routes, a component the frame rendered, or (for a sidecar still) its own
sidecar file. Docs, tests and config do not. A stale frame fails as before, naming the file
(`no frame at HEAD for /a (the last clean frame, at tree 1a2b3c4d, is stale: src/shared/S.vue changed since)`); a
carried one is noted (`/a carried forward from tree 1a2b3c4d: ...`) and listed as `carriedFrom` in `finish --json`.
It never falls back to an earlier clean frame behind a newer one that is not clean.

A changed screen file that maps to no route still fails `finish` (add `staticRoutes` or
`ignoreScreenGlobs`); one the branch deleted is skipped with a note (nothing can render it). The watcher
re-captures every route captured this session when an unmapped file changes, exactly as for a backend change, so the other frames stay at HEAD. The diff anchor
(`anchor` in `status.json`, the commit `finish` diffs from when the base ref gives nothing) is kept
in `anchors.json` keyed by repo root and branch: a restarted watcher on the same branch reuses the
earliest anchor while it is still an ancestor of HEAD and less than 24 h old, otherwise it starts
over from HEAD.

### Changes during a capture

A batch hashes the working tree before and after capturing. Until v0.11 any difference, or any file event while it
captured, threw the whole batch away and queued it again, so ordinary activity during a long batch (the next edit, a
commit, a hook reformatting files) could discard hundreds of frames. Since v0.12 the watcher decides per frame, with
the rules `finish` carries frames forward by: the files that changed (the diff between the two trees, plus every file
with an event during the capture, so a save reverted before the second hash still counts) are checked against what
each frame depends on, and a frame goes only when one of them can have changed it. A sidecar run is kept or dropped
as a whole. Kept frames are recorded at the tree after the capture (nothing they show differs between the two), only
the dropped routes and scenarios are queued again (waiting on the HMR barrier for the screen files that changed), and
the log says `kept N frame(s), discarded M: <why>; stale: /a (src/pages/A.vue)`. When this cannot be established (no
import graph, git cannot compare the trees, a trigger that only counts events) the whole batch is discarded and
re-queued as before. Either way a batch is re-queued at most twice (`giving up after repeated changes`). What was
given up on, and a batch refused for a stale freshness marker, is not dropped: the next save (even one that writes
the same bytes) or the next claim request from `finish` or `ready --claim` queues it again, logged as
`<why>: capturing again what was given up on (/a, ...)`.

**Saves that change nothing (v0.13).** The watcher compares content, not events. It knows every watched file's git
blob id from the tree it started at, and remembers the content of each file at its last event; a write that leaves
a file as it was (a `touch`, an amend or a pre-commit hook that rewrites the same bytes, regenerating
`lang/en-CA.json` to what it already held) is not an event at all: it starts no batch, makes no frame stale, and is
logged as `ignored: lang/en-CA.json written with the same content (nothing to capture)`. The content is read when the event is
handled, so a save and its revert that both land before that are seen as no change, like the file as it ended up. A file the starting tree
does not have (a gitignored one) counts on its first event and is remembered from then on. Files over 16 MB are not
hashed and always count. The files the branch changed (against `baseRef`, plus uncommitted ones) are left out of the
starting content: a restarted watcher has lost what was pending, so the first save of each after it starts counts
even with the same bytes, and a supervisor that re-saves the branch's changed files after a restart gets them
captured again.

**Sidecar edits (v0.13).** A sidecar file only ever makes its own run stale: a change during a capture that touched
only sidecar files keeps every route frame even when there is no import graph, and a sidecar edit (or amend) replays
that scenario and nothing else.

## Files written

In the status dir:

- `daemon.pid`, `status.json` (state, warm-up, pending work, `queue` (routes and scenarios in the batch being captured), `remaining` (what is left of it, by tier), `claim` (claim readiness per claim screen), `repoDir`, anchor, last error, last finish)
- `claim-request.json` (written by `ready --claim` and `finish`: capture the claim screens first)
- `anchors.json` (the diff anchor per repo root and branch; survives daemon restarts, entries expire after 24 h)
- `watcher.log` (one line per event)
- `doctor.json` (last doctor report)
- `session-params.json` (route params set with `params set`; never committed) and `param-discovery.json` (ids link discovery found this watcher session)
- `decisions-cache.json` (route pruning decisions per file content, shared by the watcher and `finish`)
- `proof-block.md` (written by `finish` on every outcome)
- `scratch/index.jsonl` (one frame record per line, with `timing`) and `scratch/frames/<id>.png`
- `scratch/try/<scenario>-<still>.png` (the stills of the last `sidecar try` of each scenario)

Headline stills are copied to the artifact dir as `<route-slug>-<shortTree>.png` (sidecar stills as
`sidecar-<scenario>-<still>-<shortTree>.png`), and the replay video as `replay-<shortTree>.mp4`.

## Agent self-review

`finish` appends an **Agent self-review** table to `proof-block.md`, one row per still:

| Screen | Expected | Seen | PASS/FAIL |
| --- | --- | --- | --- |
| `/reports` | the totals card is visible | _TODO_ | _TODO_ |

`Screen` comes from the still. `Expected` comes from per-screen expectation lines in `claim.md`, written as
`<screen>: <what must be visible>` (a leading bullet or number is fine; `<screen>` is the route, or `sidecar <scenario> / <still>`,
`<scenario> / <still>` or just `<still>` for sidecar stills); it is blank when no line matches. `Seen` and `PASS/FAIL` are
placeholders (`_TODO_`).

**Before the proof block goes into a PR, the agent must open every still with its image tool**, then replace each
`_TODO_` with what it actually saw and `PASS` or `FAIL`. Do not fill the table from the captions, the image check
or the expectations alone; a row that was not looked at stays `_TODO_`.

## Model decisions (A4)

Fast typed-answer model calls at a few bounded decision points, never navigation. They need an OpenRouter key:
`OPENROUTER_API_KEY` in the environment, or in a `.env` file next to the config. **Without a key nothing changes:**
the DOM heuristics are all there is, and `doctor` says `heuristics-only`. Both models are served by OpenRouter's
Decisions API (`POST https://openrouter.ai/api/alpha/decisions`): questions of type `choice`, `noul` (probability
of yes) or `score` against one state, answered in parallel, with no free text. A request has an 8 s timeout and one
retry on 429/5xx (honoring `retry-after`); the key never appears in logs, notes or the proof block.

```json
{
  "decisions": {
    "enabled": true,
    "model": "typesafe/jev-1.13",
    "triage": "warn",
    "prune": { "above": 6, "keep": 4 },
    "verdict": true,
    "captions": true,
    "budgetMs": 20000
  },
  "claimFile": "docs/claim.md"
}
```

| Setting | Default | Meaning |
| --- | --- | --- |
| `enabled` | on when a key exists | `false` never makes a request (cached prune decisions still apply); `true` without a key adds a note to the proof block |
| `model` | `typesafe/jev-1.13` | the one model for every decision, text and images alike: image check, claim check, before/after check, pruning, captions (resolves to a dated id such as `typesafe/jev-1.13-20260917`; the dated id is what answers). The old `models` object is rejected with a pointer to `model` |
| `triage` | `warn` | `fail`, `warn` or `off`: what a non-clean image check does; `off` disables frame triage; claims still use images when `verdict` is on |
| `prune` | `{ above: 6, keep: 4 }` | prune when one changed file fans out to more than `above` routes, keeping the `keep` likeliest; `false` disables |
| `verdict` | `true` | advisory claim check against `claimFile` |
| `captions` | `true` | a caption under each headline still |
| `budgetMs` | `20000` | time all decisions of one `finish` share; unfinished work is skipped with a note |

**Image check.** Each headline frame the DOM heuristics call `clean` is shown to the model as a `choice`
between `clean`, `loading`, `error` and `blank` (DOM says fine, the pixels may not). One request per frame, up to 6
at a time. A non-clean answer with confidence 0.7 or more fails `finish` with
`<route> looks <label> to the image check (<confidence>)` (`triage: "fail"`) or becomes a note (`"warn"`, the
default). The answer is recorded on the route in the proof block and in `--json` (`routes[].imageCheck`). An empty
state with an explicit message ("No invoices yet") counts as clean for page health. It can still contradict a claim.
The model rejects an image with a side over 1568 px or under about 260 px ("Invalid image dimensions"), so a still
with a side over 1568 px is sent as a readable top-of-viewport crop (up to 1280×800) plus a resized full page (fits
1568×1568), and any side under 280 px is padded with white. The saved proof PNG stays at its original resolution. Corrupt PNGs,
files over 20 MiB and decoded images over 64 megapixels are rejected before a request. Only wildly inflated
image-check usage (over 16,000 input tokens) is ignored and logged; normal tall stills are checked.

**Route pruning.** When one changed file fans out to more than `prune.above` routes, one text request asks, per
route, whether the change visibly affects it; the `prune.keep` likeliest and anything at 0.5 or more are kept. A
route whose page component or layout *is* the changed file is never asked about or pruned. The decision is cached
per (file, content hash, route set) in `decisions-cache.json` in the status dir, so the watcher captures, and
`finish` expects, the same routes; a cached decision applies even with decisions off. A failed or late request prunes
nothing. Pruned routes are listed in the notes.

**Claim check (advisory).** `finish` reads the claim (`claimFile`, default `<statusDir>/claim.md`; missing means a
note), splits it into criteria in code (bullet or numbered lines; otherwise the whole text is one criterion) and asks
one `noul` and a typed reason per criterion against **every clean headline screenshot** and visible page text.
Claims use the same model as everything else, including when frame triage is off. Text includes visible dialogs and other body overlays outside `appRoot`, deduplicated with overlay
text first, capped at 8 KiB per frame and 24 KiB across claim pages. Component filenames provide context, never
proof of visible behavior. Colors, layout and icon-only controls are judged from pixels.

0.70 or more is `satisfied`, below 0.30 `not visible`, else `partial`; the overall computation is unchanged.
A high-confidence reason that an empty state contradicts the criterion caps its probability below 0.30.
A claim about the empty-state message itself can still be satisfied. Claim checks are advisory and never fail
`finish`. The proof block and normal `finish` stdout include a ready-to-paste "Claim check (advisory)" markdown
block with criterion reasons; `--json` and `--hook` retain their output formats. Missing screenshots or budget
exhaustion produce `unknown` with a note rather than an unsupported text-only verdict.

The shared decision budget defaults to 20 s; the claim request gets at most 15 s within that budget and finish's
own deadline. Other requests retain the 8 s timeout. Claims exceeding 128 prepared images or 64 MiB of encoded
state are skipped with an explicit note.

**Before/after check (advisory, v0.11).** For each headline that has a before frame and a claim line, one request
shows the model the before and the after and asks (`noul`) whether the after shows the claim line where the before
did not. 0.70 or more is `changed as claimed`, below 0.30 `no change matching the claim`, else `unclear`; the result
is added to the still's status line and `routes[].compare` in `--json`. It runs when `verdict` is on and never fails
`finish`.

**Captions.** Three to five candidate captions are built in code (route title from the route file's `title`, else the
path; changed file names; style, template or script change from the diff); the model picks one, shown under
the still. Without a key, or on failure, the first template is used.

**Accounting.** The proof block ends with `decisions: N requests, M ms, $cost` (M is wall time inside decision phases,
which run concurrently). One finish makes one image request per headline frame, one claim request, one before/after
request per paired headline with a claim line, and at most two text requests (prune on a cache miss, captions),
about 1.2k input tokens and $0.00013 per image and about $0.00002 per text request.

`doctor` has a `decisions` row: key present (and from where), the mode summary, and, with `doctor --probe-decisions`
or when the app answers, two tiny probes of the model (an image, then text; bounded to 5 s) with the resolved model id and latency.
Tests and the known-bad corpus run with `decisions.enabled: false` so they stay offline and deterministic; the live
tests (`test/live`) run only when a key is available.

## License

MIT, see [LICENSE](LICENSE).
