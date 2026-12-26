/**
 * Reviews whose automated check needs another go (docs/specs/VIDEO-REVIEW.md §6): `stopped`, still
 * "checking" long after it began, and `failed`, held for a person because the check gave no result. And `older`: only
 * recorded, by an older version of the check, while the pictures and sound are still kept.
 *
 * The list changes nothing. A run takes the ids the admin saw, a few at a time, and answers for each.
 * The row goes back to "checking" first, in one conditional write: that takes the review, so of two
 * admins at once one goes on, and a review somebody has decided, holds or escalated is left alone.
 * api-videos then checks the item itself and queues the scan (its lib/review/recheck.ts); when it
 * refuses, the row is put back as it was. The Jobs page follows the row by itself.
 */
import { REVIEW_PROMPT_VERSION, type D1Database } from '@al-ummah/shared-types';
import { logger } from '../logger';
import { ReviewError, VIDEO_LIKE, audit, change, notBeingDecided, notHeldByOthers, secret, shownTo, videosReviewPath, when, type Condition, type Reviewer, type ReviewEnv, type ReviewRow } from './queue';
import { viewsOf, type ReviewView } from './names';

/** How long a check may look stopped before it counts as stopped */
export const STOPPED_AFTER_HOURS = 2;
export const STOPPED_HOURS = { min: 1, max: 720 } as const;
/** Reviews listed of each kind */
export const LIST_MAX = 50;
/** Reviews one request checks again */
export const RUN_MAX = 25;
const AT_ONCE = 5;

export type CheckAgainKind = 'stopped' | 'failed' | 'older';
/** api-videos' reasons (RecheckRefusal), and `claimed`: a reviewer has it open or it is escalated. */
const REFUSALS = ['not_found', 'not_current', 'decided', 'still_going', 'other_reason', 'review_off', 'not_queued', 'media_gone'] as const;
export type CheckAgainRefusal = (typeof REFUSALS)[number] | 'claimed';
export type CheckAgainResult = { id: string; queued: true } | { id: string; queued: false; why: CheckAgainRefusal };

const cutoff = (now: Date, hours: number) => new Date(now.getTime() - hours * 3_600_000).toISOString();

/** `updated_at` of a row in "checking" is when its check was last queued: nothing writes it while the check goes on. */
const CONDITIONS: Record<CheckAgainKind, (before: string, now?: Date) => Condition[]> = {
  older: (_before, now = new Date()) => [
    when("status = 'shadow'"),
    when("+mode = 'shadow'"),
    when("+subject_type = 'video'"),
    when('+checked_at IS NOT NULL'),
    when('+decided_at IS NULL'),
    when("COALESCE(+trigger, '') <> 'metadata_edit'"),
    when("COALESCE(prompt_version, '') <> ?", REVIEW_PROMPT_VERSION),
    // A day more than now: a check takes a while, and the daily purge takes the pictures
    when('+media_purge_after > ?', new Date(now.getTime() + 24 * 3_600_000).toISOString()),
  ],
  stopped: (before) => [when("status = 'checking'"), when('+updated_at <= ?', before), when('+decided_at IS NULL')],
  failed: () => [when("status = 'in_review'"), when("hold_cause = 'check_failed'"), when('+escalate = 0'), when('+decided_at IS NULL')],
};

/** `+` keeps every index but the one by status out of it: only the rows waiting in that status are read. */
export function listSql(kind: CheckAgainKind, reviewer: Reviewer): string {
  const where = [...CONDITIONS[kind]('').map((c) => c.sql), `+subject_type IN (${VIDEO_LIKE.map((t) => `'${t}'`).join(', ')})`, ...shownTo(reviewer)];
  return `SELECT r.* FROM content_reviews r WHERE ${where.join(' AND ')} LIMIT ?`;
}

/** The second looks come on top of what the earlier check cost; very short videos cost the title and thumbnail at least. */
const estimateUsd = (row: Pick<ReviewRow, 'cost_usd'>): number => Math.max(row.cost_usd * 2, 0.001);

export interface CheckAgainList {
  items: ReviewView[];
  /** There are others: they come up once these are done */
  more: boolean;
  /** About what each of these will cost, in USD, by review id */
  estimates?: Record<string, number>;
}

/** What could be checked again. Changes nothing. */
export async function checkAgainList(env: ReviewEnv, reviewer: Reviewer, hours: number, now = new Date()): Promise<Record<CheckAgainKind, CheckAgainList>> {
  const before = cutoff(now, hours);
  const read = async (kind: CheckAgainKind) => {
    const params = CONDITIONS[kind](before, now).flatMap((c) => c.params);
    return (await env.REPORTS_DB.prepare(listSql(kind, reviewer)).bind(...params, LIST_MAX + 1).all<ReviewRow>()).results ?? [];
  };
  const [stopped, failed, older] = await Promise.all([read('stopped'), read('failed'), read('older')]);
  const { views } = await viewsOf(env, reviewer, [stopped, failed, older].flatMap((rows) => rows.slice(0, LIST_MAX)), now);
  const listOf = (rows: ReviewRow[]): CheckAgainList => ({ items: views.splice(0, Math.min(rows.length, LIST_MAX)), more: rows.length > LIST_MAX });
  return { stopped: listOf(stopped), failed: listOf(failed), older: { ...listOf(older), estimates: Object.fromEntries(older.slice(0, LIST_MAX).map((row) => [row.id, estimateUsd(row)])) } };
}

