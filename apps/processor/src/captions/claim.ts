/**
 * The creator claimed the video review's transcript, or sent one made on their computer, as a caption
 * version (VR11, AlUmmahNow#1296).
 *
 * MessageType.CaptionClaimTranscript on the videos queue: read the transcript from the private
 * media bucket, run the AUN-CAPTIONS matcher over it with our Quran Foundation copy, and write a
 * draft whose Quran spans are references only (captions.ts). The draft lives in the subtitles
 * bucket, outside the review prefix, so it outlives the 30-day review media purge.
 *
 * Without a fresh copy of the Quran text the job waits and retries rather than write a draft whose
 * recitation would be ASR text. The last attempt marks the claim failed (Studio offers "Try again")
 * and flags the admin with a Retry.
 */
import type { Logger } from '@al-ummah/logger';
import {
  MessageType,
  captionClaimStateKey,
  isCaptionVersionId,
  reportNeedsAction,
  resolveNeedsAction,
  type CaptionClaimPayload,
  type CaptionClaimState,
  type ErrorReporterEnv,
  type ExecutionContextLike,
  type NeedsActionRetry,
  type ReviewTranscriptFile,
  onDeviceTranscriptKey,
} from '@al-ummah/shared-types';
import { loadQuranIndex } from '../quran/review-matcher';
import { writeTranscriptDraft, type DraftBucket } from './draft';

interface ReadBucket {
  get(key: string): Promise<{ text(): Promise<string> } | null>;
}
interface WriteBucket extends DraftBucket {
  delete(keys: string | string[]): Promise<void>;
}

export interface CaptionClaimEnv extends ErrorReporterEnv {
  /** Private media bucket: the review transcript and the Quran copy */
  REVIEW_MEDIA?: ReadBucket;
  subtitles?: unknown;
  MESSAGE_QUEUE?: { send(message: unknown): Promise<unknown> };
}

export interface CaptionClaimQueueMessage {
  body: { id?: string; type?: number; payload?: unknown };
  attempts?: number;
  ack: () => void;
  retry: (options?: { delaySeconds?: number }) => void;
}

/** The videos queue retries 3 times: the 4th attempt is the last. */
export const CLAIM_LAST_ATTEMPT = 4;
const LANGUAGE = /^[a-z]{2,3}(?:-[A-Za-z]{2,4})?$/;
const SAFE_ID = /^[A-Za-z0-9_-]{1,80}$/;

/** Retry delays: 2, 4, 8 minutes (the Quran copy may be syncing). */
export const claimRetryDelaySeconds = (attempts: number) => Math.min(1800, 120 * 2 ** Math.max(0, attempts - 1));

export const claimNeedsActionKey = (videoId: string, language: string, versionId?: string) => `caption-claim:${videoId}:${versionId ?? language}`;

export function captionClaimMessage(payload: CaptionClaimPayload, now = Date.now()) {
  return { id: crypto.randomUUID(), type: MessageType.CaptionClaimTranscript, payload, timestamp: now };
}

export function isCaptionClaimMessage(message: { body?: { type?: unknown } | null }): boolean {
  return message.body?.type === MessageType.CaptionClaimTranscript;
}

export function isClaimPayload(p: unknown): p is CaptionClaimPayload {
  const x = p as Partial<CaptionClaimPayload> | null;
  return (
    !!x &&
    typeof x.videoId === 'string' &&
    SAFE_ID.test(x.videoId) &&
    typeof x.language === 'string' &&
    LANGUAGE.test(x.language) &&
    (x.versionId === undefined || isCaptionVersionId(x.versionId)) &&
    typeof x.transcriptKey === 'string' &&
    transcriptKeyAllowed(x as CaptionClaimPayload) &&
    (x.engine === undefined || (typeof x.engine?.provider === 'string' && x.engine.provider.length <= 40 && (x.engine.model === undefined || (typeof x.engine.model === 'string' && x.engine.model.length <= 80)))) &&
    typeof x.requestedBy === 'string' &&
    typeof x.requestedAt === 'string'
  );
}

/**
 * Only this video's own transcript: its review transcript, or the on-device one Studio uploaded. An on-device one waits
 * at its language's place, or at its version's when that place was taken (api-videos lib/captions/claim.ts startClaim).
 */
function transcriptKeyAllowed(x: CaptionClaimPayload): boolean {
  if (x.source === 'on_device') return [onDeviceTranscriptKey(x.videoId, x.language), onDeviceTranscriptKey(x.videoId, x.language, x.versionId)].includes(x.transcriptKey);
  if (x.source !== undefined && x.source !== 'review') return false;
  return (
    x.transcriptKey.startsWith('review/') &&
    x.transcriptKey.endsWith('/transcript.json') &&
    x.transcriptKey.includes(`/${x.videoId}/`) &&
    !x.transcriptKey.includes('..')
  );
}

