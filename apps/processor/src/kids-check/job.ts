/**
 * The kids check of one video (MessageType.KidsCheck; rules in shared-types kids-check.ts, state in
 * search/kids-checks.ts).
 *
 * row still waiting → read the video fresh → still for kids and the same content? → switch and budget → read the
 * transcript of every audio track, the thumbnail and up to four stills → model → decideKids → write the result,
 * only while the row is still about that content and this run.
 *
 * Idempotent: a repeat finds a decided row and ends. An edit or a person's decision in the meantime makes this
 * run's result stale, and it is dropped. Nothing here changes the video, its visibility or its publication.
 */
import type { Logger } from '@al-ummah/logger';
import {
  KIDS_CHECK_CONFIG_KEY,
  KIDS_CHECK_FEATURE,
  KIDS_CHECK_LEASE_MS,
  KIDS_CHECK_MODEL,
  KIDS_CHECK_TEST_MODEL,
  KIDS_CRITERIA,
  KIDS_TEXT_LIMITS,
  captionCuesFromVtt,
  captionDraftVersionKey,
  decideKids,
  finishKidsRun,
  getKidsCheck,
  isAgeRestricted,
  isInternalVideoKey,
  isMadeForKids,
  isVideoPubliclyVisible,
  kidsContentKey,
  kidsDubs,
  kidsLinesFromCues,
  kidsLinesFromReview,
  kidsParts,
  kidsSystemPrompt,
  kidsTestAnswer,
  kidsUserMessage,
  loadVideoCategories,
  parkKidsRun,
  parseKidsAnswer,
  resolveKidsCheckConfig,
  startKidsRun,
  subtitleTrackKey,
  subtitleTrackKeysByPreference,
  syncSearchDocument,
  transcriptCoverage,
  type AudioTrack,
  type CaptionDraft,
  type ContentFlagFields,
  type D1Database,
  type KidsAnswer,
  type KidsChecked,
  type KidsCheckPayload,
  type KidsLine,
  type KidsLogLine,
  type KidsResult,
  type KidsVideoText,
  type ReviewMediaManifest,
  type ReviewTranscriptFile,
  type SearchDb,
  type SubtitleTrack,
  type TranscriptCoverage,
  type VideoVisibilityFields,
} from '@al-ummah/shared-types';
import { brandName, brandOfEnv } from '@al-ummah/tenancy';
import { DELETED_USER_ID } from '../lib/deleted-user';
import { storeReport } from '../erasure/reports';
import { chatContent, runModel, type AiBinding, type AiContext } from '../moderation/ai';
import { reserveBudget, settleBudget } from '../moderation/budget';
import { neuronsFor } from '../moderation/pricing';
import { estimateTokens } from '../moderation/text';
import { fetchReviewImage, readReviewImage, type ReviewMediaBucket } from '../review/pipeline';
import type { ReviewImage } from '../review/provider';

interface ReadBucket {
  get(key: string): Promise<{ text(): Promise<string>; uploaded?: Date } | null>;
}

type Secret = string | { get(): Promise<string> } | undefined;

export interface KidsCheckEnv {
  /** api-videos: the only Worker that can sign the video's pictures */
  VIDEOS?: { fetch(url: string, init?: RequestInit): Promise<Response> } | undefined;
  INTERNAL_API_KEY?: Secret;
  REPORTS_DB: D1Database;
  SEARCH_DB?: D1Database | undefined;
  videos?: ReadBucket | undefined;
  subtitles?: ReadBucket | undefined;
  /** MEDIA_PRIVATE: the review's frames and transcript, where there are any */
  REVIEW_MEDIA?: ReviewMediaBucket | undefined;
  AI?: AiBinding | undefined;
  AI_GATEWAY_ID?: string | undefined;
  /** "true" on QA and stage only: `[e2e-kids:<name>]` in a title answers without a model call */
  CATEGORY_AI_TEST_HOOK?: string | undefined;
  /** "fixture" on the local stack: never a model, never a network picture */
  REVIEW_PROVIDER?: string | undefined;
}

