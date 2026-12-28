/**
 * Form checks for Platform settings → Community post uploads (#1430), kept apart from the client
 * component so they can be tested without React.
 */
import { EDGE_RATE_LIMIT_CEILINGS, parseDigits, type CommunityUploadSizes } from '@al-ummah/shared-types';

/** The typed whole number, or null when it is not one or outside the range. */
export function wholeInRange(text: string, range: { min: number; max: number }): number | null {
  const trimmed = parseDigits(text.trim());
  if (!/^\d+$/.test(trimmed)) return null;
  const v = Number(trimmed);
  return v >= range.min && v <= range.max ? v : null;
}

/** The first problem with the typed sizes, or null (whole MB within the range). */
export function checkCommunityUploadInput(
  imageText: string,
  gifText: string,
  range: { min: number; max: number },
): { ok: true; value: CommunityUploadSizes } | { ok: false; field: 'imageMb' | 'gifMb' } {
  const imageMb = wholeInRange(imageText, range);
  if (imageMb === null) return { ok: false, field: 'imageMb' };
  const gifMb = wholeInRange(gifText, range);
  if (gifMb === null) return { ok: false, field: 'gifMb' };
  return { ok: true, value: { imageMb, gifMb } };
}

/**
 * One rate-limit history row: the bindings it changed, with their value before and after. A binding a side
 * leaves out is at its ceiling (rows written before #2436 kept only the stored overrides), so going back to
 * the ceiling shows "Comments 5 → Comments 10". Nothing changed: every binding named, as a reminder of the save.
 */
export function rateLimitHistoryDiff(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): { names: string[]; before: Record<string, number>; after: Record<string, number> } {
  const ceilings = EDGE_RATE_LIMIT_CEILINGS as Record<string, number>;
  const known = (k: string) => k in ceilings;
  const value = (doc: Record<string, unknown>, k: string) => (typeof doc[k] === 'number' ? (doc[k] as number) : ceilings[k]);
  const named = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(known);
  const all = Object.keys(ceilings).filter((k) => named.includes(k));
  const changed = all.filter((k) => value(before, k) !== value(after, k));
  const names = changed.length > 0 ? changed : all.filter((k) => typeof after[k] === 'number');
  return {
    names,
    before: Object.fromEntries(names.map((k) => [k, value(before, k)])),
    after: Object.fromEntries(names.map((k) => [k, value(after, k)])),
  };
}
