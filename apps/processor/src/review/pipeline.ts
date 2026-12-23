/**
 * The automated check of one video (docs/specs/VIDEO-REVIEW.md §4). Pure over its dependencies:
 * the model provider and the review media bucket. Produces the scored findings, the transcript
 * (for VR11's opt-in caption draft) and the usage; routing is shared-types routeReview().
 *
 * Steps: metadata text → thumbnail → frames stage 1 (every frame, 4 per call) → stage 2 on frames
 * scoring ≥ nsfwScreen → audio chunks → transcript text. A metadata edit checks text and thumbnail
 * only. Missing review media makes the check "partial", which routes to a person (fail safe).
 */
import { isBunnyMediaHost } from '@al-ummah/shared-types';
import type { ReviewFinding, ReviewMediaManifest, VideoReviewScanPayload, VideoReviewThresholds } from '@al-ummah/shared-types';
import { brandHostSet, type Brand } from '@al-ummah/tenancy';
import type { ImageScores, ModerationProvider, ReviewImage, TranscriptSegment, Usage } from './provider';
import { FixtureModerationProvider, ProviderError } from './provider';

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
  /** Usage is appended here as calls finish, so a failed run still accounts for what it spent */
  usage?: Usage[];
}

export interface PipelineResult {
  findings: ReviewFinding[];
  /** No review media (or none readable): frames and speech were not checked */
  partial: boolean;
  transcript: TranscriptSegment[];
  usage: Usage[];
  framesChecked: number;
}

/** Scores below this are not kept as findings (they never affect routing). */
const KEEP_SCORE = 0.05;
const TEXT_WINDOW_CHARS = 1500;
const LATIN = /[A-Za-z]{3,}/;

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

