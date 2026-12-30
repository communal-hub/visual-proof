import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  CAPTION_BAR,
  MAX_MOTION_MS,
  buildReplay,
  escapeFilterValue,
  estimateMotionMs,
  estimateMs,
  filterScript,
  fitText,
  pickClips,
  plainText,
  resetFfmpegProbes,
  tickWindows,
  type ReplayScreen,
} from '../../src/replay.js';
import { CLIP_MANIFEST, type ClipManifest } from '../../src/motion.js';
import { UNITS_AFTER, UNITS_BEFORE, UNITS_ZOOM } from '../../src/storyboard.js';
import { png, tmpDir } from './helpers.js';

describe('text', () => {
  it('plainText: one line a bitmap font can draw', () => {
    expect(plainText('Shows  the\n\u201cWaitlist\u201d badge \u2013 it\u2019s new\u2026')).toBe('Shows the "Waitlist" badge - it\'s new...');
    expect(plainText('/caf\u00e9 \u2192 x')).toBe('/caf? -> x');
  });

  it('fitText cuts what cannot fit the width', () => {
    expect(fitText('short', 1280, 18)).toBe('short');
    const cut = fitText('x'.repeat(400), 1280, 18);
    expect(cut.length).toBe(Math.floor((1280 - 28) / (18 * 0.58)));
    expect(cut.endsWith('...')).toBe(true);
    expect(fitText('x'.repeat(400), 1280, 18, 250).length).toBeLessThan(cut.length);
  });

  it('escapes filter values', () => {
    expect(escapeFilterValue("/a:b\\c'd")).toBe("/a\\:b\\\\c\\'d");
  });
});

describe('filter chain', () => {
  const canvas = { width: 1280, height: 800 };

  it('without overlays: fit, pad to the canvas, yuv420p, no bar and no fps filter', () => {
    expect(filterScript({ canvas })).toBe('scale=1280:800:force_original_aspect_ratio=decrease:flags=lanczos,pad=1280:800:(ow-iw)/2:0:color=0x202020,format=yuv420p');
  });

  it('with overlays: a bar under the picture, each text live for its own window', () => {
    const script = filterScript({
      canvas,
      fontfile: '/fonts/a:b.ttf',
      overlays: [
        { kind: 'label', file: '/w/l.txt', from: -0.3, to: 2.7 },
        { kind: 'text', file: '/w/t.txt', from: -0.3, to: 2.7 },
        { kind: 'badge', file: '/w/b.txt', from: -0.3, to: 0.9, badge: 'BEFORE' },
        { kind: 'badge', file: '/w/a.txt', from: 0.9, to: 2.7, badge: 'AFTER' },
        { kind: 'card', file: '/w/c.txt', from: 2.7, to: 4.5, line: 0, lines: 2 },
      ],
    });
    expect(script).toContain(`pad=1280:${800 + CAPTION_BAR}:`);
    expect(script).toContain(`drawbox=x=0:y=800:w=1280:h=${CAPTION_BAR}`);
    expect(script.match(/drawtext=/g)).toHaveLength(5);
    expect(script).toContain("textfile=/w/l.txt:expansion=none:fontcolor=white:fontsize=18:x=14:y=810:enable='gte(t,-0.3000)*lt(t,2.7000)'");
    expect(script).toContain("textfile=/w/t.txt:expansion=none:fontcolor=0xb8c4d0:fontsize=18:x=14:y=836:enable=");
    // The badge sits in the bar, never on the page.
    expect(script).toMatch(/textfile=\/w\/b\.txt:expansion=none:fontcolor=white:fontsize=20:box=1:boxcolor=0x4b5563@1:boxborderw=9:x=w-text_w-23:y=800\+\(64-text_h\)\/2:enable='gte\(t,-0\.3000\)\*lt\(t,0\.9000\)'/);
    expect(script).toContain('boxcolor=0x15803d@1');
    expect(script).toContain('textfile=/w/c.txt:expansion=none:fontcolor=white:fontsize=28:x=(w-text_w)/2:y=354:');
    expect(script).toContain('fontfile=/fonts/a\\:b.ttf');
    expect(script.endsWith(',format=yuv420p')).toBe(true);
  });
});

// ---- buildReplay against a fake ffmpeg ------------------------------------------------------

