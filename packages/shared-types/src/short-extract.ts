/**
 * Shorts made from a creator's own videos (wiki AUN-SHORTS-EXTRACT) and the AI suggestions that
 * hand off to it (wiki AUN-SHORTS-SUGGEST): the request and status contracts and the pure helpers
 * every app shares (api-videos, the media job, the web and desktop Studio).
 *
 * Ships dark: the `shortsExtract`, `shortsSuggest` and `shortsSuggestAuto` switches are off by
 * default and the creator-tier allowances are 0, so nothing here is reachable until an admin turns
 * a switch on and gives a tier an allowance.
 */
import './zod-setup.ts';
import * as z from 'zod';
import type { CaptionCue } from './captions';
import { SHORT_MAX_SECONDS } from './video-format.ts';
import { VIDEO_TITLE_MAX } from './video-title.ts';

/** Shortest Short a creator can cut, in seconds (inclusive). */
export const SHORT_EXTRACT_MIN_SECONDS = 5;
/** Longest Short a creator can cut, in seconds (inclusive): the Short rule's limit. */
export const SHORT_EXTRACT_MAX_SECONDS = SHORT_MAX_SECONDS;
/** A Short is a normal video: the same title cap (video-title.ts) and description limit (bulk-rename.ts). */
export const SHORT_EXTRACT_TITLE_MAX = VIDEO_TITLE_MAX;
export const SHORT_EXTRACT_DESCRIPTION_MAX = 5000;
/** Caption cues shorter than this after the cut are dropped (SE9): a flash of text nobody can read. */
export const SHORT_CAPTION_MIN_CUE_MS = 200;
/** The largest frame a Short is rendered at (never upscaled, SE5). */
export const SHORT_FRAME = Object.freeze({ width: 1080, height: 1920 });

// --- Framing (SE4) -------------------------------------------------------------------------------

export const SHORT_FRAMING_MODES = ['crop', 'blur_fit', 'original'] as const;
export type ShortFramingMode = (typeof SHORT_FRAMING_MODES)[number];
export const SHORT_ASPECTS = ['9:16', '1:1'] as const;
export type ShortAspect = (typeof SHORT_ASPECTS)[number];

/**
 * How the source is framed in the Short:
 * - `crop`: a 9:16 (or 1:1) window over the full height, panned by `cropX` (0 = left edge, 1 = right
 *   edge, 0.5 = centred; always measured from the left, also in the Arabic UI);
 * - `blur_fit`: the whole frame centred on a blurred, zoomed copy of itself (slides, on-screen text);
 * - `original`: as it is, for sources that are already vertical or square.
 */
export const shortFramingSchema = z.discriminatedUnion('mode', [
  z.strictObject({
    mode: z.literal('crop'),
    aspect: z.enum(SHORT_ASPECTS).default('9:16'),
    cropX: z.number().min(0).max(1).default(0.5),
  }),
  z.strictObject({ mode: z.literal('blur_fit'), aspect: z.enum(SHORT_ASPECTS).default('9:16') }),
  z.strictObject({ mode: z.literal('original') }),
]);
export type ShortFraming = z.output<typeof shortFramingSchema>;
export type ShortFramingInput = z.input<typeof shortFramingSchema>;

/** The framing a request gets when it names none: a centred 9:16 crop. */
export const DEFAULT_SHORT_FRAMING: ShortFraming = Object.freeze({ mode: 'crop', aspect: '9:16', cropX: 0.5 }) as ShortFraming;

// --- Request -------------------------------------------------------------------------------------

/** Visibility at creation: `scheduled` is set later in the normal editor. */
export const SHORT_EXTRACT_VISIBILITIES = ['draft', 'unlisted', 'public'] as const;
export type ShortExtractVisibility = (typeof SHORT_EXTRACT_VISIBILITIES)[number];

/** Why a range is refused (the API's 422 codes, wiki AUN-SHORTS-EXTRACT §5.3). */
export type ShortRangeError = 'range_invalid' | 'range_too_short' | 'range_too_long';

/**
 * A cut's range, in seconds of the source: `null` when it is a valid Short, else the reason.
 * `SHORT_EXTRACT_MIN_SECONDS <= endSec - startSec <= SHORT_EXTRACT_MAX_SECONDS`, both ends finite,
 * `startSec >= 0`, and within `durationSec` when it is known.
 */
