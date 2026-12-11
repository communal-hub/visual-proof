import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import type { Config } from './config.js';
import { readClip, resampleClip, type ClipManifest } from './motion.js';
import { compareStills, imageSize, renderShot, screenShots, type Badge, type Change, type ReplayScreen, type Shot, type Size } from './storyboard.js';

export type { ReplayScreen } from './storyboard.js';

/**
 * The replay video (v0.14): the change, one headline at a time. A screen with a merge-base still is shown before,
 * then after, on the part of the page that changed, with the change outlined; a recorded sidecar scenario plays
 * as its clip. A bar under the picture says which screen this is and what it should show. Built with ffmpeg when it
 * is on PATH; never a failure when it is not.
 */

/** Height of the bar under the picture (px): the screen on one line, what it should show on the next. */
export const CAPTION_BAR = 64;
/** Output frame rate. Stills are static, so a low rate keeps the encode quick and the file small. */
export const REPLAY_FPS = 10;
/** Output frame rate when the replay has motion clips (v0.9): smooth enough for a gliding cursor. */
export const MOTION_FPS = 25;
/** At most this much motion (ms) goes into one replay; scenarios beyond it show as their stills. */
export const MAX_MOTION_MS = 120_000;
/** Units (half a `secondsPerFrame` each) the closing card shows for. */
export const UNITS_CARD = 3;

export interface FfmpegInfo {
  found: boolean;
  version?: string;
  /** The `drawtext` filter works (it needs libfreetype and a font). */
  drawtext: boolean;
  /** A font file drawtext needs when ffmpeg has no fontconfig default. */
  fontfile?: string;
  /** libx264 is available: the only encoder the replay uses (H.264 plays inline everywhere). */
  x264: boolean;
  /** Why something is missing, for notes and doctor. */
  reason?: string;
}

interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  /** Spawning failed (`ENOENT`: no such command) or the run was killed (`timeout`). */
  error?: string;
}

const OUTPUT_CAP = 256 * 1024;

/** Run a command without a shell; stdout/stderr are kept (capped). */
export function run(command: string, args: string[], options: { env?: NodeJS.ProcessEnv; timeoutMs: number; cwd?: string }): Promise<RunResult> {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    let child;
    try {
      child = spawn(command, args, { env: options.env ?? process.env, cwd: options.cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      resolve({ code: null, stdout, stderr, error: (err as NodeJS.ErrnoException).code ?? 'spawn failed' });
      return;
    }
    const finish = (result: RunResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
      // Do not wait for the pipes to close: a grandchild holding them open must not outlive the budget.
      finish({ code: null, stdout, stderr, error: 'timeout' });
    }, options.timeoutMs);
    child.stdout.on('data', (d: Buffer) => {
      if (stdout.length < OUTPUT_CAP) stdout += d.toString();
    });
    child.stderr.on('data', (d: Buffer) => {
      if (stderr.length < OUTPUT_CAP) stderr += d.toString();
    });
    child.on('error', (err: NodeJS.ErrnoException) => finish({ code: null, stdout, stderr, error: err.code ?? err.message }));
    child.on('close', (code) => finish({ code, stdout, stderr, ...(timedOut ? { error: 'timeout' } : {}) }));
  });
}

/** Fonts tried for drawtext when ffmpeg has no default (no fontconfig). */
const FONT_CANDIDATES = [
  '/System/Library/Fonts/Supplemental/Arial.ttf',
  '/System/Library/Fonts/Helvetica.ttc',
  '/Library/Fonts/Arial.ttf',
  '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
  '/usr/share/fonts/dejavu/DejaVuSans.ttf',
  '/usr/share/fonts/TTF/DejaVuSans.ttf',
  '/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf',
  '/usr/share/fonts/liberation/LiberationSans-Regular.ttf',
  '/usr/share/fonts/truetype/freefont/FreeSans.ttf',
];

const probes = new Map<string, Promise<FfmpegInfo>>();

/** What ffmpeg (as found through `env.PATH`) can do. Cached per PATH for the life of the process. */
export function probeFfmpeg(env: NodeJS.ProcessEnv = process.env): Promise<FfmpegInfo> {
  const key = env.PATH ?? '';
  let probe = probes.get(key);
  if (!probe) probes.set(key, (probe = doProbe(env)));
  return probe;
}

/** Forget cached probes (tests change PATH or fake binaries). */
export function resetFfmpegProbes(): void {
  probes.clear();
}