const FAKE = `#!/bin/bash
case "$*" in
  *-version*) echo "ffmpeg version 0.0-fake Copyright";;
  *-encoders*) [ -z "$FAKE_NO_X264" ] && echo " V....D libx264              libx264 H.264";;
  *-filters*) [ -z "$FAKE_NO_DRAWTEXT" ] && echo " T.C drawtext          V->V       Draw text";;
  *lavfi*) exit 0;;
  *)
    echo "$@" > "$FAKE_ARGS"
    [ -n "$FAKE_LOG" ] && echo "$@" >> "$FAKE_LOG"
    [ -n "$FAKE_SLEEP" ] && sleep "$FAKE_SLEEP"
    [ -n "$FAKE_FAIL" ] && { echo "Error: boom, bad filter" >&2; exit 1; }
    for last; do :; done
    echo fake-mp4 > "$last"
    ;;
esac
`;

let dir: string;
let artifactDir: string;
let scratchDir: string;
let pngs: string;
let binDir: string;
let argsFile: string;
let logFile: string;

beforeEach(() => {
  resetFfmpegProbes();
  dir = tmpDir('vp-replay-');
  artifactDir = path.join(dir, 'artifacts');
  scratchDir = path.join(dir, 'scratch');
  pngs = path.join(dir, 'pngs');
  binDir = path.join(dir, 'bin');
  argsFile = path.join(dir, 'args.txt');
  logFile = path.join(dir, 'log.txt');
  for (const d of [artifactDir, scratchDir, pngs, binDir]) fs.mkdirSync(d);
  fs.writeFileSync(path.join(binDir, 'ffmpeg'), FAKE, { mode: 0o755 });
});

const env = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => ({ PATH: `${binDir}:/bin:/usr/bin`, FAKE_ARGS: argsFile, FAKE_LOG: logFile, ...extra });
const calls = (): string[] => fs.readFileSync(logFile, 'utf8').trim().split('\n');
const config = (replay: Partial<{ maxFrames: number; secondsPerFrame: number; motion: boolean }> = {}) => ({
  viewport: { width: 1280, height: 800 },
  replay: { enabled: true, maxFrames: 60, secondsPerFrame: 1.2, maxHeight: 1600, motion: true, ...replay },
});

/** A screen new on this branch (no before still). */
async function fresh(n: number, extra: Partial<ReplayScreen> = {}): Promise<ReplayScreen> {
  return { label: `/new/${n}`, text: `Screen ${n} exists`, after: await png(path.join(pngs, `new-${n}.png`), 1280, 900 + n * 100), ...extra };
}

/** A screen with a small change far down the page. */
async function changed(n: number, extra: Partial<ReplayScreen> = {}): Promise<ReplayScreen> {
  return {
    label: `/changed/${n}`,
    text: `Row ${n} shows the \u201cWaitlist\u201d badge`,
    before: await png(path.join(pngs, `before-${n}.png`), 1280, 2400),
    after: await png(path.join(pngs, `after-${n}.png`), 1280, 2400, [{ x: 400, y: 1600, w: 120, h: 40 }]),
    ...extra,
  };
}

const build = (screens: ReplayScreen[], extra: Partial<Parameters<typeof buildReplay>[0]> = {}) =>
  buildReplay({ screens, config: config(), artifactDir, scratchDir, shortTree: 'abcd1234', env: env(), remainingMs: 20_000, ...extra });