export function shortRangeError(startSec: number, endSec: number, durationSec?: number | null): ShortRangeError | null {
  if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || startSec < 0 || endSec <= startSec) return 'range_invalid';
  if (durationSec !== undefined && durationSec !== null && Number.isFinite(durationSec) && endSec > durationSec) return 'range_invalid';
  // Compared in whole milliseconds so 0.1 + 0.2 style float noise never refuses an exact 5 s or 180 s cut
  const lengthMs = Math.round(endSec * 1000) - Math.round(startSec * 1000);
  if (lengthMs < SHORT_EXTRACT_MIN_SECONDS * 1000) return 'range_too_short';
  if (lengthMs > SHORT_EXTRACT_MAX_SECONDS * 1000) return 'range_too_long';
  return null;
}

const trimmed = (max: number) => z.string().trim().max(max);

/**
 * `POST /api/studio/projects/:videoId/shorts` body. Times are seconds of the source (fractions
 * allowed: the extractor's handles move in 0.1 s steps). `includeSourceLink` shows viewers
 * "From: <full video>" while the source is public or unlisted (SE10); `suggestionId` records the
 * AUN-SHORTS-SUGGEST suggestion this Short came from.
 */
export const shortExtractRequestSchema = z
  .strictObject({
    startSec: z.number().nonnegative(),
    endSec: z.number().positive(),
    framing: shortFramingSchema.default(DEFAULT_SHORT_FRAMING),
    title: trimmed(SHORT_EXTRACT_TITLE_MAX).min(1),
    description: trimmed(SHORT_EXTRACT_DESCRIPTION_MAX).optional(),
    visibility: z.enum(SHORT_EXTRACT_VISIBILITIES).default('draft'),
    includeSourceLink: z.boolean().default(true),
    copyCaptions: z.boolean().default(true),
    suggestionId: z.uuid().optional(),
  })
  .superRefine((value, ctx) => {
    const error = shortRangeError(value.startSec, value.endSec);
    if (error) ctx.addIssue({ code: 'custom', path: ['endSec'], message: error });
  });
export type ShortExtractRequest = z.output<typeof shortExtractRequestSchema>;
export type ShortExtractRequestInput = z.input<typeof shortExtractRequestSchema>;

// --- Status --------------------------------------------------------------------------------------

/**
 * `queued` → `rendering` (the cut) → `processing` (the Short's own transcode) → `ready`; or
 * `failed` / `cancelled`. Only `ready` counts against the monthly allowance.
 */
export const SHORT_EXTRACTION_STATUSES = ['queued', 'rendering', 'processing', 'ready', 'failed', 'cancelled'] as const;
export type ShortExtractionStatus = (typeof SHORT_EXTRACTION_STATUSES)[number];
export const shortExtractionStatusSchema = z.enum(SHORT_EXTRACTION_STATUSES);

/** Statuses that will not change any more. */
export const isShortExtractionFinished = (status: ShortExtractionStatus): boolean => status === 'ready' || status === 'failed' || status === 'cancelled';