/** The row as it was, unless the check has ended or somebody has decided in between. */
async function putBack(db: D1Database, row: ReviewRow & { updated_at: string }, takenAt: string): Promise<void> {
  await db
    .prepare(
      `UPDATE content_reviews SET status = ?, route = ?, checked_at = ?, hold_cause = ?, sla_due_at = ?, updated_at = ?
       WHERE id = ? AND status IN ('checking', 'shadow') AND checked_at IS NULL AND decided_at IS NULL AND updated_at = ?`,
    )
    .bind(row.status, row.route, row.checked_at, row.hold_cause, row.sla_due_at, row.updated_at, row.id, takenAt)
    .run();
}

async function queueScan(env: ReviewEnv, row: ReviewRow, kind: CheckAgainKind): Promise<CheckAgainRefusal | null> {
  const path = videosReviewPath(row);
  if (!path) return 'not_found';
  try {
    const res = await env.VIDEOS!.fetch(`https://videos.internal${path}/scan`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'X-API-Key': await secret(env.INTERNAL_API_KEY) },
      body: JSON.stringify({ reviewId: row.id, finished: kind === 'failed', ...(kind === 'older' ? { older: true } : {}), textOnly: row.trigger === 'metadata_edit' }),
    });
    if (res.ok) return null;
    const { problem } = ((await res.json().catch(() => null)) ?? {}) as { problem?: string };
    return REFUSALS.find((r) => r === problem) ?? 'not_queued';
  } catch (error) {
    logger.warn('[Review] Could not ask for another check', { reviewId: row.id, error: error instanceof Error ? error.message : String(error) });
    return 'not_queued';
  }
}

async function checkOne(env: ReviewEnv, reviewer: Reviewer, id: string, hours: number, now: Date): Promise<CheckAgainResult> {
  const db = env.REPORTS_DB;
  const no = (why: CheckAgainRefusal): CheckAgainResult => ({ id, queued: false, why });
  const row = await db
    .prepare(`SELECT r.* FROM content_reviews r WHERE ${['r.id = ?', ...shownTo(reviewer)].join(' AND ')}`)
    .bind(id)
    .first<ReviewRow & { updated_at: string; prompt_version: string | null }>();
  if (!row || !VIDEO_LIKE.includes(row.subject_type)) return no('not_found');
  if (row.decided_at) return no('decided');
  const kind: CheckAgainKind | null = row.status === 'checking' ? 'stopped' : row.status === 'in_review' && row.hold_cause === 'check_failed' ? 'failed' : row.status === 'shadow' && row.prompt_version !== REVIEW_PROMPT_VERSION ? 'older' : null;
  if (!kind) return no('other_reason');
  const iso = now.toISOString();
  const before = cutoff(now, hours);
  if (kind === 'stopped' && row.updated_at > before) return no('still_going');
  const taken = await change(db, reviewer, id, {
    set: `status = '${kind === 'older' ? 'shadow' : 'checking'}', route = NULL, checked_at = NULL, hold_cause = NULL, sla_due_at = NULL, updated_at = ?`,
    params: [iso],
    still: [...CONDITIONS[kind](before, now), when('version = ?', row.version), notHeldByOthers(reviewer, iso), notBeingDecided(iso)],
  });
  if (!taken) return no('claimed');
  const refused = await queueScan(env, row, kind);
  if (refused) {
    await putBack(db, row, iso);
    return no(refused);
  }
  await audit(db, { reviewId: id, subjectId: row.subject_id, action: 'review_check_again', actorId: reviewer.id, details: { was: kind } }, iso);
  return { id, queued: true };
}

/** Checks these reviews again: an answer for each, in their order. */
export async function checkAgain(env: ReviewEnv, reviewer: Reviewer, ids: string[], hours: number, now = new Date()): Promise<{ results: CheckAgainResult[]; queued: number }> {
  if (!env.VIDEOS) throw new ReviewError(502, 'not_configured', 'The VIDEOS service binding is not configured');
  const results: CheckAgainResult[] = [];
  for (let i = 0; i < ids.length; i += AT_ONCE) {
    results.push(...(await Promise.all(ids.slice(i, i + AT_ONCE).map((id) => checkOne(env, reviewer, id, hours, now)))));
  }
  const queued = results.filter((r) => r.queued).length;
  logger.info('[Review] Checks queued again', { actorId: reviewer.id, asked: ids.length, queued });
  return { results, queued };
}
