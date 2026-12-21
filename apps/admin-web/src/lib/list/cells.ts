/**
 * The short forms of admin table cells (owner 2026-12-20): a cell shows a compact value and its
 * tooltip (and copy button, for a kind to paste) carries the full one. The short form is chosen by the kind of value, never
 * by cutting a word in two:
 *
 * - ids, hashes and R2 keys keep their start and end ("vid_8f3a2c…9b41d2");
 * - URLs keep their host and the end of the path ("example.com/…/video.mp4");
 * - a compound value ("Transcription · Arabic · workers-ai · @cf/openai/whisper-large-v3-turbo")
 *   drops its technical tail (model ids, URLs, paths) and keeps the words, each part separated by
 *   the shared mark (joinMeta: " · " in English, «، » in Arabic, never run together).
 *
 * Pure: the cell components and the unit tests use it.
 */
import { joinMeta } from '@al-ummah/shared-types';

const ELLIPSIS = '…';

/** Keeps `head` characters from the start and `tail` from the end when the value is longer than both and a few more. */
export function middleEllipsis(value: string, head = 8, tail = 6): string {
  const chars = Array.from(value);
  if (chars.length <= head + tail + 3) return value;
  return `${chars.slice(0, head).join('')}${ELLIPSIS}${chars.slice(-tail).join('')}`;
}

/** A URL as host and the last part of its path ("cdn.example.com/…/master.m3u8"); not a URL: middle ellipsis. */
export function shortUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return middleEllipsis(value, 16, 12);
  }
  const segments = url.pathname.split('/').filter(Boolean);
  const host = url.host;
  if (segments.length === 0) return host;
  const last = middleEllipsis(segments[segments.length - 1], 18, 10);
  return segments.length === 1 ? `${host}/${last}` : `${host}/${ELLIPSIS}/${last}`;
}

/** A technical tail: a model id ("@cf/…"), a URL, a path, or a long token with no spaces. */
export function isTechnicalTail(part: string): boolean {
  const p = part.trim();
  if (!p) return false;
  if (p.startsWith('@') || p.includes('://') || p.includes('/')) return true;
  return !/\s/.test(p) && p.length > 32;
}

/** A compound value's short and full text: the parts that are there, joined by the shared mark; the short one without technical tails. */
export function compoundValue(locale: string, parts: ReadonlyArray<string | null | undefined | false>): { short: string; full: string } {
  const present = parts.filter((p): p is string => typeof p === 'string' && p.trim() !== '');
  const kept = present.filter((p) => !isTechnicalTail(p));
  return { short: joinMeta(locale, kept.length ? kept : present.slice(0, 1), '·'), full: joinMeta(locale, present, '·') };
}

/**
 * The direction of a value by its first letter. `dir="auto"` does not look inside a <bdi> or a child with its
 * own `dir` (a link around a name), so an Arabic value there counted as left to right and lost its beginning
 * to the ellipsis instead of its end.
 */
export function valueDirection(value: string): 'ltr' | 'rtl' {
  const letter = value.match(/\p{L}/u)?.[0];
  return letter && /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/.test(letter) ? 'rtl' : 'ltr';
}

export type CellKind = 'text' | 'id' | 'url' | 'email' | 'path' | 'key' | 'version' | 'error';

/** The kinds someone copies to paste elsewhere; only these get a copy button (owner 2026-12-20), never a label, a count, a cost or a date. */
export const isCopyKind = (kind: CellKind): boolean => kind !== 'text';

/** The short form of one value of a kind (the others stay whole: the cell's end ellipsis cuts them when narrow). */
export function shortOf(kind: CellKind, value: string): string {
  if (kind === 'id') return middleEllipsis(value);
  if (kind === 'path') return middleEllipsis(value, 14, 14);
  if (kind === 'url') return shortUrl(value);
  return value;
}
