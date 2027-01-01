/**
 * Needs-action sweep (#2198, admin-api hourly cron). Items close by themselves when the work behind
 * them is verifiably done or superseded; anything still failing stays open, inside its cause.
 *
 * - every item gets its cause (rows from before migration 0059; errors-store.ts backfillCauseKeys)
 * - a Retry all that died leaves its items in "retrying": back to open after STUCK_RETRY_HOURS
 * - caption job items (`caption-job:<id>`): closed when that job is ready, when a newer job for the
 *   same video and language is ready (superseded), or dismissed when the job was cancelled
 * - admin job dead letters (`dlq:<id>` of an AdminJob): closed when the job later succeeded,
 *   dismissed when it was cancelled. The job id is the item's (processor flags admin-job dead
 *   letters with it) or, for older items, the processor reads it from the stored dead letter
 * - dead letters of a review's check: closed once that review has a result or a person's decision,
 *   for example after "Check again" (lib/review/check-again.ts)
 * - an image check's result (`review-image-result:<review id>`): closed once it was applied, nothing waits
 *   for it any more or a person decided; never because the check itself is over
 * - other dead letters: closed when the processor's row says it was replayed (the replay's own
 *   resolve was lost)
 * - R2 transcode items (`media-transcode:<video id>`): closed when the video's transcode is ready
 *   after the failure was reported
 * - quiet groups: resolved after a newer release ran a week without them (autoResolveQuietGroups)
 *
 * Every check reads state (SEARCH_DB rows, the processor's dead letters); nothing here guesses. It is
 * the one-time cleanup of the items production already has, too (no hand-run script): the first hourly
 * tick after the release closes what is verifiably done, a bounded amount per run.
 */
import { noCaseAboutReviewSql } from '@al-ummah/shared-types';
import type { AdminBindings } from '../base/types';
import { logger } from './logger';
import { autoResolveQuietGroups, backfillCauseKeys, closeItemsBySweep, releaseStuckRetries } from './errors-store';
import type { D1Database } from './types';

/** Items of one kind looked at per run (a random sample when there are more, so none is starved). */
export const SWEEP_BATCH = 400;

type Closure = { id: string; status: 'resolved' | 'dismissed'; reason: string };
type OpenItem = { id: string; item_key: string; item_type: string | null; item_id: string | null; title: string; updated_at: string };

type Fetcher = { fetch(input: string, init?: RequestInit): Promise<Response> };
export interface SweepEnv {
  REPORTS_DB: D1Database;
  SEARCH_DB?: D1Database;
  PROCESSOR?: Fetcher;
  INTERNAL_API_KEY?: AdminBindings['INTERNAL_API_KEY'];
}

async function openItems(db: D1Database, glob: string, limit = SWEEP_BATCH): Promise<OpenItem[]> {
  const rows = await db
    .prepare(
      `SELECT id, item_key, item_type, item_id, title, updated_at FROM error_actions
       WHERE status IN ('open', 'retrying') AND item_key GLOB ? ORDER BY RANDOM() LIMIT ?`,
    )
    .bind(glob, limit)
    .all<OpenItem>();
  return rows.results ?? [];
}

const IMAGE_SUBJECTS = "('post', 'avatar', 'banner', 'profile_picture', 'profile_banner', 'channel_design')";

const placeholders = (n: number) => Array.from({ length: n }, () => '?').join(', ');