describe('buildReplay', () => {
  it('a changed screen is a before/after pair and a closer look; a new one a single shot; then the closing card', async () => {
    const outcome = await build([await changed(1), await fresh(2)], { summary: ['Visual proof: 2 screens', '31 other routes smoke-checked: 31 clean'] });
    expect(outcome.notes).toEqual([]);
    const units = UNITS_BEFORE + UNITS_AFTER + UNITS_ZOOM + UNITS_AFTER + 3;
    expect(outcome.result).toMatchObject({ path: path.join(artifactDir, 'replay-abcd1234.mp4'), screens: 2, changed: 1, frames: 4, clips: 0, captions: true, seconds: Math.round(units * 0.6 * 1000) / 1000 });
    expect(fs.readFileSync(outcome.result!.path, 'utf8')).toBe('fake-mp4\n');

    expect(calls()).toHaveLength(1);
    const args = calls()[0]!.split(' ');
    const after = (flag: string) => args[args.indexOf(flag) + 1];
    expect(after('-framerate')).toBe('2/1.2'); // half a secondsPerFrame per tick
    expect(after('-i')).toMatch(/%05d\.png$/);
    expect(after('-c:v')).toBe('libx264');
    expect(after('-pix_fmt')).toBe('yuv420p');
    expect(after('-movflags')).toBe('+faststart');
    expect(after('-r')).toBe('10');
    expect(after('-t')).toBe(String(Math.round(units * 0.6 * 1000) / 1000));
    const vf = after('-vf')!;
    expect(vf).toContain(`pad=1280:${800 + CAPTION_BAR}:`); // the viewport plus the bar, however tall the pages
    // Two screens: a label and a claim line each; four badges; two card lines.
    expect(vf.match(/drawtext=/g)).toHaveLength(2 + 2 + 4 + 2);
    expect(vf.match(/boxcolor=/g)).toHaveLength(4);
    expect(fs.readdirSync(scratchDir)).toEqual([]); // the work dir is gone
  });

  it('writes what the bar says: the screen with its place, the claim line, the badge', async () => {
    const seen: string[] = [];
    const spy = path.join(binDir, 'ffmpeg');
    // Keep the text files: the fake copies them next to the args before the work dir goes.
    fs.writeFileSync(spy, FAKE.replace('echo fake-mp4', 'cat "$(dirname "$last")"/part-0/text-*.txt > "$FAKE_TEXTS"; echo fake-mp4'), { mode: 0o755 });
    const texts = path.join(dir, 'texts.txt');
    await build([await changed(1)], { env: env({ FAKE_TEXTS: texts }) });
    seen.push(fs.readFileSync(texts, 'utf8'));
    expect(seen[0]).toContain('1/1  /changed/1');
    expect(seen[0]).toContain('Row 1 shows the "Waitlist" badge');
    for (const badge of ['BEFORE', 'AFTER', 'AFTER 2x']) expect(seen[0]).toContain(badge);
  });

  it('stills that do not differ say so, in one shot', async () => {
    const same = await png(path.join(pngs, 'same.png'), 1280, 900);
    const outcome = await build([{ label: '/same', before: same, after: same }]);
    expect(outcome.result).toMatchObject({ screens: 1, changed: 0, frames: 1, seconds: 1.8 });
  });

  it('a before still that is gone: the screen shows as new', async () => {
    const outcome = await build([await fresh(1, { before: path.join(pngs, 'nope.png') })]);
    expect(outcome.result).toMatchObject({ screens: 1, changed: 0, frames: 1 });
  });

  it('replay.maxFrames keeps the first screens', async () => {
    const outcome = await build([await fresh(1), await fresh(2), await fresh(3)], { config: config({ maxFrames: 2, secondsPerFrame: 1 }) });
    expect(outcome.result).toMatchObject({ screens: 2, frames: 2, seconds: 3 });
    expect(calls()[0]).toContain('-t 3 ');
  });

  it('skips with a note when ffmpeg is not on PATH', async () => {
    const outcome = await build([await fresh(1)], { env: { PATH: path.join(dir, 'nothing-here') } });
    expect(outcome).toEqual({ notes: ['replay skipped: ffmpeg not found'] });
  });

  it('skips when there is no libx264', async () => {
    const outcome = await build([await fresh(1)], { env: env({ FAKE_NO_X264: '1' }) });
    expect(outcome).toEqual({ notes: ['replay skipped: this ffmpeg has no libx264 encoder'] });
  });

  it('without drawtext it builds without the bar, badges or card, and notes it', async () => {
    const outcome = await build([await changed(1)], { env: env({ FAKE_NO_DRAWTEXT: '1' }), summary: ['Visual proof: 1 screen'] });
    expect(outcome.result).toMatchObject({ screens: 1, captions: false, seconds: 4.2 });
    expect(outcome.notes).toEqual(['replay built without captions: this ffmpeg has no drawtext filter (built without libfreetype)']);
    expect(calls()[0]).not.toContain('drawtext');
    expect(calls()[0]).toContain('pad=1280:800:');
  });

  it('notes when no headline has a screenshot', async () => {
    expect((await build([])).notes).toEqual(['replay skipped: no headline with a screenshot']);
    expect((await build([{ label: '/gone', after: path.join(pngs, 'gone.png') }])).notes).toEqual(['replay skipped: no headline with a screenshot']);
  });

  it('skips up front when the remaining budget cannot fit the build', async () => {
    const outcome = await build([await fresh(1), await fresh(2), await fresh(3)], { remainingMs: 100 });
    expect(outcome.result).toBeUndefined();
    expect(outcome.notes).toEqual([`replay skipped: 100 ms of the finish budget left, about ${estimateMs(3)} ms needed for 3 screen(s)`]);
    expect(fs.existsSync(logFile)).toBe(false); // the encode never started
  });

  it('kills ffmpeg that overruns the remaining budget, and leaves no video behind', async () => {
    const t0 = Date.now();
    const outcome = await build([await fresh(1)], { env: env({ FAKE_SLEEP: '10' }), remainingMs: 2000 });
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(outcome.result).toBeUndefined();
    expect(outcome.notes).toEqual(['replay skipped: ffmpeg did not finish within the 2000 ms of finish budget left']);
    expect(fs.readdirSync(artifactDir)).toEqual([]);
    expect(fs.readdirSync(scratchDir)).toEqual([]);
  });

  it("a failing encode is a note with ffmpeg's last line, never a throw", async () => {
    const outcome = await build([await fresh(1)], { env: env({ FAKE_FAIL: '1' }) });
    expect(outcome.result).toBeUndefined();
    expect(outcome.notes).toEqual(['replay failed: Error: boom, bad filter']);
    expect(fs.readdirSync(artifactDir)).toEqual([]);
  });

  it('a still that is not an image is a note, never a throw', async () => {
    const bad = path.join(pngs, 'bad.png');
    fs.writeFileSync(bad, 'not a png');
    const outcome = await build([{ label: '/bad', after: bad }]);
    expect(outcome.result).toBeUndefined();
    expect(outcome.notes[0]).toMatch(/^replay failed: /);
    expect(fs.readdirSync(scratchDir)).toEqual([]);
  });
});