async function doProbe(env: NodeJS.ProcessEnv): Promise<FfmpegInfo> {
  const version = await run('ffmpeg', ['-hide_banner', '-version'], { env, timeoutMs: 10_000 });
  if (version.error === 'ENOENT') return { found: false, drawtext: false, x264: false, reason: 'ffmpeg not found' };
  if (version.code !== 0) {
    return { found: false, drawtext: false, x264: false, reason: `ffmpeg did not run (${version.error ?? `exit ${version.code}`})` };
  }
  const info: FfmpegInfo = {
    found: true,
    version: /ffmpeg version (\S+)/.exec(version.stdout)?.[1] ?? 'unknown',
    drawtext: false,
    x264: false,
  };

  const encoders = await run('ffmpeg', ['-hide_banner', '-encoders'], { env, timeoutMs: 10_000 });
  info.x264 = /\blibx264\b/.test(encoders.stdout);

  const filters = await run('ffmpeg', ['-hide_banner', '-filters'], { env, timeoutMs: 10_000 });
  if (!/\bdrawtext\b/.test(filters.stdout)) {
    info.reason = 'this ffmpeg has no drawtext filter (built without libfreetype)';
    return info;
  }
  // The filter existing is not enough: it needs a font, from fontconfig or a file.
  if (await drawtextWorks(env)) {
    info.drawtext = true;
    return info;
  }
  for (const font of FONT_CANDIDATES) {
    if (!fs.existsSync(font)) continue;
    if (await drawtextWorks(env, font)) {
      info.drawtext = true;
      info.fontfile = font;
      return info;
    }
  }
  info.reason = 'drawtext has no usable font (no fontconfig default and none of the common font files exists)';
  return info;
}

async function drawtextWorks(env: NodeJS.ProcessEnv, fontfile?: string): Promise<boolean> {
  const filter = `drawtext=text=x${fontfile ? `:fontfile=${escapeFilterValue(fontfile)}` : ''}`;
  const result = await run(
    'ffmpeg',
    ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=64x32:d=0.1', '-vf', filter, '-frames:v', '1', '-f', 'null', '-'],
    { env, timeoutMs: 10_000 },
  );
  return result.code === 0;
}

/** Escape a value inside a filtergraph (`\`, `:` and `'` are special). */
export function escapeFilterValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/:/g, '\\:').replace(/'/g, "\\'");
}

// ---- text ----------------------------------------------------------------------------

const PUNCTUATION: Array<[RegExp, string]> = [
  [/[\u2018\u2019]/g, "'"],
  [/[\u201c\u201d]/g, '"'],
  [/[\u2013\u2014]/g, '-'],
  [/\u2026/g, '...'],
  [/\u2192/g, '->'],
  [/\u00b7/g, '-'],
  [/\u00a0/g, ' '],
];

/** Text a bitmap font can draw on one line: common typographic punctuation as ASCII, anything else outside it as `?`. */
export function plainText(text: string): string {
  let out = text.replace(/\s+/g, ' ').trim();
  for (const [from, to] of PUNCTUATION) out = out.replace(from, to);
  return out.replace(/[^\x20-\x7e]/g, '?');
}

/** Cut `text` to what fits `width` px at `fontsize`, less `reserved` px (an estimate: drawtext cannot wrap or measure for us). */
export function fitText(text: string, width: number, fontsize: number, reserved = 0): string {
  const max = Math.max(8, Math.floor((width - 2 * TEXT_X - reserved) / (fontsize * 0.58)));
  return text.length > max ? `${text.slice(0, max - 3).trimEnd()}...` : text;
}

const even = (n: number): number => Math.max(2, Math.floor(n / 2) * 2);

// ---- the filter chain ----------------------------------------------------------------

const TEXT_X = 14;
const BAR_FONT = 18;
const BADGE_FONT = 20;
/** Width kept free at the right end of the bar for the widest badge (px). */
const BADGE_ROOM = 250;
const CARD_FONT = 28;
const CARD_LINE = 46;

const BADGE_COLORS: Record<Badge, string> = {
  BEFORE: '0x4b5563',
  AFTER: '0x15803d',
  'AFTER 2x': '0x15803d',
  NEW: '0x1d4ed8',
  'NO VISIBLE CHANGE': '0xb45309',
};