/** Caption job items: done (ready), superseded (a newer job of the video and language is ready) or cancelled. */
export async function captionClosures(db: D1Database, search: D1Database | undefined): Promise<Closure[]> {
  if (!search) return [];
  const items = await openItems(db, 'caption-job:*');
  const out: Closure[] = [];
  for (let i = 0; i < items.length; i += 50) {
    const part = items.slice(i, i + 50);
    const ids = part.map((it) => it.item_key.slice('caption-job:'.length));
    const rows = await search
      .prepare(`SELECT id, video_id, language, status, created_at, kids_media IS NOT NULL AS kids FROM caption_jobs WHERE id IN (${placeholders(ids.length)})`)
      .bind(...ids)
      .all<{ id: string; video_id: string; language: string; status: string; created_at: string; kids: number }>();
    const jobs = new Map((rows.results ?? []).map((r) => [r.id, r]));
    for (const item of part) {
      const job = jobs.get(item.item_key.slice('caption-job:'.length));
      if (!job) continue;
      if (job.status === 'ready') out.push({ id: item.id, status: 'resolved', reason: 'The caption job finished' });
      else if (job.status === 'cancelled') out.push({ id: item.id, status: 'dismissed', reason: 'The caption job was cancelled' });
      else if (job.status === 'failed') {
        const newer = await search
          // The kids check's jobs (kids_media) are about the video whatever the language, and never stand in for a creator's
          .prepare("SELECT id FROM caption_jobs WHERE video_id = ?1 AND (kids_media IS NOT NULL) = ?4 AND (?4 = 1 OR language = ?2) AND status = 'ready' AND created_at > ?3 ORDER BY created_at DESC LIMIT 1")
          .bind(job.video_id, job.language, job.created_at, Number(job.kids))
          .first<{ id: string }>();
        if (newer) out.push({ id: item.id, status: 'resolved', reason: `Superseded: a newer caption job for this video and language finished (${newer.id})` });
      }
    }
  }
  return out;
}

async function internalKey(binding: SweepEnv['INTERNAL_API_KEY']): Promise<string> {
  if (typeof binding === 'string') return binding;
  try {
    return (await binding?.get()) || '';
  } catch {
    return '';
  }
}

export interface DeadLetterFacts {
  id: string;
  source: string;
  jobId: string | null;
  /** The review a dead-lettered check was for */
  reviewId?: string;
  /** The video or upload form (`draft:…`) a dead-lettered category suggestion was for */
  categorySubject?: string;
  replayed: boolean;
}

/** The processor's facts about stored dead letters (POST /dlq/describe); ids it no longer has are left out. */
async function describeDeadLetters(env: SweepEnv, ids: string[]): Promise<Map<string, DeadLetterFacts>> {
  const out = new Map<string, DeadLetterFacts>();
  if (!env.PROCESSOR || !ids.length) return out;
  const key = await internalKey(env.INTERNAL_API_KEY);
  for (let i = 0; i < ids.length; i += 100) {
    const res = await env.PROCESSOR.fetch('https://processor.internal/dlq/describe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': key },
      body: JSON.stringify({ ids: ids.slice(i, i + 100) }),
    });
    if (!res.ok) throw new Error(`processor /dlq/describe: ${res.status}`);
    const body = (await res.json()) as { deadLetters?: DeadLetterFacts[] };
    for (const d of body.deadLetters ?? []) out.set(d.id, d);
  }
  return out;
}

/**
 * Dead-letter items: an admin job that later succeeded (or was cancelled), one recorded failed whose own item is open
 * (it has the reason and the Retry), a check whose review has a result by now, a category suggestion that was made
 * later (or that nobody waits for), or a message already replayed.
 */
