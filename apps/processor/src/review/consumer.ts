/**
 * Review queue consumer (MessageType.VideoReviewScan / VideoReviewAppeal on the moderation queue;
 * docs/specs/VIDEO-REVIEW.md §4).
 *
 * Idempotent: a redelivered scan whose row already has a result re-sends the outcome instead of
 * calling the models again. A long check goes on in further runs (progress.ts), each a message of
 * its own. Fail safe: a provider error is retried by the queue; on the last attempt, after too many
 * runs, or from the dead-letter queue, the review routes as `check_failed` (held for a person),
 * never approved.
 */
import type { Logger } from '@al-ummah/logger';
import { createReviewQuranMatcher } from '../quran/review-matcher';
import {
  PICTURE_MIN_SCORE,
  MessageType,
  publishAdminLive,
  IMAGES_PER_RUN,
  routeImageReview,
  routeReview,
  sha256Hex,
  type D1Database,
  type ImageReviewResultRequest,
  type ImageReviewScanPayload,
  type ReviewAlertPayload,
  type ReviewOutcomeRequest,
  type ReviewRouting,
  type ReviewThumbnail,
  type VideoReviewAppealPayload,
  type VideoReviewScanPayload,
} from '@al-ummah/shared-types';
import { brandOfEnv } from '@al-ummah/tenancy';
import { reserveBudget, settleBudget } from '../moderation/budget';
import { neuronsFor, usdFor, USD_PER_NEURON } from '../moderation/pricing';
import { recordUsage } from '../moderation/usage';
import { FixtureModerationProvider, IMAGE_TOKENS, ProviderError, WorkersAiModerationProvider, fixtureFrom, type AiRunner, type ModerationProvider, type Usage } from './provider';
import { queueReviewAlert } from '../review-alerts/internal';
import type { QueueEnvironment } from '../types';
import { fetchPicture, readManifest, runReviewPipeline, workLeft } from './pipeline';
import { REVIEW_FEATURE, REVIEW_RUN_MS, RunStopped, SavedRun, reviewRunSpec, within, type ProgressBucket } from './progress';
import { ANIMATED, isAnimated, personApproved } from './animated';
import { answeredExamples, silencedFindings } from './answers';
import { NotReadyYet, checkPassage, isSilenced, relevantMinors } from './looks';
import { passageOfText } from './words';
import { LOOK_TOKENS } from '../text-check/judge';
import { shapeIn } from '../text-check/reply';
import { plainText } from '../text-check/rules';
import { privatePicture } from './private-picture';
import { channelName, writtenResult } from './written';
import { alertRecipients, finishReviewRow, getReviewRow, imageResultSettled, openAppealRow, recordOnly, settleImageResult, startReviewRow } from './store';

export { REVIEW_FEATURE };
/** Runs a review may take after its first; then a person decides */
export const MAX_CONTINUATIONS = 20;
/** Wait before going on after a failed call: the models' limits are per minute */
const AFTER_FAILURE_SECONDS = 60;
/** A thumbnail that is not made yet is waited for this often (an hour in all), without using an attempt or a run */
export const THUMBNAIL_WAITS = 12;
const THUMBNAIL_WAIT_SECONDS = 300;

export interface ReviewConsumerEnv {
  REPORTS_DB: D1Database;
  AI?: AiRunner;
  /** MEDIA_PRIVATE: frames, audio and manifests under review/ */
  REVIEW_MEDIA?: ProgressBucket;
  /** api-videos (service binding): /internal/review/:videoId/outcome (livestream/:id/outcome for recordings) */
  VIDEOS?: { fetch(input: RequestInfo, init?: RequestInit): Promise<Response> };
  INTERNAL_API_KEY?: string | { get(): Promise<string> };
  MESSAGE_QUEUE?: { send(message: unknown): Promise<unknown> };
  /** The queue scans come from: a long check sends itself the next run's message */
  MODERATION_QUEUE?: { send(message: unknown, options?: { delaySeconds?: number }): Promise<unknown> };
  /** Names of channels */
  SEARCH_DB?: unknown;
  AI_MODERATION_ENABLED?: string;
  /** Admin app alerts (src/review-alerts) */
  REVIEW_ALERTS_QUEUE?: QueueEnvironment['REVIEW_ALERTS_QUEUE'];
  WEBSOCKET_URL?: string;
  AI_GATEWAY_ID?: string;
  /** "fixture" on the local stack: deterministic answers, never a model (owner rule) */
  REVIEW_PROVIDER?: string;
  VIDEO_REVIEW_ALLOWED?: string;
  NODE_ENV?: string;
  CI?: string;
  E2E_ENV?: string;
}

/** `continued`: the next run's message is queued. Only `retry` goes back to the queue. */
export type ReviewScanOutcome = { status: 'done'; route?: string } | { status: 'continued' } | { status: 'retry'; error: string; delaySeconds?: number };