/** A text file drawn while `from <= t < to` (seconds of the part it is in). */
export interface Overlay {
  /** `label` and `text` are the two lines of the bar, `badge` sits at its right end (never on the page), `card` lines are centred on the picture. */
  kind: 'label' | 'text' | 'badge' | 'card';
  file: string;
  from: number;
  to: number;
  badge?: Badge;
  /** `card` only: which line this is, of how many. */
  line?: number;
  lines?: number;
}

export interface FilterScriptInput {
  canvas: Size;
  /** What is written on the video; omit to build without the bar (ffmpeg cannot draw text). */
  overlays?: Overlay[];
  fontfile?: string;
}

/**
 * The video filter chain: fit each picture on the canvas, add the bar under it, and draw each overlay while it is
 * due. Every part of one replay goes through the same chain, so they can be joined without re-encoding.
 */
export function filterScript({ canvas, overlays, fontfile }: FilterScriptInput): string {
  const { width, height } = canvas;
  const total = overlays ? height + CAPTION_BAR : height;
  const chain = [
    `scale=${width}:${height}:force_original_aspect_ratio=decrease:flags=lanczos`,
    `pad=${width}:${total}:(ow-iw)/2:0:color=0x202020`,
  ];
  if (overlays) {
    chain.push(`drawbox=x=0:y=${height}:w=${width}:h=${CAPTION_BAR}:color=0x101418:t=fill`);
    const font = fontfile ? `fontfile=${escapeFilterValue(fontfile)}:` : '';
    for (const o of overlays) {
      let style: string;
      if (o.kind === 'label') style = `fontcolor=white:fontsize=${BAR_FONT}:x=${TEXT_X}:y=${height + 10}`;
      else if (o.kind === 'text') style = `fontcolor=0xb8c4d0:fontsize=${BAR_FONT}:x=${TEXT_X}:y=${height + 36}`;
      else if (o.kind === 'badge') style = `fontcolor=white:fontsize=${BADGE_FONT}:box=1:boxcolor=${BADGE_COLORS[o.badge ?? 'AFTER']}@1:boxborderw=9:x=w-text_w-${TEXT_X + 9}:y=${height}+(${CAPTION_BAR}-text_h)/2`;
      else style = `fontcolor=${o.line === 0 ? 'white' : '0xb8c4d0'}:fontsize=${CARD_FONT}:x=(w-text_w)/2:y=${Math.round(height / 2 - ((o.lines ?? 1) * CARD_LINE) / 2 + (o.line ?? 0) * CARD_LINE)}`;
      chain.push(`drawtext=${font}textfile=${escapeFilterValue(o.file)}:expansion=none:${style}:enable='gte(t,${o.from.toFixed(4)})*lt(t,${o.to.toFixed(4)})'`);
    }
  }
  // No fps filter: the output rate (-r) repeats the frames.
  chain.push('format=yuv420p');
  return chain.join(',');
}

// ---- the plan ------------------------------------------------------------------------

/** One picture of a stills part: a shot of a screen, or the closing card. */
interface Still {
  shot?: Shot;
  units: number;
  label: string;
  text: string;
  badge?: Badge;
  card?: string[];
}

type Part =
  | { kind: 'stills'; stills: Still[] }
  | { kind: 'clip'; dir: string; manifest: ClipManifest; label: string };

/** The scenarios whose clips play, in order, while they fit `maxMotionMs` together (the first always does). */
export function pickClips(screens: ReplayScreen[], read: (dir: string) => ClipManifest | null, maxMotionMs: number): Map<string, ClipManifest> {
  const clips = new Map<string, ClipManifest>();
  const seen = new Set<string>();
  let budget = maxMotionMs;
  for (const { clip } of screens) {
    if (!clip || seen.has(clip)) continue;
    seen.add(clip);
    const manifest = read(clip);
    if (!manifest || (clips.size > 0 && manifest.duration > budget)) continue;
    clips.set(clip, manifest);
    budget -= manifest.duration;
  }
  return clips;
}

/** Rough cost of comparing and drawing one screen (ms). */
const SCREEN_MS = 350;

/** Rough cost of a stills replay: a startup, the screens' pictures, and a little per tick encoded. */
export function estimateMs(screens: number): number {
  return 600 + screens * (SCREEN_MS + 60);
}