export async function deadLetterClosures(env: SweepEnv): Promise<Closure[]> {
  const items = await openItems(env.REPORTS_DB, 'dlq:*');
  if (!items.length) return [];
  // Admin job items name their job (processor, since the admin-jobs fix); older ones are looked up
  const unknown = items.filter((it) => !(it.item_type === 'admin-job' && it.item_id)).map((it) => it.item_key.slice('dlq:'.length));
  const facts = await describeDeadLetters(env, unknown);
  const jobOf = (it: OpenItem) => (it.item_type === 'admin-job' && it.item_id ? it.item_id : facts.get(it.item_key.slice('dlq:'.length))?.jobId ?? null);
  const out: Closure[] = [];
  const byJob = new Map<string, OpenItem[]>();
  const byReview = new Map<string, OpenItem[]>();
  const byCategory = new Map<string, OpenItem[]>();
  for (const it of items) {
    const job = jobOf(it);
    const { reviewId: review, categorySubject: subject } = facts.get(it.item_key.slice('dlq:'.length)) ?? {};
    if (job) byJob.set(job, [...(byJob.get(job) ?? []), it]);
    else if (facts.get(it.item_key.slice('dlq:'.length))?.replayed) out.push({ id: it.id, status: 'resolved', reason: 'The message was replayed' });
    else if (review) byReview.set(review, [...(byReview.get(review) ?? []), it]);
    else if (subject?.startsWith('draft:')) out.push({ id: it.id, status: 'dismissed', reason: 'An upload form asked; the video made from it asks for itself' });
    else if (subject) byCategory.set(subject, [...(byCategory.get(subject) ?? []), it]);
  }
  const subjects = env.SEARCH_DB ? [...byCategory.keys()] : [];
  for (let i = 0; i < subjects.length; i += 50) {
    const part = subjects.slice(i, i + 50);
    const rows = await env.SEARCH_DB!.prepare(`SELECT subject_id, status FROM category_suggestions WHERE subject_id IN (${placeholders(part.length)})`).bind(...part).all<{ subject_id: string; status: string }>();
    const statuses = new Map((rows.results ?? []).map((r) => [r.subject_id, r.status]));
    for (const id of part) {
      const status = statuses.get(id);
      // A video deleted for good has no row; `empty`: there is no text to suggest from
      if (status && status !== 'done' && status !== 'empty') continue;
      for (const it of byCategory.get(id)!) out.push({ id: it.id, status: 'resolved', reason: status ? 'The category suggestion finished later' : 'The video is gone' });
    }
  }
  const reviewIds = [...byReview.keys()];
  for (let i = 0; i < reviewIds.length; i += 50) {
    const part = reviewIds.slice(i, i + 50);
    // Held because the check failed or the budget was used is no result: the item stays until there is one. An image's
    // result has to reach the post or picture too
    const rows = await env.REPORTS_DB
      .prepare(`SELECT id, decided_at FROM content_reviews WHERE id IN (${placeholders(part.length)}) AND (decided_at IS NOT NULL OR (checked_at IS NOT NULL AND COALESCE(hold_cause, '') NOT IN ('check_failed', 'budget') AND (result_settled_at IS NOT NULL OR subject_type NOT IN ${IMAGE_SUBJECTS})))`)
      .bind(...part)
      .all<{ id: string; decided_at: string | null }>();
    for (const row of rows.results ?? []) {
      for (const it of byReview.get(row.id) ?? []) out.push({ id: it.id, status: 'resolved', reason: row.decided_at ? 'A person decided on the review' : 'The check finished later' });
    }
  }
  const jobIds = [...byJob.keys()];
  if (env.SEARCH_DB) {
    for (let i = 0; i < jobIds.length; i += 50) {
      const part = jobIds.slice(i, i + 50);
      const rows = await env.SEARCH_DB.prepare(`SELECT id, status FROM admin_jobs WHERE id IN (${placeholders(part.length)})`).bind(...part).all<{ id: string; status: string }>();
      const own = await env.REPORTS_DB
        .prepare(`SELECT item_key FROM error_actions WHERE status IN ('open', 'retrying') AND item_key IN (${placeholders(part.length)})`)
        .bind(...part.map((jobId) => `admin-job:${jobId}`))
        .all<{ item_key: string }>();
      const flagged = new Set((own.results ?? []).map((r) => r.item_key));
      for (const job of rows.results ?? []) {
        for (const it of byJob.get(job.id) ?? []) {
          if (job.status === 'succeeded') out.push({ id: it.id, status: 'resolved', reason: 'The admin job succeeded later' });
          else if (job.status === 'cancelled') out.push({ id: it.id, status: 'dismissed', reason: 'The admin job was cancelled' });
          else if (job.status === 'failed' && flagged.has(`admin-job:${job.id}`)) out.push({ id: it.id, status: 'resolved', reason: 'The admin job has its own item, with the reason and Retry' });
        }
      }
    }
  }
  return out;
}

