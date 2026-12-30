import sharp, { type Sharp } from 'sharp';

/**
 * The replay's storyboard (v0.14): what the video shows for each headline. A screen with a before frame becomes a
 * before/after flip of the part of the page that changed, at full size, with the change outlined; a small change
 * gets a closer look. Everything here is images and geometry: `replay.ts` turns the shots into the video.
 */

export interface Size {
  width: number;
  height: number;
}

export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** One headline of the proof, as the replay shows it. */
export interface ReplayScreen {
  /** `/facilities/3` or `sidecar booking / open`. */
  label: string;
  /** What the change should show here: the claim line, else the caption. */
  text?: string;
  /** Absolute path of the still at HEAD. */
  after: string;
  /** Absolute path of the merge-base still, when there is a usable one. */
  before?: string;
  /** Sidecar stills only: the motion clip directory of the run the still came from. */
  clip?: string;
}

export type Badge = 'BEFORE' | 'AFTER' | 'AFTER 2x' | 'NEW' | 'NO VISIBLE CHANGE';

/** One picture of the video: a window of a still, shown for `units` (half a `secondsPerFrame` each). */
export interface Shot {
  source: string;
  /** The part of the still that fills the canvas, in the still's pixels. It may run past the still's bottom. */
  window: Box;
  /** The change, in the still's pixels; drawn when it is worth pointing at. */
  outline?: Box;
  badge: Badge;
  units: number;
}

/** What comparing a before and an after still found. */
export type Change =
  | { kind: 'changed'; box: Box }
  /** No pixel differs. */
  | { kind: 'same' }
  /** The two cannot be laid over each other (different widths). */
  | { kind: 'incomparable' };

/** Stills are compared at 1/CELL size: quick, and a one-pixel rendering wobble averages out. */
export const CELL = 4;
/** A cell differs when a channel is this far apart (0 to 255) after the downscale. */
const THRESHOLD = 20;
/** Fewer changed cells than this is noise. */
const MIN_CELLS = 2;
/** Changed rows closer than this (in cells) belong to one band. */
const BAND_GAP = 12;
/** Room kept around the change (px). */
export const MARGIN = 14;

export const UNITS_BEFORE = 2;
export const UNITS_AFTER = 3;
export const UNITS_ZOOM = 2;
/** A change is small when it fits in this share of the canvas each way: it gets the closer look. */
const SMALL = 0.4;
/** An outline around more than this share of the picture points at nothing. */
const OUTLINE_MAX_SHARE = 0.6;

/** Which cells differ between two same-width RGB buffers, top-aligned. Rows only one of them has are 2, not 1. */
export function changeMask(a: Buffer, aHeight: number, b: Buffer, bHeight: number, width: number): { mask: Uint8Array; height: number } {
  const height = Math.max(aHeight, bHeight);
  const shared = Math.min(aHeight, bHeight);
  const mask = new Uint8Array(width * height);
  for (let y = 0; y < shared; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 3;
      if (Math.abs(a[i]! - b[i]!) > THRESHOLD || Math.abs(a[i + 1]! - b[i + 1]!) > THRESHOLD || Math.abs(a[i + 2]! - b[i + 2]!) > THRESHOLD) mask[y * width + x] = 1;
    }
  }
  mask.fill(2, shared * width);
  return { mask, height };
}

/**
 * Where the change is, in cells: the box around every changed cell when that is at most `maxHeight` tall, else the
 * box of the band of rows that changed most (a change that pushes the rest of the page down marks everything below
 * it; the place to look is where it starts). Rows only one still has (the page got longer or shorter) are the answer
 * only when nothing else changed: they are where a change ends up, not where it is. Null when nothing changed.
 */
