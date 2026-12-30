# Changelog

## Unreleased

### Gitignored scenarios

- Sidecar scenarios no longer have to be committed: ignore `.visual-proof/` whole. `finish` reads a gitignored
  scenario from disk and expects it when the claim names one of its stills or it visits an expected route; it is a
  headline when claimed or saved in this watcher session. `before` replays it as it is on disk without a flag.
- Sidecar frames record a hash of the scenario they ran. The tree hash does not cover a gitignored file, so once the
  scenario changes its earlier frames no longer count, for `ready --claim` and for `finish`.
- Committed scenarios work as before. One that is neither committed nor ignored is still not expected by `finish`.

### Faster

- Fast time, on by default (`pace: "fast"`): the page's clock jumps over timers, fixed `wait`s, quiet windows and
  animations while requests take their real time. Anything not clean is run again at real pace, and waits after a write
  are real. Eight claimed 20-step scenarios on the fixture app: 6.2 to 7.0 s instead of 98.6 s, same stills.
- Scenarios run side by side, each in its own session. One that writes to the backend runs alone.
- Claimed screens are captured before the rest of a batch is worked out, side by side, and every frame is recorded as
  soon as its round ends. Each claimed scenario is its own round, so one finished scenario no longer waits for the next.
- `finish` lists the headlines it is missing in its request to the watcher and stops waiting once none of them can still
  arrive (`askedLeft` in `status.json`), instead of waiting `finishWaitMs` out behind unrelated captures or for a route
  whose params nothing fills. It asks an idle watcher too.
- New `focus.maxScenarios` (default 3): scenarios the claim does not name that are replayed per batch. They are not
  recorded as clips; naming a still in the claim later replays its scenario with one.
- A save stops the captures it makes outdated, a running scenario included (at its next step).
- Blocked hosts are blocked by the browser's resolver, not by request interception, which switched the HTTP cache off.
  `before` reaches the merge-base server the same way when it speaks the same scheme as the dev server.
- Recorded scenarios move and type faster, and the rest after each action exists in the clip only.
- A saved `.ts` or `.js` module no longer waits the full 500 ms for an HMR message: the importer's update counts.
- `finish` reads committed scenarios in one git process. `before` captures routes side by side.

### More accurate

- A claimed route needs a frame even when the diff does not lead to it. A claimed route or scenario that does not exist
  is a failure; it was dropped silently.
- Redirects are recorded and shown in the proof; a redirect to a login page is an error for every login type.
- A changed component that is mounted but hidden no longer counts as rendered.
- Console errors that the merge-base frame logged too are a note, not a failure.
- Changed files used by routes but outside `screenGlobs` are named in a note.
- A route's newest frame is evicted last, so a claimed screen captured early survives a long session.
- "Failed to load resource" console errors say which address failed.

### Features

- Sidecar verb `viewport <phone | tablet | width height>`: resizes the page for the steps after it, so a scenario can
  take a phone-width still (`viewport phone`, 375 by 812) without a hand-written Playwright script. Stills are as wide
  as the viewport; the next scenario starts at the configured size. A scenario with a `viewport` step gets stills and
  no motion clip.

### Fixes

- `before` reuses only clean before frames. A frame that is an error, blank (captured while the merge-base Vite was
  cold) or loading, and a sidecar with any still that is not clean (a failed step), is captured again on the next run,
  instead of being kept until its line was deleted from `before/index.jsonl` by hand.
- The watcher no longer loses captures it gave up on. Routes and sidecars dropped after `giving up after repeated
  changes`, and a batch refused for a stale freshness marker, are queued again by the next save (one that writes the
  same bytes included) or the next claim request (`finish`, `ready --claim`). Before, saves with identical content
  were ignored, so only a real edit brought them back.
- A (re)started watcher counts the first save of each file the branch changed even when the bytes are the same, so
  re-saving the changed files after a restart captures them again (the v0.13 content check had made such saves no-ops).
- `finish` no longer fails a complete proof with `truncated: finish budget of ... ms exceeded` when the budget runs out
  while the replay video is built (the ffmpeg probe, rendering the shots and the encode, which grow with the screens
  and sidecar clips). The replay is skipped with a note, `replay skipped: the finish budget of 25000 ms ran out while
  it was being built`, and no video is left in the artifact dir. Running out earlier (reading frames, decisions) is
  still a truncation.
- A sidecar `fill` selector may hold spaces inside brackets or parentheses without quoting it:
  `fill [data-test="first name"] Ada` and `fill input:near(:text("First name")) Ada` take the whole selector. Before,
  it ended at the first space (a quoted selector, `fill "[data-test='first name']" Ada`, already worked). A bracket
  that never closes ends the selector at the first space, as before.
- `finish` skips a screen file the branch deleted with a note (`src/pages/Old.vue was deleted on this branch: nothing
  renders it, so there is no screen to prove; skipped`) instead of failing with `no route for src/pages/Old.vue`.
  `classify` still flags a path that reaches no route, existing or not, since it is also asked about planned files.

## 0.14.0

The replay video is about the change. It used to be the session: every frame the watcher captured, in the order
captured, 1.2 s each, whole pages scaled down to fit, captioned with the route, the source file and the time. A
screen saved ten times showed ten times, nothing said what had changed, and a change far down a long page was a few
pixels tall.

### Changed

- The replay has one scene per headline, in the order of the proof block, from its still at HEAD. A screen with a
  merge-base still (`visual-proof before`) shows `BEFORE`, then `AFTER`, on the same part of the page; a small
  change gets a closer look at 2x. A screen whose stills do not differ says `NO VISIBLE CHANGE`; one without a
  before still says `NEW`.
