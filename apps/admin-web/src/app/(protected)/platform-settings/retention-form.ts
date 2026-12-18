/**
 * Platform settings → Retention (#1432): the card's input check. Whole days within the range,
 * typed in either digit set (٠–٩ or 0–9).
 */
import { parseDigits, type RetentionSettings } from '@al-ummah/shared-types';

export type RetentionCheck = { ok: true; value: RetentionSettings } | { ok: false; field: keyof RetentionSettings };

function wholeDays(text: string, range: { min: number; max: number }): number | null {
  const trimmed = parseDigits(text.trim());
  if (!/^\d+$/.test(trimmed)) return null;
  const n = Number(trimmed);
  return n >= range.min && n <= range.max ? n : null;
}

export function checkRetentionInput(restoreText: string, errorText: string, range: { min: number; max: number }): RetentionCheck {
  const softDeleteDays = wholeDays(restoreText, range);
  if (softDeleteDays === null) return { ok: false, field: 'softDeleteDays' };
  const errorDays = wholeDays(errorText, range);
  if (errorDays === null) return { ok: false, field: 'errorDays' };
  return { ok: true, value: { softDeleteDays, errorDays } };
}

/** Each field's own check (both can be wrong at once), for aria-invalid and the error under it. */
export function retentionFieldProblems(restoreText: string, errorText: string, range: { min: number; max: number }): Record<keyof RetentionSettings, boolean> {
  return { softDeleteDays: wholeDays(restoreText, range) === null, errorDays: wholeDays(errorText, range) === null };
}

const DAY_MS = 86_400_000;

export interface Shortening {
  field: keyof RetentionSettings;
  /** The configured window: what was deleted (recorded) until now keeps it, the last of it until `until` */
  from: number;
  to: number;
  until: string;
}

/**
 * The windows a save would shorten (below the configured window), with the date the last item kept
 * on the old one runs out: the same rule as shared-types `nextRetentionWindow`. A field left at its
 * configured value is not a shortening. Empty when nothing shortens.
 */
export function retentionShortenings(
  value: RetentionSettings,
  configured: RetentionSettings,
  now: number = Date.now(),
): Shortening[] {
  const out: Shortening[] = [];
  const add = (field: keyof RetentionSettings, from: number, to: number) => {
    if (to < from) out.push({ field, from, to, until: new Date(now + from * DAY_MS).toISOString() });
  };
  add('softDeleteDays', configured.softDeleteDays, value.softDeleteDays);
  add('errorDays', configured.errorDays, value.errorDays);
  return out;
}

/** A history value; `failed` when the save after its audit row did not complete. */
export function parseHistoryValue(raw: string | null): { softDeleteDays: number; errorDays: number; failed: boolean } | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as { softDeleteDays?: unknown; errorDays?: unknown; failed?: unknown };
    return typeof v.softDeleteDays === 'number' && typeof v.errorDays === 'number' ? { softDeleteDays: v.softDeleteDays, errorDays: v.errorDays, failed: v.failed === true } : null;
  } catch {
    return null;
  }
}