export type KidsCheckOutcome =
  | { status: 'done'; result: KidsResult | 'gone' | 'decided' | 'not_for_kids' | 'stale' | 'budget' | 'off' | 'unconfigured' }
  | { status: 'retry'; error: string }
  | { status: 'failed'; error: string };

const MAX_OUTPUT_TOKENS = 700;
/** Model input tokens a picture costs at most (measured for the image review: about 300 to 1,100). */
const PICTURE_TOKENS = 1_100;

export const isKidsCheckPayload = (value: unknown): value is KidsCheckPayload => {
  const id = (value as KidsCheckPayload | null)?.videoId;
  return typeof id === 'string' && id.length > 0 && id.length <= 200;
};

interface StoredVideo extends KidsVideoText, ContentFlagFields {
  id?: string;
  userId?: string;
  channelId?: string;
  duration?: number;
  thumbnailUrl?: string;
  thumbnailPending?: boolean;
  thumbnailType?: string;
  subtitles?: SubtitleTrack[];
  audioTracks?: AudioTrack[];
  review?: { manifestKey?: string };
  r2?: { result?: { review?: { manifestKey?: string } | null } | null } | null;
}

/** Just after the next UTC midnight, spread over half an hour so a waiting batch does not start at once. */
export function nextBudgetDay(now: number): number {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1) + 5 * 60_000 + Math.floor(Math.random() * 30 * 60_000);
}

async function loadConfig(db: D1Database) {
  const row = await db.prepare('SELECT value FROM moderation_config WHERE key = ?').bind(KIDS_CHECK_CONFIG_KEY).first<{ value: string }>();
  try {
    return resolveKidsCheckConfig(row?.value ? JSON.parse(row.value) : undefined);
  } catch {
    return resolveKidsCheckConfig(undefined);
  }
}

interface Transcript {
  lines: KidsLine[];
  /** Of what was heard, or without that of what the captions say */
  coverage: TranscriptCoverage;
  /** An added audio track whose own transcript is missing or not about all of it */
  dubUnread: boolean;
  unreadable: boolean;
  /** More caption tracks than are read */
  more: boolean;
  by?: KidsChecked['captionsBy'];
}

/** The review's files: the review names its manifest, else the transcoder's result does. */
const reviewManifestKey = (video: StoredVideo): string | undefined => video.review?.manifestKey ?? video.r2?.result?.review?.manifestKey;

/** What our own speech-to-text heard for a review manifest, null when there is no such file (any more). */
async function reviewTranscript(env: KidsCheckEnv, manifestKey: string | undefined): Promise<KidsLine[] | null> {
  if (!manifestKey || !env.REVIEW_MEDIA) return null;
  const object = await env.REVIEW_MEDIA.get(manifestKey.replace(/manifest\.json$/, 'transcript.json'));
  return object ? kidsLinesFromReview(JSON.parse(await object.text()) as ReviewTranscriptFile) : null;
}

/** The copy of the draft a machine track was published from. Only this service writes it, so it says what the track cannot. */
async function publishedDraft(env: KidsCheckEnv, videoId: string, track: SubtitleTrack): Promise<CaptionDraft | null> {
  if (track.origin !== 'machine' || !track.version) return null;
  const object = await env.subtitles?.get(captionDraftVersionKey(videoId, track.language, track.version));
  const draft = object ? (JSON.parse(await object.text()) as CaptionDraft) : null;
  return draft && draft.version === track.version ? draft : null;
}

/** Heard by our own speech-to-text, and unchanged since: not a transcript the channel sent (`on_device`), nor its edits. */
const heardByUs = (draft: CaptionDraft | null): draft is CaptionDraft =>
  !!draft && draft.kind === 'source' && draft.edited === false && (draft.origin === 'transcription' || draft.origin === 'review_transcript');

/**
 * What is said: the review's own speech-to-text, the published caption tracks, and each added audio track's own
 * transcript. Captions count as heard only with the stored draft that proves it; every other track is the channel's
 * words about what is said, and is read as that.
 */
