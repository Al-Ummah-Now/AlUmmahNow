/**
 * Suggested Shorts (wiki AUN-SHORTS-SUGGEST): the contracts api-videos, the processor and Studio
 * share, and the pure rules that keep a suggested clip honest.
 *
 * The model proposes ranges; code decides where a clip may start and end. Every candidate goes
 * through `applyShortGuardrails` before it is stored:
 * - boundaries snap to a real pause in the recording (else a caption edge), never mid-word;
 * - a boundary never falls inside a Quran recitation (`protectQuranSpans`);
 * - a ruling is never cut from its exception or condition (`protectRulingBoundaries`);
 * - the result is 30 to 180 seconds (a Short under the Short rule) or it is dropped.
 * Widening is allowed only while the clip stays within the maximum; otherwise the candidate is dropped.
 *
 * Ships dark: the `shortsSuggest` switch is off by default and tiers start with 0 hours.
 */
import './zod-setup.ts';
import * as z from 'zod';
import type { CaptionCue } from './captions';
import type { AudioProfile, AudioProfilePause } from './shorts-audio-profile';
import { parseQuranRange } from './quran.ts';
import { SHORT_MAX_SECONDS } from './video-format.ts';

// --- Limits --------------------------------------------------------------------------------------

/** Shortest suggested clip, seconds (inclusive). */
export const SHORT_SUGGEST_MIN_SECONDS = 30;
/** Longest suggested clip, seconds (inclusive): the Short rule's limit, so every result is a Short. */
export const SHORT_SUGGEST_MAX_SECONDS = SHORT_MAX_SECONDS;
/** Analysis window and overlap (§7.1): a 1-hour lecture is 6 windows, a 3-hour one 18. */
export const SHORT_SUGGEST_WINDOW_SECONDS = 720;
export const SHORT_SUGGEST_OVERLAP_SECONDS = 120;
/** At most this many suggestions are kept per run (the best, after ranking). */
export const SHORT_SUGGEST_MAX_RESULTS = 8;
/** At most this many candidates per window. */
export const SHORT_SUGGEST_MAX_WINDOW_CANDIDATES = 4;
/** How far a boundary may move to reach a pause or a caption edge, seconds. */
export const SHORT_SUGGEST_MAX_SNAP_SECONDS = 4;
/** Quran cues this close together are one recited passage (a boundary may not fall between them). */
export const SHORT_SUGGEST_QURAN_JOIN_GAP_SECONDS = 1.5;
/** How far after a clip's end the next sentence is looked for (ruling conditions), seconds. */
export const SHORT_SUGGEST_RULING_LOOKAHEAD_SECONDS = 30;
/** Automatic (Phase 2) runs may use at most this share of a day's AI cap; on-demand presses keep the rest. */
export const SHORT_SUGGEST_AUTO_BUDGET_SHARE = 0.6;
/** Usage and budget rows of this feature (`ai_usage_daily`, `ai_budget_daily`). */
export const SHORTS_SUGGEST_USAGE_FEATURE = 'shorts_suggest';
/** Bumped whenever the prompts change, so stored answers are not reused for a different prompt. */
export const SHORT_SUGGEST_PROMPT_VERSION = 1;

// --- States --------------------------------------------------------------------------------------

export const SHORT_SUGGESTION_RUN_TRIGGERS = ['manual', 'auto'] as const;
export type ShortSuggestionRunTrigger = (typeof SHORT_SUGGESTION_RUN_TRIGGERS)[number];

/**
 * `waiting_captions` (a caption job for the video is still running) → `waiting_audio` (the media
 * worker profiles the audio) → `analyzing` (the processor) → `ready`; or `failed`.
 */
export const SHORT_SUGGESTION_RUN_STATUSES = ['waiting_captions', 'waiting_audio', 'analyzing', 'ready', 'failed'] as const;
export type ShortSuggestionRunStatus = (typeof SHORT_SUGGESTION_RUN_STATUSES)[number];
export const SHORT_SUGGESTION_ACTIVE_RUN_STATUSES = ['waiting_captions', 'waiting_audio', 'analyzing'] as const satisfies readonly ShortSuggestionRunStatus[];
export const isShortSuggestionRunActive = (status: string): boolean => (SHORT_SUGGESTION_ACTIVE_RUN_STATUSES as readonly string[]).includes(status);

/** Why a run failed (a reason code only, never a raw error). */
export const SHORT_SUGGESTION_RUN_ERRORS = ['budget_exhausted', 'ai_failed', 'no_transcript', 'transcript_unreadable', 'captions_failed', 'video_gone', 'cancelled', 'failed'] as const;
export type ShortSuggestionRunError = (typeof SHORT_SUGGESTION_RUN_ERRORS)[number];