export function changeBox(mask: Uint8Array, width: number, height: number, maxHeight: number): Box | null {
  const count = (value: number): { rows: Uint32Array; total: number } => {
    const rows = new Uint32Array(height);
    let total = 0;
    for (let y = 0; y < height; y++) {
      let n = 0;
      for (let x = 0; x < width; x++) if (mask[y * width + x] === value) n++;
      rows[y] = n;
      total += n;
    }
    return { rows, total };
  };
  let value = 1;
  let { rows, total } = count(value);
  if (total < MIN_CELLS) {
    value = 2;
    ({ rows, total } = count(value));
    if (total === 0) return null;
  }

  const bands: Array<{ top: number; bottom: number; cells: number }> = [];
  for (let y = 0; y < height; y++) {
    if (rows[y] === 0) continue;
    const last = bands.at(-1);
    if (last && y - last.bottom <= BAND_GAP) {
      last.bottom = y;
      last.cells += rows[y]!;
    } else {
      bands.push({ top: y, bottom: y, cells: rows[y]! });
    }
  }
  let top = bands[0]!.top;
  let bottom = bands.at(-1)!.bottom;
  if (bottom - top + 1 > maxHeight) {
    const heaviest = bands.reduce((best, band) => (band.cells > best.cells ? band : best));
    ({ top, bottom } = heaviest);
  }
  let left = width;
  let right = -1;
  for (let y = top; y <= bottom; y++) {
    if (rows[y] === 0) continue;
    for (let x = 0; x < width; x++) {
      if (mask[y * width + x] !== value) continue;
      if (x < left) left = x;
      if (x > right) right = x;
    }
  }
  return { x: left, y: top, width: right - left + 1, height: bottom - top + 1 };
}

async function small(file: string, width: number): Promise<{ data: Buffer; height: number }> {
  const { data, info } = await sharp(file).removeAlpha().toColourspace('srgb').resize({ width, kernel: 'linear' }).raw().toBuffer({ resolveWithObject: true });
  return { data, height: info.height };
}

export async function imageSize(file: string): Promise<Size> {
  const { width, height } = await sharp(file).metadata();
  if (!width || !height) throw new Error(`not an image: ${file}`);
  return { width, height };
}

/** Compare a before and an after still; the box is in the after still's pixels, with a margin, inside the still. */
export async function compareStills(before: string, after: string, canvas: Size): Promise<Change> {
  const [b, a] = await Promise.all([imageSize(before), imageSize(after)]);
  if (b.width !== a.width) return { kind: 'incomparable' };
  const width = Math.max(1, Math.round(a.width / CELL));
  const [sb, sa] = await Promise.all([small(before, width), small(after, width)]);
  const { mask, height } = changeMask(sb.data, sb.height, sa.data, sa.height, width);
  const scale = a.width / width;
  const cells = changeBox(mask, width, height, Math.floor((canvas.height * (a.width / canvas.width)) / scale));
  if (!cells) return { kind: 'same' };
  const x = Math.max(0, Math.floor(cells.x * scale) - MARGIN);
  const y = Math.max(0, Math.floor(cells.y * scale) - MARGIN);
  const right = Math.min(a.width, Math.ceil((cells.x + cells.width) * scale) + MARGIN);
  // A page that got shorter changed below the after still's end: the box stops at the still.
  const bottom = Math.min(a.height, Math.ceil((cells.y + cells.height) * scale) + MARGIN);
  if (bottom <= y) return { kind: 'changed', box: { x, y: Math.max(0, a.height - 1), width: right - x, height: 1 } };
  return { kind: 'changed', box: { x, y, width: right - x, height: bottom - y } };
}

const clamp = (n: number, min: number, max: number): number => Math.min(Math.max(n, min), Math.max(min, max));

/**
 * The part of a still that fills the canvas at `zoom`: the full width (half of it at 2x) around the change, or the
 * top of the page when there is nothing to point at. A change taller than the window is shown from its top.
 */
export function shotWindow(box: Box | null, image: Size, canvas: Size, zoom = 1): Box {
  const width = Math.round(image.width / zoom);
  const height = Math.round((canvas.height * image.width) / canvas.width / zoom);
  if (!box) return { x: 0, y: 0, width, height };
  const y = box.height > height ? box.y : box.y + box.height / 2 - height / 2;
  const x = box.x + box.width / 2 - width / 2;
  return { x: Math.round(clamp(x, 0, image.width - width)), y: Math.round(clamp(y, 0, image.height - height)), width, height };
}