- The picture is the page at full size around the change (the stills are compared to find it), with the change
  ringed, instead of the whole page scaled to fit.
- The bar under the picture says which screen this is, its place (`2/5`), and what the change should show there
  (the screen's line in the claim, else its caption), in place of the source file and capture time. The video ends
  on a card with the number of screens and the impact smoke check.
- A sidecar scenario's clip stands for its stills, which are no longer shown again after it (one that differs from
  its before still follows as a pair). Clip captions no longer repeat the scenario name on every step.
- The proof block line counts screens: `[Replay](...) · 3 screen(s), 9 s`. `finish --json`'s `replay` gains
  `screens` and `changed`; `frames` now counts the shots shown.
- `replay.maxFrames` caps the headlines shown (the first ones) rather than the session frames (the latest).
  `replay.secondsPerFrame` is the pace: a before still shows that long, an after still one and a half times as long.
- `replay.maxHeight` is unused (the canvas is always the viewport); it is still accepted.

## 0.13.0

Visual proof stops being the bottleneck of an agent run. In 10 Devin ticket sessions on v0.11/v0.12 it took about
162 of 258 minutes to a ready PR, nearly all of it waiting on captures that decided nothing (impact routes of a
shared component, batches thrown away by a regenerated file). Consumers that set `finishBudgetMs: 180000` and
`focus.maxImpact: 15` as a stopgap can go back to the defaults (`maxImpact` 40) and use `ready --claim`.

### New commands

- `visual-proof ready --claim` (and `status --wait --claim`): returns once every screen the claim names has a clean
  frame that stands at the current tree, ignoring impact routes and later batches. It asks the watcher to look at the
  claim screens at once, fails fast when a claim screen is not clean, unfilled or the claim names none, and on a
  timeout says what is outstanding (`claim: 1/2 captured; impact: 31 queued`). Plain `ready` names the queued work
  on a timeout too.
- `visual-proof sidecar try <file> [--json]`: replays one sidecar scenario now against the running app, without the
  watcher, a commit or a frame record. Prints each step with its line, result and time, the still paths, and exits 1
  on a failed step or a still that is not clean.
- `visual-proof before --claim [--working-tree-sidecars]`: captures the claim screens at the merge-base whatever the
  diff, so it can run in the background before and during the edits. `--working-tree-sidecars` replays uncommitted
  sidecars as they are on disk; without it they are skipped with a note (they used to be skipped silently).
- `visual-proof classify [paths...] [--json]`: whether files need proof (screen, backend, sidecar) and the screens
  they reach, by the watcher's own rules; without paths, the branch's changed files. Replaces hand-kept copies of the
  rules in PR gates.

### New config keys

- `finishWaitMs` (default 150000): how long `finish` waits for the watcher to capture the headlines.
  `finishBudgetMs` (default 25000, unchanged) no longer includes that wait: it covers `finish`'s own work (frames,
  decisions, replay). `finish --hook` waits at most `finishBudgetMs`.
- `backendScope` (`"session"` default, or `"claim"`): with `"claim"`, a backend change re-captures the claim screens
  and the batch's own routes instead of every route and sidecar captured this session.
- `focus.impactConcurrency` (default half the machine's cores, 1 to 4): impact routes captured side by side. Claim
  screens and other headlines are captured one at a time and first. On the 200-route benchmark a shared-component
  batch (claim screen + 40 impact routes) went from 18.2 s (v0.12) to 6.5 s, and the claim screen is recorded
  0.7 s after the save instead of at the end of the batch.

### Watcher

- Claim screens first: a batch captures the claim's routes, then the sidecars with a claimed still, records them and
  updates `status.json`, before the other headlines and the impact routes.
- Preemption: the non-claim part of a batch stops between captures when new work arrives (a save, a new claim screen,
  a claim request); the rest moves to the next batch, behind its claim screens.
- `status.json` gains `claim` (per claim screen: `clean`, `carried`, `not-clean`, `queued`, `missing`, `unfilled`,
  `unmatched`, plus `ready`, `current`, `tree`, `request`), `remaining` (`{ claim, headline, impact }` left in the
  running batch) and `repoDir`.
- `claim-request.json` in the status dir: `ready --claim` and `finish` write it to have the claim screens captured
  ahead of impact routes.
- Saves that change nothing are ignored: events are compared by content (git blob ids from the starting tree, then
  the last seen content), so a touch, an amend or a regeneration that writes identical bytes starts no batch and makes
  no frame stale.
- A change during a capture that touched only sidecar files never discards route frames, even without an import graph.
- Claim screens whose clean frame is at an earlier tree that nothing changed since can reach are not re-captured.
- The browser shares one login and one context launch between concurrent captures.
- Settle diagnostics: a capture that waits the whole `settle.maxWaitMs` is marked `timing.settleCapped` and the log
  names the requests still in flight (once per distinct set). EventSource streams no longer hold settle open.
- `scripts/bench-impact.sh`: the benchmark behind these numbers (200-route fixture, one shared-component save).

### finish

- Waits only for headlines; a headline whose earlier frame carries to HEAD is not waited for. Writes a claim request
  while it waits. The failure after the wait names what was missing and what was queued.
- Impact routes skipped under `backendScope: "claim"` are listed as such, not as missing.

### Fixes

- `before` skips screens that already have a before frame at the merge-base tree, and starts no dev server when all
  of them do.
- Scenario results carry per-step timings.

Earlier versions: see the git history and the tags.