export const SHORT_SUGGESTION_STATUSES = ['new', 'extracted', 'dismissed'] as const;
export type ShortSuggestionStatus = (typeof SHORT_SUGGESTION_STATUSES)[number];

/** Which transcript a run read (§5.1): the source draft, the published track, or the review transcript. */
export const SHORT_SUGGESTION_TRANSCRIPT_SOURCES = ['draft', 'published', 'review'] as const;
export type ShortSuggestionTranscriptSource = (typeof SHORT_SUGGESTION_TRANSCRIPT_SOURCES)[number];

// --- Queue message (api-videos → processor, MessageType.ShortsSuggest) ---------------------------

export interface ShortsSuggestTranscriptRef {
  source: ShortSuggestionTranscriptSource;
  language: string;
  /** `draft`/`published`: a key in the subtitles bucket; `review`: a key in MEDIA_PRIVATE */
  key: string;
}

export interface ShortsSuggestPayload {
  runId: string;
  videoId: string;
  channelId: string;
  trigger: ShortSuggestionRunTrigger;
  transcript: ShortsSuggestTranscriptRef;
  /** The audio profile in MEDIA_PRIVATE (shortsAudioProfileKey), or null: subtitles only */
  profileKey: string | null;
  durationSec: number;
  requestedAt: string;
  /** How many queue runs the analysis has already taken (the processor's own messages) */
  continuation?: number;
}

const SAFE_ID = /^[A-Za-z0-9_-]{1,80}$/;
const SAFE_KEY = /^[A-Za-z0-9_./-]{1,300}$/;

export function isShortsSuggestPayload(value: unknown): value is ShortsSuggestPayload {
  const p = value as Partial<ShortsSuggestPayload> | null;
  const t = p?.transcript as Partial<ShortsSuggestTranscriptRef> | undefined;
  return (
    !!p &&
    typeof p.runId === 'string' && SAFE_ID.test(p.runId) &&
    typeof p.videoId === 'string' && SAFE_ID.test(p.videoId) &&
    typeof p.channelId === 'string' && SAFE_ID.test(p.channelId) &&
    (SHORT_SUGGESTION_RUN_TRIGGERS as readonly unknown[]).includes(p.trigger) &&
    !!t && (SHORT_SUGGESTION_TRANSCRIPT_SOURCES as readonly unknown[]).includes(t.source) &&
    typeof t.language === 'string' && /^[a-z]{2,3}(?:-[A-Za-z]{2,4})?$/.test(t.language) &&
    typeof t.key === 'string' && SAFE_KEY.test(t.key) && !t.key.includes('..') &&
    (p.profileKey === null || (typeof p.profileKey === 'string' && SAFE_KEY.test(p.profileKey) && !p.profileKey.includes('..'))) &&
    typeof p.durationSec === 'number' && Number.isFinite(p.durationSec) && p.durationSec > 0 &&
    typeof p.requestedAt === 'string' &&
    (p.continuation === undefined || (Number.isInteger(p.continuation) && p.continuation >= 0))
  );
}

// --- API contracts -------------------------------------------------------------------------------

/** One clip a suggestion points at, and why (signals the panel shows as chips). */
export const shortSuggestionAudioSignalSchema = z.strictObject({
  kind: z.enum(['emphasis', 'pause_before', 'pause_after']),
  atSec: z.number(),
  /** emphasis: the loudness z-score; pauses: their length in seconds */
  value: z.number(),
});
export type ShortSuggestionAudioSignal = z.output<typeof shortSuggestionAudioSignalSchema>;

export const shortSuggestionRunViewSchema = z.strictObject({
  id: z.string(),
  videoId: z.string(),
  channelId: z.string(),
  trigger: z.enum(SHORT_SUGGESTION_RUN_TRIGGERS),
  status: z.enum(SHORT_SUGGESTION_RUN_STATUSES),
  error: z.string().nullable(),
  transcriptSource: z.enum(SHORT_SUGGESTION_TRANSCRIPT_SOURCES).nullable(),
  transcriptLanguage: z.string().nullable(),
  model: z.string().nullable(),
  /** Minutes of video this run counts against the channel owner's monthly allowance */
  countedMinutes: z.number().int().nonnegative(),
  createdAt: z.string(),
  updatedAt: z.string(),
  completedAt: z.string().nullable(),
});
export type ShortSuggestionRunView = z.output<typeof shortSuggestionRunViewSchema>;