// ---- motion clips (v0.9) -------------------------------------------------------------

const manifest = (duration: number, extra: Partial<ClipManifest> = {}): ClipManifest => ({
  version: 1,
  name: 'form',
  width: 1280,
  height: 800,
  duration,
  frames: [
    { file: '000001.jpg', t: 0 },
    { file: '000002.jpg', t: 400 },
  ],
  captions: [
    { t: 0, text: 'form / goto /x' },
    { t: 300, text: 'form / click [data-test=next]' },
  ],
  ...extra,
});

describe('pickClips', () => {
  const clips: Record<string, ClipManifest> = { a: manifest(5000), b: manifest(4000), c: manifest(2000) };
  const read = (d: string) => clips[d] ?? null;
  const screen = (clip?: string): ReplayScreen => ({ label: '/x', after: 'x.png', clip });

  it('one clip per scenario run, in order; a clip that cannot be read is left out', () => {
    expect([...pickClips([screen(), screen('a'), screen('a'), screen('nope'), screen('b')], read, MAX_MOTION_MS).keys()]).toEqual(['a', 'b']);
  });

  it('the first clips win the motion budget; the first always plays', () => {
    expect([...pickClips([screen('a'), screen('b'), screen('c')], read, 7500).keys()]).toEqual(['a', 'c']);
    expect([...pickClips([screen('a'), screen('b')], read, 1000).keys()]).toEqual(['a']);
  });
});

describe('tickWindows', () => {
  it('one window per run of ticks with the same caption, with half-tick margins; none for no caption', () => {
    expect(tickWindows([-1, -1, 0, 0, 0, 1], 25)).toEqual([
      { caption: 0, from: 1.5 / 25, to: 4.5 / 25 },
      { caption: 1, from: 4.5 / 25, to: 5.5 / 25 },
    ]);
  });
});

