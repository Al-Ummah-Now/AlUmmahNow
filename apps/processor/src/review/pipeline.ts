/**
 * The automated check of one video (docs/specs/VIDEO-REVIEW.md §4). Pure over its dependencies:
 * the model provider and the review media bucket. Produces the scored findings, the transcript
 * (for VR11's opt-in caption draft) and the usage; routing is shared-types routeReview().
 *
 * Steps: metadata text → thumbnail → frames stage 1 (every frame, 4 per call) → stage 2 on frames
 * scoring ≥ nsfwScreen → audio chunks → transcript text. A metadata edit checks text and thumbnail
 * only. Missing review media makes the check "partial", which routes to a person (fail safe).
 *
 * Every model call is a step of the run (progress.ts): kept once done, with a time limit, a few at a time.
 */
import { isBunnyMediaHost } from '@al-ummah/shared-types';
import type { ReviewFinding, ReviewMediaManifest, VideoReviewScanPayload, VideoReviewThresholds } from '@al-ummah/shared-types';
import { brandHostSet, type Brand } from '@al-ummah/tenancy';
import type { ImageScores, ModerationProvider, ReviewImage, TranscriptSegment, Usage } from './provider';
import { FixtureModerationProvider, ProviderError } from './provider';
import { inParallel, type ReviewRun } from './progress';

/** The part of an R2 bucket the pipeline reads (MEDIA_PRIVATE). */
export interface ReviewMediaBucket {
  get(key: string): Promise<{ arrayBuffer(): Promise<ArrayBuffer>; text(): Promise<string>; httpMetadata?: { contentType?: string } } | null>;
}

export interface PipelineDeps {
  /** Whose video this is: its hosts are the only ones fetched from */
  brand: Brand;
  provider: ModerationProvider;
  media?: ReviewMediaBucket | undefined;
  fetchImpl?: typeof fetch | undefined;
  /** Stage 2 calls at most this many frames (the highest scoring), per video */
  maxStage2?: number;
  /** Keeps every finished step, and books what the calls used */
  run: ReviewRun;
  /** The transcoder's manifest (readManifest); null: there is none */
  manifest: ReviewMediaManifest | null;
}

export interface PipelineResult {
  findings: ReviewFinding[];
  /** No review media (or none readable): frames and speech were not checked */
  partial: boolean;
  transcript: TranscriptSegment[];
  framesChecked: number;
}

/** Scores below this are not kept as findings (they never affect routing). */
const KEEP_SCORE = 0.05;
const TEXT_WINDOW_CHARS = 1500;
const LATIN = /[A-Za-z]{3,}/;
const FRAMES_PER_CALL = 4;
/** Calls side by side: under the 6 connections a Worker may have open; an audio chunk is megabytes, so fewer */
const PARALLEL = 4;
const PARALLEL_AUDIO = 2;
/** How long one step may take, so a call that hangs does not use up the run */
const IMAGE_LIMIT_MS = 60_000;
const TEXT_LIMIT_MS = 120_000;
const AUDIO_LIMIT_MS = 180_000;

function toBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

/** A frame of the review media (also read by the kids check). */
export async function readReviewImage(media: ReviewMediaBucket | undefined, key: string): Promise<ReviewImage | null> {
  const object = await media?.get(key);
  if (!object) return null;
  return { contentType: object.httpMetadata?.contentType || 'image/jpeg', base64: toBase64(await object.arrayBuffer()) };
}

