/**
 * Pure helpers for the Studio "Make a Short" page (wiki AUN-SHORTS-EXTRACT §6): the deep link
 * contract AUN-SHORTS-SUGGEST hands off with, the range rules and the output size note.
 */

import {
  SHORT_ASPECTS,
  SHORT_EXTRACT_MAX_SECONDS,
  SHORT_EXTRACT_MIN_SECONDS,
  SHORT_EXTRACT_TITLE_MAX,
  SHORT_FRAME,
  type ShortAspect,
  type ShortFraming,
  type ShortFramingMode,
} from '@al-ummah/shared-types';

export interface ShortRange {
  startSec: number;
  endSec: number;
}

/** Snapped to the 0.1 s grid the API and the job use. */
export const snapTenth = (sec: number): number => Math.round(sec * 10) / 10;
export const clamp01 = (n: number): number => (Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0.5);

/** The longest a Short of this source can be: 180 s, or the whole source when it is shorter. */
export function maxLength(durationSec: number): number {
  return Number.isFinite(durationSec) && durationSec > 0 ? Math.min(SHORT_EXTRACT_MAX_SECONDS, durationSec) : SHORT_EXTRACT_MAX_SECONDS;
}

/**
 * The nearest valid range: inside [0, duration], and `end - start` within [5 s, 180 s] (never more
 * than the source). `moved` names the handle the person changed; the other one gives way.
 */
export function clampRange(range: ShortRange, durationSec: number, moved: 'start' | 'end' = 'end'): ShortRange {
  const duration = Number.isFinite(durationSec) && durationSec > 0 ? durationSec : Number.POSITIVE_INFINITY;
  const longest = maxLength(durationSec);
  const shortest = Math.min(SHORT_EXTRACT_MIN_SECONDS, longest);
  let start = Number.isFinite(range.startSec) ? Math.max(0, range.startSec) : 0;
  let end = Number.isFinite(range.endSec) ? Math.min(duration, range.endSec) : start + Math.min(60, longest);
  if (moved === 'start') {
    start = Math.min(start, duration - shortest);
    end = Math.min(duration, Math.max(end, start + shortest));
    if (end - start > longest) end = start + longest;
  } else {
    end = Math.max(end, shortest);
    start = Math.max(0, Math.min(start, end - shortest));
    if (end - start > longest) start = end - longest;
  }
  start = Math.max(0, snapTenth(start));
  const snappedEnd = snapTenth(Math.min(duration, end));
  end = snappedEnd > duration ? Math.floor(duration * 10) / 10 : snappedEnd;
  // Snapping may leave the range a tenth short of the minimum against the end of the source
  if (end - start < shortest) start = Math.max(0, snapTenth(end - shortest));
  return { startSec: start, endSec: end };
}

/** A landscape source can't keep its own framing: `original` is for portrait and square only. */
export const canKeepOriginal = (width?: number, height?: number): boolean => Boolean(width && height && height >= width);

export interface ShortQuery {
  range: ShortRange;
  title?: string;
  suggestionId?: string;
  framing?: ShortFraming;
  /** A range came in the link (the "Suggested moment" badge) */
  suggested: boolean;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const num = (value: string | null): number | undefined => {
  if (value === null || value.trim() === '') return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
};

/**
 * Reads `?start=&end=&title=&suggestionId=&framing=&cropX=&aspect=` (the AUN-SHORTS-SUGGEST hand-off).
 * Invalid values fall back to the defaults silently: a bad link opens the page, never an error.
 */
export function parseShortQuery(params: Pick<URLSearchParams, 'get'>, durationSec: number, size?: { width?: number; height?: number }): ShortQuery {
  const start = num(params.get('start'));
  const end = num(params.get('end'));
  const suggested = start !== undefined;
  const from = start ?? 0;
  const range = clampRange({ startSec: from, endSec: end !== undefined && end > from ? end : from + 60 }, durationSec, 'end');
  const title = params.get('title')?.trim().slice(0, SHORT_EXTRACT_TITLE_MAX) || undefined;
  const suggestionIdRaw = params.get('suggestionId')?.trim();
  const suggestionId = suggestionIdRaw && UUID.test(suggestionIdRaw) ? suggestionIdRaw : undefined;
  const aspectRaw = params.get('aspect');
  const aspect: ShortAspect = (SHORT_ASPECTS as readonly string[]).includes(aspectRaw ?? '') ? (aspectRaw as ShortAspect) : '9:16';
  const mode = params.get('framing') as ShortFramingMode | null;
  let framing: ShortFraming | undefined;
  if (mode === 'crop') framing = { mode: 'crop', aspect, cropX: clamp01(num(params.get('cropX')) ?? 0.5) };
  else if (mode === 'blur_fit') framing = { mode: 'blur_fit', aspect };
  else if (mode === 'original' && canKeepOriginal(size?.width, size?.height)) framing = { mode: 'original' };
  return { range, title, suggestionId, framing, suggested };
}

/** The framing a page opens with: `original` for a portrait or square source, else a centred 9:16 crop. */
export function defaultFraming(width?: number, height?: number): ShortFraming {
  return canKeepOriginal(width, height) ? { mode: 'original' } : { mode: 'crop', aspect: '9:16', cropX: 0.5 };
}

const evenDown = (n: number) => Math.max(2, Math.floor(n / 2) * 2);

/** The full-size frame for a framing: 1080 × 1920, or 1080 × 1080 for a square crop or blur fit. */
export function shortFrameFor(framing: ShortFraming): { width: number; height: number } {
  return framing.mode !== 'original' && framing.aspect === '1:1' ? { width: SHORT_FRAME.width, height: SHORT_FRAME.width } : { ...SHORT_FRAME };
}

/**
 * The size the Short will be rendered at: the media job's `reframeOutputSize` for one source
 * (apps/media/container/studio-export.mjs), which shrinks the frame until the source is never
 * upscaled. Unknown source size: the full frame.
 */
export function shortOutputSize(framing: ShortFraming, src?: { width?: number; height?: number }): { width: number; height: number; reduced: boolean } {
  const frame = shortFrameFor(framing);
  if (!src?.width || !src?.height) return { ...frame, reduced: false };
  const s = { width: src.width, height: src.height };
  let width: number;
  let height: number;
  if (framing.mode === 'original') {
    const fit = Math.min(1, frame.width / s.width, frame.height / s.height);
    width = evenDown(s.width * fit);
    height = evenDown(s.height * fit);
    // Its own shape: it is only "reduced" when it fills neither side of the frame
    return { width, height, reduced: width < frame.width && height < frame.height };
  } else {
    const aspect = frame.width / frame.height;
    let enlarge: number;
    let cropWidth = Number.POSITIVE_INFINITY;
    if (framing.mode === 'crop') {
      const wide = s.width / s.height > aspect;
      cropWidth = Math.min(evenDown(s.width), evenDown(wide ? s.height * aspect : s.width));
      const cropHeight = Math.min(evenDown(s.height), evenDown(wide ? s.height : s.width / aspect));
      enlarge = frame.height / cropHeight;
    } else {
      enlarge = Math.min(frame.width / s.width, frame.height / s.height);
    }
    const shrink = Math.min(1, 1 / enlarge);
    width = Math.min(evenDown(frame.width * shrink), cropWidth);
    height = evenDown(frame.height * shrink);
  }
  return { width, height, reduced: width < frame.width || height < frame.height };
}