export const shortSuggestionViewSchema = z.strictObject({
  id: z.string(),
  runId: z.string(),
  videoId: z.string(),
  channelId: z.string(),
  startSec: z.number().nonnegative(),
  endSec: z.number().positive(),
  durationSec: z.number().positive(),
  titleEn: z.string(),
  titleAr: z.string(),
  hookQuote: z.string(),
  reason: z.string(),
  score: z.number().int().min(0).max(100),
  audioSignals: z.array(shortSuggestionAudioSignalSchema),
  status: z.enum(SHORT_SUGGESTION_STATUSES),
  /** The Short made from it (AUN-SHORTS-EXTRACT), once extracted */
  extractedVideoId: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ShortSuggestionView = z.output<typeof shortSuggestionViewSchema>;

/** `POST /api/studio/projects/:videoId/short-suggestions`: `force` analyses again even when the inputs are unchanged. */
export const shortSuggestRequestSchema = z.strictObject({ force: z.boolean().default(false) });
export type ShortSuggestRequest = z.output<typeof shortSuggestRequestSchema>;

/** `GET /api/studio/short-suggestions`: the channel's suggestions across all analysed videos. */
export const shortSuggestionListQuerySchema = z
  .strictObject({
    /** The channel (else the `channelId` header the Studio sends) */
    channelId: z.string().regex(SAFE_ID).optional(),
    status: z.enum(SHORT_SUGGESTION_STATUSES).default('new'),
    videoId: z.string().regex(SAFE_ID).optional(),
    minSec: z.coerce.number().min(0).max(SHORT_SUGGEST_MAX_SECONDS).optional(),
    maxSec: z.coerce.number().min(0).max(SHORT_SUGGEST_MAX_SECONDS).optional(),
    sort: z.enum(['score', 'recent']).default('score'),
    cursor: z.string().max(400).optional(),
    limit: z.coerce.number().int().min(1).max(50).default(20),
  })
  .refine((q) => q.minSec === undefined || q.maxSec === undefined || q.minSec <= q.maxSec, { message: 'minSec is above maxSec', path: ['minSec'] });
export type ShortSuggestionListQuery = z.output<typeof shortSuggestionListQuerySchema>;

/** `POST /api/studio/short-suggestions/:id/extracted` (Epic 1 calls it when it creates the Short). */
export const shortSuggestionExtractedSchema = z.strictObject({ shortVideoId: z.string().regex(SAFE_ID) });
/** `POST /api/studio/short-suggestions/bulk-dismiss` */
export const shortSuggestionBulkDismissSchema = z.strictObject({ ids: z.array(z.string().regex(SAFE_ID)).min(1).max(100) });

/**
 * The channel's Phase 2 setting (`PUT /api/studio/short-suggest-settings`, switch `shortsSuggestAuto`):
 * analyse new videos without a press, and whether unlisted and private videos count too.
 */
export const shortSuggestSettingsSchema = z.strictObject({ auto: z.boolean(), includePrivate: z.boolean().optional() });
export type ShortSuggestSettingsInput = z.output<typeof shortSuggestSettingsSchema>;
export interface ShortSuggestSettings {
  auto: boolean;
  includePrivate: boolean;
}
export const DEFAULT_SHORT_SUGGEST_SETTINGS: Readonly<ShortSuggestSettings> = Object.freeze({ auto: false, includePrivate: false });
/** The stored setting of a channel record, with the defaults for anything missing or malformed. */
export function shortSuggestSettingsOf(channel: { shortSuggestSettings?: unknown } | null | undefined): ShortSuggestSettings {
  const raw = channel?.shortSuggestSettings as Partial<ShortSuggestSettings> | undefined;
  return { auto: raw?.auto === true, includePrivate: raw?.includePrivate === true };
}
/** `GET /api/studio/short-suggest-settings`: the setting and this month's automatic minutes (limit null = unlimited). */
export const shortSuggestSettingsViewSchema = z.strictObject({
  auto: z.boolean(),
  includePrivate: z.boolean(),
  usedMinutes: z.number().int().nonnegative(),
  limitMinutes: z.number().int().nonnegative().nullable(),
});
export type ShortSuggestSettingsView = z.output<typeof shortSuggestSettingsViewSchema>;

// --- Model output --------------------------------------------------------------------------------

/** `12:31.4`, `1:02:03`, `75.5` or a number → seconds; null when it is not a time. */
export function parseTimestamp(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? value : null;
  if (typeof value !== 'string') return null;
  const m = /^\s*(?:(\d{1,2}):)?(?:(\d{1,3}):)?(\d{1,5}(?:\.\d+)?)\s*$/.exec(value);
  if (!m) return null;
  const parts = [m[1], m[2]].filter((p): p is string => p !== undefined).map(Number);
  const seconds = Number(m[3]);
  const total = parts.reduce((acc, p) => acc * 60 + p, 0) * 60 + seconds;
  return Number.isFinite(total) ? total : null;
}

/** `[mm:ss.s]` (or `h:mm:ss.s`) for the prompt: compact, so the transcript stays cheap. */
export function formatTimestamp(sec: number): string {
  const tenths = Math.max(0, Math.round(sec * 10));
  const h = Math.floor(tenths / 36_000);
  const m = Math.floor((tenths % 36_000) / 600);
  const s = (tenths % 600) / 10;
  const ss = s.toFixed(1).padStart(4, '0');
  // locale-format: machine
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${String(m).padStart(2, '0')}:${ss}`;
}

const time = z.preprocess((v) => parseTimestamp(v) ?? v, z.number().nonnegative());
const CONTROL_AND_BIDI = /[\u0000-\u001F\u007F\u200B-\u200F\u202A-\u202E\u2066-\u2069]/g;
const cleanText = (v: unknown) =>
  typeof v === 'string' ? v.replace(CONTROL_AND_BIDI, ' ').replace(/\s+/g, ' ').trim() : v;
const text = (max: number) => z.preprocess(cleanText, z.string().min(1).max(max));

/** One candidate as the model writes it (window pass). Times are seconds of the video. */
export const shortSuggestionCandidateSchema = z.object({
  startSec: time,
  endSec: time,
  titleEn: text(90),
  titleAr: text(90),
  hookQuote: text(300),
  reason: text(300),
  score: z.preprocess((v) => (typeof v === 'string' && v.trim() ? Number(v) : v), z.number().min(0).max(100)).transform((n) => Math.round(n)),
});
export type ShortSuggestionCandidate = z.output<typeof shortSuggestionCandidateSchema>;

/** The rank pass: candidate ids best first, re-scored on one scale. */
export const shortSuggestionRankSchema = z.object({
  ranking: z.array(z.object({ id: z.string().min(1).max(20), score: z.preprocess((v) => (typeof v === 'string' && v.trim() ? Number(v) : v), z.number().min(0).max(100)) })).max(60),
});

/** The JSON object in a chat answer: an object as it is, or the first `{…}` in text (fenced or not). */
export function jsonFromAnswer(answer: unknown): unknown {
  if (answer && typeof answer === 'object') return answer;
  if (typeof answer !== 'string') throw new Error('The answer is not JSON');
  const start = answer.indexOf('{');
  const end = answer.lastIndexOf('}');
  if (start === -1 || end <= start) throw new Error('The answer has no JSON object');
  return JSON.parse(answer.slice(start, end + 1));
}

const ARABIC_LETTER = /[ء-ي]/;
const LATIN_LETTER = /[A-Za-z]/;
const FORBIDDEN_IN_TITLE = /\[QURAN|https?:|www\.|[@#<>]/i;

/** A title pair the panel may show: no Quran markers, links or handles; each in its own script. */
export function titlesAcceptable(c: Pick<ShortSuggestionCandidate, 'titleEn' | 'titleAr'>): boolean {
  return LATIN_LETTER.test(c.titleEn) && ARABIC_LETTER.test(c.titleAr) && !FORBIDDEN_IN_TITLE.test(c.titleEn) && !FORBIDDEN_IN_TITLE.test(c.titleAr);
}

/**
 * The candidates of a window answer. Items that fail the schema or the title rules are dropped
 * one by one (a partly broken answer still gives its good candidates); an answer with no JSON or
 * no `candidates` array throws, so the caller can retry the window.
 */
export function parseShortCandidates(answer: unknown): ShortSuggestionCandidate[] {
  const json = jsonFromAnswer(answer) as { candidates?: unknown } | null;
  if (!json || !Array.isArray(json.candidates)) throw new Error('The answer has no candidates array');
  const out: ShortSuggestionCandidate[] = [];
  for (const item of json.candidates.slice(0, SHORT_SUGGEST_MAX_WINDOW_CANDIDATES * 2)) {
    const parsed = shortSuggestionCandidateSchema.safeParse(item);
    if (parsed.success && parsed.data.endSec > parsed.data.startSec && titlesAcceptable(parsed.data)) out.push(parsed.data);
  }
  return out.slice(0, SHORT_SUGGEST_MAX_WINDOW_CANDIDATES);
}

// --- Transcript ----------------------------------------------------------------------------------

/** One caption cue as timed text, seconds. `quran`: the cue holds a Quran span (shown as a marker). */
export interface SuggestLine {
  startSec: number;
  endSec: number;
  text: string;
  quran: boolean;
}

/** A time range, seconds. */
export interface SuggestSpan {
  startSec: number;
  endSec: number;
}

/**
 * The marker a Quran span becomes in the model's input: `[QURAN:2:255]`, or `[QURAN:2:255-257]` for
 * several ayat. The model never sees or writes Quran text, so it cannot misquote it.
 */
export function quranMarker(range: string): string {
  const r = parseQuranRange(range);
  if (!r) return '[QURAN]';
  return r.from.ayah === r.to.ayah ? `[QURAN:${r.from.surah}:${r.from.ayah}]` : `[QURAN:${r.from.surah}:${r.from.ayah}-${r.to.ayah}]`;
}

/** A cue's text with each Quran segment replaced by its marker. */
export function maskedCueText(cue: Pick<CaptionCue, 'segments'>): string {
  return cue.segments
    .map((s) => (s.type === 'quran' ? quranMarker(s.range) : s.text))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Caption cues as timed lines (sorted, empty ones dropped), Quran masked. */
export function suggestLinesFromCues(cues: readonly CaptionCue[]): SuggestLine[] {
  return cues
    .filter((c) => Number.isFinite(c.startMs) && Number.isFinite(c.endMs) && c.endMs > c.startMs)
    .map((c) => ({ startSec: c.startMs / 1000, endSec: c.endMs / 1000, text: maskedCueText(c), quran: c.segments.some((s) => s.type === 'quran') }))
    .filter((l) => l.text.length > 0)
    .sort((a, b) => a.startSec - b.startSec);
}

/**
 * The recited passages: the time of every Quran cue, with cues no more than `joinGapSec` apart
 * joined into one passage (a speaker reciting several ayat in one breath is one span).
 */
export function quranSpansFromLines(lines: readonly SuggestLine[], joinGapSec = SHORT_SUGGEST_QURAN_JOIN_GAP_SECONDS): SuggestSpan[] {
  const spans: SuggestSpan[] = [];
  for (const line of lines.filter((l) => l.quran)) {
    const last = spans[spans.length - 1];
    if (last && line.startSec - last.endSec <= joinGapSec) last.endSec = Math.max(last.endSec, line.endSec);
    else spans.push({ startSec: line.startSec, endSec: line.endSec });
  }
  return spans;
}

// --- Boundaries ----------------------------------------------------------------------------------

const round3 = (n: number) => Math.round(n * 1000) / 1000;
/** Lead-in kept before the first word, and tail after the last, when a boundary sits in a pause. */
const PAUSE_LEAD_SECONDS = 0.25;
const PAUSE_TAIL_SECONDS = 0.4;

/**
 * The nearest point inside a real pause (silence in the audio profile) within `maxSnapSec` of `sec`,
 * or null when there is none. A clip start lands just before the speech resumes (lead-in), an end
 * just after the speech stops (tail), both still inside the silence, so no word is cut. A point
 * already inside a pause stays there, moved only to keep the lead-in or tail.
 */
export function snapToPause(sec: number, pauses: readonly AudioProfilePause[], maxSnapSec = SHORT_SUGGEST_MAX_SNAP_SECONDS, edge: 'start' | 'end' = 'start'): number | null {
  if (!Number.isFinite(sec)) return null;
  let best: number | null = null;
  let bestDistance = Infinity;
  for (const p of pauses) {
    if (!(p.endSec > p.startSec)) continue;
    if (sec >= p.startSec && sec <= p.endSec) {
      // Already silent: place the cut at the clean lead-in or tail so a long pause does not leave dead air
      return round3(edge === 'start' ? Math.max(p.startSec, p.endSec - PAUSE_LEAD_SECONDS) : Math.min(p.endSec, p.startSec + PAUSE_TAIL_SECONDS));
    }
    const target = edge === 'start' ? Math.max(p.startSec, p.endSec - PAUSE_LEAD_SECONDS) : Math.min(p.endSec, p.startSec + PAUSE_TAIL_SECONDS);
    const distance = Math.abs(target - sec);
    if (distance <= maxSnapSec && distance < bestDistance) {
      best = target;
      bestDistance = distance;
    }
  }
  return best === null ? null : round3(best);
}

/** The nearest caption edge (a line start for a clip start, a line end for its end) within `maxSnapSec`, or null. */
export function snapToLineEdge(sec: number, lines: readonly SuggestLine[], maxSnapSec = SHORT_SUGGEST_MAX_SNAP_SECONDS, edge: 'start' | 'end' = 'start'): number | null {
  let best: number | null = null;
  let bestDistance = Infinity;
  for (const line of lines) {
    const target = edge === 'start' ? line.startSec : line.endSec;
    const distance = Math.abs(target - sec);
    if (distance <= maxSnapSec && distance < bestDistance) {
      best = target;
      bestDistance = distance;
    }
  }
  return best === null ? null : round3(best);
}

export interface ProtectedRange {
  startSec: number;
  endSec: number;
  widened: boolean;
}

/**
 * A clip boundary never falls inside a recited passage: a start inside a span moves back to the
 * span's start, an end inside one moves on to its end. Null when widening makes the clip longer
 * than `maxDurationSec` (the candidate is dropped, never cut through the recitation).
 */
export function protectQuranSpans(startSec: number, endSec: number, quranSpans: readonly SuggestSpan[], maxDurationSec = SHORT_SUGGEST_MAX_SECONDS): ProtectedRange | null {
  let start = startSec;
  let end = endSec;
  let widened = false;
  for (const span of [...quranSpans].sort((a, b) => a.startSec - b.startSec)) {
    if (span.startSec < start && start < span.endSec) {
      start = span.startSec;
      widened = true;
    }
    if (span.startSec < end && end < span.endSec) {
      end = span.endSec;
      widened = true;
    }
  }
  // Only widening drops a clip here; the clip's own length is checked by the caller
  if (widened && end - start > maxDurationSec + 1e-6) return null;
  return { startSec: round3(start), endSec: round3(end), widened };
}

// Exception and condition words (Arabic and English) that tie the next sentence to a ruling.
// Arabic is matched after removing diacritics and tatweel and writing إ/آ as ا (hamza-above أ stays:
// «ألا» opens a sentence, it is not «إلا»). An optional و/ف prefix is allowed.
const ARABIC_CONTINUATION = /^[وف]?(?:الا|لكن\S*|بشرط\S*|غير [اأ]ن\S*|ما لم)(?=\s|$)/;
const ENGLISH_CONTINUATION = /^(?:unless|except|however|provided that|on condition|but only if)\b/;
const CONTINUATION_WORDS = 6;

function normaliseArabic(value: string): string {
  return value
    .replace(/[ً-ٰٟـ]/g, '')
    .replace(/[إآٱ]/g, 'ا')
    .replace(/[،؛؟.,;:!?"'«»()[\]]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Whether a sentence opens with an exception or condition (within its first few words). */
export function opensWithContinuation(sentence: string): boolean {
  const head = normaliseArabic(sentence).split(' ').slice(0, CONTINUATION_WORDS).join(' ');
  return ARABIC_CONTINUATION.test(head) || ENGLISH_CONTINUATION.test(head.toLowerCase());
}

/**
 * A ruling keeps its exceptions and conditions: when the sentence right after the clip's end (the
 * rest of a line the end falls in, else the next line within `lookaheadSec`) opens with «إلا»,
 * «لكن», «بشرط», «غير أن», «ولكن», "unless", "except", "however", "provided that" or "on condition",
 * the end moves on to the end of that sentence, and again while the next one continues it. Null when
 * that makes the clip longer than `maxDurationSec` (the candidate is dropped).
 */
export function protectRulingBoundaries(
  startSec: number,
  endSec: number,
  lines: readonly SuggestLine[],
  maxDurationSec = SHORT_SUGGEST_MAX_SECONDS,
  lookaheadSec = SHORT_SUGGEST_RULING_LOOKAHEAD_SECONDS,
): ProtectedRange | null {
  const sorted = [...lines].sort((a, b) => a.startSec - b.startSec);
  let end = endSec;
  let widened = false;
  for (let guard = 0; guard < 20; guard++) {
    const straddling = sorted.find((l) => l.startSec < end - 0.05 && l.endSec > end + 0.05);
    const next = straddling ?? sorted.find((l) => l.startSec >= end - 0.05 && l.startSec - end <= lookaheadSec);
    if (!next || !opensWithContinuation(next.text)) break;
    end = next.endSec;
    widened = true;
  }
  if (widened && end - startSec > maxDurationSec + 1e-6) return null;
  return { startSec: round3(startSec), endSec: round3(end), widened };
}

// --- Windows -------------------------------------------------------------------------------------

export interface AnalysisWindow {
  index: number;
  startSec: number;
  endSec: number;
  lines: SuggestLine[];
}

/**
 * Long lectures (1 to 3 hours) are read in overlapping windows of `windowSec` with `overlapSec`
 * of overlap, so a clip that crosses a window edge is still found whole in the next one. A window
 * never cuts a line (it ends at the last line that starts inside it) or a recited passage (it runs
 * on through consecutive Quran lines). A video up to 1.25 windows long is one window.
 * Candidates from the overlaps are merged by `dedupeCandidates`.
 */
export function buildAnalysisWindows(
  lines: readonly SuggestLine[],
  durationSec: number,
  windowSec = SHORT_SUGGEST_WINDOW_SECONDS,
  overlapSec = SHORT_SUGGEST_OVERLAP_SECONDS,
): AnalysisWindow[] {
  if (!(windowSec > overlapSec) || overlapSec < 0) throw new Error('The window must be longer than its overlap');
  const sorted = [...lines].sort((a, b) => a.startSec - b.startSec);
  if (!sorted.length) return [];
  const total = Math.max(Number.isFinite(durationSec) ? durationSec : 0, sorted[sorted.length - 1]!.endSec);
  const window = (index: number, from: number, to: number): AnalysisWindow | null => {
    const inside: SuggestLine[] = [];
    for (let i = 0; i < sorted.length; i++) {
      const line = sorted[i]!;
      if (line.startSec < from - 1e-6) continue;
      if (line.startSec >= to) {
        // Keep a recited passage whole: run on while the window ends in Quran and the next line continues it
        const last = inside[inside.length - 1];
        if (last?.quran && line.quran && line.startSec - last.endSec <= SHORT_SUGGEST_QURAN_JOIN_GAP_SECONDS) {
          inside.push(line);
          continue;
        }
        break;
      }
      inside.push(line);
    }
    if (!inside.length) return null;
    return { index, startSec: inside[0]!.startSec, endSec: Math.max(...inside.map((l) => l.endSec)), lines: inside };
  };
  if (total <= windowSec * 1.25) {
    const only = window(0, 0, Infinity);
    return only ? [only] : [];
  }
  const stride = windowSec - overlapSec;
  const windows: AnalysisWindow[] = [];
  for (let i = 0; ; i++) {
    const from = i * stride;
    let to = from + windowSec;
    const last = to >= total - overlapSec;
    if (last) to = Infinity;
    const w = window(windows.length, from, to);
    if (w) windows.push(w);
    if (last || from > total) break;
  }
  return windows;
}

/** The share of the shorter range that two ranges overlap (0..1). */
export function overlapShare(a: SuggestSpan, b: SuggestSpan): number {
  const overlap = Math.min(a.endSec, b.endSec) - Math.max(a.startSec, b.startSec);
  const shorter = Math.min(a.endSec - a.startSec, b.endSec - b.startSec);
  return overlap > 0 && shorter > 0 ? overlap / shorter : 0;
}

/**
 * Candidates from overlapping windows (or two of the same window) that cover the same clip: of two
 * that overlap by more than `maxOverlap` of the shorter one, the higher score stays (an earlier
 * start breaks a tie). Best first.
 */
export function dedupeCandidates<T extends SuggestSpan & { score: number }>(candidates: readonly T[], maxOverlap = 0.5): T[] {
  const sorted = [...candidates].sort((a, b) => b.score - a.score || a.startSec - b.startSec);
  const kept: T[] = [];
  for (const c of sorted) if (!kept.some((k) => overlapShare(k, c) > maxOverlap)) kept.push(c);
  return kept;
}

// --- All rules together --------------------------------------------------------------------------

export interface GuardrailContext {
  durationSec: number;
  lines: readonly SuggestLine[];
  pauses: readonly AudioProfilePause[];
  quranSpans: readonly SuggestSpan[];
  minSec?: number;
  maxSec?: number;
  maxSnapSec?: number;
}

export type GuardrailOutcome =
  | { ok: true; startSec: number; endSec: number; widened: Array<'quran' | 'ruling'>; snapped: { start: 'pause' | 'line'; end: 'pause' | 'line' } }
  | { ok: false; reason: 'range_invalid' | 'mid_word' | 'quran_too_long' | 'ruling_too_long' | 'too_short' | 'too_long' };

/**
 * Everything a candidate must pass before it is stored (see the file comment): snap both ends to
 * a pause (else a caption edge; neither within reach = it would cut a word, dropped), keep Quran
 * spans whole, keep a ruling with its conditions, then 30–180 s.
 */
export function applyShortGuardrails(candidate: SuggestSpan, ctx: GuardrailContext): GuardrailOutcome {
  const minSec = ctx.minSec ?? SHORT_SUGGEST_MIN_SECONDS;
  const maxSec = Math.min(ctx.maxSec ?? SHORT_SUGGEST_MAX_SECONDS, SHORT_SUGGEST_MAX_SECONDS);
  const maxSnap = ctx.maxSnapSec ?? SHORT_SUGGEST_MAX_SNAP_SECONDS;
  const duration = ctx.durationSec;
  if (!Number.isFinite(candidate.startSec) || !Number.isFinite(candidate.endSec) || candidate.startSec < 0 || candidate.endSec <= candidate.startSec || candidate.startSec >= duration) {
    return { ok: false, reason: 'range_invalid' };
  }
  const rawEnd = Math.min(candidate.endSec, duration);
  const pauseStart = snapToPause(candidate.startSec, ctx.pauses, maxSnap, 'start');
  const pauseEnd = snapToPause(rawEnd, ctx.pauses, maxSnap, 'end');
  const start = pauseStart ?? snapToLineEdge(candidate.startSec, ctx.lines, maxSnap, 'start');
  const end = pauseEnd ?? snapToLineEdge(rawEnd, ctx.lines, maxSnap, 'end');
  if (start === null || end === null || end <= start) return { ok: false, reason: 'mid_word' };
  const widened: Array<'quran' | 'ruling'> = [];

  // A widened edge sits on a caption edge; the pause just outside it is a cleaner cut
  const cushion = (r: ProtectedRange): ProtectedRange => {
    const lead = snapToPause(r.startSec, ctx.pauses, 1, 'start');
    const tail = snapToPause(r.endSec, ctx.pauses, 1, 'end');
    return { ...r, startSec: lead !== null && lead <= r.startSec ? lead : r.startSec, endSec: tail !== null && tail >= r.endSec ? tail : r.endSec };
  };

  let range = protectQuranSpans(start, end, ctx.quranSpans, maxSec);
  if (!range) return { ok: false, reason: 'quran_too_long' };
  if (range.widened) {
    widened.push('quran');
    range = cushion(range);
  }
  const ruling = protectRulingBoundaries(range.startSec, range.endSec, ctx.lines, maxSec);
  if (!ruling) return { ok: false, reason: 'ruling_too_long' };
  if (ruling.widened) {
    widened.push('ruling');
    range = cushion(ruling);
    // The longer clip may now end inside a recitation
    const again = protectQuranSpans(range.startSec, range.endSec, ctx.quranSpans, maxSec);
    if (!again) return { ok: false, reason: 'quran_too_long' };
    if (again.widened) {
      if (!widened.includes('quran')) widened.push('quran');
      range = cushion(again);
    }
  }
  const finalStart = range.startSec;
  if (range.endSec > duration + 1e-6) {
    if (widened.includes('ruling')) return { ok: false, reason: 'ruling_too_long' };
    if (widened.includes('quran')) return { ok: false, reason: 'quran_too_long' };
  }
  const finalEnd = Math.min(range.endSec, duration);
  const length = Math.round(finalEnd * 1000) - Math.round(finalStart * 1000);
  if (length < minSec * 1000) return { ok: false, reason: 'too_short' };
  if (length > maxSec * 1000) return { ok: false, reason: 'too_long' };
  return {
    ok: true,
    startSec: round3(finalStart),
    endSec: round3(finalEnd),
    widened,
    snapped: { start: pauseStart !== null ? 'pause' : 'line', end: pauseEnd !== null ? 'pause' : 'line' },
  };
}

/** The audio signals of a clip: its strongest emphasis peaks and the pauses it starts after and ends before. */
export function audioSignalsFor(range: SuggestSpan, profile: Pick<AudioProfile, 'pauses' | 'peaks'> | null): ShortSuggestionAudioSignal[] {
  if (!profile) return [];
  const signals: ShortSuggestionAudioSignal[] = [];
  const before = profile.pauses.find((p) => range.startSec >= p.startSec - 0.05 && range.startSec <= p.endSec + 0.05);
  if (before) signals.push({ kind: 'pause_before', atSec: round3(before.startSec), value: round3(before.durationSec) });
  const after = profile.pauses.find((p) => range.endSec >= p.startSec - 0.05 && range.endSec <= p.endSec + 0.05);
  if (after) signals.push({ kind: 'pause_after', atSec: round3(after.startSec), value: round3(after.durationSec) });
  const peaks = profile.peaks
    .filter((p) => p.startSec >= range.startSec && p.endSec <= range.endSec)
    .sort((a, b) => b.zScore - a.zScore)
    .slice(0, 3);
  for (const p of peaks) signals.push({ kind: 'emphasis', atSec: round3(p.startSec), value: Math.round(p.zScore * 10) / 10 });
  return signals;
}

/** Normalised for a loose "is this quote in the text" check (case, diacritics, punctuation, spaces). */
function looseText(value: string): string {
  return normaliseArabic(value).toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
}

/** Whether the model's hook quote is really in the transcript (its first 60 characters, loosely). A made-up quote drops the candidate. */
export function hookAppearsIn(hook: string, transcript: string): boolean {
  const needle = looseText(hook).slice(0, 60).trim();
  return needle.length >= 3 && looseText(transcript).includes(needle);
}

/** Minutes of video a run counts against the monthly allowance (started minutes). */
export const shortSuggestMinutes = (durationSec: number): number => Math.max(1, Math.ceil(durationSec / 60));
