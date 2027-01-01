/**
 * The automated check of one video (docs/specs/VIDEO-REVIEW.md §4). Pure over its dependencies:
 * the model provider and the review media bucket. Produces the scored findings, the transcript
 * (for VR11's opt-in caption draft) and the usage; routing is shared-types routeReview().
 *
 * Steps: metadata text → thumbnail → frames stage 1 (every frame, 4 per call) → stage 2 on the frames
 * that would hold (looks.ts) → audio chunks → transcript text, each passage twice when something is
 * found in it. A metadata edit checks text and thumbnail only. Missing review media makes the check
 * "partial", and a step that failed for good makes it unfinished: both route to a person (fail safe).
 *
 * Every model call is a step of the run (progress.ts): kept once done, with a time limit, a few at a time.
 */
import { PICTURE_MIN_SCORE, isBunnyMediaHost, sha256Hex } from '@al-ummah/shared-types';
import type { ReviewFinding, ReviewMediaManifest, ReviewThumbnail, VideoReviewScanPayload, VideoReviewThresholds } from '@al-ummah/shared-types';
import { brandHostSet, type Brand } from '@al-ummah/tenancy';
import type { ModerationProvider, ReviewImage, TextExample, TranscriptSegment } from './provider';
import { FixtureModerationProvider, ProviderError } from './provider';
import { isBlankJpeg } from './blank';
import { TEXT_LIMIT_MS, NotReadyYet, checkPassage, framesToLookAt, highestCategory, highestScore, isSilenced, lastTry, relevantMinors, type LookDeps, type SeenFrame, type Silenced } from './looks';
import { plainText } from '../text-check/rules';
import { passageOfText, passagesOf, wordsOf } from './words';
import { filterTranscript } from '../speech/filter';
import { inParallel, type SavedRun } from './progress';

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
  /** Stage 2 looks at no more frames than this; with more to look at the check is not finished */
  maxLooks?: number;
  /** Findings a person has called wrong */
  silenced?: Silenced;
  /** Earlier answers the second look at a text is shown */
  examples?: (categories: string[]) => TextExample[];
  /** The video's thumbnail as it is now; null: the scan's own URL is used */
  thumbnailNow?: (() => Promise<ReviewThumbnail | null>) | undefined;
  /** The check may still wait for a thumbnail that is not there yet */
  mayWait?: boolean;
  /** The queue will not try again: what fails now is left to a person, and the rest is still checked */
  lastAttempt?: boolean;
  /** What AI moderation already found in the same text (written.ts); null: it is checked here */
  written?: ReviewFinding[] | null;
  /** The channel's name, for the check of the text */
  channel?: string | undefined;
  /** Keeps every finished step, and books what the calls used */
  run: SavedRun;
  /** The transcoder's manifest (readManifest); null: there is none */
  manifest: ReviewMediaManifest | null;
}

export interface PipelineResult {
  findings: ReviewFinding[];
  /** No review media (or none readable): frames and speech were not checked */
  partial: boolean;
  transcript: TranscriptSegment[];
  /** Frames the first look saw, and those left out because nothing is on them */
  framesChecked: number;
  framesSkipped: number;
  /** Steps that could not be done, by name: a person decides */
  unfinished: string[];
  /** Why the last of them failed */
  lastFailure?: unknown;
}

const TEXT_WINDOW_CHARS = 1500;
/** What the second look reads before and after a passage */
const CONTEXT_CHARS = 600;
/** Second looks at frames in one video, and how many confirmed ones are enough for a person */
const MAX_LOOKS = 300;
/** Steps that failed for good before the rest of a last attempt is left: a model that never answers takes minutes each */
const MAX_FAILED = 5;
const ENOUGH_CONFIRMED = 20;
const FRAMES_PER_CALL = 4;
/** Calls side by side: under the 6 connections a Worker may have open; an audio chunk is megabytes, so fewer */
const PARALLEL = 4;
const PARALLEL_AUDIO = 2;
/** How long one step may take, so a call that hangs does not use up the run */
const IMAGE_LIMIT_MS = 60_000;
const AUDIO_LIMIT_MS = 180_000;

function toBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

export interface Picture {
  image: ReviewImage;
  bytes: Uint8Array;
}
export const pictureOf = (contentType: string, buffer: ArrayBuffer): Picture => ({ image: { contentType, base64: toBase64(buffer) }, bytes: new Uint8Array(buffer) });

