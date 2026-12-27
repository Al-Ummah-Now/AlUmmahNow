/**
 * The concurrent transcodes range fields (R2Settings.tsx): what the typed values mean. Pure, so it is
 * unit tested; admin-api and api-videos check the same rules again (1 ≤ min ≤ max ≤ ceiling).
 */
import { LONG_VIDEOS_RANGE, ORIGINALS_RETENTION_RANGE, parseDigits, TRANSCODE_LIMIT_FLOOR, type LongVideos, type OriginalsRetention, type TranscodeRange } from '@al-ummah/shared-types';

/** The Cloudflare R2 settings section's anchor (R2Settings.tsx); Delivery's live figure links to it. */
export const R2_SETTINGS_ID = 'r2-settings';

export type RangeInputError = 'min_range' | 'max_range' | 'min_above_max' | 'unchanged';
export type RangeInput = { ok: true; value: TranscodeRange } | { ok: false; error: RangeInputError; field: 'min' | 'max' | null };

function whole(text: string, ceiling: number | null): number | null {
  // Eastern Arabic (Hindi) and Persian numerals typed on an Arabic keyboard read as their numbers
  const trimmed = parseDigits(text.trim());
  if (!/^\d{1,4}$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return value < TRANSCODE_LIMIT_FLOOR || (ceiling !== null && value > ceiling) ? null : value;
}

export function checkRangeInput(minText: string, maxText: string, ceiling: number | null, current: TranscodeRange): RangeInput {
  const min = whole(minText, ceiling);
  if (min === null) return { ok: false, error: 'min_range', field: 'min' };
  const max = whole(maxText, ceiling);
  if (max === null) return { ok: false, error: 'max_range', field: 'max' };
  if (min > max) return { ok: false, error: 'min_above_max', field: 'min' };
  if (min === current.min && max === current.max) return { ok: false, error: 'unchanged', field: null };
  return { ok: true, value: { min, max } };
}

export type RetentionInputError = 'retention_range' | 'max_range' | 'max_below_retention' | 'unchanged';
export type RetentionInput =
  | { ok: true; value: OriginalsRetention }
  | { ok: false; error: RetentionInputError; field: 'retentionDays' | 'maxDays' | null };

function days(text: string): number | null {
  const trimmed = parseDigits(text.trim());
  if (!/^\d{1,3}$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return value < ORIGINALS_RETENTION_RANGE.min || value > ORIGINALS_RETENTION_RANGE.max ? null : value;
}

/** The originals retention fields (OriginalsRetentionForm.tsx); api-videos checks the same rules again. */
export function checkRetentionInput(retentionText: string, maxText: string, current: OriginalsRetention): RetentionInput {
  const retentionDays = days(retentionText);
  if (retentionDays === null) return { ok: false, error: 'retention_range', field: 'retentionDays' };
  const maxDays = days(maxText);
  if (maxDays === null) return { ok: false, error: 'max_range', field: 'maxDays' };
  if (maxDays < retentionDays) return { ok: false, error: 'max_below_retention', field: 'maxDays' };
  if (retentionDays === current.retentionDays && maxDays === current.maxDays) return { ok: false, error: 'unchanged', field: null };
  return { ok: true, value: { retentionDays, maxDays } };
}

export type LongVideosInput = { ok: true; value: LongVideos } | { ok: false; error: 'machines_range' | 'unchanged' };

/** The long videos switch and its machines (LongVideosForm.tsx); api-videos checks the same rules again. */
export function checkLongVideosInput(enabled: boolean, machinesText: string, current: LongVideos): LongVideosInput {
  const maxMachines = whole(machinesText, LONG_VIDEOS_RANGE.max);
  if (maxMachines === null || maxMachines < LONG_VIDEOS_RANGE.min) return { ok: false, error: 'machines_range' };
  if (enabled === current.enabled && maxMachines === current.maxMachines) return { ok: false, error: 'unchanged' };
  return { ok: true, value: { enabled, maxMachines } };
}