/** Only from the brand's own image and media hosts, and the Bunny libraries used by existing videos. */
export async function fetchReviewImage(fetchImpl: typeof fetch, raw: string, brand: Brand): Promise<ReviewImage | null> {
  let url: URL;
  try {
    url = new URL(raw.includes('://') ? raw : 'https://' + raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || (!brandHostSet(brand, 'images', 'media').has(url.hostname) && !isBunnyMediaHost(url.hostname))) return null;
  const res = await fetchImpl(url.href, { headers: { Accept: 'image/*' }, redirect: 'manual' });
  if (!res.ok) return null;
  const contentType = (res.headers.get('content-type') ?? 'image/jpeg').split(';')[0] ?? 'image/jpeg';
  if (!/^image\/(jpeg|png|webp)$/.test(contentType)) return null;
  return { contentType, base64: toBase64(await res.arrayBuffer()) };
}

/** Text in windows of ~1,500 characters, each with the time of its first segment. */
function textWindows(segments: TranscriptSegment[]): Array<{ text: string; startMs: number; endMs: number }> {
  const windows: Array<{ text: string; startMs: number; endMs: number }> = [];
  let current: { text: string; startMs: number; endMs: number } | null = null;
  for (const s of segments) {
    if (!current || current.text.length + s.text.length > TEXT_WINDOW_CHARS) {
      if (current) windows.push(current);
      current = { text: s.text, startMs: s.startMs, endMs: s.endMs };
    } else {
      current.text += ` ${s.text}`;
      current.endMs = s.endMs;
    }
  }
  if (current) windows.push(current);
  return windows;
}

async function checkText(
  provider: ModerationProvider,
  text: string,
  usage: Usage[],
  base: Pick<ReviewFinding, 'source' | 'atMs' | 'endMs'>,
  models: { guard: string; policy: string },
): Promise<ReviewFinding[]> {
  const out: ReviewFinding[] = [];
  const excerpt = text.slice(0, 500);
  // Llama Guard does not read Arabic: it gets text with Latin script; Gemma 4 reads everything
  if (LATIN.test(text)) {
    const guard = await provider.guardText(text, usage);
    for (const [category, score] of Object.entries(guard.scores)) if (score >= KEEP_SCORE) out.push({ ...base, category, score, text: excerpt, model: models.guard });
  }
  const policy = await provider.policyText(text, usage);
  for (const [category, score] of Object.entries(policy.scores)) if (score >= KEEP_SCORE) out.push({ ...base, category, score, text: excerpt, model: models.policy, rationale: policy.rationale });
  return out;
}

/**
 * Quran spans in a transcript (AUN-CAPTIONS matcher on the Quran Foundation Content Sync copy,
 * quran/review-matcher.ts). Spans it returns are excluded from violence and hate scoring by
 * routeReview. Without a matcher, or without a fresh copy, no spans are returned, so a recitation
 * that a model flags goes to a person instead of being approved (fail safe).
 */
/**
 * Splits the transcript at the Quran spans, word by word (a segment's time spread over its words):
 * a word whose midpoint is inside a span belongs to it. Consecutive non-Quran words go together, so
 * commentary next to a recitation is never tagged as Quran.
 */
export function splitByQuran(transcript: TranscriptSegment[], spans: QuranSpan[]): Array<{ segments: TranscriptSegment[]; ref?: string }> {
  const pieces: Array<{ segments: TranscriptSegment[]; ref?: string }> = [];
  let other: TranscriptSegment[] = [];
  let open: { ref: string; seg: TranscriptSegment } | null = null;
  const flushOther = () => {
    if (other.length) pieces.push({ segments: other });
    other = [];
  };
  let wordIndex = -1;
  for (const s of transcript) {
    const parts = s.text.split(/\s+/).filter(Boolean);
    const step = parts.length ? Math.max(0, s.endMs - s.startMs) / parts.length : 0;
    let run: TranscriptSegment | null = null;
    parts.forEach((text, i) => {
      const startMs = Math.round(s.startMs + i * step);
      const endMs = Math.round(s.startMs + (i + 1) * step);
      const mid = (startMs + endMs) / 2;
      wordIndex++;
      // By word index when the matcher gives one (the same word split as segmentWords), else by time
      const span = spans.find((q) => (q.wordStart !== undefined && q.wordEnd !== undefined ? wordIndex >= q.wordStart && wordIndex < q.wordEnd : q.startMs <= mid && mid <= q.endMs));
      if (span) {
        if (run) other.push(run);
        run = null;
        if (open && open.ref === span.ref) {
          open.seg.text += ` ${text}`;
          open.seg.endMs = endMs;
        } else {
          if (open) pieces.push({ segments: [open.seg], ref: open.ref });
          flushOther();
          open = { ref: span.ref, seg: { startMs, endMs, text } };
        }
        return;
      }
      if (open) {
        pieces.push({ segments: [open.seg], ref: open.ref });
        open = null;
      }
      if (run) {
        run.text += ` ${text}`;
        run.endMs = endMs;
      } else run = { startMs, endMs, text };
    });
    if (run) other.push(run);
  }
  if (open) pieces.push({ segments: [(open as { seg: TranscriptSegment }).seg], ref: (open as { ref: string }).ref });
  flushOther();
  return pieces;
}

export interface QuranSpan {
  startMs: number;
  endMs: number;
  ref: string;
  /** Transcript word indexes [wordStart, wordEnd) (words split on whitespace across all segments) */
  wordStart?: number;
  wordEnd?: number;
}
export type QuranMatcher = (segments: TranscriptSegment[]) => Promise<QuranSpan[]>;
export const noQuranMatcher: QuranMatcher = async () => [];

/** The review media's manifest; null when nothing was extracted (or a metadata edit, which does not look at it). */
export async function readManifest(media: ReviewMediaBucket | undefined, payload: Pick<VideoReviewScanPayload, 'manifestKey' | 'trigger'>): Promise<ReviewMediaManifest | null> {
  if (!payload.manifestKey || payload.trigger === 'metadata_edit') return null;
  const object = await media?.get(payload.manifestKey);
  return object ? (JSON.parse(await object.text()) as ReviewMediaManifest) : null;
}

/** What is left to look at and listen to; `speechSeconds` is all of it, since its text is checked last. */
export function workLeft(manifest: ReviewMediaManifest | null, run: Pick<ReviewRun, 'has'>): { frames: number; audioSeconds: number; speechSeconds: number } {
  const seconds = (chunks: ReviewMediaManifest['audio']) => chunks.reduce((sum, c) => sum + Math.max(0, c.endMs - c.startMs) / 1000, 0);
  const audio = manifest?.audio ?? [];
  return {
    frames: (manifest?.frames ?? []).filter((_, i) => !run.has(`frames:${Math.floor(i / FRAMES_PER_CALL)}`)).length,
    audioSeconds: seconds(audio.filter((_, i) => !run.has(`audio:${i}`))),
    speechSeconds: seconds(audio),
  };
}

export async function runReviewPipeline(
  payload: VideoReviewScanPayload,
  deps: PipelineDeps,
  quranMatcher: QuranMatcher = noQuranMatcher,
): Promise<PipelineResult> {
  const { provider, run, manifest } = deps;
  const { usage } = run;
  const t: VideoReviewThresholds = payload.settings.thresholds;
  const models = payload.settings.models;
  const textModels = { guard: models.textGuard, policy: models.textPolicy };
  const findings: ReviewFinding[] = [];
  const fetchImpl = deps.fetchImpl ?? fetch;

  // 1. Metadata (title, description, tags). The text is in the step's name: an edited one is checked anew
  const { metadataText, thumbnail } = payload;
  if (metadataText.trim()) {
    findings.push(...(await run.step(`metadata:${metadataText}`, TEXT_LIMIT_MS, () => checkText(provider, metadataText, usage, { source: 'metadata' }, textModels))));
  }

  // 2. Thumbnail (stage 2 directly: it is what everyone sees first)
  if (thumbnail) {
    const verdict = await run.step(`thumbnail:${thumbnail.key ?? thumbnail.url}`, IMAGE_LIMIT_MS, async () => {
      const image = thumbnail.key ? await readReviewImage(deps.media, thumbnail.key) : thumbnail.url ? await fetchReviewImage(fetchImpl, thumbnail.url, deps.brand).catch(() => null) : null;
      return image ? provider.reviewImage(image, usage) : null;
    });
    if (verdict) {
      if (verdict.category !== 'none' && verdict.score >= KEEP_SCORE) findings.push({ source: 'thumbnail', category: verdict.category, score: verdict.score, model: models.imageReview, rationale: verdict.rationale, mediaKey: thumbnail.key });
      if (verdict.minorPresent > t.escalate) findings.push({ source: 'thumbnail', category: 'minor_present', score: verdict.minorPresent, model: models.imageReview });
    }
  }

  if (payload.trigger === 'metadata_edit') return { findings, partial: false, transcript: [], framesChecked: 0 };

  // 3. Review media from the transcoder
  if (!manifest) return { findings, partial: true, transcript: [], framesChecked: 0 };

  // 3a. Frames, stage 1: every frame, four per call
  const batches = Array.from({ length: Math.ceil(manifest.frames.length / FRAMES_PER_CALL) }, (_, i) => manifest.frames.slice(i * FRAMES_PER_CALL, (i + 1) * FRAMES_PER_CALL));
  const screenedBatches = await inParallel(batches, PARALLEL, (batch, i) =>
    run.step(`frames:${i}`, IMAGE_LIMIT_MS, async () => {
      const images: ReviewImage[] = [];
      const kept: typeof batch = [];
      for (const frame of batch) {
        const image = await readReviewImage(deps.media, frame.key);
        if (image) {
          images.push(image);
          kept.push(frame);
        }
      }
      if (!images.length) return { checked: 0, frames: [] };
      if (provider instanceof FixtureModerationProvider) provider.frameTimes = kept.map((f) => f.atMs);
      const scores = await provider.screenImages(images, usage);
      return { checked: images.length, frames: kept.flatMap((f, j) => (scores[j] ? [{ atMs: f.atMs, key: f.key, scores: scores[j] }] : [])) };
    }),
  );
  const stage1: Array<{ atMs: number; key: string; scores: ImageScores }> = screenedBatches.flatMap((b) => b.frames);
  const framesChecked = screenedBatches.reduce((sum, b) => sum + b.checked, 0);
  if (manifest.frames.length && !framesChecked) return { findings, partial: true, transcript: [], framesChecked: 0 };

  // 3b. Stage 2 on the frames stage 1 flagged (highest first); the others keep their stage-1 scores
  const maxNsfw = (s: ImageScores) => Math.max(s.sexual, s.gore, s.disturbing);
  const screened = stage1.filter((f) => maxNsfw(f.scores) >= t.nsfwScreen).sort((a, b) => maxNsfw(b.scores) - maxNsfw(a.scores));
  const toStage2 = screened.slice(0, deps.maxStage2 ?? 20);
  const verdicts = new Map(
    await inParallel(toStage2, PARALLEL, async (frame) => {
      const verdict = await run.step(`frame:${frame.key}`, IMAGE_LIMIT_MS, async () => {
        const image = await readReviewImage(deps.media, frame.key);
        if (!image) return null;
        if (provider instanceof FixtureModerationProvider) provider.frameTimes = [frame.atMs];
        return provider.reviewImage(image, usage);
      });
      return [frame.key, verdict] as const;
    }),
  );
  for (const frame of stage1) {
    const verdict = verdicts.get(frame.key);
    if (verdict) {
      // A frame stage 2 clears drops to its stage-2 score; a confirmed one keeps the timestamp
      const category = verdict.category === 'none' ? (Object.entries(frame.scores).filter(([k]) => k !== 'minor_present').sort((a, b) => b[1] - a[1])[0]?.[0] ?? 'sexual') : verdict.category;
      findings.push({ source: 'frame', category, score: verdict.score, atMs: frame.atMs, mediaKey: frame.key, model: models.imageReview, rationale: verdict.rationale });
      if (Math.max(verdict.minorPresent, frame.scores.minor_present) > t.escalate) findings.push({ source: 'frame', category: 'minor_present', score: Math.max(verdict.minorPresent, frame.scores.minor_present), atMs: frame.atMs, mediaKey: frame.key, model: models.imageReview });
    } else {
      // Not looked at again, or gone by then: stage 1's scores stand
      for (const category of ['sexual', 'gore', 'disturbing'] as const) {
        if (frame.scores[category] >= KEEP_SCORE) findings.push({ source: 'frame', category, score: frame.scores[category], atMs: frame.atMs, mediaKey: frame.key, model: models.frames });
      }
      if (frame.scores.minor_present > t.escalate) findings.push({ source: 'frame', category: 'minor_present', score: frame.scores.minor_present, atMs: frame.atMs, mediaKey: frame.key, model: models.frames });
    }
  }

  // 4. Speech: transcribe each chunk, then check the transcript in windows
  const heard = await inParallel(manifest.audio, PARALLEL_AUDIO, (chunk, i) =>
    run.step(`audio:${i}`, AUDIO_LIMIT_MS, async () => {
      const object = await deps.media?.get(chunk.key);
      if (!object) throw new ProviderError(`audio chunk missing: ${chunk.key}`, false);
      return provider.transcribe({ base64: toBase64(await object.arrayBuffer()), startMs: chunk.startMs, durationMs: chunk.endMs - chunk.startMs }, undefined, usage);
    }),
  );
  const transcript: TranscriptSegment[] = heard.flat();
  // Kept as well: a newer Quran copy in a later run would move the windows below
  const quran = await run.step('quran', TEXT_LIMIT_MS, () => quranMatcher(transcript));
  // Quran spans are checked on their own (tagged); everything else, never mixed with them, as before
  const pieces: Array<{ segments: TranscriptSegment[]; ref?: string }> = quran.length ? splitByQuran(transcript, quran) : [{ segments: transcript }];
  const windows = pieces.flatMap((piece) => textWindows(piece.segments).map((w) => ({ ...w, ref: piece.ref })));
  const spoken = await inParallel(windows, PARALLEL, async (w, i) => {
    const found = await run.step(`text:${i}`, TEXT_LIMIT_MS, () => checkText(provider, w.text, usage, { source: 'transcript', atMs: w.startMs, endMs: w.endMs }, textModels));
    return found.map((f) => (w.ref ? { ...f, quranRef: w.ref } : f));
  });
  findings.push(...spoken.flat());

  return { findings, partial: false, transcript, framesChecked };
}