async function readTranscript(env: KidsCheckEnv, video: StoredVideo, logger: Logger): Promise<Transcript> {
  const lines: KidsLine[] = [];
  const heard: KidsLine[] = [];
  let creator = false;
  let unreadable = false;
  const warn = (what: string, error: unknown) => logger.warn('[KidsCheck] Transcript unreadable', { videoId: video.id, what, error: error instanceof Error ? error.message : String(error) });
  const note = (what: string, error: unknown) => {
    unreadable = true;
    warn(what, error);
  };
  try {
    const found = (await reviewTranscript(env, reviewManifestKey(video))) ?? [];
    heard.push(...found);
    lines.push(...found);
  } catch (error) {
    note('review', error);
  }
  const published = (video.subtitles ?? []).filter((t) => t?.language && t.status !== 'error' && t.status !== 'processing');
  const tracks: Array<{ track: SubtitleTrack; draft: CaptionDraft | null }> = [];
  for (const track of published) {
    try {
      const draft = await publishedDraft(env, video.id!, track);
      // Our translation of a version that is read itself says nothing new; of anything else, it is read
      const source = track.machineTranslation && draft?.sourceVersion ? published.find((t) => !t.machineTranslation && t.language === draft.sourceLanguage && t.version === draft.sourceVersion) : undefined;
      if (!source) tracks.push({ track, draft });
    } catch (error) {
      note(track.language, error);
    }
  }
  const ordered = [...tracks].sort((a, b) => Number(b.track.isDefault === true) - Number(a.track.isDefault === true)).slice(0, KIDS_TEXT_LIMITS.tracks);
  for (const { track, draft } of ordered) {
    try {
      if (heardByUs(draft)) {
        const found = kidsLinesFromCues(draft.cues);
        heard.push(...found);
        lines.push(...found);
        continue;
      }
      const keys = [...new Set([subtitleTrackKey(video.id!, track), ...subtitleTrackKeysByPreference(video.id!, track.language)])];
      let object: Awaited<ReturnType<ReadBucket['get']>> = null;
      for (const key of keys) if ((object = (await env.subtitles?.get(key)) ?? null)) break;
      if (!object) throw new Error('file missing');
      const found = kidsLinesFromCues(captionCuesFromVtt(await object.text()));
      if (!found.length) continue;
      creator = true;
      lines.push(...found);
    } catch (error) {
      note(track.language, error);
    }
  }
  const coverage = transcriptCoverage(heard.length ? heard : lines, video.duration);
  let dubUnread = false;
  for (const dub of kidsDubs(video)) {
    try {
      const found = (await reviewTranscript(env, dub.review?.manifestKey)) ?? [];
      lines.push(...found);
      if (transcriptCoverage(found, video.duration) !== 'whole') dubUnread = true;
    } catch (error) {
      dubUnread = true;
      warn(`audio track ${dub.language}`, error);
    }
  }
  const machine = heard.length > 0;
  return { lines, coverage, dubUnread, unreadable, more: tracks.length > KIDS_TEXT_LIMITS.tracks, ...(machine || creator ? { by: machine && creator ? 'both' : machine ? 'machine' : 'creator' } : {}) };
}

interface Pictures {
  thumbnail: ReviewImage | null;
  frames: ReviewImage[];
  /** A still that was asked for could not be read */
  framesUnreadable: boolean;
}

/** The middles of `count` equal parts of the list, so the last part of the video is looked at too. */
export function spread<T>(list: readonly T[], count: number): T[] {
  if (list.length <= count) return [...list];
  return Array.from({ length: count }, (_, i) => list[Math.floor(((i + 0.5) * list.length) / count)]!);
}

/** The thumbnail and the stills as URLs that can be fetched now. Throws when api-videos can't say: the check is tried again. */
async function pictureUrls(env: KidsCheckEnv, videoId: string): Promise<{ thumbnail: string | null; stills: string[] }> {
  if (!env.VIDEOS) throw new Error('VIDEOS service binding missing');
  const key = typeof env.INTERNAL_API_KEY === 'string' ? env.INTERNAL_API_KEY : ((await env.INTERNAL_API_KEY?.get()) ?? '');
  const res = await env.VIDEOS.fetch(`https://videos.internal/internal/kids-check/${encodeURIComponent(videoId)}/pictures`, { headers: { 'X-API-Key': key } });
  if (!res.ok) throw new Error(`The video's pictures could not be listed (${res.status})`);
  return ((await res.json()) as { result: { thumbnail: string | null; stills: string[] } }).result;
}

