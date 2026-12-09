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
