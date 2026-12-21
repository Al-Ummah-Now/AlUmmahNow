/**
 * Subtitle parser interface and base types
 */

import type { SubtitleData, SubtitleCue, ValidationError, ValidationResult } from '../subtitle.ts';

// tenant-safe: kept by cue
const sourceCueNumbers = new WeakMap<SubtitleCue, number>();
// tenant-safe: kept by cue
const zeroDurationRepaired = new WeakSet<SubtitleCue>();

/** Maximum duration of a single spoken cue (10 minutes, aligned with CAPTION_LIMITS.cueMaxMs). */
export const MAX_CUE_DURATION_MS = 600_000;
/** A track has no length limit: any timestamp that stays an exact whole number of ms is accepted. */
const MAX_TRACK_TIME_MS = Number.MAX_SAFE_INTEGER;

/** Record the 1-based cue position from the original file without adding enumerable properties to SubtitleCue. */
export function recordCueOrdinal(cue: SubtitleCue, ordinal: number): SubtitleCue {
  sourceCueNumbers.set(cue, ordinal);
  return cue;
}

/** The 1-based cue number in the source file (falls back to array position + 1 for synthetic cues). */
export function cueOrdinal(cue: SubtitleCue, fallbackIndex: number): number {
  return sourceCueNumbers.get(cue) ?? fallbackIndex + 1;
}

/** Mark a cue whose equal start/end timestamp was extended to 1 ms in a mixed valid file. */
export function markZeroDurationRepaired(cue: SubtitleCue): void {
  zeroDurationRepaired.add(cue);
}

/** True when a cue has a finite, non-negative, equal start and end timestamp that stays exact after +1 ms (no track length limit). */
export function isZeroDurationValidPoint(cue: SubtitleCue): boolean {
  if (!Number.isFinite(cue.startTime) || !Number.isFinite(cue.endTime)) return false;
  const startMs = Math.round(cue.startTime * 1000);
  const endMs = Math.round(cue.endTime * 1000);
  return startMs >= 0 && endMs === startMs && startMs < MAX_TRACK_TIME_MS;
}

/** True when a skipped empty/formatting-only spacer cue has finite, non-negative, non-reversed timing (any track length). */
export function isValidSpacerTiming(cue: SubtitleCue): boolean {
  if (!Number.isFinite(cue.startTime) || !Number.isFinite(cue.endTime)) return false;
  const startMs = Math.round(cue.startTime * 1000);
  const endMs = Math.round(cue.endTime * 1000);
  return startMs >= 0 && endMs >= startMs && endMs <= MAX_TRACK_TIME_MS;
}

/**
 * Base interface for subtitle parsers
 */
export interface SubtitleParser {
  /**
   * Parse subtitle content into structured data
   * @param content - Raw subtitle file content
   * @returns Parsed subtitle data
   */
  parse(content: string): SubtitleData;

  /**
   * Validate parsed subtitle data
   * @param data - Parsed subtitle data
   * @returns Validation result
   */
  validate(data: SubtitleData): ValidationResult;

  /**
   * Convert subtitle data to WebVTT format
   * @param data - Parsed subtitle data
   * @returns WebVTT formatted string
   */
  toWebVTT(data: SubtitleData): string;
}

/** Translate Arabic-Indic, extended Arabic-Indic and full-width digits in cue structure. */
export function normalizeCueDigits(value: string): string {
  return value.replace(/[٠-٩۰-۹０-９]/gu, digit => String(digit.charCodeAt(0) & 15));
}

/**
 * Parse timestamp string to seconds
 * @param timestamp - Timestamp string (e.g., "00:01:23.456")
 * @returns Time in seconds
 */
export function parseTimestamp(timestamp: string): number {
  const match = /^(?:(\d+):)?([0-5]\d):([0-5]\d)(?:[.,](\d{1,3}))?$/.exec(normalizeCueDigits(timestamp.trim()));
  if (!match) throw new Error(`Invalid timestamp format: ${timestamp}`);
  return Number(match[1] ?? 0) * 3600 + Number(match[2]) * 60 + Number(match[3])
    + Number((match[4] ?? '').padEnd(3, '0')) / 1000;
}

/**
 * Format seconds to WebVTT timestamp
 * @param seconds - Time in seconds
 * @returns WebVTT formatted timestamp (HH:MM:SS.mmm)
 */