async function readPicture(media: ReviewMediaBucket | undefined, key: string): Promise<Picture | null> {
  const object = await media?.get(key);
  return object ? pictureOf(object.httpMetadata?.contentType || 'image/jpeg', await object.arrayBuffer()) : null;
}

/** A frame of the review media (also read by the kids check). */
export async function readReviewImage(media: ReviewMediaBucket | undefined, key: string): Promise<ReviewImage | null> {
  return (await readPicture(media, key))?.image ?? null;
}

/** Only from the brand's own image and media hosts, and the Bunny libraries used by existing videos. */
export async function fetchReviewImage(fetchImpl: typeof fetch, raw: string, brand: Brand): Promise<ReviewImage | null> {
  return (await fetchPicture(fetchImpl, raw, brand))?.image ?? null;
}

/** `refused`: told why there is no picture (never with the URL, which may be signed). `gif`: also a GIF, which no model is shown. */
export async function fetchPicture(fetchImpl: typeof fetch, raw: string, brand: Brand, refused: (why: string, status?: number) => void = () => undefined, gif = false): Promise<Picture | null> {
  let url: URL;
  try {
    url = new URL(raw.includes('://') ? raw : 'https://' + raw);
  } catch {
    refused('not a URL');
    return null;
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || (!brandHostSet(brand, 'images', 'media').has(url.hostname) && !isBunnyMediaHost(url.hostname))) {
    refused('not one of our hosts');
    return null;
  }
  const res = await fetchImpl(url.href, { headers: { Accept: 'image/*' }, redirect: 'manual' });
  if (!res.ok) {
    refused(`HTTP ${res.status}`, res.status);
    return null;
  }
  const contentType = (res.headers.get('content-type') ?? 'image/jpeg').split(';')[0] ?? 'image/jpeg';
  if (!/^image\/(jpeg|png|webp)$/.test(contentType) && !(gif && contentType === 'image/gif')) {
    refused(`type ${contentType.slice(0, 40)}`);
    return null;
  }
  return pictureOf(contentType, await res.arrayBuffer());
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
    let run: TranscriptSegment | null = null;
    wordsOf(s).forEach(({ text, startMs, endMs, approx }) => {
      // A piece keeps the times of its words, unless they were only spread over the segment
      const words = approx ? {} : { words: [{ text, startMs, endMs }] };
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
          if (!approx) (open.seg.words ??= []).push({ text, startMs, endMs });
        } else {
          if (open) pieces.push({ segments: [open.seg], ref: open.ref });
          flushOther();
          open = { ref: span.ref, seg: { startMs, endMs, text, ...words } };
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
        if (!approx) (run.words ??= []).push({ text, startMs, endMs });
      } else run = { startMs, endMs, text, ...words };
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
export function workLeft(manifest: ReviewMediaManifest | null, run: Pick<SavedRun, 'has'>): { frames: number; audioSeconds: number; speechSeconds: number } {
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
  const findings: ReviewFinding[] = [];
  const minors: ReviewFinding[] = [];
  const unfinished: string[] = [];
  let lastFailure: unknown;
  const fetchImpl = deps.fetchImpl ?? fetch;
  // While other steps still get done, a failed one is left for the next run, which has attempts of its own
  const progressedBefore = () => run.progressed && run.resumable;
  const looks: LookDeps = {
    provider,
    run,
    settings: payload.settings,
    silenced: deps.silenced,
    examples: deps.examples,
    ...(deps.lastAttempt
      ? {
          failed: (step: string, error: unknown) => {
            if (!unfinished.length && progressedBefore()) throw error;
            unfinished.push(step.split(':')[0]!);
            lastFailure = error;
          },
          gaveUp: () => unfinished.length >= MAX_FAILED,
        }
      : {}),
  };
  const end = (rest: Partial<PipelineResult> = {}): PipelineResult => ({ partial: false, transcript: [], framesChecked: 0, framesSkipped: 0, ...rest, findings: [...findings, ...relevantMinors(minors, findings, payload.settings)], unfinished, ...(lastFailure === undefined ? {} : { lastFailure }) });

  // 1. Metadata (title, description, tags). The text is in the step's name: an edited one is checked anew
  const metadataText = plainText(payload.metadataText);
  if (deps.written) findings.push(...deps.written);
  else if (metadataText.trim()) {
    const about = { kind: 'title, description and tags of a video', category: payload.about?.category, channel: deps.channel, fields: payload.about?.fields?.map((f) => ({ ...f, text: plainText(f.text) })) };
    findings.push(...(await checkPassage(looks, { name: `metadata:${metadataText}`, passage: passageOfText(metadataText), source: 'metadata', about })));
  }

  // 2. Thumbnail (stage 2 directly: it is what everyone sees first)
  const queued = payload.thumbnail;
  if (queued) {
    // Asked for at the time of the check: the stored URL is refused where its host wants a signature
    const now = queued.url && !queued.key && !run.has(`thumbnail:${queued.url}`) ? await lastTry(looks, 'thumbnail', async () => (await deps.thumbnailNow?.()) ?? null) : null;
    const thumbnail = now?.stored ? { url: now.stored } : queued;
    const mediaKey = queued.key ?? thumbnail.url;
    const name = `thumbnail:${mediaKey}`;
    const seen = await lastTry(looks, name, () =>
      run.step(name, IMAGE_LIMIT_MS, async () => {
        let why = '';
        let missing = now?.pending === true;
        const refused = (reason: string, status?: number) => {
          why = reason;
          missing = status === 404;
        };
        const url = now?.url ?? thumbnail.url;
        let picture: Picture | null = null;
        if (missing) why = 'not made yet';
        else if (queued.key) picture = await readPicture(deps.media, queued.key);
        else if (url) picture = await fetchPicture(fetchImpl, url, deps.brand, refused).catch((error: unknown) => (refused(error instanceof Error ? error.name : 'no answer'), null));
        // A picture nobody looked at is not a clean one
        if (!picture) {
          const message = `thumbnail could not be read${why ? ` (${why})` : ''}`;
          throw missing && deps.mayWait ? new NotReadyYet(message) : new ProviderError(message, true);
        }
        return { verdict: await provider.reviewImage(picture.image, usage), hash: await sha256Hex(picture.bytes) };
      }),
    );
    if (seen) {
      const { verdict, hash } = seen;
      const base = { source: 'thumbnail' as const, model: models.imageReview, mediaKey, contentHash: hash };
      if (verdict.category !== 'none' && verdict.score >= PICTURE_MIN_SCORE && !isSilenced(deps.silenced, verdict.category, hash)) findings.push({ ...base, category: verdict.category, score: verdict.score, rationale: verdict.rationale });
      if (verdict.minorPresent > t.escalate) minors.push({ ...base, category: 'minor_present', score: verdict.minorPresent });
    }
  }

  if (payload.trigger === 'metadata_edit') return end();

  // 3. Review media from the transcoder
  if (!manifest) return end({ partial: true });

  // 3a. Frames, stage 1: every frame, four per call. Those with nothing on them are counted and left out
  const batches = Array.from({ length: Math.ceil(manifest.frames.length / FRAMES_PER_CALL) }, (_, i) => manifest.frames.slice(i * FRAMES_PER_CALL, (i + 1) * FRAMES_PER_CALL));
  const screened = await inParallel(batches, PARALLEL, (batch, i) =>
    lastTry(looks, 'frames', () =>
      run.step(`frames:${i}`, IMAGE_LIMIT_MS, async () => {
        const kept: Array<{ frame: (typeof batch)[number]; picture: Picture }> = [];
        let skipped = 0;
        for (const frame of batch) {
          const picture = await readPicture(deps.media, frame.key);
          if (picture && isBlankJpeg(picture.bytes)) skipped++;
          else if (picture) kept.push({ frame, picture });
        }
        const missing = batch.length - skipped - kept.length;
        if (!kept.length) return { skipped, missing, frames: [] };
        if (provider instanceof FixtureModerationProvider) provider.frameTimes = kept.map((k) => k.frame.atMs);
        const scores = await provider.screenImages(kept.map((k) => k.picture.image), usage);
        if (scores.length !== kept.length) throw new ProviderError('Picture check left pictures out', true);
        return { skipped, missing, frames: await Promise.all(kept.map(async (k, j): Promise<SeenFrame> => ({ atMs: k.frame.atMs, key: k.frame.key, call: i, scores: scores[j]!, hash: await sha256Hex(k.picture.bytes) }))) };
      }),
    ),
  );
  const done = screened.filter((b) => b !== null);
  const stage1 = done.flatMap((b) => b.frames);
  const framesSkipped = done.reduce((sum, b) => sum + b.skipped, 0);
  const framesChecked = stage1.length;
  if (manifest.frames.length && !framesChecked && !framesSkipped) return end({ partial: true });
  if (done.some((b) => b.missing)) unfinished.push('frames');

  // 3b. Stage 2 on what stage 1 found: the frame on its own. Nothing holds that it does not confirm
  const toLookAt = framesToLookAt(stage1, payload.settings);
  const maxLooks = deps.maxLooks ?? MAX_LOOKS;
  let confirmed = 0;
  await inParallel(toLookAt.slice(0, maxLooks), PARALLEL, async (frame) => {
    // Enough for a person to see what it is
    if (confirmed >= ENOUGH_CONFIRMED) return;
    const first = highestScore(frame.scores);
    const base = { source: 'frame' as const, atMs: frame.atMs, mediaKey: frame.key, contentHash: frame.hash };
    const verdict = await lastTry(looks, 'frame', () =>
      run.step(`frame:${frame.key}`, IMAGE_LIMIT_MS, async () => {
        const image = await readReviewImage(deps.media, frame.key);
        if (!image) throw new ProviderError('frame could not be read', true);
        if (provider instanceof FixtureModerationProvider) provider.frameTimes = [frame.atMs];
        return provider.reviewImage(image, usage);
      }),
    );
    if (!verdict) {
      findings.push({ ...base, category: highestCategory(frame.scores), score: first, firstScore: first, model: models.frames });
      return;
    }
    const minor = Math.max(verdict.minorPresent, frame.scores.minor_present);
    if (minor > t.escalate) minors.push({ ...base, category: 'minor_present', score: minor, model: models.imageReview });
    if (verdict.category === 'none' || verdict.score < PICTURE_MIN_SCORE || isSilenced(deps.silenced, verdict.category, frame.hash)) return;
    if (verdict.score >= t.nsfwHit) confirmed++;
    findings.push({ ...base, category: verdict.category, score: verdict.score, firstScore: frame.scores[verdict.category], model: models.imageReview, rationale: verdict.rationale });
  });
  if (toLookAt.length > maxLooks && !confirmed) unfinished.push('frame');
  const lookedAt = new Set(minors.map((m) => m.mediaKey));
  for (const f of stage1) if (f.scores.minor_present > t.escalate && !lookedAt.has(f.key)) minors.push({ source: 'frame', category: 'minor_present', score: f.scores.minor_present, atMs: f.atMs, mediaKey: f.key, contentHash: f.hash, model: models.frames });

  // 4. Speech: transcribe each chunk, then check the transcript in passages
  const heard = await inParallel(manifest.audio, PARALLEL_AUDIO, (chunk, i) =>
    lastTry(looks, 'audio', () =>
      run.step(`audio:${i}`, AUDIO_LIMIT_MS, async () => {
        const object = await deps.media?.get(chunk.key);
        if (!object) throw new ProviderError(`audio chunk missing: ${chunk.key}`, false);
        return provider.transcribe({ base64: toBase64(await object.arrayBuffer()), startMs: chunk.startMs, durationMs: chunk.endMs - chunk.startMs }, undefined, usage);
      }),
    ),
  );
  // What Whisper makes up over silence and music is nobody's speech
  const transcript = filterTranscript(heard.flatMap((segments) => segments ?? []));
  // Kept as well: a newer Quran copy in a later run would move the passages below
  const quran = await run.step('quran', TEXT_LIMIT_MS, () => quranMatcher(transcript));
  // Quran spans are checked on their own (tagged); everything else, never mixed with them, as before
  const pieces: Array<{ segments: TranscriptSegment[]; ref?: string }> = quran.length ? splitByQuran(transcript, quran) : [{ segments: transcript }];
  const passages = pieces.flatMap((piece) => passagesOf(piece.segments, TEXT_WINDOW_CHARS).map((passage) => ({ passage, ref: piece.ref })));
  const spoken = await inParallel(passages, PARALLEL, ({ passage, ref }, i) =>
    checkPassage(looks, { name: `text:${i}`, passage, source: 'transcript', quranRef: ref, before: passages[i - 1]?.passage.text.slice(-CONTEXT_CHARS), after: passages[i + 1]?.passage.text.slice(0, CONTEXT_CHARS) }),
  );
  findings.push(...spoken.flat());

  return end({ transcript: transcript.map(({ startMs, endMs, text }) => ({ startMs, endMs, text })), framesChecked, framesSkipped });
}