/** The shots of one screen: before then after on the same window, a closer look for a small change. */
export function screenShots(screen: ReplayScreen, after: Size, change: Change | null, canvas: Size): Shot[] {
  if (!screen.before || !change || change.kind === 'incomparable') {
    return [{ source: screen.after, window: shotWindow(null, after, canvas), badge: screen.before ? 'AFTER' : 'NEW', units: UNITS_AFTER }];
  }
  if (change.kind === 'same') {
    return [{ source: screen.after, window: shotWindow(null, after, canvas), badge: 'NO VISIBLE CHANGE', units: UNITS_AFTER }];
  }
  const { box } = change;
  const window = shotWindow(box, after, canvas);
  const outline = box.width * box.height <= window.width * window.height * OUTLINE_MAX_SHARE ? box : undefined;
  const shots: Shot[] = [
    { source: screen.before, window, outline, badge: 'BEFORE', units: UNITS_BEFORE },
    { source: screen.after, window, outline, badge: 'AFTER', units: UNITS_AFTER },
  ];
  if (box.width <= window.width * SMALL && box.height <= window.height * SMALL) {
    shots.push({ source: screen.after, window: shotWindow(box, after, canvas, 2), outline, badge: 'AFTER 2x', units: UNITS_ZOOM });
  }
  return shots;
}

const BACKGROUND = { r: 0x20, g: 0x20, b: 0x20 };

/** The outline as an SVG the size of the canvas: the change ringed, the rest dimmed a little. No text: no font needed. */
export function outlineSvg(outline: Box, window: Box, canvas: Size): string | null {
  const scale = canvas.width / window.width;
  const left = clamp((outline.x - window.x) * scale, 0, canvas.width);
  const top = clamp((outline.y - window.y) * scale, 0, canvas.height);
  const right = clamp((outline.x + outline.width - window.x) * scale, 0, canvas.width);
  const bottom = clamp((outline.y + outline.height - window.y) * scale, 0, canvas.height);
  if (right - left < 4 || bottom - top < 4) return null;
  const [x, y, w, h] = [left, top, right - left, bottom - top].map((n) => Math.round(n)) as [number, number, number, number];
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${canvas.width}" height="${canvas.height}">` +
    `<path fill-rule="evenodd" fill="#000" fill-opacity="0.16" d="M0 0H${canvas.width}V${canvas.height}H0Z M${x} ${y}h${w}v${h}h${-w}Z"/>` +
    `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="6" fill="none" stroke="#111" stroke-opacity="0.75" stroke-width="7"/>` +
    `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="6" fill="none" stroke="#ffb020" stroke-width="3"/>` +
    '</svg>'
  );
}

/** Write a shot as a canvas-sized PNG: its window of the still, scaled to the canvas width, padded where the still ends. */
export async function renderShot(shot: Shot, canvas: Size, out: string): Promise<void> {
  const image = await imageSize(shot.source);
  const scale = canvas.width / shot.window.width;
  const left = clamp(shot.window.x, 0, image.width - 1);
  const top = shot.window.y;
  const width = Math.min(shot.window.width, image.width - left);
  const height = Math.min(shot.window.height, image.height - top);

  let picture: Sharp;
  if (width < 1 || height < 1) {
    picture = sharp({ create: { width: canvas.width, height: canvas.height, channels: 3, background: BACKGROUND } });
  } else {
    const w = Math.min(canvas.width, Math.max(1, Math.round(width * scale)));
    const h = Math.min(canvas.height, Math.max(1, Math.round(height * scale)));
    const data = await sharp(shot.source)
      .removeAlpha()
      .extract({ left, top, width, height })
      .resize(w, h, { fit: 'fill', kernel: scale > 1 ? 'cubic' : 'lanczos3' })
      .extend({ right: canvas.width - w, bottom: canvas.height - h, background: BACKGROUND })
      .raw()
      .toBuffer();
    picture = sharp(data, { raw: { width: canvas.width, height: canvas.height, channels: 3 } });
  }
  const svg = shot.outline ? outlineSvg(shot.outline, shot.window, canvas) : null;
  if (svg) picture = picture.composite([{ input: Buffer.from(svg), left: 0, top: 0 }]);
  await picture.png({ compressionLevel: 1 }).toFile(out);
}