export function formatTimestamp(seconds: number): string {
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const secs = Math.floor(seconds % 60);
  const milliseconds = Math.round((seconds % 1) * 1000);

  // locale-format: machine (a WebVTT cue time)
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${String(milliseconds).padStart(3, '0')}`;
}

const SCRIPT_OR_STYLE_BLOCK = /<(script|style)\b[^>]*>[\s\S]*?<\/\1\b[^>]*>/gi;
const HTML_TAG = /<[^>]+>/g;
const SOUND_ANNOTATION =
  /<\s*(music|applause|laughter|laughing|singing|cheering|coughing|sighs?|screaming|crying|whispering|inaudible|unintelligible|silence|beep|gunshot|doorbell|phone ringing|music playing)\s*>/gi;

/** Apply every removal until the text stops changing (a fixed point). */
function removeUntilStable(input: string, patterns: readonly RegExp[]): string {
  let out = input;
  let previous: string;
  do {
    previous = out;
    for (const pattern of patterns) out = out.replace(pattern, '');
  } while (out !== previous);
  return out;
}

/**
 * Sanitize subtitle text to prevent XSS
 * @param text - Raw subtitle text
 * @returns Sanitized text
 */
export function sanitizeText(text: string): string {
  // Preserve a narrow allowlist of common caption sound descriptions as safe plain text
  // before stripping markup so cues like "<music>" or "<applause>" do not become empty.
  text = text.replace(SOUND_ANNOTATION, '[$1]');

  // Remove script/style blocks with their bodies, then any tag, until nothing
  // changes: one removal must not join its neighbours into a new tag
  // (`<scr<b>ipt>`). An end tag may carry spaces or junk before '>'.
  text = removeUntilStable(text, [SCRIPT_OR_STYLE_BLOCK, HTML_TAG]);

  // Remove dangerous characters but preserve formatting
  text = text.replace(/[<>]/g, '');

  // Normalize whitespace
  text = text.replace(/\s+/g, ' ').trim();

  return text;
}

/**
 * Validate cue timing using integer milliseconds to avoid IEEE-754 boundary rounding errors.
 * @param cue - Subtitle cue
 * @returns True if timing is valid
 */
export function isValidTiming(cue: SubtitleCue): boolean {
  if (!Number.isFinite(cue.startTime) || !Number.isFinite(cue.endTime)) return false;
  const startMs = Math.round(cue.startTime * 1000);
  const endMs = Math.round(cue.endTime * 1000);
  return startMs >= 0 && endMs > startMs && endMs - startMs <= MAX_CUE_DURATION_MS;
}

/**
 * Check for timing overlaps
 * @param cues - Array of subtitle cues
 * @returns Array of overlapping cue pairs
 */
export function findTimingOverlaps(
  cues: SubtitleCue[],
  maxOverlaps = Infinity
): Array<{ cue1: number; cue2: number }> {
  const overlaps: Array<{ cue1: number; cue2: number }> = [];
  if (maxOverlaps <= 0) return overlaps;

  // In chronological input every comparison before the break yields a warning.
  // Keep the original pair order for files whose cues are out of order.
  const chronological = cues.every((cue, i) => Number.isFinite(cue.startTime)
    && cue.endTime > cue.startTime && (i === 0 || cues[i - 1].startTime <= cue.startTime));
  for (let i = 0; i < cues.length - 1; i++) {
    for (let j = i + 1; j < cues.length; j++) {
      const cue1 = cues[i];
      const cue2 = cues[j];

      if (chronological && cue2.startTime >= cue1.endTime) break;

      // Check if cues overlap
      if (
        (cue1.startTime <= cue2.startTime && cue1.endTime > cue2.startTime) ||
        (cue2.startTime <= cue1.startTime && cue2.endTime > cue1.startTime)
      ) {
        overlaps.push({ cue1: i, cue2: j });
        if (overlaps.length >= maxOverlaps) return overlaps;
      }
    }
  }

  return overlaps;
}

/**
 * Overlapping cues as warnings. Every format plays them as written (a WebVTT
 * player shows both cues at once), so an overlap never rejects a file; only
 * impossible timing does (see isValidTiming).
 */
const MAX_OVERLAP_WARNINGS = 500;

export function overlapWarnings(cues: SubtitleCue[]): ValidationError[] {
  const warnings: ValidationError[] = [];
  cues.forEach((cue, index) => {
    if (zeroDurationRepaired.has(cue)) {
      const num = cueOrdinal(cue, index);
      warnings.push({
        type: 'timing',
        message: `Zero-duration cue ${num} extended to 1ms`,
        cueIndex: num - 1,
      });
    }
  });
  for (const overlap of findTimingOverlaps(cues, MAX_OVERLAP_WARNINGS)) {
    const first = cueOrdinal(cues[overlap.cue1], overlap.cue1);
    const second = cueOrdinal(cues[overlap.cue2], overlap.cue2);
    warnings.push({
      type: 'timing' as const,
      message: `Timing overlap between cues ${first} and ${second}`,
      cueIndex: first - 1,
    });
  }
  return warnings;
}
