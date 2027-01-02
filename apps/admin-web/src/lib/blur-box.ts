/** The boxes drawn on a video around somebody the check missed: parts of the picture's width and height, from 0 to 1. */
import { parseDigits } from '@al-ummah/shared-types';
import type { Box } from './api/blur-women-types';

/** Smaller than this nobody can take hold of it */
export const LEAST = 0.04;
/** As api-videos takes them (blur-corrections.ts MARK_MS) */
export const MARK_MS = [1000, 600_000] as const;
const clamp = (v: number, low: number, high: number) => Math.min(high, Math.max(low, v));
const part = (v: number) => Math.round(v * 1e4) / 1e4;

export function moveBox([x0, y0, x1, y1]: Box, dx: number, dy: number): Box {
  const x = clamp(dx, -x0, 1 - x1);
  const y = clamp(dy, -y0, 1 - y1);
  return [part(x0 + x), part(y0 + y), part(x1 + x), part(y1 + y)];
}
/** Its right and lower edges move */
export const sizeBox = ([x0, y0, x1, y1]: Box, dx: number, dy: number): Box => [x0, y0, part(clamp(x1 + dx, Math.min(1, x0 + LEAST), 1)), part(clamp(y1 + dy, Math.min(1, y0 + LEAST), 1))];

const STEP = 0.01;
/** An arrow key moves it, with Shift its size changes. Null: another key. */
export function keyOnBox(box: Box, key: string, shift: boolean): Box | null {
  const [x, y] = { ArrowLeft: [-STEP, 0], ArrowRight: [STEP, 0], ArrowUp: [0, -STEP], ArrowDown: [0, STEP] }[key] ?? [0, 0];
  return !x && !y ? null : (shift ? sizeBox : moveBox)(box, x!, y!);
}

/** "3:05", "1:02:03" or "45", in either digits, as milliseconds. Null: no time. */
export function parseClock(text: string): number | null {
  const clean = parseDigits(text).trim();
  if (!/^\d{1,6}$|^(\d{1,2}:)?\d{1,3}:[0-5]\d$/.test(clean)) return null;
  return clean.split(':').reduce((sum, n) => sum * 60 + Number(n), 0) * 1000;
}
export const fits = (fromMs: number | null, toMs: number | null): boolean => fromMs !== null && toMs !== null && toMs - fromMs >= MARK_MS[0] && toMs - fromMs <= MARK_MS[1];

/** Where the picture itself is in the player, which leaves bars beside a tall one. */
export function pictureIn(player: { width: number; height: number }, video: { width: number; height: number }) {
  const scale = Math.min(player.width / (video.width || 16), player.height / (video.height || 9));
  const width = (video.width || 16) * scale;
  const height = (video.height || 9) * scale;
  return { left: (player.width - width) / 2, top: (player.height - height) / 2, width, height };
}
