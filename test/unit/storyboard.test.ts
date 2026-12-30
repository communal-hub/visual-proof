import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { beforeAll, describe, expect, it } from 'vitest';
import { CELL, MARGIN, UNITS_AFTER, UNITS_BEFORE, UNITS_ZOOM, changeBox, changeMask, compareStills, outlineSvg, renderShot, screenShots, shotWindow, type Change } from '../../src/storyboard.js';
import { png, tmpDir } from './helpers.js';

const canvas = { width: 1280, height: 800 };

/** A mask of `width` x `height` cells with the given cells set. */
function mask(width: number, height: number, cells: Array<[number, number, number?]>): Uint8Array {
  const m = new Uint8Array(width * height);
  for (const [x, y, v = 1] of cells) m[y * width + x] = v;
  return m;
}

describe('changeMask', () => {
  it('marks cells a channel apart, and the rows only one still has as 2', () => {
    const a = Buffer.alloc(2 * 2 * 3, 100);
    const b = Buffer.alloc(2 * 3 * 3, 100);
    b[3] = 200; // cell (1, 0), red
    b[6] = 110; // cell (0, 1): within the threshold
    const { mask: m, height } = changeMask(a, 2, b, 3, 2);
    expect(height).toBe(3);
    expect([...m]).toEqual([0, 1, 0, 0, 2, 2]);
  });
});

describe('changeBox', () => {
  it('is the box around every changed cell when that fits', () => {
    expect(changeBox(mask(20, 40, [[3, 5], [8, 9], [4, 20]]), 20, 40, 30)).toEqual({ x: 3, y: 5, width: 6, height: 16 });
  });

  it('is null when nothing changed, or one cell did', () => {
    expect(changeBox(mask(10, 10, []), 10, 10, 10)).toBeNull();
    expect(changeBox(mask(10, 10, [[2, 2]]), 10, 10, 10)).toBeNull();
  });

  it('a change taller than the window: the band that changed most', () => {
    const cells: Array<[number, number]> = [[1, 2], [2, 2]];
    for (let x = 5; x < 15; x++) for (let y = 60; y < 64; y++) cells.push([x, y]);
    expect(changeBox(mask(20, 100, cells), 20, 100, 30)).toEqual({ x: 5, y: 60, width: 10, height: 4 });
  });

  it('rows only one still has do not outweigh a change in the page itself', () => {
    const cells: Array<[number, number, number?]> = [[4, 3], [5, 3], [6, 4]];
    for (let x = 0; x < 20; x++) for (let y = 80; y < 100; y++) cells.push([x, y, 2]);
    expect(changeBox(mask(20, 100, cells), 20, 100, 30)).toEqual({ x: 4, y: 3, width: 3, height: 2 });
  });

  it('when only the length changed, the new rows are the change', () => {
    const cells: Array<[number, number, number?]> = [];
    for (let x = 0; x < 20; x++) for (let y = 90; y < 100; y++) cells.push([x, y, 2]);
    expect(changeBox(mask(20, 100, cells), 20, 100, 30)).toEqual({ x: 0, y: 90, width: 20, height: 10 });
  });
});

describe('shotWindow', () => {
  const page = { width: 1280, height: 3000 };

  it('without a change: the top of the page at full size', () => {
    expect(shotWindow(null, page, canvas)).toEqual({ x: 0, y: 0, width: 1280, height: 800 });
  });

  it('centres the change, inside the page', () => {
    expect(shotWindow({ x: 600, y: 1500, width: 100, height: 100 }, page, canvas)).toEqual({ x: 0, y: 1150, width: 1280, height: 800 });
    expect(shotWindow({ x: 0, y: 10, width: 100, height: 40 }, page, canvas).y).toBe(0);
    expect(shotWindow({ x: 0, y: 2950, width: 100, height: 40 }, page, canvas).y).toBe(2200);
  });

  it('a change taller than the window is shown from its top', () => {
    expect(shotWindow({ x: 0, y: 400, width: 1280, height: 2000 }, page, canvas).y).toBe(400);
  });

  it('a page shorter than the window starts at its top', () => {
    expect(shotWindow({ x: 0, y: 300, width: 50, height: 50 }, { width: 1280, height: 500 }, canvas)).toEqual({ x: 0, y: 0, width: 1280, height: 800 });
  });

  it('at 2x: half the page each way around the change', () => {
    expect(shotWindow({ x: 1000, y: 1500, width: 100, height: 100 }, page, canvas, 2)).toEqual({ x: 640, y: 1350, width: 640, height: 400 });
  });

  it('a still wider than the canvas keeps the canvas shape', () => {
    expect(shotWindow(null, { width: 2560, height: 4000 }, canvas)).toEqual({ x: 0, y: 0, width: 2560, height: 1600 });
  });
});