/** Retryable: the job may succeed later (no fresh Quran copy yet, a storage hiccup). */
export class ClaimRetryableError extends Error {}

type Outcome = { status: 'drafted'; cues: number; quran: number } | { status: 'failed'; error: CaptionClaimState['error'] };

/** Builds and writes the draft. Throws ClaimRetryableError (or any error) to retry. */
export async function runCaptionClaim(env: CaptionClaimEnv, p: CaptionClaimPayload, now = new Date()): Promise<Outcome> {
  const subtitles = env.subtitles as WriteBucket | undefined;
  if (!env.REVIEW_MEDIA || !subtitles) throw new ClaimRetryableError('buckets not bound');
  const onDevice = p.source === 'on_device';
  // An on-device transcript waits in the subtitles bucket (it goes with the video); a review one in private media
  const object = await (onDevice ? subtitles : env.REVIEW_MEDIA).get(p.transcriptKey);
  if (!object) return { status: 'failed', error: 'transcript_gone' };
  const transcript = JSON.parse(await object.text()) as ReviewTranscriptFile;
  const segments = (transcript.segments ?? []).filter((s) => Number.isFinite(s.startMs) && Number.isFinite(s.endMs) && typeof s.text === 'string');

  // No fresh copy, no draft: recitation must never reach a draft as ASR text
  const index = await loadQuranIndex(env.REVIEW_MEDIA, now.getTime());
  if (!index) throw new ClaimRetryableError('no fresh copy of the Quran text');

  const written = await writeTranscriptDraft(
    subtitles,
    index,
    {
      videoId: p.videoId,
      language: p.language,
      ...(p.versionId ? { versionId: p.versionId } : {}),
      replace: !!p.replace,
      requestedBy: p.requestedBy,
      origin: onDevice ? 'on_device' : 'review_transcript',
      machine: onDevice ? { provider: p.engine?.provider ?? 'on-device', ...(p.engine?.model ? { model: p.engine.model } : {}) } : { provider: 'review-transcript' },
      segments,
    },
    now,
  );
  if (written.status === 'draft_exists') return { status: 'failed', error: 'draft_exists' };
  // Drafted: the uploaded transcript has done its job (the draft holds the text now)
  if (onDevice) await subtitles.delete(p.transcriptKey).catch(() => undefined);
  return written;
}

async function markClaim(env: CaptionClaimEnv, p: CaptionClaimPayload, error: CaptionClaimState['error'] | null): Promise<void> {
  const subtitles = env.subtitles as WriteBucket | undefined;
  if (!subtitles) return;
  const key = captionClaimStateKey(p);
  if (!error) {
    await subtitles.delete(key);
    return;
  }
  const state: CaptionClaimState = { language: p.language, status: 'failed', requestedAt: p.requestedAt, requestedBy: p.versionId ? '' : p.requestedBy, error, ...(p.versionId ? { versionId: p.versionId } : {}) };
  await subtitles.put(key, JSON.stringify(state), { httpMetadata: { contentType: 'application/json' } });
}

/** The Errors page's Retry of a claim; claimFromRetryBody reads it. */
const claimRetry = (p: CaptionClaimPayload): NeedsActionRetry => ({
  kind: 'service',
  service: 'processor',
  path: '/internal/captions/claim',
  body: {
    videoId: p.videoId,
    language: p.language,
    transcriptKey: p.transcriptKey,
    requestedBy: p.requestedBy,
    replace: p.replace ? 1 : 0,
    ...(p.versionId ? { versionId: p.versionId } : {}),
    ...(p.source === 'on_device' ? { source: 'on_device', ...(p.engine ? { engineProvider: p.engine.provider, engineModel: p.engine.model ?? '' } : {}) } : {}),
  },
});

/**
 * A claim this processor cannot take (api-videos and this side disagree on its form): never dropped quietly. Its version
 * is failed when the message says which it is, and an admin sees it, with a Retry once the two sides agree again.
 */