/**
 * The thumbnail, then stills spread over the video: the review's frames where it made them, else the ones stored for
 * the thumbnail picker (every transcode and every Bunny video has them, so an older video needs no new work).
 */
async function readPictures(env: KidsCheckEnv, video: StoredVideo, fetchImpl: typeof fetch, logger: Logger): Promise<Pictures> {
  const urls = await pictureUrls(env, video.id!);
  if (env.REVIEW_PROVIDER === 'fixture') {
    const image: ReviewImage = { contentType: 'image/jpeg', base64: '' };
    return { thumbnail: urls.thumbnail ? image : null, frames: spread(urls.stills, KIDS_TEXT_LIMITS.frames).map(() => image), framesUnreadable: false };
  }
  const unreadable = (what: string) => (error: unknown) => {
    logger.warn('[KidsCheck] Picture unreadable', { videoId: video.id, what, error: error instanceof Error ? error.message : String(error) });
    return null;
  };
  const fetched = (url: string, what: string) => fetchReviewImage(fetchImpl, url, brandOfEnv(env)).catch(unreadable(what));
  const thumbnail = urls.thumbnail ? await fetched(urls.thumbnail, 'thumbnail') : null;
  const manifestKey = reviewManifestKey(video);
  const review = manifestKey && env.REVIEW_MEDIA ? await reviewFrames(env.REVIEW_MEDIA, manifestKey).catch(unreadable('review frames')) : null;
  if (review?.length) return { thumbnail, frames: review, framesUnreadable: false };
  // No review of this video, or its files are gone after their time (they are kept for some weeks)
  const read = await Promise.all(spread(urls.stills, KIDS_TEXT_LIMITS.frames).map((url) => fetched(url, 'still')));
  const frames = read.filter((image): image is ReviewImage => !!image);
  return { thumbnail, frames, framesUnreadable: frames.length < read.length };
}

/** The review's frames, all that were picked or none. */
async function reviewFrames(media: ReviewMediaBucket, manifestKey: string): Promise<ReviewImage[] | null> {
  const object = await media.get(manifestKey);
  const picked = object ? spread((JSON.parse(await object.text()) as ReviewMediaManifest).frames ?? [], KIDS_TEXT_LIMITS.frames) : [];
  const read = await Promise.all(picked.map((frame) => readReviewImage(media, frame.key)));
  return read.every((image) => image) ? (read as ReviewImage[]) : null;
}

/** The most one check can cost, reserved before the call. */
export function estimateKidsNeurons(text: string, brand: string, pictures: number): number {
  return neuronsFor(KIDS_CHECK_MODEL, estimateTokens(kidsSystemPrompt(brand)) + estimateTokens(text) + pictures * PICTURE_TOKENS + 50, MAX_OUTPUT_TOKENS) * 1.1;
}

const picture = (image: ReviewImage) => ({ type: 'image_url', image_url: { url: `data:${image.contentType};base64,${image.base64}` } });
const clear = (): KidsAnswer => ({ answers: Object.fromEntries(KIDS_CRITERIA.map((c) => [c, { level: 'none' }])) as KidsAnswer['answers'], childAbuse: false, speaksToChecker: false, sure: 1 });