/** Rough cost of a replay with clips: the stills, a startup per clip, a little per output frame, and the join. */
export function estimateMotionMs(screens: number, clips: Iterable<ClipManifest>): number {
  let ms = estimateMs(screens) + 400;
  for (const clip of clips) ms += 350 + Math.round((clip.duration * MOTION_FPS) / 1000) * 6;
  return ms;
}

/** Caption windows (seconds) from the captions of consecutive ticks at `fps`. */
export function tickWindows(captions: number[], fps: number): Array<{ caption: number; from: number; to: number }> {
  const windows: Array<{ caption: number; from: number; to: number }> = [];
  captions.forEach((caption, k) => {
    const last = windows.at(-1);
    if (last && last.caption === caption) last.to = (k + 0.5) / fps;
    else windows.push({ caption, from: (k - 0.5) / fps, to: (k + 0.5) / fps });
  });
  return windows.filter((w) => w.caption >= 0);
}

// ---- building ----------------------------------------------------------------------

export interface ReplayResult {
  /** Absolute path of the mp4 in the artifact dir. */
  path: string;
  /** Headlines in the video. */
  screens: number;
  /** Of those, the ones whose before and after stills differ. */
  changed: number;
  /** Pictures shown (a before/after pair is two, a closer look one more), the closing card not counted. */
  frames: number;
  /** Length of the video. */
  seconds: number;
  /** False when ffmpeg could not draw text: no bar, no BEFORE/AFTER badges, no closing card. */
  captions: boolean;
  /** Motion clips in the video (v0.9); 0 when it is stills only. */
  clips: number;
  /** How long the build took. */
  ms: number;
}

export interface BuildReplayOptions {
  /** The headlines, in the order the proof block shows them. */
  screens: ReplayScreen[];
  /** Lines of the closing card (what the proof came to); none: no card. */
  summary?: string[];
  config: Pick<Config, 'viewport' | 'replay'>;
  artifactDir: string;
  /** Throwaway files (the pictures, their links and the texts) go here, in their own directory. */
  scratchDir: string;
  shortTree: string;
  env?: NodeJS.ProcessEnv;
  /** Finish budget left. The build is skipped when it cannot fit, and ffmpeg is killed when it overruns. */
  remainingMs: number;
}

export interface BuildReplayOutcome {
  result?: ReplayResult;
  /** One-line notes for the proof block: why it was skipped, or what is missing from it. */
  notes: string[];
}

const ENCODE = ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p'];