export function isReviewScanPayload(value: unknown): value is VideoReviewScanPayload {
  const p = value as VideoReviewScanPayload | null;
  return !!p && typeof p.videoId === 'string' && typeof p.reviewId === 'string' && !!p.settings && typeof p.mode === 'string';
}

export function isReviewAppealPayload(value: unknown): value is VideoReviewAppealPayload {
  const p = value as VideoReviewAppealPayload | null;
  return !!p && typeof p.videoId === 'string' && typeof p.reviewId === 'string' && typeof p.appealReviewId === 'string';
}

/** The provider for this environment: fixtures on the local stack, Workers AI in production. */
export function providerFor(env: ReviewConsumerEnv, payload: VideoReviewScanPayload): ModerationProvider {
  if (env.REVIEW_PROVIDER === 'fixture') return new FixtureModerationProvider(fixtureFrom(payload.metadataText), 0);
  if (!env.AI) throw new ProviderError('AI binding missing', false);
  return new WorkersAiModerationProvider(env.AI, payload.settings.models, env);
}

async function secret(value: ReviewConsumerEnv['INTERNAL_API_KEY']): Promise<string> {
  return typeof value === 'string' ? value : ((await value?.get()) ?? '');
}

/** Where the result goes: a video, or a live stream's recording (VR9: `videoId` holds the stream id). */
export function outcomePath(p: Pick<VideoReviewScanPayload, 'videoId' | 'subject' | 'trackId'>): string {
  const id = encodeURIComponent(p.videoId);
  if (p.subject === 'audio_track' && p.trackId) return `/internal/review/audio-track/${id}/${encodeURIComponent(p.trackId)}/outcome`;
  return p.subject === 'livestream' ? `/internal/review/livestream/${id}/outcome` : `/internal/review/${id}/outcome`;
}

/** The video's thumbnail as it can be fetched now: only api-videos can sign it. Null: the scan's own URL is used. */
async function thumbnailNow(env: ReviewConsumerEnv, p: VideoReviewScanPayload): Promise<ReviewThumbnail | null> {
  if (!env.VIDEOS || p.subject) return null;
  const res = await env.VIDEOS.fetch(`https://videos.internal/internal/review/${encodeURIComponent(p.videoId)}/thumbnail`, { headers: { 'X-API-Key': await secret(env.INTERNAL_API_KEY) } });
  // The video is gone, or api-videos has no such answer yet (a release in progress)
  if (res.status === 404) return null;
  if (!res.ok) throw new ProviderError(`thumbnail not told by the videos API (${res.status})`, true);
  return ((await res.json()) as { result?: ReviewThumbnail }).result ?? null;
}

/**
 * True when api-videos applied a result. False: nothing to apply it to any more, so no retry (409: a newer
 * review or a person already decided; 404: the item was deleted while it was checked). Else throws.
 */
function outcomeApplied(res: Response, ids: Record<string, unknown>, logger: Logger): boolean {
  if (res.ok) return true;
  if (res.status !== 404 && res.status !== 409) throw new ProviderError(`outcome not applied (${res.status})`, true);
  if (res.status === 404) logger.warn('[Review] Outcome dropped; the item no longer exists', ids);
  return false;
}

/** The queue tries again: the reason is logged here, since the dead letter does not carry it. */
function retryOutcome(error: unknown, ids: Record<string, unknown>, logger: Logger): ReviewScanOutcome {
  const message = error instanceof Error ? error.message : String(error);
  logger.warn('[Review] Outcome not delivered, will retry', { ...ids, error: message });
  return { status: 'retry', error: message };
}