export async function handleKidsCheck(
  payload: KidsCheckPayload,
  env: KidsCheckEnv,
  logger: Logger,
  opts: { lastAttempt: boolean; attempt?: number; now?: number; fetchImpl?: typeof fetch } = { lastAttempt: true },
): Promise<KidsCheckOutcome> {
  const now = opts.now ?? Date.now();
  const { videoId } = payload;
  if (!env.SEARCH_DB || !env.videos) {
    logger.error('[KidsCheck] SEARCH_DB or the videos bucket is not bound; the video keeps waiting', { videoId });
    return { status: 'done', result: 'unconfigured' };
  }
  const db = env.SEARCH_DB as unknown as SearchDb;
  const row = await getKidsCheck(db, videoId);
  if (!row || isInternalVideoKey(videoId)) return { status: 'done', result: 'gone' };
  if (Number(row.active) !== 1) return { status: 'done', result: 'not_for_kids' };
  if (row.state !== 'waiting') return { status: 'done', result: 'decided' };
  await loadVideoCategories(db);

  const object = await env.videos.get(videoId);
  const version = object?.uploaded?.getTime() ?? now;
  const attempt = opts.attempt ?? 1;
  const log: KidsLogLine[] = [];
  const note = (event: string, detail?: string) => void log.push({ at: opts.now ?? Date.now(), event, ...(detail ? { detail } : {}) });
  note('started', `attempt ${attempt}`);
  /** The attempt ends without a result: once more, or for good (Errors page, with Retry). */
  const giveUp = async (run: { videoId: string; runId: string; contentKey: string }, message: string): Promise<KidsCheckOutcome> => {
    note('failed', message);
    if (!opts.lastAttempt) {
      await parkKidsRun(db, run, { wait: 'retry', nextAt: now + KIDS_CHECK_LEASE_MS }, log, now, message);
      return { status: 'retry', error: message };
    }
    // Not this content any more: nothing to flag, the edit queued its own check
    if (!(await parkKidsRun(db, run, { failed: message }, log, now))) return { status: 'done', result: 'stale' };
    return { status: 'failed', error: message };
  };

  let video: StoredVideo | null = null;
  try {
    video = object ? (JSON.parse(await object.text()) as StoredVideo) : null;
  } catch (error) {
    // There is no content to name, so the run is about whatever the row says
    const run = { videoId, runId: crypto.randomUUID(), contentKey: row.content_key };
    if (!(await startKidsRun(db, { ...run, version, attempt, log, now }))) return { status: 'done', result: 'stale' };
    return giveUp(run, `The video's record is damaged: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!video || !isMadeForKids(video) || !isVideoPubliclyVisible(video as VideoVisibilityFields)) {
    // The index missed a write: bring it (and this row) in line with the stored video
    await syncSearchDocument(db, 'video', videoId, video, { version });
    return { status: 'done', result: video ? 'not_for_kids' : 'gone' };
  }

  video.id = videoId;
  const contentKey = await kidsContentKey(video);
  const run = { videoId, runId: crypto.randomUUID(), contentKey };
  if (!(await startKidsRun(db, { ...run, version, attempt, log, now }))) return { status: 'done', result: 'stale' };

  if (isAgeRestricted(video)) {
    // Nothing to read or ask: a person cannot call it suitable either (admin-api kidsChecks.ts)
    note('decided', 'not_suitable');
    const checked: KidsChecked = { text: false, picture: false, transcript: false, frames: 0 };
    const written = await finishKidsRun(db, run, { state: 'not_suitable', reasons: [{ code: 'age_restricted', level: 'clear' }], checked, model: null, log }, now);
    return { status: 'done', result: written ? 'not_suitable' : 'stale' };
  }

  const fixture = env.REVIEW_PROVIDER === 'fixture';
  const hook = fixture || env.CATEGORY_AI_TEST_HOOK === 'true' ? (kidsTestAnswer(video.title) ?? (fixture ? clear() : null)) : null;
  const config = await loadConfig(env.REPORTS_DB);
  if (!config.enabled || (!hook && !env.AI)) {
    note('off');
    await parkKidsRun(db, run, { wait: 'off', nextAt: now + 24 * 60 * 60_000 }, log, now);
    return { status: 'done', result: 'off' };
  }

  try {
    const transcript = await readTranscript(env, video, logger);
    const { thumbnail, frames, framesUnreadable } = await readPictures(env, video, opts.fetchImpl ?? fetch, logger);
    const { parts, complete } = kidsParts(video, transcript.lines);
    const checked: KidsChecked = { text: true, picture: !!thumbnail, transcript: transcript.lines.length > 0 && !transcript.unreadable, frames: frames.length, ...(transcript.by ? { captionsBy: transcript.by } : {}) };
    note('read', `${parts.length} pieces of text, ${transcript.lines.length} caption lines, thumbnail ${thumbnail ? 'yes' : 'no'}, ${frames.length} frames`);

    let answer: KidsAnswer;
    let model = KIDS_CHECK_MODEL;
    if (hook) {
      if (hook === 'fail') throw new Error('The test hook asked for a failure');
      answer = hook;
      model = KIDS_CHECK_TEST_MODEL;
    } else {
      const brand = brandName(brandOfEnv(env), 'en');
      const system = kidsSystemPrompt(brand);
      const text = kidsUserMessage(parts);
      const images = [...(thumbnail ? [thumbnail] : []), ...frames];
      const estimate = estimateKidsNeurons(text, brand, images.length);
      if (!(await reserveBudget(env.REPORTS_DB, config.dailyNeuronCap, estimate, now, KIDS_CHECK_FEATURE))) {
        note('budget');
        await parkKidsRun(db, run, { wait: 'budget', nextAt: nextBudgetDay(now) }, log, now);
        return { status: 'done', result: 'budget' };
      }
      const ctx: AiContext = { ai: env.AI!, db: env.REPORTS_DB, logger, gatewayId: env.AI_GATEWAY_ID || undefined, surface: 'kids_check', spent: 0, now, feature: KIDS_CHECK_FEATURE };
      try {
        const reply = await runModel(
          ctx,
          KIDS_CHECK_MODEL,
          {
            messages: [
              { role: 'system', content: system },
              { role: 'user', content: [...images.map(picture), { type: 'text', text: `${thumbnail ? 'The first picture is the thumbnail.' : 'There is no thumbnail.'} ${frames.length} frames follow.\n${text}` }] },
            ],
            max_tokens: MAX_OUTPUT_TOKENS,
            temperature: 0,
            chat_template_kwargs: { enable_thinking: false },
          },
          estimateTokens(system) + estimateTokens(text) + images.length * PICTURE_TOKENS,
          (r) => estimateTokens(typeof chatContent(r) === 'string' ? (chatContent(r) as string) : JSON.stringify(chatContent(r) ?? '')),
        );
        answer = parseKidsAnswer(chatContent(reply));
      } finally {
        await settleBudget(env.REPORTS_DB, estimate, ctx.spent, now, KIDS_CHECK_FEATURE);
      }
    }

    const decision = decideKids({ answer, parts, complete: complete && !transcript.more, checked, transcriptUnreadable: transcript.unreadable, coverage: transcript.coverage, dubUnread: transcript.dubUnread, durationSec: video.duration, framesUnreadable });
    if (decision.childSafety) {
      // The one path there is for this: a child safety report, with its alert. Before the result, so it is never lost;
      // the same content gives the same report
      await storeReport(
        env.REPORTS_DB,
        {
          id: `kids-check:${videoId}:${contentKey.slice(0, 16)}`,
          entityType: 'video',
          entityId: videoId,
          reporterId: 'system',
          reason: 'child_safety',
          description: 'The kids check found something that may be child abuse material.',
          createdAt: new Date(now).toISOString(),
          subject: { text: typeof video.title === 'string' ? video.title : '', parentId: null, channelId: video.channelId ?? null, ownerId: video.userId ?? null },
        },
        DELETED_USER_ID,
      );
      note('child_safety_report');
    }
    // Held, or refused by a person, before this edit: a clean answer does not lift that, a person does (finishKidsRun)
    const result: KidsResult = decision.result === 'suitable' && (Number(row.safety_hold) === 1 || Number(row.person_refused) === 1) ? 'needs_person' : decision.result;
    note('decided', result);
    if (!(await finishKidsRun(db, run, { state: result, reasons: decision.reasons, checked, model, log, hold: decision.childSafety }, now))) {
      logger.info('[KidsCheck] Result dropped: the video changed or a person decided meanwhile', { videoId });
      return { status: 'done', result: 'stale' };
    }
    logger.info('[KidsCheck] Checked', { videoId, result, reasons: decision.reasons.map((r) => r.code), model, frames: frames.length });
    return { status: 'done', result };
  } catch (error) {
    return giveUp(run, error instanceof Error ? error.message : String(error));
  }
}