/** Build `replay-<shortTree>.mp4` in the artifact dir. Never throws: every problem is a note. */
export async function buildReplay(options: BuildReplayOptions): Promise<BuildReplayOutcome> {
  const notes: string[] = [];
  const started = Date.now();
  const deadline = started + options.remainingMs;
  const left = (): number => deadline - Date.now() - 250;
  const outOfTime = `replay skipped: ffmpeg did not finish within the ${Math.round(options.remainingMs)} ms of finish budget left`;
  try {
    const env = options.env ?? process.env;
    const info = await probeFfmpeg(env);
    if (!info.found) return { notes: [`replay skipped: ${info.reason ?? 'ffmpeg not found'}`] };
    if (!info.x264) return { notes: ['replay skipped: this ffmpeg has no libx264 encoder'] };

    const { replay, viewport } = options.config;
    const screens = options.screens.filter((s) => fs.existsSync(s.after)).slice(0, replay.maxFrames);
    if (screens.length === 0) return { notes: ['replay skipped: no headline with a screenshot'] };
    const needMs = estimateMs(screens.length);
    if (options.remainingMs < needMs) {
      return { notes: [`replay skipped: ${Math.max(0, Math.round(options.remainingMs))} ms of the finish budget left, about ${needMs} ms needed for ${screens.length} screen(s)`] };
    }

    let clips = replay.motion ? pickClips(screens, readClip, MAX_MOTION_MS) : new Map<string, ClipManifest>();
    if (clips.size > 0) {
      const motionMs = estimateMotionMs(screens.length, clips.values());
      if (options.remainingMs < motionMs) {
        notes.push(`replay shows stills only: about ${motionMs} ms needed for its motion clips, ${Math.max(0, Math.round(options.remainingMs))} ms of the finish budget left`);
        clips = new Map();
      }
    }
    const captions = info.drawtext;
    if (!captions) notes.push(`replay built without captions: ${info.reason ?? 'drawtext is unavailable'}`);

    const canvas: Size = { width: even(viewport.width), height: even(viewport.height) };
    const unit = replay.secondsPerFrame / 2;
    const work = path.join(options.scratchDir, `replay-${process.pid}-${Date.now().toString(36)}`);
    fs.mkdirSync(work, { recursive: true });
    const out = path.join(options.artifactDir, `replay-${options.shortTree}.mp4`);
    try {
      // What each screen shows.
      const parts: Part[] = [];
      const played = new Set<string>();
      let changed = 0;
      let frames = 0;
      const total = screens.length;
      for (const [i, screen] of screens.entries()) {
        if (left() <= 0) return { notes: [...notes, outOfTime] };
        const label = `${i + 1}/${total}  ${plainText(screen.label)}`;
        const clip = screen.clip ? clips.get(screen.clip) : undefined;
        if (clip && !played.has(screen.clip!)) {
          played.add(screen.clip!);
          parts.push({ kind: 'clip', dir: screen.clip!, manifest: clip, label: `${i + 1}/${total}  sidecar ${plainText(clip.name)}` });
        }
        const before = screen.before && fs.existsSync(screen.before) ? screen.before : undefined;
        const change: Change | null = before ? await compareStills(before, screen.after, canvas).catch((): Change => ({ kind: 'incomparable' })) : null;
        if (change?.kind === 'changed') changed++;
        // The clip already ends on this still: it comes again only to be set against its before.
        if (clip && change?.kind !== 'changed') continue;
        const shots = screenShots({ ...screen, before }, await imageSize(screen.after), change, canvas);
        frames += shots.length;
        let part = parts.at(-1);
        if (part?.kind !== 'stills') parts.push((part = { kind: 'stills', stills: [] }));
        for (const shot of shots) part.stills.push({ shot, units: shot.units, label, text: plainText(screen.text ?? ''), badge: shot.badge });
      }
      const summary = (options.summary ?? []).map(plainText).filter(Boolean);
      if (captions && summary.length > 0) {
        let part = parts.at(-1);
        if (part?.kind !== 'stills') parts.push((part = { kind: 'stills', stills: [] }));
        part.stills.push({ units: UNITS_CARD, label: '', text: '', card: summary });
      }

      // One encode per part, on the same canvas at the same rate, so a replay with clips is joined without re-encoding.
      const motion = parts.some((p) => p.kind === 'clip');
      const fps = motion ? MOTION_FPS : REPLAY_FPS;
      const rate = motion ? ['-r', String(fps), '-video_track_timescale', String(fps * 512)] : ['-r', String(fps), '-movflags', '+faststart'];
      const files: string[] = [];
      let seconds = 0;
      for (const [n, part] of parts.entries()) {
        const dir = path.join(work, `part-${n}`);
        fs.mkdirSync(dir);
        const texts = new TextFiles(dir);
        const overlays: Overlay[] = [];
        let input: string[];
        let length: number;
        if (part.kind === 'stills') {
          let tick = 0;
          await Promise.all(
            part.stills.map((still, j) => {
              const file = path.join(dir, `still-${j}.png`);
              const first = tick;
              tick += still.units;
              for (let k = first; k < tick; k++) link(file, path.join(dir, `${String(k).padStart(5, '0')}.png`));
              // Half a tick early: a timestamp rounding either way must not show two texts or none.
              const from = (first - 0.5) * unit;
              const to = (tick - 0.5) * unit;
              if (still.card) {
                still.card.forEach((line, l) => overlays.push({ kind: 'card', file: texts.file(fitText(line, canvas.width, CARD_FONT)), from, to, line: l, lines: still.card!.length }));
                return blank(canvas, file);
              }
              const previous = part.stills[j - 1];
              const bar = previous && previous.label === still.label && previous.text === still.text ? overlays.filter((o) => (o.kind === 'label' || o.kind === 'text') && o.to === from) : [];
              if (bar.length > 0) for (const o of bar) o.to = to;
              else {
                overlays.push({ kind: 'label', file: texts.file(fitText(still.label, canvas.width, BAR_FONT, BADGE_ROOM)), from, to });
                if (still.text) overlays.push({ kind: 'text', file: texts.file(fitText(still.text, canvas.width, BAR_FONT, BADGE_ROOM)), from, to });
              }
              if (still.badge) overlays.push({ kind: 'badge', file: texts.file(still.badge), from, to, badge: still.badge });
              return renderShot(still.shot!, canvas, file);
            }),
          );
          length = Math.round(tick * unit * 1000) / 1000;
          input = ['-framerate', `2/${replay.secondsPerFrame}`, '-i', path.join(dir, '%05d.png')];
        } else {
          const ticks = resampleClip(part.manifest, MOTION_FPS);
          ticks.forEach((t, k) => link(path.join(part.dir, t.file), path.join(dir, `${String(k).padStart(5, '0')}.jpg`)));
          length = ticks.length / MOTION_FPS;
          overlays.push({ kind: 'label', file: texts.file(fitText(part.label, canvas.width, BAR_FONT)), from: -1, to: length + 1 });
          for (const w of tickWindows(ticks.map((t) => t.caption), MOTION_FPS)) {
            overlays.push({ kind: 'text', file: texts.file(fitText(stepText(part.manifest, w.caption), canvas.width, BAR_FONT)), from: w.from, to: w.to });
          }
          input = ['-framerate', String(MOTION_FPS), '-i', path.join(dir, '%05d.jpg')];
        }
        if (left() <= 0) return { notes: [...notes, outOfTime] };
        const file = path.join(work, `part-${n}.mp4`);
        const filter = filterScript({ canvas, overlays: captions ? overlays : undefined, fontfile: info.fontfile });
        const result = await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...input, '-vf', filter, ...ENCODE, ...rate, '-t', String(length), file], {
          env,
          timeoutMs: Math.max(500, left()),
        });
        const failed = encodeFailure(result, file, outOfTime);
        if (failed) return { notes: [...notes, failed] };
        files.push(file);
        seconds += length;
      }

      let video = files[0]!;
      if (motion) {
        const list = path.join(work, 'parts.txt');
        fs.writeFileSync(list, files.map((p) => `file '${p.replace(/'/g, "'\\''")}'\n`).join(''));
        video = path.join(work, 'out.mp4');
        const result = await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', '-movflags', '+faststart', video], {
          env,
          timeoutMs: Math.max(500, left()),
        });
        const failed = encodeFailure(result, video, outOfTime);
        if (failed) return { notes: [...notes, failed] };
      }
      // finish has moved on without the replay once its budget is gone: no video it does not link.
      if (Date.now() >= deadline) return { notes: [...notes, outOfTime] };
      fs.mkdirSync(options.artifactDir, { recursive: true });
      fs.copyFileSync(video, out);
      return {
        result: {
          path: out,
          screens: total,
          changed,
          frames,
          seconds: Math.round(seconds * 1000) / 1000,
          captions,
          clips: parts.filter((p) => p.kind === 'clip').length,
          ms: Date.now() - started,
        },
        notes,
      };
    } finally {
      fs.rmSync(work, { recursive: true, force: true });
    }
  } catch (err) {
    notes.push(`replay failed: ${(err as Error).message.split('\n')[0]}`);
    return { notes };
  }
}