/** One extraction as Studio lists it (a `short_extractions` row). */
export const shortExtractionViewSchema = z.strictObject({
  id: z.string(),
  channelId: z.string(),
  sourceVideoId: z.string(),
  /** The new Short, once it exists */
  targetVideoId: z.string().nullable(),
  startSec: z.number(),
  endSec: z.number(),
  framing: shortFramingSchema,
  title: z.string(),
  visibility: z.enum(SHORT_EXTRACT_VISIBILITIES),
  includeSourceLink: z.boolean(),
  suggestionId: z.string().nullable(),
  status: shortExtractionStatusSchema,
  /** 0..100 of the render */
  progress: z.number().int().min(0).max(100),
  /** A reason code only, never a raw error */
  error: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ShortExtractionView = z.output<typeof shortExtractionViewSchema>;

/** The allowance month an extraction counts in: `YYYY-MM`, UTC. */
export const shortsMonthKey = (date: Date): string => date.toISOString().slice(0, 7);

// --- Captions (SE9) ------------------------------------------------------------------------------

const VTT_TIME = /^(?:(\d{1,3}):)?(\d{1,2}):(\d{2})[.,](\d{1,3})$/;
function vttMs(value: string): number | null {
  const m = VTT_TIME.exec(value.trim());
  if (!m) return null;
  return ((Number(m[1] ?? 0) * 60 + Number(m[2])) * 60 + Number(m[3])) * 1000 + Number(m[4]!.padEnd(3, '0'));
}
const pad = (n: number, w = 2) => String(n).padStart(w, '0');
function vttTime(ms: number): string {
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor((ms % 3_600_000) / 60_000);
  const s = Math.floor((ms % 60_000) / 1000);
  return `${pad(h)}:${pad(m)}:${pad(s)}.${pad(ms % 1000, 3)}`;
}

/**
 * A WebVTT track cut to a Short: the cues that overlap `[startSec, endSec)`, shifted by `-startSec`
 * and clamped to `[0, endSec - startSec]`. A cue cut in half keeps its whole text (splitting a
 * sentence by time would invent caption text); only its timing changes. Cues shorter than
 * `minCueMs` after clamping are dropped.
 *
 * Everything else is kept as it is: the `WEBVTT` header line and header text, STYLE and REGION
 * blocks, cue identifiers, cue settings (`align:`, `position:`, …) and the cue text, including
 * right-to-left marks and the private-use Quran markers a published track carries (they are
 * filled when the track is served). NOTE blocks are dropped: they are comments about cues that
 * may no longer be there.
 *
 * Returns `''` when no cue is left, so the caller attaches no track.
 */
export function sliceCaptionCues(vtt: string, startSec: number, endSec: number, minCueMs = SHORT_CAPTION_MIN_CUE_MS): string {
  if (!Number.isFinite(startSec) || !Number.isFinite(endSec)) return '';
  const startMs = Math.round(startSec * 1000);
  const endMs = Math.round(endSec * 1000);
  const lengthMs = endMs - startMs;
  if (lengthMs <= 0) return '';
  const blocks = vtt.replace(/^﻿/, '').replace(/\r\n?/g, '\n').split(/\n[ \t]*\n+/);
  const head: string[] = [];
  const cues: string[] = [];
  for (const block of blocks) {
    const text = block.replace(/^\n+|\n+$/g, '');
    if (!text.trim()) continue;
    const lines = text.split('\n');
    const at = lines.findIndex((l) => l.includes('-->'));
    if (at < 0 || /^(WEBVTT|NOTE|STYLE|REGION)\b/.test(lines[0]!.trim())) {
      // The header, STYLE and REGION blocks come before the first cue (WebVTT); NOTE blocks are dropped
      if (!cues.length && !/^NOTE\b/.test(lines[0]!.trim())) head.push(text);
      continue;
    }
    const [from, rest = ''] = lines[at]!.split('-->');
    const [to = '', ...settings] = rest.trim().split(/\s+/);
    const cueStart = vttMs(from ?? '');
    const cueEnd = vttMs(to);
    if (cueStart === null || cueEnd === null || cueEnd <= cueStart) continue;
    if (cueEnd <= startMs || cueStart >= endMs) continue;
    const newStart = Math.max(0, cueStart - startMs);
    const newEnd = Math.min(lengthMs, cueEnd - startMs);
    if (newEnd - newStart < Math.max(1, minCueMs)) continue;
    const timing = [`${vttTime(newStart)} --> ${vttTime(newEnd)}`, ...settings].join(' ');
    cues.push([...lines.slice(0, at), timing, ...lines.slice(at + 1)].join('\n'));
  }
  if (!cues.length) return '';
  if (!head.length || !/^WEBVTT\b/.test(head[0]!.trim())) head.unshift('WEBVTT');
  return `${[...head, ...cues].join('\n\n')}\n`;
}

/**
 * The same cut on parsed cues (drafts, `captionCuesFromVtt` output): overlapping cues shifted to
 * start at 0, clamped to the Short's length, short ones dropped, ids renumbered `c1`, `c2`, …
 * Segments (speech and Quran) are kept as they are.
 */
export function sliceCaptionCueList(cues: readonly CaptionCue[], startMs: number, endMs: number, minCueMs = SHORT_CAPTION_MIN_CUE_MS): CaptionCue[] {
  const lengthMs = endMs - startMs;
  if (!(lengthMs > 0)) return [];
  return cues
    .filter((c) => c.endMs > startMs && c.startMs < endMs)
    .map((c) => ({ ...c, startMs: Math.max(0, c.startMs - startMs), endMs: Math.min(lengthMs, c.endMs - startMs) }))
    .filter((c) => c.endMs - c.startMs >= Math.max(1, minCueMs))
    .map((c, i) => ({ ...c, id: `c${i + 1}` }));
}