/** False: not applied, since there is nothing to apply it to any more. */
async function sendOutcome(env: ReviewConsumerEnv, logger: Logger, p: VideoReviewScanPayload, routing: Pick<ReviewRouting, 'route' | 'risk' | 'nsfw' | 'escalate' | 'holdCause'>, findingsCount: number): Promise<boolean> {
  if (!env.VIDEOS) throw new ProviderError('VIDEOS service binding missing', true);
  const body: ReviewOutcomeRequest = { reviewId: p.reviewId, mode: p.mode, timing: p.timing, routing, findingsCount, checkedAt: new Date().toISOString() };
  const res = await env.VIDEOS.fetch(`https://videos.internal${outcomePath(p)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-API-Key': await secret(env.INTERNAL_API_KEY) },
    body: JSON.stringify(body),
  });
  return outcomeApplied(res, { videoId: p.videoId, reviewId: p.reviewId }, logger);
}

/** The Admin app alerts of a held item. Escalations (a minor, extremism) are not told: they are not even queued. */
async function alertAdminApp(env: ReviewConsumerEnv, held: Omit<ReviewAlertPayload, 'event'>, logger: Logger): Promise<void> {
  await queueReviewAlert(env, { event: 'held', ...held }).catch((error: unknown) => logger.warn('[Review] Admin app alert not queued', { reviewId: held.reviewId, error: error instanceof Error ? error.message : String(error) }));
}

/** Alerts on a hold: the live admin queue at once, and an in-app + push notice per subscriber (VR6). */
export async function alertReviewers(env: ReviewConsumerEnv, p: Pick<VideoReviewScanPayload, 'videoId' | 'reviewId'>, routing: Pick<ReviewRouting, 'escalate' | 'holdCause'>, title: string, logger: Logger): Promise<void> {
  await publishAdminLive(env as never, 'moderation', { kind: 'review_needed', key: `review:${p.reviewId}`, reviewId: p.reviewId, escalated: routing.escalate, holdCause: routing.holdCause ?? null }).catch(() => false);
  if (!routing.escalate) await alertAdminApp(env, { reviewId: p.reviewId, videoId: p.videoId, reason: routing.holdCause ?? 'risk', at: Date.now() }, logger);
  if (!env.MESSAGE_QUEUE) return;
  const recipients = await alertRecipients(env.REPORTS_DB, routing.escalate);
  for (const userId of recipients) {
    await env.MESSAGE_QUEUE.send({
      id: crypto.randomUUID(),
      type: MessageType.NotificationCreate,
      payload: {
        notificationId: crypto.randomUUID(),
        recipientUserId: userId,
        notificationKey: 'reviewNeeded',
        params: { videoTitle: title, escalated: routing.escalate ? 1 : 0 },
        actionUrl: `/moderation/review/${p.reviewId}`,
        entityId: p.reviewId,
        dedupeKey: `review-needed:${p.reviewId}`,
        createdAt: Date.now(),
      },
      timestamp: Date.now(),
    }).catch((error: unknown) => logger.warn('[Review] Reviewer alert not queued', { userId, reviewId: p.reviewId, error: error instanceof Error ? error.message : String(error) }));
  }
}

/** Tokens of the rules a text is judged by */
const TEXT_INSTRUCTIONS = 1100;

/** Worst case for one run of a scan, reserved before any call (Epic 28 budget pattern). */
export function estimateReviewNeurons(p: VideoReviewScanPayload, frames: number, audioSeconds: number, speechSeconds = audioSeconds): number {
  const m = p.settings.models;
  const passages = 1 + Math.ceil((speechSeconds * 20) / 1200);
  return (
    neuronsFor(m.frames, frames * IMAGE_TOKENS.screened, 0) +
    neuronsFor(m.imageReview, (Math.min(frames, 300) + 1) * IMAGE_TOKENS.reviewed, (Math.min(frames, 300) + 1) * IMAGE_TOKENS.verdict) +
    neuronsFor(m.transcribe, audioSeconds, 0) +
    // Each passage once, and once more with what stands around it, both with their instructions
    neuronsFor(m.textPolicy, (p.metadataText.length + speechSeconds * 20) * 2 + passages * 2 * TEXT_INSTRUCTIONS, passages * (LOOK_TOKENS.policy + LOOK_TOKENS.base)) +
    neuronsFor(m.textGuard, (p.metadataText.length + speechSeconds * 20) / 3, 100)
  );
}

async function settle(db: D1Database, logger: Logger, usage: Usage[], now: number): Promise<{ neurons: number; models: string[] }> {
  let neurons = 0;
  const models = new Set<string>();
  for (const u of usage) {
    models.add(u.model);
    if (u.model.startsWith('fixture/')) continue;
    neurons += await recordUsage(db, logger, { model: u.model, inputTokens: u.inputUnits, outputTokens: u.outputUnits, surface: 'video_review', feature: REVIEW_FEATURE }, now);
  }
  return { neurons, models: [...models] };
}

export interface ReviewScanOptions {
  lastAttempt: boolean;
  now?: number;
  fetchImpl?: typeof fetch;
  /** When the queue run began (a batch shares one run's 15 minutes) */
  runStartedAt?: number;
  /** Test hook: when a run's time is used up */
  shouldStop?: () => boolean;
  /** From the dead-letter queue: no more checking, a person decides */
  giveUp?: boolean;
}

export async function handleVideoReviewScan(
  p: VideoReviewScanPayload,
  env: ReviewConsumerEnv,
  logger: Logger,
  opts: ReviewScanOptions = { lastAttempt: true },
): Promise<ReviewScanOutcome> {
  const db = env.REPORTS_DB;
  const now = opts.now ?? Date.now();
  const ids = { videoId: p.videoId, reviewId: p.reviewId };
  if (env.VIDEO_REVIEW_ALLOWED !== 'true' && env.REVIEW_PROVIDER !== 'fixture') {
    // QA, stage: never (api-videos does not queue scans there either)
    logger.warn('[Review] Scan received where review is not allowed; dropped', { videoId: p.videoId });
    return { status: 'done' };
  }
  const runEndsAt = (opts.runStartedAt ?? Date.now()) + REVIEW_RUN_MS;
  const shouldStop = opts.shouldStop ?? (() => Date.now() >= runEndsAt);
  await startReviewRow(db, p, new Date(now).toISOString(), p.subject === 'livestream' || p.subject === 'audio_track' ? p.subject : 'video');
  const run = await SavedRun.open(reviewRunSpec(p), { db, media: env.REVIEW_MEDIA, logger, now, shouldStop }, opts.lastAttempt);
  /** Books what was spent and gives the rest of the reservation back; false when that did not work. */
  const release = () =>
    run.release().then(
      () => true,
      (error: unknown) => {
        logger.warn('[Review] Run not booked', { ...ids, error: error instanceof Error ? error.message : String(error) });
        return false;
      },
    );

  const existing = await getReviewRow(db, p.reviewId);
  if (existing?.decided_at) return decidedMeanwhile();
  // Redelivery after the result was stored: only the outcome is sent again. (With steps kept, it is the
  // result of a title edit queued before edits had rows of their own: the row's own check goes on.)
  if (existing?.checked_at && existing.route && !run.resumed) {
    if (p.mode !== 'shadow') {
      try {
        const applied = await sendOutcome(env, logger, p, { route: existing.route as 'approve' | 'hold', risk: existing.risk ?? 0, nsfw: !!existing.nsfw, escalate: !!existing.escalate, holdCause: (existing.hold_cause ?? undefined) as ReviewRouting['holdCause'] }, 0);
        if (!applied) await closeSuperseded(!!existing.escalate);
      } catch (error) {
        return retryOutcome(error, ids, logger);
      }
    }
    return { status: 'done', route: existing.route };
  }

  const mode = p.mode === 'shadow' ? 'enforce' : p.mode;
  let routing: ReviewRouting | null = null;
  let partial = false;
  let frames: { checked: number; skipped: number } | undefined;
  let findings: Awaited<ReturnType<typeof runReviewPipeline>>['findings'] = [];
  if (opts.giveUp) {
    await release();
    routing = routeReview([], p.settings, { mode, checkFailed: true });
    logger.error('[Review] Check never finished; held for a person', { ...ids, continuation: p.continuation ?? 0 });
  } else {
    try {
      // What a run the runtime ended had reserved
      await run.release();
      const manifest = await readManifest(env.REVIEW_MEDIA, p);
      // Budget (VR14): reserve the worst case of what is left; at the stop the video goes to a person.
      // The stop is for new checks: one that has begun is finished, or what it cost is wasted
      const left = workLeft(manifest, run);
      const cap = run.resumed ? null : p.settings.dailyBudgetUsd / USD_PER_NEURON;
      if (!(await run.reserve(cap, estimateReviewNeurons(p, left.frames, left.audioSeconds, left.speechSeconds)))) {
        routing = routeReview([], p.settings, { mode, budgetStopped: true });
        logger.warn('[Review] Daily review budget reached; held for a person', { videoId: p.videoId, budgetUsd: p.settings.dailyBudgetUsd });
      } else {
        const provider = providerFor(env, p);
        // Quran recitation is left out of violence and hate scoring (AUN-CAPTIONS matcher, #1271)
        const quranMatcher = createReviewQuranMatcher(env.REVIEW_MEDIA, (error) => logger.warn('[Review] Quran index unavailable; no spans excluded', { videoId: p.videoId, error: error instanceof Error ? error.message : String(error) }));
        const [silenced, examples, channel] = await Promise.all([silencedFindings(db, p), answeredExamples(db, p), channelName(env, p.channelId)]);
        const written = provider.kind === 'fixture' ? null : await writtenResult(env, p, silenced);
        // The same text is with AI moderation at this moment: one result, one flag. Its check takes seconds
        if (written === 'soon' && !opts.lastAttempt && !run.resumed) {
          await release();
          return { status: 'retry', error: 'the text is being checked', delaySeconds: 30 };
        }
        const result = await runReviewPipeline(p, { brand: brandOfEnv(env), provider, media: env.REVIEW_MEDIA, fetchImpl: opts.fetchImpl, run, manifest, thumbnailNow: () => thumbnailNow(env, p), mayWait: (p.thumbnailWaits ?? 0) < THUMBNAIL_WAITS, lastAttempt: opts.lastAttempt, silenced, examples, channel, written: written === 'soon' ? null : written }, quranMatcher);
        findings = result.findings;
        partial = result.partial || result.unfinished.length > 0;
        frames = { checked: result.framesChecked, skipped: result.framesSkipped };
        // What was not seen or could not be judged is never approved (fail safe)
        routing = routeReview(findings, p.settings, { mode, checkFailed: partial });
        if (result.unfinished.length) logger.error('[Review] Parts of the check failed for good; a person decides', { ...ids, parts: [...new Set(result.unfinished)].join(','), count: result.unfinished.length, ...(result.lastFailure === undefined ? {} : { error: result.lastFailure instanceof Error ? result.lastFailure.message : String(result.lastFailure), ...shapeIn(result.lastFailure) }) });
        if (result.transcript.length && p.manifestKey && env.REVIEW_MEDIA?.put) {
          // VR11: the creator may claim it as a caption draft; purged with the review media
          await env.REVIEW_MEDIA.put(p.manifestKey.replace(/manifest\.json$/, 'transcript.json'), JSON.stringify({ videoId: p.videoId, reviewId: p.reviewId, segments: result.transcript }), { httpMetadata: { contentType: 'application/json' } }).catch(() => undefined);
        }
      }
    } catch (error) {
      const stopped = error instanceof RunStopped;
      const message = stopped ? 'the run used up its time' : error instanceof Error ? error.message : String(error);
      const retryable = !(error instanceof ProviderError) || error.retryable;
      const booked = await release();
      if (error instanceof NotReadyYet) {
        const thumbnailWaits = (p.thumbnailWaits ?? 0) + 1;
        if (await queueNextRun({ thumbnailWaits }, THUMBNAIL_WAIT_SECONDS)) {
          logger.debug('[Review] Waiting for the thumbnail', { ...ids, thumbnailWaits });
          return { status: 'continued' };
        }
      }
      // A run that got further goes on as a new message, which has retries of its own
      if (retryable && booked && run.resumable && (stopped || run.progressed)) {
        const continuation = (p.continuation ?? 0) + 1;
        if (continuation <= MAX_CONTINUATIONS && (await queueNextRun({ continuation }, stopped ? 0 : AFTER_FAILURE_SECONDS))) {
          if (!stopped) logger.warn('[Review] Check interrupted, will go on', { ...ids, continuation, error: message, ...shapeIn(error) });
          return { status: 'continued' };
        }
      }
      const outOfRuns = stopped && (p.continuation ?? 0) >= MAX_CONTINUATIONS;
      if (retryable && !opts.lastAttempt && !outOfRuns) {
        logger.warn('[Review] Check failed, will retry', { videoId: p.videoId, error: message, ...shapeIn(error) });
        return { status: 'retry', error: message, delaySeconds: AFTER_FAILURE_SECONDS };
      }
      logger.error('[Review] Check failed for good; held for a person', { videoId: p.videoId, continuation: p.continuation ?? 0, error: message });
      findings = [];
      routing = routeReview([], p.settings, { mode, checkFailed: true });
    }
    await release();
  }

  // A long check gives a person time to decide first: theirs stands
  if ((await getReviewRow(db, p.reviewId))?.decided_at) return decidedMeanwhile();
  const costUsd = usdFor(run.neurons);
  // Shadow mode records what would have happened, as enforce would have routed it
  await finishReviewRow(db, p, { routing, findings, partial, models: run.models, costUsd, mediaRetentionDays: p.settings.mediaRetentionDays, thresholds: p.settings.thresholds, frames }, new Date(now));
  await run.remove();
  logger.info('[Review] Checked', { ...ids, mode: p.mode, route: routing.route, nsfw: routing.nsfw, escalate: routing.escalate, partial, runs: (p.continuation ?? 0) + 1, costUsd: Math.round(costUsd * 1e5) / 1e5 });
  if (p.mode === 'shadow') return { status: 'done', route: routing.route };

  let applied: boolean;
  try {
    applied = await sendOutcome(env, logger, p, routing, findings.length);
  } catch (error) {
    return retryOutcome(error, ids, logger);
  }
  if (!applied) await closeSuperseded(routing.escalate);
  if (applied && routing.route === 'hold') await alertReviewers(env, p, routing, (p.metadataText.split('\n')[0] ?? '').slice(0, 120), logger);
  return { status: 'done', route: routing.route };

  /** A text that was edited again holds nothing: nobody has to decide on it. An escalation stays with the seniors. */
  async function closeSuperseded(escalated: boolean): Promise<void> {
    if (p.trigger === 'metadata_edit' && !escalated) await recordOnly(db, p.reviewId, new Date(now));
  }

  async function decidedMeanwhile(): Promise<ReviewScanOutcome> {
    await release();
    await run.remove();
    logger.info('[Review] A person has decided; the check ends', ids);
    return { status: 'done' };
  }

  async function queueNextRun(next: Pick<VideoReviewScanPayload, 'continuation' | 'thumbnailWaits'>, delaySeconds: number): Promise<boolean> {
    try {
      if (!env.MODERATION_QUEUE) throw new Error('MODERATION_QUEUE binding missing');
      await env.MODERATION_QUEUE.send({ id: crypto.randomUUID(), type: MessageType.VideoReviewScan, payload: { ...p, ...next }, timestamp: Date.now() }, { delaySeconds });
      return true;
    } catch (error) {
      logger.warn('[Review] Next run not queued', { ...ids, error: error instanceof Error ? error.message : String(error) });
      return false;
    }
  }
}

/** A dead letter is tried this often before it is only stored (the dead-letter queue delivers 11 times, then drops). */
const DEAD_REVIEW_ATTEMPTS = 6;

/**
 * Scans that ended in the dead-letter queue: the runtime ended the last attempt, or its result could not
 * be delivered. A person gets them, so no video, post or picture stays on "checking". True: the message is waiting to be tried again.
 */
export async function holdDeadReview(message: { body: unknown; attempts?: number; retry(options?: { delaySeconds?: number }): void }, env: ReviewConsumerEnv, logger: Logger): Promise<boolean> {
  const body = message.body as { type?: unknown; payload?: unknown } | null;
  const giveUp = { lastAttempt: true, giveUp: true };
  const { type, payload } = body ?? {};
  let hold: () => Promise<ReviewScanOutcome>;
  let ids: Record<string, unknown>;
  if (type === MessageType.VideoReviewScan && isReviewScanPayload(payload)) {
    hold = () => handleVideoReviewScan(payload, env, logger, giveUp);
    ids = { videoId: payload.videoId, reviewId: payload.reviewId };
  } else if (type === MessageType.ImageReviewScan && isImageReviewPayload(payload)) {
    hold = () => handleImageReviewScan(payload, env, logger, giveUp);
    ids = { subject: payload.subject, subjectId: payload.subjectId, reviewId: payload.reviewId };
  } else return false;
  let error: string;
  try {
    const outcome = await hold();
    if (outcome.status !== 'retry') return false;
    error = outcome.error;
  } catch (thrown) {
    error = thrown instanceof Error ? thrown.message : String(thrown);
  }
  const again = (message.attempts ?? 1) < DEAD_REVIEW_ATTEMPTS;
  logger.error('[Review] Dead-lettered check could not be held for a person', { ...ids, again, error });
  if (again) message.retry({ delaySeconds: 300 });
  return again;
}

export async function handleVideoReviewAppeal(a: VideoReviewAppealPayload, env: ReviewConsumerEnv, logger: Logger): Promise<void> {
  const { escalated } = await openAppealRow(env.REPORTS_DB, a);
  await publishAdminLive(env as never, 'moderation', { kind: 'review_needed', key: `review:${a.appealReviewId}`, reviewId: a.appealReviewId, escalated, appeal: true }).catch(() => false);
  // The appeal's own time: a redelivered message is the same hold, not a new one
  await alertAdminApp(env, { reviewId: a.appealReviewId, videoId: a.videoId, reason: 'appeal', at: Date.parse(a.at) || Date.now() }, logger);
  logger.info('[Review] Appeal opened', { videoId: a.videoId, reviewId: a.reviewId, appealReviewId: a.appealReviewId });
}

// ---------------------------------------------------------------------------
// Images (VR16): posts, avatars, banners, profile pictures
// ---------------------------------------------------------------------------

export function isImageReviewPayload(value: unknown): value is ImageReviewScanPayload {
  const p = value as ImageReviewScanPayload | null;
  return !!p && typeof p.subjectId === 'string' && typeof p.reviewId === 'string' && Array.isArray(p.images) && !!p.settings && typeof p.subject === 'string';
}

/** At most ten images (IMAGES_PER_RUN) and one text, one after the other: with this limit a run always ends by itself */
const IMAGE_SCAN_CALL_MS = 60_000;
/** Of the text the later runs of a long check keep: the first run has checked it, and the reviewers' alert names it */
const NAMED_BY = 200;

/**
 * An image check's result to api-videos. 'unchanged': the subject had it already, or a person decided. 'gone': nothing
 * waits for it any more. Throws when it was not taken.
 */
export async function sendImageResult(env: ReviewConsumerEnv, body: ImageReviewResultRequest, logger: Logger): Promise<'applied' | 'unchanged' | 'gone'> {
  if (!env.VIDEOS) throw new ProviderError('VIDEOS service binding missing', true);
  const res = await env.VIDEOS.fetch('https://videos.internal/internal/review/images/outcome', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-API-Key': await secret(env.INTERNAL_API_KEY) },
    body: JSON.stringify(body),
  });
  if (!outcomeApplied(res, { subject: body.subject, subjectId: body.subjectId, reviewId: body.reviewId }, logger)) return 'gone';
  return ((await res.json().catch(() => null)) as { result?: { unchanged?: boolean } } | null)?.result?.unchanged ? 'unchanged' : 'applied';
}

/** Same rules as a video: fixtures in tests, fail safe, budget, alerts. Routes on NSFW only (VR16). */
export async function handleImageReviewScan(
  p: ImageReviewScanPayload,
  env: ReviewConsumerEnv,
  logger: Logger,
  opts: Pick<ReviewScanOptions, 'lastAttempt' | 'now' | 'fetchImpl' | 'giveUp'> = { lastAttempt: true },
): Promise<ReviewScanOutcome> {
  const db = env.REPORTS_DB;
  const now = opts.now ?? Date.now();
  if (env.VIDEO_REVIEW_ALLOWED !== 'true' && env.REVIEW_PROVIDER !== 'fixture') return { status: 'done' };
  // The shared row helpers take the video payload shape; an image subject maps onto it
  const asVideo: VideoReviewScanPayload = { videoId: p.subjectId, reviewId: p.reviewId, ...(p.channelId ? { channelId: p.channelId } : {}), ...(p.ownerId ? { ownerId: p.ownerId } : {}), timing: 'pre', mode: p.mode, metadataText: p.text ?? '', trigger: 'thumbnail', settings: p.settings, queuedAt: p.queuedAt };
  if (p.closed) {
    await recordOnly(db, p.reviewId, new Date(now));
    return { status: 'done' };
  }
  await startReviewRow(db, asVideo, new Date(now).toISOString(), p.subject);
  const existing = await getReviewRow(db, p.reviewId);
  if (existing?.decided_at) return decidedMeanwhile();
  const ids = { subject: p.subject, subjectId: p.subjectId, reviewId: p.reviewId };
  /** Sends the result, tells the reviewers of a hold, and notes that nothing is left to send */
  const deliver = async (routing: Pick<ReviewRouting, 'route' | 'escalate' | 'holdCause'>): Promise<ReviewScanOutcome> => {
    try {
      const sent = await sendImageResult(env, { ...ids, result: routing.route }, logger);
      // Its edit was replaced meanwhile: nobody has to decide on it. An escalation stays with the seniors
      if (sent === 'gone' && routing.route === 'hold' && !routing.escalate) await recordOnly(db, p.reviewId, new Date());
      if (sent !== 'gone' && routing.route === 'hold') await alertReviewers(env, asVideo, routing, (p.text ?? p.subject).slice(0, 120), logger);
    } catch (error) {
      return retryOutcome(error, ids, logger);
    }
    await settleImageResult(db, p.reviewId, new Date()).catch((error: unknown) => logger.warn('[Review] Image result not noted as sent; the hourly step looks at it again', { ...ids, error: error instanceof Error ? error.message : String(error) }));
    return { status: 'done', route: routing.route };
  };
  if (existing?.checked_at && existing.route) {
    if (p.mode === 'shadow' || (await imageResultSettled(db, p.reviewId).catch(() => false))) return { status: 'done', route: existing.route };
    return deliver({ route: existing.route as ReviewRouting['route'], escalate: !!existing.escalate, ...(existing.hold_cause ? { holdCause: existing.hold_cause as NonNullable<ReviewRouting['holdCause']> } : {}) });
  }
  const m = p.settings.models;
  const before = p.run ?? { done: 0, findings: [], minors: [], neurons: 0, models: [] };
  const images = p.images.slice(before.done, before.done + IMAGES_PER_RUN);
  const text = p.run ? '' : (p.text ?? '');
  const estimate = neuronsFor(m.imageReview, images.length * IMAGE_TOKENS.reviewed, images.length * IMAGE_TOKENS.verdict) + (text ? neuronsFor(m.textPolicy, text.length * 2 + 2 * TEXT_INSTRUCTIONS, LOOK_TOKENS.policy + 500) + neuronsFor(m.textGuard, text.length / 3, 100) : 0);
  // The stop is for new checks: one that has begun is finished, or what it cost is wasted
  const reserved = !opts.giveUp && (await reserveBudget(db, p.run ? null : p.settings.dailyBudgetUsd / USD_PER_NEURON, estimate, now, REVIEW_FEATURE));
  const usage: Usage[] = [];
  const findings = [...before.findings];
  let next: ImageReviewScanPayload['run'];
  let routing: ReviewRouting;
  /** What the earlier runs found is still true when a later one fails: it decides who may open the review, and how */
  const couldNotFinish = () => {
    findings.splice(0, findings.length, ...before.findings, ...relevantMinors(before.minors, before.findings, p.settings));
    return routeImageReview(findings, p.settings, { checkFailed: true });
  };
  if (opts.giveUp) {
    routing = couldNotFinish();
    logger.error('[Review] Image check never finished; held for a person', { subject: p.subject, subjectId: p.subjectId, reviewId: p.reviewId });
  } else if (!reserved) {
    routing = routeImageReview([], p.settings, { budgetStopped: true });
  } else {
    try {
      const silenced = await silencedFindings(db, asVideo, p.subject);
      const minors = [...before.minors];
      const provider = providerFor(env, { ...asVideo, metadataText: `${p.text ?? ''} ${p.images.join(' ')}` });
      for (const url of images) {
        const picture = provider.kind === 'fixture' ? { image: { contentType: 'image/jpeg', base64: url.includes('nsfw') ? 'HIT' : 'clean' }, bytes: new TextEncoder().encode(url.endsWith('.gif') ? `GIF89a ${url}` : url) } : (await fetchPicture(opts.fetchImpl ?? fetch, url, brandOfEnv(env), undefined, true)) ?? (await privatePicture(env, url));
        if (!picture) throw new ProviderError('Image could not be read from the delivery service', false);
        if (isAnimated(picture.bytes)) {
          // The models see one picture, not what moves: a person looks at it, once for the same file
          const contentHash = await sha256Hex(picture.bytes);
          if (!(await personApproved(db, contentHash))) findings.push({ source: 'image', category: ANIMATED, score: 1, mediaKey: url, contentHash, model: 'none' });
          continue;
        }
        const verdict = await within(provider.reviewImage(picture.image, usage), IMAGE_SCAN_CALL_MS, 'image');
        const base = { source: 'image' as const, mediaKey: url, contentHash: await sha256Hex(picture.bytes), model: m.imageReview };
        if (verdict.category !== 'none' && verdict.score >= PICTURE_MIN_SCORE && !isSilenced(silenced, verdict.category, base.contentHash)) findings.push({ ...base, category: verdict.category, score: verdict.score, rationale: verdict.rationale });
        if (verdict.minorPresent > p.settings.thresholds.escalate) minors.push({ ...base, category: 'minor_present', score: verdict.minorPresent });
      }
      if (text.trim()) {
        const step = <T>(name: string, _ms: number | null, work: () => Promise<T>) => within(work(), IMAGE_SCAN_CALL_MS, name);
        findings.push(...(await checkPassage({ provider, run: { usage, step }, settings: p.settings, silenced, examples: await answeredExamples(db, asVideo, p.subject) }, { name: 'text', passage: passageOfText(plainText(text)), source: 'metadata', about: { kind: p.subject.replace('_', ' ') } })));
      }
      const done = before.done + images.length;
      if (done < p.images.length) next = { done, findings, minors, neurons: before.neurons, models: before.models };
      findings.push(...(next ? [] : relevantMinors(minors, findings, p.settings)));
      routing = routeImageReview(findings, p.settings, { checkFailed: !!p.tooMany });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const retryable = !(error instanceof ProviderError) || error.retryable;
      if (retryable && !opts.lastAttempt) {
        const settled = await settle(db, logger, usage, now);
        await settleBudget(db, estimate, settled.neurons, now, REVIEW_FEATURE);
        return { status: 'retry', error: message };
      }
      logger.error('[Review] Image check failed for good; held for a person', { subject: p.subject, subjectId: p.subjectId, error: message, ...shapeIn(error) });
      next = undefined;
      routing = couldNotFinish();
    }
  }
  const run = await settle(db, logger, usage, now);
  if (reserved) await settleBudget(db, estimate, run.neurons, now, REVIEW_FEATURE);
  const settled = { neurons: before.neurons + run.neurons, models: [...new Set([...before.models, ...run.models])] };
  if (next) {
    // The rest is a message of its own, with tries of its own. The result is for all pictures together
    try {
      if (!env.MODERATION_QUEUE) throw new Error('MODERATION_QUEUE binding missing');
      await env.MODERATION_QUEUE.send({ id: crypto.randomUUID(), type: MessageType.ImageReviewScan, payload: { ...p, ...(p.text ? { text: p.text.slice(0, NAMED_BY) } : {}), run: { ...next, ...settled } } satisfies ImageReviewScanPayload, timestamp: Date.now() });
      return { status: 'continued' };
    } catch (error) {
      return retryOutcome(error, ids, logger);
    }
  }
  // The check gives a person time to decide first: theirs stands
  if ((await getReviewRow(db, p.reviewId))?.decided_at) return decidedMeanwhile();
  await finishReviewRow(db, asVideo, { routing, findings, partial: false, models: settled.models, costUsd: usdFor(settled.neurons), mediaRetentionDays: p.settings.mediaRetentionDays, thresholds: p.settings.thresholds }, new Date(now));
  logger.info('[Review] Image checked', { subject: p.subject, subjectId: p.subjectId, route: routing.route, nsfw: routing.nsfw, mode: p.mode });
  if (p.mode === 'shadow') return { status: 'done', route: routing.route };
  return deliver(routing);

  function decidedMeanwhile(): ReviewScanOutcome {
    logger.info('[Review] A person has decided; the image check ends', { subject: p.subject, subjectId: p.subjectId, reviewId: p.reviewId });
    return { status: 'done' };
  }
}