/** The step a clip caption names, without the scenario (the line above has it). */
function stepText(manifest: ClipManifest, caption: number): string {
  const text = manifest.captions[caption]?.text ?? '';
  const prefix = `${manifest.name} / `;
  return plainText(text.startsWith(prefix) ? text.slice(prefix.length) : text);
}

/** Text files for drawtext, one per distinct text. */
class TextFiles {
  private readonly files = new Map<string, string>();

  constructor(private readonly dir: string) {}

  file(text: string): string {
    let file = this.files.get(text);
    if (!file) {
      file = path.join(this.dir, `text-${this.files.size}.txt`);
      fs.writeFileSync(file, text);
      this.files.set(text, file);
    }
    return file;
  }
}

async function blank(canvas: Size, file: string): Promise<void> {
  await sharp({ create: { width: canvas.width, height: canvas.height, channels: 3, background: { r: 0x10, g: 0x14, b: 0x18 } } })
    .png({ compressionLevel: 1 })
    .toFile(file);
}

function link(target: string, at: string): void {
  try {
    fs.symlinkSync(target, at);
  } catch {
    fs.copyFileSync(target, at);
  }
}

/** The note for an ffmpeg run that did not produce `file`, or null when it did. */
function encodeFailure(result: RunResult, file: string, outOfTime: string): string | null {
  if (result.error === 'timeout') return outOfTime;
  if (result.code !== 0 || !fs.existsSync(file)) {
    const why = result.stderr.trim().split('\n').filter(Boolean).at(-1) ?? result.error ?? `exit ${result.code}`;
    return `replay failed: ${why}`;
  }
  return null;
}