/** Image results that were not taken: done once the result was, or once nothing is left to apply (a decision, a case, a review that is gone). */
export async function imageResultClosures(db: D1Database): Promise<Closure[]> {
  const items = await openItems(db, 'review-image-result:*');
  const out: Closure[] = [];
  for (let i = 0; i < items.length; i += 50) {
    const part = items.slice(i, i + 50);
    const ids = part.map((it) => it.item_key.slice('review-image-result:'.length));
    const rows = await db
      .prepare(`SELECT r.id FROM content_reviews r WHERE r.id IN (${placeholders(ids.length)}) AND r.decided_at IS NULL AND r.result_settled_at IS NULL AND ${noCaseAboutReviewSql('r')}`)
      .bind(...ids)
      .all<{ id: string }>();
    const waiting = new Set((rows.results ?? []).map((r) => r.id));
    part.forEach((it, n) => {
      if (!waiting.has(ids[n]!)) out.push({ id: it.id, status: 'resolved', reason: 'The result was applied, or nothing waits for it any more' });
    });
  }
  return out;
}

/** R2 transcode items: the video's transcode was ready after the failure was reported. */
export async function transcodeClosures(db: D1Database, search: D1Database | undefined): Promise<Closure[]> {
  if (!search) return [];
  const items = await openItems(db, 'media-transcode:*');
  const out: Closure[] = [];
  for (let i = 0; i < items.length; i += 50) {
    const part = items.slice(i, i + 50);
    const ids = part.map((it) => it.item_key.slice('media-transcode:'.length));
    const rows = await search
      .prepare(`SELECT video_id, status, ready_at FROM media_jobs WHERE video_id IN (${placeholders(ids.length)})`)
      .bind(...ids)
      .all<{ video_id: string; status: string; ready_at: string | null }>();
    const jobs = new Map((rows.results ?? []).map((r) => [r.video_id, r]));
    for (const item of part) {
      const job = jobs.get(item.item_key.slice('media-transcode:'.length));
      if (job?.status === 'ready' && job.ready_at && job.ready_at > item.updated_at) out.push({ id: item.id, status: 'resolved', reason: 'The video transcoded later' });
    }
  }
  return out;
}

export interface SweepResult {
  causes: number;
  stuck: number;
  captions: number;
  deadLetters: number;
  imageResults: number;
  transcodes: number;
  quietGroups: number;
}

/** One sweep. Each part is on its own: one that fails is logged and the rest still run. */
export async function sweepNeedsAction(env: SweepEnv, now = new Date()): Promise<SweepResult> {
  const db = env.REPORTS_DB;
  const result: SweepResult = { causes: 0, stuck: 0, captions: 0, deadLetters: 0, imageResults: 0, transcodes: 0, quietGroups: 0 };
  const part = async (name: keyof SweepResult, run: () => Promise<number>) => {
    try {
      result[name] = await run();
    } catch (error) {
      logger.error('[Errors] Needs-action sweep step failed', { step: name, error: error instanceof Error ? error.message : String(error) });
    }
  };
  await part('causes', () => backfillCauseKeys(db, 2000));
  await part('stuck', () => releaseStuckRetries(db, now));
  await part('captions', async () => closeItemsBySweep(db, await captionClosures(db, env.SEARCH_DB), now));
  await part('deadLetters', async () => closeItemsBySweep(db, await deadLetterClosures(env), now));
  await part('imageResults', async () => closeItemsBySweep(db, await imageResultClosures(db), now));
  await part('transcodes', async () => closeItemsBySweep(db, await transcodeClosures(db, env.SEARCH_DB), now));
  await part('quietGroups', () => autoResolveQuietGroups(db, now));
  if (Object.values(result).some((n) => n > 0)) logger.info('[Errors] Needs-action sweep', { ...result });
  return result;
}