describe('buildReplay with motion clips', () => {
  function clipDir(name: string, duration: number): string {
    const d = path.join(dir, 'clips', name);
    fs.mkdirSync(d, { recursive: true });
    const m = manifest(duration);
    for (const f of m.frames) fs.writeFileSync(path.join(d, f.file), 'jpeg');
    fs.writeFileSync(path.join(d, CLIP_MANIFEST), JSON.stringify(m));
    return d;
  }

  it('a recorded scenario plays as its clip, in place of its stills; the parts are joined without re-encoding', async () => {
    const clip = clipDir('c1', 2000);
    const outcome = await build([await fresh(1), await fresh(2, { label: 'sidecar form / step-1', clip }), await fresh(3, { label: 'sidecar form / step-2', clip })]);
    expect(outcome.notes).toEqual([]);
    expect(outcome.result).toMatchObject({ screens: 3, frames: 1, clips: 1, seconds: 3.8, captions: true });

    expect(calls()).toHaveLength(3); // the still, the clip, the join
    expect(calls()[0]).toContain('-framerate 2/1.2');
    expect(calls()[0]).toMatch(/%05d\.png/);
    expect(calls()[1]).toContain('-framerate 25');
    expect(calls()[1]).toMatch(/%05d\.jpg/);
    for (const call of calls().slice(0, 2)) {
      expect(call).toContain('-r 25');
      expect(call).toContain('-video_track_timescale 12800');
      expect(call).toContain(`pad=1280:${800 + CAPTION_BAR}:`);
      expect(call).toContain('drawtext=');
      expect(call).not.toContain('faststart');
    }
    expect(calls()[1]).toContain('-t 2 ');
    expect(calls()[2]).toContain('-f concat -safe 0');
    expect(calls()[2]).toContain('-c copy -movflags +faststart');
    expect(fs.readdirSync(scratchDir)).toEqual([]);
  });

  it('a scenario still that changed comes again after the clip, set against its before', async () => {
    const clip = clipDir('c1', 1000);
    const outcome = await build([await changed(1, { label: 'sidecar form / step-1', clip })]);
    expect(outcome.result).toMatchObject({ screens: 1, changed: 1, frames: 3, clips: 1, seconds: 5.2 });
    expect(calls()).toHaveLength(3); // the clip, the pair, the join
    expect(calls()[0]).toMatch(/%05d\.jpg/);
    expect(calls()[1]).toMatch(/%05d\.png/);
  });

  it('without drawtext every part leaves the bar out', async () => {
    const clip = clipDir('c1', 1000);
    const outcome = await build([await fresh(1), await fresh(2, { clip })], { env: env({ FAKE_NO_DRAWTEXT: '1' }) });
    expect(outcome.result).toMatchObject({ clips: 1, captions: false });
    const all = calls().join('\n');
    expect(all).not.toContain('drawtext');
    expect(all.match(/pad=1280:800:/g)).toHaveLength(2);
  });

  it('replay.motion: false, or no readable clip: the stills-only build', async () => {
    const clip = clipDir('c1', 1000);
    const screens = [await fresh(1), await fresh(2, { clip })];
    const off = await build(screens, { config: config({ motion: false }) });
    expect(off.result).toMatchObject({ clips: 0, frames: 2, seconds: 3.6 });
    expect(calls()).toHaveLength(1);
    expect(calls()[0]).toContain('-r 10');
    const missing = await build([await fresh(3, { clip: path.join(dir, 'clips', 'nope') })]);
    expect(missing.result).toMatchObject({ clips: 0, frames: 1 });
  });

  it('falls back to stills when the motion encode cannot fit the budget, and says so', async () => {
    const clip = clipDir('long', 100_000);
    const need = estimateMotionMs(2, [manifest(100_000)]);
    const outcome = await build([await fresh(1), await fresh(2, { clip })], { remainingMs: 5000 });
    expect(need).toBeGreaterThan(5000);
    expect(outcome.result).toMatchObject({ clips: 0, frames: 2 });
    expect(outcome.notes).toEqual([`replay shows stills only: about ${need} ms needed for its motion clips, 5000 ms of the finish budget left`]);
  });

  it('a failing part encode is a note, and nothing is left behind', async () => {
    const clip = clipDir('c1', 1000);
    const outcome = await build([await fresh(1, { clip })], { env: env({ FAKE_FAIL: '1' }) });
    expect(outcome.result).toBeUndefined();
    expect(outcome.notes).toEqual(['replay failed: Error: boom, bad filter']);
    expect(fs.readdirSync(artifactDir)).toEqual([]);
    expect(fs.readdirSync(scratchDir)).toEqual([]);
  });
});