async function refuseInvalidClaim(message: CaptionClaimQueueMessage, env: CaptionClaimEnv, ctx: ExecutionContextLike | undefined, logger: Logger): Promise<void> {
  const x = (message.body?.payload ?? {}) as Partial<CaptionClaimPayload>;
  const attempts = message.attempts ?? 1;
  const videoId = typeof x.videoId === 'string' && SAFE_ID.test(x.videoId) ? x.videoId : undefined;
  const language = typeof x.language === 'string' && LANGUAGE.test(x.language) ? x.language : undefined;
  const readable = !!videoId && !!language && (x.versionId === undefined || isCaptionVersionId(x.versionId));
  logger.error('[Captions] Invalid claim message', { id: message.body?.id, videoId, language, versionId: readable ? x.versionId : undefined, attempts });
  const p = { ...x, videoId, language, requestedBy: typeof x.requestedBy === 'string' ? x.requestedBy : '', requestedAt: typeof x.requestedAt === 'string' ? x.requestedAt : new Date().toISOString() } as CaptionClaimPayload;
  if (readable) {
    try {
      await markClaim(env, p, 'failed');
    } catch (error) {
      if (attempts < CLAIM_LAST_ATTEMPT) {
        message.retry({ delaySeconds: claimRetryDelaySeconds(attempts) });
        return;
      }
      logger.error('[Captions] Could not mark the invalid claim failed', { videoId, language, error: error instanceof Error ? error.message : String(error) });
    }
  }
  reportNeedsAction('processor', env, ctx, {
    key: readable ? claimNeedsActionKey(p.videoId, p.language, p.versionId) : `caption-claim-invalid:${message.body?.id ?? 'unknown'}`.slice(0, 160),
    source: 'queue',
    title: 'Caption draft from a transcript could not start',
    message: 'The caption worker did not accept the request the videos API queued, so no captions were made from this transcript.',
    ...(videoId ? { itemType: 'video', itemId: videoId } : {}),
    ...(readable && typeof x.transcriptKey === 'string' ? { retry: claimRetry(p), retryLabel: 'Try again' } : {}),
    extra: { ...(language ? { language } : {}), attempts },
  });
  message.ack();
}

export async function processCaptionClaimMessages(messages: CaptionClaimQueueMessage[], env: CaptionClaimEnv, ctx: ExecutionContextLike | undefined, logger: Logger): Promise<void> {
  for (const message of messages) {
    const p = message.body?.payload;
    if (!isClaimPayload(p)) {
      await refuseInvalidClaim(message, env, ctx, logger);
      continue;
    }
    const attempts = message.attempts ?? 1;
    const startedAt = Date.now();
    try {
      const outcome = await runCaptionClaim(env, p);
      if (outcome.status === 'failed') {
        // The creator's situation, not a fault: Studio says what happened
        await markClaim(env, p, (outcome as Extract<Outcome, { status: 'failed' }>).error);
        logger.job({ job: 'caption-claim', outcome: 'refused', videoId: p.videoId, language: p.language, reason: (outcome as Extract<Outcome, { status: 'failed' }>).error, durationMs: Date.now() - startedAt });
      } else {
        await markClaim(env, p, null);
        resolveNeedsAction(env, ctx, [claimNeedsActionKey(p.videoId, p.language, p.versionId)]);
        const done = outcome as Extract<Outcome, { status: 'drafted' }>;
        logger.job({ job: 'caption-claim', outcome: 'ok', videoId: p.videoId, language: p.language, cues: done.cues, quran: done.quran, durationMs: Date.now() - startedAt });
      }
      message.ack();
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (attempts < CLAIM_LAST_ATTEMPT) {
        logger.warn('[Captions] Claim failed; retrying', { videoId: p.videoId, language: p.language, attempts, reason });
        message.retry({ delaySeconds: claimRetryDelaySeconds(attempts) });
        continue;
      }
      logger.error('[Captions] Claim gave up', { videoId: p.videoId, language: p.language, attempts, reason });
      await markClaim(env, p, 'failed').catch(() => undefined);
      reportNeedsAction('processor', env, ctx, {
        key: claimNeedsActionKey(p.videoId, p.language, p.versionId),
        source: 'queue',
        title: p.source === 'on_device' ? 'Caption draft from an on-device transcript failed' : 'Caption draft from the review transcript failed',
        message: reason,
        itemType: 'video',
        itemId: p.videoId,
        retry: claimRetry(p),
        retryLabel: 'Try again',
        extra: { language: p.language, attempts },
      });
      message.ack();
    }
  }
}

/** The body of POST /internal/captions/claim (the Errors page's Retry) → a new claim message. */
export function claimFromRetryBody(body: unknown, now = new Date()): CaptionClaimPayload | null {
  const b = body as Record<string, unknown> | null;
  const payload = {
    videoId: b?.videoId,
    language: b?.language,
    transcriptKey: b?.transcriptKey,
    requestedBy: b?.requestedBy,
    // Retry bodies carry strings: replace arrives as "1" / "0"
    replace: b?.replace === 1 || b?.replace === '1' || b?.replace === true,
    requestedAt: now.toISOString(),
    ...(typeof b?.versionId === 'string' ? { versionId: b.versionId } : {}),
    ...(b?.source === 'on_device'
      ? {
          source: 'on_device' as const,
          ...(typeof b.engineProvider === 'string' ? { engine: { provider: b.engineProvider, ...(typeof b.engineModel === 'string' && b.engineModel ? { model: b.engineModel } : {}) } } : {}),
        }
      : {}),
  };
  return isClaimPayload(payload) ? payload : null;
}