export async function runReviewPipeline(
  payload: VideoReviewScanPayload,
  deps: PipelineDeps,
  quranMatcher: QuranMatcher = noQuranMatcher,
): Promise<PipelineResult> {
  const { provider } = deps;
  const t: VideoReviewThresholds = payload.settings.thresholds;
  const models = payload.settings.models;
  const usage: Usage[] = deps.usage ?? [];
  const findings: ReviewFinding[] = [];
  const fetchImpl = deps.fetchImpl ?? fetch;

  // 1. Metadata (title, description, tags)
  if (payload.metadataText.trim()) {
    findings.push(...(await checkText(provider, payload.metadataText, usage, { source: 'metadata' }, { guard: models.textGuard, policy: models.textPolicy })));
  }

  // 2. Thumbnail (stage 2 directly: it is what everyone sees first)
  if (payload.thumbnail) {
    const image = payload.thumbnail.key ? await readReviewImage(deps.media, payload.thumbnail.key) : payload.thumbnail.url ? await fetchReviewImage(fetchImpl, payload.thumbnail.url, deps.brand).catch(() => null) : null;
    if (image) {
      const verdict = await provider.reviewImage(image, usage);
      if (verdict.category !== 'none' && verdict.score >= KEEP_SCORE) findings.push({ source: 'thumbnail', category: verdict.category, score: verdict.score, model: models.imageReview, rationale: verdict.rationale, mediaKey: payload.thumbnail.key });
      if (verdict.minorPresent > t.escalate) findings.push({ source: 'thumbnail', category: 'minor_present', score: verdict.minorPresent, model: models.imageReview });
    }
  }

  if (payload.trigger === 'metadata_edit') return { findings, partial: false, transcript: [], usage, framesChecked: 0 };

  // 3. Review media from the transcoder
  let manifest: ReviewMediaManifest | null = null;
  if (payload.manifestKey && deps.media) {
    const object = await deps.media.get(payload.manifestKey);
    if (object) manifest = JSON.parse(await object.text()) as ReviewMediaManifest;
  }
  if (!manifest) return { findings, partial: true, transcript: [], usage, framesChecked: 0 };

  // 3a. Frames, stage 1: every frame, four per call
  const stage1: Array<{ atMs: number; key: string; scores: ImageScores }> = [];
  let framesChecked = 0;
  for (let i = 0; i < manifest.frames.length; i += 4) {
    const batch = manifest.frames.slice(i, i + 4);
    const images: ReviewImage[] = [];
    const kept: typeof batch = [];
    for (const frame of batch) {
      const image = await readReviewImage(deps.media, frame.key);
      if (image) {
        images.push(image);
        kept.push(frame);
      }
    }
    if (!images.length) continue;
    if (provider instanceof FixtureModerationProvider) provider.frameTimes = kept.map((f) => f.atMs);
    const scores = await provider.screenImages(images, usage);
    framesChecked += images.length;
    kept.forEach((frame, j) => {
      const s = scores[j];
      if (s) stage1.push({ atMs: frame.atMs, key: frame.key, scores: s });
    });
  }
  if (manifest.frames.length && !framesChecked) return { findings, partial: true, transcript: [], usage, framesChecked: 0 };

  // 3b. Stage 2 on the frames stage 1 flagged (highest first); the others keep their stage-1 scores
  const maxNsfw = (s: ImageScores) => Math.max(s.sexual, s.gore, s.disturbing);
  const screened = stage1.filter((f) => maxNsfw(f.scores) >= t.nsfwScreen).sort((a, b) => maxNsfw(b.scores) - maxNsfw(a.scores));
  const toStage2 = new Set(screened.slice(0, deps.maxStage2 ?? 20).map((f) => f.key));
  for (const frame of stage1) {
    if (toStage2.has(frame.key)) {
      const image = await readReviewImage(deps.media, frame.key);
      if (!image) continue;
      if (provider instanceof FixtureModerationProvider) provider.frameTimes = [frame.atMs];
      const verdict = await provider.reviewImage(image, usage);
      // A frame stage 2 clears drops to its stage-2 score; a confirmed one keeps the timestamp
      const category = verdict.category === 'none' ? (Object.entries(frame.scores).filter(([k]) => k !== 'minor_present').sort((a, b) => b[1] - a[1])[0]?.[0] ?? 'sexual') : verdict.category;
      findings.push({ source: 'frame', category, score: verdict.score, atMs: frame.atMs, mediaKey: frame.key, model: models.imageReview, rationale: verdict.rationale });
      if (Math.max(verdict.minorPresent, frame.scores.minor_present) > t.escalate) findings.push({ source: 'frame', category: 'minor_present', score: Math.max(verdict.minorPresent, frame.scores.minor_present), atMs: frame.atMs, mediaKey: frame.key, model: models.imageReview });
    } else {
      for (const category of ['sexual', 'gore', 'disturbing'] as const) {
        if (frame.scores[category] >= KEEP_SCORE) findings.push({ source: 'frame', category, score: frame.scores[category], atMs: frame.atMs, mediaKey: frame.key, model: models.frames });
      }
      if (frame.scores.minor_present > t.escalate) findings.push({ source: 'frame', category: 'minor_present', score: frame.scores.minor_present, atMs: frame.atMs, mediaKey: frame.key, model: models.frames });
    }
  }

  // 4. Speech: transcribe each chunk, then check the transcript in windows
  const transcript: TranscriptSegment[] = [];
  for (const chunk of manifest.audio) {
    const object = await deps.media?.get(chunk.key);
    if (!object) throw new ProviderError(`audio chunk missing: ${chunk.key}`, false);
    transcript.push(...(await provider.transcribe({ base64: toBase64(await object.arrayBuffer()), startMs: chunk.startMs, durationMs: chunk.endMs - chunk.startMs }, undefined, usage)));
  }
  const quran = await quranMatcher(transcript);
  // Quran spans are checked on their own (tagged); everything else, never mixed with them, as before
  const pieces = quran.length ? splitByQuran(transcript, quran) : [{ segments: transcript }];
  for (const piece of pieces) {
    for (const w of textWindows(piece.segments)) {
      const found = await checkText(provider, w.text, usage, { source: 'transcript', atMs: w.startMs, endMs: w.endMs }, { guard: models.textGuard, policy: models.textPolicy });
      findings.push(...found.map((f) => (piece.ref ? { ...f, quranRef: piece.ref } : f)));
    }
  }

  return { findings, partial: false, transcript, usage, framesChecked };
}