describe('screenShots', () => {
  const after = { width: 1280, height: 3000 };
  const pair = { label: '/a', after: 'after.png', before: 'before.png' };

  it('no before still: the screen is new', () => {
    expect(screenShots({ label: '/a', after: 'after.png' }, after, null, canvas)).toEqual([{ source: 'after.png', window: { x: 0, y: 0, width: 1280, height: 800 }, badge: 'NEW', units: UNITS_AFTER }]);
  });

  it('nothing differs: one shot that says so', () => {
    expect(screenShots(pair, after, { kind: 'same' }, canvas).map((s) => s.badge)).toEqual(['NO VISIBLE CHANGE']);
  });

  it('stills that cannot be compared: the after alone', () => {
    expect(screenShots(pair, after, { kind: 'incomparable' }, canvas).map((s) => s.badge)).toEqual(['AFTER']);
  });

  it('a small change: before and after on the same window, outlined, then a closer look', () => {
    const box = { x: 800, y: 1200, width: 200, height: 80 };
    const shots = screenShots(pair, after, { kind: 'changed', box }, canvas);
    expect(shots.map((s) => [s.badge, s.source, s.units])).toEqual([
      ['BEFORE', 'before.png', UNITS_BEFORE],
      ['AFTER', 'after.png', UNITS_AFTER],
      ['AFTER 2x', 'after.png', UNITS_ZOOM],
    ]);
    expect(shots[0]!.window).toEqual(shots[1]!.window);
    expect(shots.every((s) => s.outline === box)).toBe(true);
    expect(shots[2]!.window).toEqual({ x: 580, y: 1040, width: 640, height: 400 });
  });

  it('a change that fills the window: the pair, with nothing to point at', () => {
    const shots = screenShots(pair, after, { kind: 'changed', box: { x: 0, y: 200, width: 1280, height: 2500 } }, canvas);
    expect(shots.map((s) => s.badge)).toEqual(['BEFORE', 'AFTER']);
    expect(shots[0]!.window.y).toBe(200);
    expect(shots.some((s) => s.outline)).toBe(false);
  });
});

describe('outlineSvg', () => {
  it('rings the change where it falls on the canvas, without text', () => {
    const svg = outlineSvg({ x: 700, y: 1100, width: 100, height: 50 }, { x: 640, y: 1000, width: 640, height: 400 }, canvas)!;
    expect(svg).toContain('x="120" y="200" width="200" height="100"');
    expect(svg).not.toContain('<text');
  });

  it('is nothing for a change outside the window', () => {
    expect(outlineSvg({ x: 0, y: 0, width: 50, height: 50 }, { x: 0, y: 1000, width: 1280, height: 800 }, canvas)).toBeNull();
  });
});

