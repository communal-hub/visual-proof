import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';

export function tmpDir(prefix = 'vp-test-'): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

export function write(root: string, rel: string, content: string): void {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

export function git(repo: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
}

export function initRepo(): string {
  const repo = tmpDir('vp-repo-');
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'config', 'user.email', 'test@example.test');
  git(repo, 'config', 'commit.gpgsign', 'false');
  return repo;
}

export function commitAll(repo: string, message = 'commit'): void {
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', message);
}

/** A flat grey PNG with solid rectangles on it. */
export async function png(file: string, width: number, height: number, rects: Array<{ x: number; y: number; w: number; h: number; rgb?: [number, number, number] }> = []): Promise<string> {
  const data = Buffer.alloc(width * height * 3, 0xee);
  for (const { x, y, w, h, rgb = [200, 30, 30] } of rects) {
    for (let yy = y; yy < y + h; yy++) for (let xx = x; xx < x + w; xx++) data.set(rgb, (yy * width + xx) * 3);
  }
  await sharp(data, { raw: { width, height, channels: 3 } }).png({ compressionLevel: 1 }).toFile(file);
  return file;
}