describe('compareStills and renderShot', () => {
  let dir: string;
  beforeAll(() => {
    dir = tmpDir('vp-storyboard-');
  });
  const pixel = async (file: string, x: number, y: number): Promise<number[]> => {
    const { data, info } = await sharp(file).raw().toBuffer({ resolveWithObject: true });
    return [...data.subarray((y * info.width + x) * info.channels, (y * info.width + x) * info.channels + 3)];
  };

  it('finds the changed part of a long page, with a margin', async () => {
    const before = await png(path.join(dir, 'b1.png'), 1280, 2400);
    const after = await png(path.join(dir, 'a1.png'), 1280, 2400, [{ x: 400, y: 1600, w: 120, h: 40 }]);
    const change = (await compareStills(before, after, canvas)) as Extract<Change, { kind: 'changed' }>;
    expect(change.kind).toBe('changed');
    expect(Math.abs(change.box.x - (400 - MARGIN))).toBeLessThanOrEqual(CELL);
    expect(Math.abs(change.box.y - (1600 - MARGIN))).toBeLessThanOrEqual(CELL);
    expect(Math.abs(change.box.width - (120 + 2 * MARGIN))).toBeLessThanOrEqual(2 * CELL);
    expect(Math.abs(change.box.height - (40 + 2 * MARGIN))).toBeLessThanOrEqual(2 * CELL);
  });

  it('identical stills are the same; different widths cannot be compared', async () => {
    const a = await png(path.join(dir, 's1.png'), 640, 400);
    const b = await png(path.join(dir, 's2.png'), 640, 400);
    const wide = await png(path.join(dir, 's3.png'), 800, 400);
    expect(await compareStills(a, b, canvas)).toEqual({ kind: 'same' });
    expect(await compareStills(a, wide, canvas)).toEqual({ kind: 'incomparable' });
  });

  it('a page that only got longer: the new rows', async () => {
    const before = await png(path.join(dir, 'l1.png'), 1280, 1000);
    const after = await png(path.join(dir, 'l2.png'), 1280, 1200);
    const change = (await compareStills(before, after, canvas)) as Extract<Change, { kind: 'changed' }>;
    expect(change.box.y).toBeGreaterThan(900);
    expect(change.box.y + change.box.height).toBe(1200);
  });

  it('renders the window at canvas size, the change ringed', async () => {
    const after = await png(path.join(dir, 'r1.png'), 1280, 2400, [{ x: 400, y: 1600, w: 120, h: 40 }]);
    const out = path.join(dir, 'shot.png');
    const box = { x: 376, y: 1576, width: 168, height: 88 };
    await renderShot({ source: after, window: shotWindow(box, { width: 1280, height: 2400 }, canvas), outline: box, badge: 'AFTER', units: 3 }, canvas, out);
    expect(await sharp(out).metadata()).toMatchObject({ width: 1280, height: 800, format: 'png' });
    expect(await pixel(out, 460, 400)).toEqual([200, 30, 30]); // the change, centred, untouched
    expect(await pixel(out, 376, 400)).toEqual([0xff, 0xb0, 0x20]); // the ring
    expect((await pixel(out, 100, 100))[0]).toBeLessThan(0xee); // the rest dimmed
  });

  it('a 2x shot enlarges, and a window past the end of the still is padded', async () => {
    const after = await png(path.join(dir, 'z1.png'), 1280, 500, [{ x: 0, y: 0, w: 100, h: 100 }]);
    const out = path.join(dir, 'zoom.png');
    await renderShot({ source: after, window: { x: 0, y: 0, width: 640, height: 400 }, badge: 'AFTER 2x', units: 2 }, canvas, out);
    expect(await pixel(out, 190, 190)).toEqual([200, 30, 30]);
    expect(await pixel(out, 210, 210)).toEqual([0xee, 0xee, 0xee]);
    await renderShot({ source: after, window: { x: 0, y: 0, width: 1280, height: 800 }, badge: 'AFTER', units: 2 }, canvas, out);
    expect(await pixel(out, 600, 700)).toEqual([0x20, 0x20, 0x20]);
    await renderShot({ source: after, window: { x: 0, y: 900, width: 1280, height: 800 }, badge: 'BEFORE', units: 2 }, canvas, out);
    expect(await sharp(out).metadata()).toMatchObject({ width: 1280, height: 800 });
    expect(fs.existsSync(out)).toBe(true);
  });
});
