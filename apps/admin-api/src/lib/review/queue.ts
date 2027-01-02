/**
 * The video review queue for people (docs/specs/VIDEO-REVIEW.md §6): web (admin-web) and native
 * (the native admin app) use the same JSON API. Plain functions over D1, R2 and the api-videos
 * service so they are unit tested without the Workers runtime.
 *
 * Rules: content reviewers never see escalations (minors, extremism; VR7); only super admins see an
 * item under a takedown, and a write on one does nothing; an appeal is decided by
 * someone other than the person who rejected it (VR10); every decision, undo and NSFW reveal is
 * audited in moderation_actions; a decision is applied to the video by api-videos (the single
 * writer of its review state) before the row records it.
 *
 * Two people on one review (#1297): a claim holds it for CLAIM_MINUTES, and one decision at a time is sent to
 * api-videos. Both are settled by a single conditional UPDATE, so of two requests at once exactly one goes on;
 * the other gets a 409 that says who has the review or how it was decided (refusal below).
 */
import { logger } from '../logger';
import {
  REVIEW_HOLD_ORDER,
  REVIEW_STATUS_ORDER,
  REVIEW_UNDO_MINUTES,
  defaultReviewSort,
  escalatedReviewSql,
  isReviewReasonCode,
  isSeniorReviewer,
  isSuperAdmin,
  nsfwReviewSql,
  readVideoReviewSettings,
  reviewLineSql,
  reviewSortsOf,
  type D1Database,
  type PostReviewSubject,
  type ReviewChecksToday,
  type ReviewDecisionRequest,
  type ReviewQueueSort,
  type ReviewQueueTab,
  type ReviewSettingsBucket,
  type VideoReviewReasonCode,
} from '@al-ummah/shared-types';
import type { AdminBindings } from '../../base/types';
import { noCaseAboutReviewSql } from '../csam';
import { OWN_ITEM, OWN_ITEM_MESSAGE, ownItem } from '../moderation/own-item';
import { SEARCH_BATCH, isClaimed, matchingRows, personName, viewsOf, type ReviewView } from './names';
import { answersOf, readAnswers, readFindings } from './answers';
import { enqueueRejectionMail, flagRejectionMailFailure, rejectionMailJob } from './rejection-mail';

/** How long a claim holds a review. Clients renew it every minute while the review is open in front of someone. */
export const CLAIM_MINUTES = 3;
/** How long a decision may take at api-videos before another one may be made (the Worker stopped in between). */
const DECIDING_MINUTES = 2;

export class ReviewError extends Error {
  constructor(readonly status: 400 | 403 | 404 | 409 | 429 | 502 | 503, readonly code: string, message: string, readonly extra?: Record<string, unknown>) {
    super(message);
  }
}

export interface ReviewEnv {
  REPORTS_DB: D1Database;
  /** The creator's "video not approved" email (lib/review/rejection-mail.ts) */
  CONTACT_MAIL_QUEUE?: Queue<unknown>;
  global_settings?: unknown;
  /** MEDIA_PRIVATE (review/ prefix): frames for the strip, purged after retention */
  REVIEW_MEDIA?: { get(key: string): Promise<{ body: ReadableStream; httpMetadata?: { contentType?: string }; text(): Promise<string> } | null>; list(o: { prefix: string; cursor?: string; limit?: number }): Promise<{ objects: Array<{ key: string }>; truncated: boolean; cursor?: string }>; delete(keys: string | string[]): Promise<void> };
  videos?: { get(key: string): Promise<{ json<T>(): Promise<T> } | null> };
  VIDEOS?: { fetch(input: RequestInfo, init?: RequestInit): Promise<Response> };
  INTERNAL_API_KEY?: string | { get(): Promise<string> };
}

export interface Reviewer {
  id: string;
  roles: readonly string[];
}

export interface ReviewRow {
  id: string;
  subject_type: string;
  subject_id: string;
  channel_id: string | null;
  owner_id: string | null;
  status: string;
  mode: string;
  timing: string;
  trigger: string | null;
  route: string | null;
  risk: number | null;
  nsfw: number;
  escalate: number;
  hold_cause: string | null;
  top_category: string | null;
  findings_count: number;
  partial: number;
  models: string | null;
  cost_usd: number;
  created_at: string;
  checked_at: string | null;
  sla_due_at: string | null;
  assigned_to: string | null;
  decided_at: string | null;
  decided_by: string | null;
  decision: string | null;
  reason_code: string | null;
  note: string | null;
  undo_until: string | null;
  appeal_of: string | null;
  appeal_message: string | null;
  media_purge_after: string | null;
  /** The limits it was routed by (JSON; migration 0076) */
  thresholds: string | null;
  /** Pictures looked at, and those left out because nothing is on them */
  frames_checked: number | null;
  frames_skipped: number | null;
  /** 1: it passed, and a person is asked to look at it as well */
  sample: number;
  /** Goes up when the review changes (migration 0070); a decision names the one it was made on */
  version: number;
  /** Until when assigned_to holds it */
  claim_expires_at: string | null;
  /** The decision being applied at api-videos, whose it is and until when it keeps others out */
  deciding_id: string | null;
  deciding_by: string | null;
  deciding_until: string | null;
}

export const PAGE_MAX = 100;
const ACTION_STATUSES = ['in_review', 'appealed'];
const DECIDABLE = [...ACTION_STATUSES, 'post_review', 'checking'];
const DECIDED = ['approved', 'rejected'];
const statusIn = (statuses: string[]) => `status IN (${statuses.map((s) => `'${s}'`).join(', ')})`;

// ---------- queue ----------

/** One column of the order: an expression that is never null in the tab, and its direction. */
interface SortKey {
  sql: string;
  dir: 'ASC' | 'DESC';
}
type KeyValue = string | number;

/** A page ends at a row: its order's values and its id. The cursor names the tab and the sort they belong to. */
interface Cursor {
  tab: ReviewQueueTab;
  sort: ReviewQueueSort;
  values: KeyValue[];
  id: string;
}

const encodeCursor = (c: Cursor): string => btoa(JSON.stringify([c.tab, c.sort, ...c.values, c.id])).replace(/=+$/, '');

/** The cursor when it belongs to this tab and sort; one of another order (or an older version) starts at the first page. */
function decodeCursor(cursor: string | undefined, tab: ReviewQueueTab, sort: ReviewQueueSort, keys: number): Pick<Cursor, 'values' | 'id'> | null {
  if (!cursor) return null;
  try {
    const v = JSON.parse(atob(cursor)) as unknown[];
    if (!Array.isArray(v) || v[0] !== tab || v[1] !== sort || v.length !== keys + 3) return null;
    const values = v.slice(2, -1);
    const id = v[v.length - 1];
    if (typeof id !== 'string' || !values.every((x) => typeof x === 'string' || typeof x === 'number')) return null;
    return { values: values as KeyValue[], id };
  } catch {
    return null;
  }
}

/** The rows after the cursor in a mixed order: later in the first key, or equal in it and later in the second, … */
function afterCursor(keys: SortKey[], cursor: Pick<Cursor, 'values' | 'id'>): { sql: string; params: KeyValue[] } {
  const all = [...keys, { sql: 'r.id', dir: 'ASC' as const }];
  const values = [...cursor.values, cursor.id];
  const params: KeyValue[] = [];
  const sql = all.map((key, i) => {
    params.push(...values.slice(0, i), values[i]!);
    return `(${[...all.slice(0, i).map((k) => `${k.sql} = ?`), `${key.sql} ${key.dir === 'ASC' ? '>' : '<'} ?`].join(' AND ')})`;
  });
  return { sql: `(${sql.join(' OR ')})`, params };
}

/** The rows of each tab. `passed`: let through by the check alone; a person's decision moves it to history. */
// `+` keeps an index out of it: by status or "no decision" the database would read and sort every pass there is, while the
// index on checked_at has them in order
const TAB_SQL: Record<ReviewQueueTab, string> = {
  action_needed: statusIn(ACTION_STATUSES),
  checking: "status = 'checking'",
  passed: `+${statusIn(['approved', 'post_review'])} AND +decided_at IS NULL AND checked_at IS NOT NULL`,
  history: 'decided_at IS NOT NULL',
  shadow: "status = 'shadow'",
};
/** The date a tab goes by: when it came in, was checked or was decided. */
const DATE_SQL: Record<ReviewQueueTab, string> = { action_needed: 'created_at', checking: 'created_at', passed: 'checked_at', history: 'decided_at', shadow: 'created_at' };
const WAITING_SINCE = 'COALESCE(sla_due_at, created_at)';

const rankSql = (column: string, order: readonly string[]) => `CASE ${column} ${order.map((v, i) => `WHEN '${v}' THEN ${i}`).join(' ')} ELSE ${order.length} END`;

/** What a sort orders by, before the id. */
function sortKeys(tab: ReviewQueueTab, sort: ReviewQueueSort): SortKey[] {
  const newest: SortKey = { sql: DATE_SQL[tab], dir: 'DESC' };
  const longest = sort === 'longest_wait';
  switch (sort) {
    case 'urgent':
      return [{ sql: escalatedReviewSql('r'), dir: 'DESC' }, { sql: WAITING_SINCE, dir: 'ASC' }];
    case 'oldest':
      return [{ sql: DATE_SQL[tab], dir: 'ASC' }];
    case 'newest':
      return [newest];
    case 'longest_wait':
    case 'shortest_wait':
      // Still waiting: since when. Decided: the seconds it had waited
      return tab === 'history'
        ? [{ sql: `CAST(ROUND((julianday(decided_at) - julianday(COALESCE(sla_due_at, decided_at))) * 86400) AS INTEGER)`, dir: longest ? 'DESC' : 'ASC' }, newest]
        : [{ sql: WAITING_SINCE, dir: longest ? 'ASC' : 'DESC' }];
    case 'status_asc':
    case 'status_desc':
      return [{ sql: rankSql('status', REVIEW_STATUS_ORDER), dir: sort === 'status_asc' ? 'ASC' : 'DESC' }, newest];
    case 'reason_asc':
    case 'reason_desc':
      // Nothing held it: last in both directions
      return [{ sql: '(hold_cause IS NULL)', dir: 'ASC' }, { sql: rankSql('hold_cause', REVIEW_HOLD_ORDER), dir: sort === 'reason_asc' ? 'ASC' : 'DESC' }, newest];
  }
}

export interface QueueQuery {
  tab: ReviewQueueTab;
  /** One the tab has (reviewSortsOf); its default otherwise */
  sort?: ReviewQueueSort;
  cursor?: string;
  limit?: number;
  escalatedOnly?: boolean;
  /** Passed: only the few a person is asked to look at, and has not yet */
  sampleOnly?: boolean;
  /** Words of the title or the channel name, over the newest SEARCH_ROWS of the tab */
  search?: string;
}

/** A search looks at this many rows of a tab, the newest. */
export const SEARCH_ROWS = 500;
const SEARCH_TEXT_MAX = 200;

/**
 * The newest rows of a tab for a search, each part read in the order of an index and stopped there, so a tab of any
 * size costs the same: by status and escalation (idx_content_reviews_queue), history by when it was decided. A row the
 * check let through never waited for a person, so it has no sla_due_at; that part of the index is in the order the rows
 * came in. Whatever else the tab and the reviewer ask of a row is asked of these rows afterwards.
 */
export function searchWindowSql(tab: ReviewQueueTab, senior: boolean): string {
  if (tab === 'history') return `SELECT rowid AS row FROM content_reviews WHERE decided_at IS NOT NULL ORDER BY decided_at DESC LIMIT ?1`;
  const statuses = { action_needed: ACTION_STATUSES, checking: ['checking'], passed: ['approved', 'post_review'], shadow: ['shadow'] }[tab];
  const parts = statuses.flatMap((status) =>
    (senior ? [0, 1] : [0]).map(
      (escalate) =>
        `SELECT * FROM (SELECT rowid AS row, COALESCE(sla_due_at, created_at) AS at FROM content_reviews WHERE status = '${status}' AND escalate = ${escalate}${tab === 'passed' ? ' AND sla_due_at IS NULL' : ''} ORDER BY ${tab === 'passed' ? '' : 'sla_due_at DESC, '}rowid DESC LIMIT ?1)`,
    ),
  );
  return `SELECT row FROM (${parts.join(' UNION ALL ')}) ORDER BY at DESC, row DESC LIMIT ?1`;
}

/**
 * - action_needed: held or appealed; escalations first (for seniors), then the longest wait
 * - checking: automated checks that have not finished (a stalled one shows here)
 * - passed: what the automated check let through by itself
 * - history: decided by a person
 * - shadow: what recording only would have done (rollout report)
 *
 * With `search`: the newest SEARCH_ROWS of the tab, by title and channel name, in the same order and pages.
 * `searchLimited` says that the tab holds more. Names are looked up SEARCH_BATCH rows at a time until the page is full.
 */
export async function listQueue(env: ReviewEnv, reviewer: Reviewer, q: QueueQuery, now = new Date()): Promise<{ items: ReviewView[]; nextCursor: string | null; sort: ReviewQueueSort; searchLimited?: boolean }> {
  const db = env.REPORTS_DB;
  const limit = Math.min(Math.max(Number(q.limit) || 20, 1), PAGE_MAX);
  const sort = q.sort && reviewSortsOf(q.tab).includes(q.sort) ? q.sort : defaultReviewSort(q.tab);
  const keys = sortKeys(q.tab, sort);
  const where = [TAB_SQL[q.tab], ...shownTo(reviewer)];
  const params: unknown[] = [];
  if (q.escalatedOnly) where.push(escalatedReviewSql('r'));
  if (q.sampleOnly) where.push("+sample = 1", "NOT EXISTS (SELECT 1 FROM content_review_answers a WHERE a.subject_type = r.subject_type AND a.subject_id = r.subject_id AND a.answer IN ('clean', 'missed'))");
  const cursor = decodeCursor(q.cursor, q.tab, sort, keys.length);
  if (cursor) {
    const after = afterCursor(keys, cursor);
    where.push(after.sql);
    params.push(...after.params);
  }
  type SortedRow = StoredRow & Record<`sort_${number}`, KeyValue>;
  const read = async (from: string, bound: unknown[], most: number) =>
    (await db
      .prepare(`SELECT ${ROW_SQL}, ${keys.map((k, i) => `${k.sql} AS sort_${i}`).join(', ')} FROM ${from} WHERE ${where.join(' AND ')} ORDER BY ${keys.map((k) => `${k.sql} ${k.dir}`).join(', ')}, r.id ASC LIMIT ?`)
      .bind(...bound, ...params, most)
      .all<SortedRow>()).results ?? [];
  const search = q.search?.trim().slice(0, SEARCH_TEXT_MAX);
  let found: SortedRow[] = [];
  let searchLimited: boolean | undefined;
  if (!search) found = await read('content_reviews r', [], limit + 1);
  else {
    const newest = (await db.prepare(searchWindowSql(q.tab, isSeniorReviewer(reviewer.roles))).bind(SEARCH_ROWS + 1).all<{ row: number }>()).results ?? [];
    searchLimited = newest.length > SEARCH_ROWS;
    const rows = newest.length ? await read('json_each(?) j CROSS JOIN content_reviews r ON r.rowid = j.value', [JSON.stringify(newest.slice(0, SEARCH_ROWS).map((n) => n.row))], SEARCH_ROWS) : [];
    for (let i = 0; i < rows.length && found.length <= limit; i += SEARCH_BATCH) {
      const matching = await matchingRows(env, reviewer, rows.slice(i, i + SEARCH_BATCH), search);
      // An empty list would say that nothing matches
      if (!matching) throw new ReviewError(503, 'search_unavailable', 'The names cannot be read now', {});
      found.push(...(matching as SortedRow[]));
    }
  }
  const page = found.slice(0, limit);
  const last = page[page.length - 1];
  const nextCursor = found.length > limit && last ? encodeCursor({ tab: q.tab, sort, values: keys.map((_, i) => last[`sort_${i}`]!), id: last.id }) : null;
  const items = page.map((row): ReviewRow => {
    const rest: Partial<typeof row> = { ...row };
    keys.forEach((_, i) => delete rest[`sort_${i}`]);
    return asRow(rest as StoredRow);
  });
  const { views } = await viewsOf(env, reviewer, items, now);
  return { items: views, nextCursor, sort, ...(searchLimited === undefined ? {} : { searchLimited }) };
}

// ---------- one item ----------

export interface ReviewFindingRow {
  id: string;
  review_id: string;
  source: string;
  category: string;
  score: number;
  /** What the first look gave, when a second one followed */
  first_score: number | null;
  /** Where the quoted words or the picture are; null when that is not known */
  at_ms: number | null;
  end_ms: number | null;
  /** 1: near the words, not exactly theirs */
  time_approx: number | null;
  /** The picture that was checked: a key of the review media, or an address on the image host */
  media_key: string | null;
  /** Hash of the picture or the words that were checked: another one when a picture was replaced at the same address */
  content_hash: string | null;
  /** The words it is about; `text` is the whole passage */
  quote: string | null;
  /** title, description or tags: where in the video's text they are */
  field: string | null;
  /** The check of AI moderation it is from (moderation_signals) */
  signal_id: string | null;
  text: string | null;
  quran_ref: string | null;
  model: string;
  rationale: string | null;
  /** 1: it held the review, or would have; null on checks from before this was kept */
  decisive: number | null;
}

interface VideoSummary {
  id: string;
  title?: string;
  description?: string;
  tags?: string[];
  channelId?: string;
  userId?: string;
  duration?: number;
  thumbnailUrl?: string;
  review?: { status?: string; manifestKey?: string };
}

/** Items under a takedown are for super admins only (lib/moderation/takedown.ts). */
const withheldFrom = (reviewer: Reviewer): boolean => !isSuperAdmin(reviewer.roles);

/** The reviews (alias `a`) that are closed to this reviewer because only a senior one may open them. Null: none are. */
export const seniorOnlySql = (roles: unknown, a = 'r'): string | null => (isSeniorReviewer(roles) ? null : escalatedReviewSql(a));
/** A minor is flagged in the review (alias `a`), or in the one it appeals: a `minor_present` finding, which the pipeline stores only above the escalate threshold. 0 or 1. */
export const minorReviewSql = (a: string): string => `EXISTS (SELECT 1 FROM content_review_findings f WHERE f.review_id IN ${reviewLineSql(`${a}.id`)} AND f.category = 'minor_present')`;

/** Conditions of every list, count and write of reviews (alias `a`): no escalations for those who are not senior, nothing under a takedown. */
export function shownTo(reviewer: Reviewer, a = 'r'): string[] {
  const closed = seniorOnlySql(reviewer.roles, a);
  return [...(closed ? [`NOT ${closed}`] : []), ...(withheldFrom(reviewer) ? [noCaseAboutReviewSql(a)] : [])];
}

/** A row (alias r) with what an appeal takes from the review it is about. */
const ROW_SQL = `r.*, ${escalatedReviewSql('r')} AS line_escalate, ${nsfwReviewSql('r')} AS line_nsfw`;
type StoredRow = ReviewRow & { line_escalate: number; line_nsfw: number };
const asRow = ({ line_escalate, line_nsfw, ...row }: StoredRow): ReviewRow => ({ ...row, escalate: line_escalate, nsfw: line_nsfw });

/** The review, if this reviewer may open it. */
export async function openReview(db: D1Database, reviewer: Reviewer, id: string): Promise<ReviewRow> {
  const stored = await db
    .prepare(`SELECT ${ROW_SQL} FROM content_reviews r WHERE r.id = ?${withheldFrom(reviewer) ? ` AND ${noCaseAboutReviewSql('r')}` : ''}`)
    .bind(id)
    .first<StoredRow>();
  if (!stored) throw new ReviewError(404, 'not_found', 'Review not found');
  const row = asRow(stored);
  if (row.escalate && !isSeniorReviewer(reviewer.roles)) throw new ReviewError(403, 'senior_only', 'Only a senior reviewer may open an escalated review');
  return row;
}

/** The review's page. `pictureFiles`: where to load each picture whose clear file is private (women blurred in pictures). */
export async function getReview(env: ReviewEnv, reviewer: Reviewer, id: string) {
  const detail = await readReview(env, reviewer, id);
  const pictures = detail.subject && 'pictures' in detail.subject ? (detail.subject.pictures ?? []) : [];
  const urls = [...new Set([...pictures, ...detail.findings.map((f) => f.media_key)])].filter((url): url is string => !!url && url.startsWith('https://'));
  return { ...detail, pictureFiles: urls.length ? await pictureFiles(env, urls) : {} };
}

/** An older api-videos has no such answer, and then no private pictures either. */
async function pictureFiles(env: ReviewEnv, urls: string[]): Promise<Record<string, string>> {
  try {
    const res = await env.VIDEOS?.fetch('https://videos.internal/internal/review/picture-files', {
      method: 'POST', headers: { 'X-API-Key': await secret(env.INTERNAL_API_KEY), 'Content-Type': 'application/json' }, body: JSON.stringify({ urls: urls.slice(0, 1000) }),
    });
    if (res?.ok) return ((await res.json()) as { result?: { files?: Record<string, string> } }).result?.files ?? {};
    if (res && res.status !== 404) logger.warn('[Review] Private pictures not signed; they do not load on the page', { status: res.status });
  } catch (error) {
    logger.warn('[Review] Private pictures not signed; they do not load on the page', { error: error instanceof Error ? error.message : String(error) });
  }
  return {};
}

async function readReview(env: ReviewEnv, reviewer: Reviewer, id: string) {
  const row = await openReview(env.REPORTS_DB, reviewer, id);
  const [found, answered, past] = await Promise.all([
    readFindings(env.REPORTS_DB, row.id),
    readAnswers(env.REPORTS_DB, row),
    env.REPORTS_DB.prepare(
      `SELECT r.id, r.status, r.mode, r.route, r.decision, r.reason_code, r.note, r.checked_at, r.decided_at, r.decided_by, r.created_at, r.appeal_of
       FROM content_reviews r WHERE r.subject_type = ? AND r.subject_id = ?${shownTo(reviewer).map((c) => ` AND ${c}`).join('')} ORDER BY r.created_at DESC LIMIT 20`,
    )
      .bind(row.subject_type, row.subject_id)
      .all<{ decided_by: string | null }>(),
  ]);
  const people = [...(past.results ?? []).map((h) => h.decided_by), ...answered.map((a) => a.answered_by)];
  const { views, decidedByName } = await viewsOf(env, reviewer, [row], new Date(), people);
  const review = views[0]!;
  const history = (past.results ?? []).map((h) => ({ ...h, ...decidedByName(h.decided_by) }));
  const { findings, ...answers } = await answersOf(reviewer, found, answered, decidedByName);
  if (row.subject_type === 'livestream') {
    // A live stream's recording (VR9): api-videos reads the stream and signs its playlist
    const stream = await liveSubject(env, row.subject_id);
    return {
      review,
      findings,
      ...answers,
      history,
      subject: stream ? { id: stream.id, title: stream.title, description: stream.description, tags: stream.tags, channelId: stream.channelId, ownerId: stream.ownerId, duration: stream.duration, currentStatus: stream.review?.status ?? null, playUrl: stream.playUrl, posterUrl: stream.thumbnailUrl } : null,
      manifestKey: stream?.review?.manifestKey ?? null,
    };
  }
  if (row.subject_type === 'audio_track') {
    // An extra audio track (AUN-MULTI-AUDIO MA8): the reviewer listens to the track itself (GET /:id/audio)
    const track = await audioTrackSubject(env, row.subject_id);
    return {
      review,
      findings,
      ...answers,
      history,
      subject: track
        ? { id: track.videoId, trackId: track.trackId, title: track.title, description: '', tags: [], channelId: track.channelId, ownerId: track.ownerId, duration: track.duration, currentStatus: track.review?.status ?? null, track: { language: track.language, label: track.label, kind: track.kind }, audioUrl: `/api/review/${encodeURIComponent(row.id)}/audio` }
        : null,
      manifestKey: track?.review?.manifestKey ?? null,
    };
  }
  if (row.subject_type === 'post') {
    // The version under review: for an edit that waits, not the one people see (api-videos lib/review/post-edits.ts)
    const post = await postSubject(env, row.subject_id, row.id);
    return {
      review,
      findings,
      ...answers,
      history,
      subject: post ? { id: post.id, title: post.title, description: post.text, tags: [], channelId: post.channelId, ownerId: post.ownerId ?? undefined, currentStatus: post.currentStatus, pictures: post.pictures, edit: post.edit } : null,
      manifestKey: null,
    };
  }
  let video: VideoSummary | null = null;
  if (row.subject_type === 'video' && env.videos) {
    video = (await (await env.videos.get(row.subject_id))?.json<VideoSummary>()) ?? null;
  }
  return {
    review,
    findings,
    ...answers,
    history,
    subject: video ? { id: video.id, title: video.title ?? '', description: video.description ?? '', tags: video.tags ?? [], channelId: video.channelId, ownerId: video.userId, duration: video.duration, currentStatus: video.review?.status ?? null } : null,
    manifestKey: video?.review?.manifestKey ?? null,
  };
}

interface LiveSubject {
  id: string;
  title: string;
  description: string;
  tags: string[];
  channelId?: string;
  ownerId?: string;
  duration?: number;
  review: { status?: string; manifestKey?: string } | null;
  playUrl: string | null;
  thumbnailUrl: string | null;
}

/** The recording as api-videos shows it to reviewers; null when it is gone or unreachable (the page still opens). */
async function liveSubject(env: ReviewEnv, streamId: string): Promise<LiveSubject | null> {
  if (!env.VIDEOS) return null;
  try {
    const res = await env.VIDEOS.fetch(`https://videos.internal/internal/review/livestream/${encodeURIComponent(streamId)}`, { headers: { 'X-API-Key': await secret(env.INTERNAL_API_KEY) } });
    if (!res.ok) {
      if (res.status !== 404) logger.warn('[Review] Recording unavailable for the review page', { streamId, status: res.status });
      return null;
    }
    return ((await res.json()) as { result?: LiveSubject }).result ?? null;
  } catch (error) {
    logger.warn('[Review] Recording unavailable for the review page', { streamId, error: error instanceof Error ? error.message : String(error) });
    return null;
  }
}

/** A post's text and pictures as api-videos shows them to reviewers; null when it is gone or unreachable (the page still opens). */
async function postSubject(env: ReviewEnv, subjectId: string, reviewId: string): Promise<PostReviewSubject | null> {
  const [channelId, postId] = subjectId.split('/');
  if (!env.VIDEOS || !channelId || !postId) return null;
  try {
    const res = await env.VIDEOS.fetch(`https://videos.internal/internal/review/post/${encodeURIComponent(channelId)}/${encodeURIComponent(postId)}?${new URLSearchParams({ reviewId })}`, { headers: { 'X-API-Key': await secret(env.INTERNAL_API_KEY) } });
    if (!res.ok) {
      if (res.status !== 404) logger.warn('[Review] Post unavailable for the review page', { subjectId, status: res.status });
      return null;
    }
    return ((await res.json()) as { result?: PostReviewSubject }).result ?? null;
  } catch (error) {
    logger.warn('[Review] Post unavailable for the review page', { subjectId, error: error instanceof Error ? error.message : String(error) });
    return null;
  }
}

interface AudioTrackSubject {
  videoId: string;
  trackId: string;
  title: string;
  channelId?: string;
  ownerId?: string;
  duration?: number;
  language: string;
  label: string;
  kind: string;
  review: { status?: string; manifestKey?: string } | null;
}

/** `<videoId>:<trackId>` (shared-types reviewSubjectId) → its parts, or null. */
export function audioTrackSubjectParts(subjectId: string): { videoId: string; trackId: string } | null {
  const m = /^([A-Za-z0-9_-]{1,80}):(t[a-z0-9]{6,24})$/.exec(subjectId);
  return m ? { videoId: m[1]!, trackId: m[2]! } : null;
}

/** Where a subject's review media live: review/<videoId>/ (an audio track: review/<videoId>/audio-<trackId>-). */
export function reviewMediaPrefixOf(row: Pick<ReviewRow, 'subject_type' | 'subject_id'>): string | null {
  if (row.subject_type !== 'audio_track') return `review/${row.subject_id}/`;
  const parts = audioTrackSubjectParts(row.subject_id);
  return parts ? `review/${parts.videoId}/audio-${parts.trackId}-` : null;
}

async function audioTrackSubject(env: ReviewEnv, subjectId: string): Promise<AudioTrackSubject | null> {
  const parts = audioTrackSubjectParts(subjectId);
  if (!env.VIDEOS || !parts) return null;
  try {
    const res = await env.VIDEOS.fetch(`https://videos.internal/internal/review/audio-track/${encodeURIComponent(parts.videoId)}/${encodeURIComponent(parts.trackId)}`, { headers: { 'X-API-Key': await secret(env.INTERNAL_API_KEY) } });
    if (!res.ok) {
      if (res.status !== 404) logger.warn('[Review] Audio track unavailable for the review page', { subjectId, status: res.status });
      return null;
    }
    return ((await res.json()) as { result?: AudioTrackSubject }).result ?? null;
  } catch (error) {
    logger.warn('[Review] Audio track unavailable for the review page', { subjectId, error: error instanceof Error ? error.message : String(error) });
    return null;
  }
}

/** The audio track under review, streamed from api-videos (Range passed through). */
export async function reviewAudio(env: ReviewEnv, reviewer: Reviewer, id: string, range: string | null): Promise<Response> {
  const row = await openReview(env.REPORTS_DB, reviewer, id);
  const parts = row.subject_type === 'audio_track' ? audioTrackSubjectParts(row.subject_id) : null;
  if (!parts) throw new ReviewError(404, 'not_audio', 'This review has no audio track');
  if (!env.VIDEOS) throw new ReviewError(502, 'not_configured', 'The VIDEOS service binding is not configured');
  const headers: Record<string, string> = { 'X-API-Key': await secret(env.INTERNAL_API_KEY) };
  if (range) headers.range = range;
  const res = await env.VIDEOS.fetch(`https://videos.internal/internal/review/audio-track/${encodeURIComponent(parts.videoId)}/${encodeURIComponent(parts.trackId)}/audio`, { headers });
  if (res.status === 404) throw new ReviewError(404, 'media_gone', 'The track file is gone');
  if (!res.ok) throw new ReviewError(502, 'videos_refused', `api-videos answered ${res.status}`);
  const out = new Headers({ 'content-type': 'audio/mp4', 'accept-ranges': 'bytes', 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' });
  for (const h of ['content-length', 'content-range']) {
    const v = res.headers.get(h);
    if (v) out.set(h, v);
  }
  return new Response(res.body, { status: res.status, headers: out });
}

/**
 * One write on a review, done only while the reviewer may open it: a takedown or an escalation after they opened
 * it stops it. `still`: what else must hold of the row. False when nothing was written (refusal says why).
 */
export async function change(db: D1Database, reviewer: Reviewer, id: string, write: { set: string; params: unknown[]; still: Condition[] }): Promise<boolean> {
  const res = await db
    .prepare(`UPDATE content_reviews SET ${write.set} WHERE id = ?${write.still.map((c) => ` AND ${c.sql}`).join('')}${shownTo(reviewer, 'content_reviews').map((c) => ` AND ${c}`).join('')}`)
    .bind(...write.params, id, ...write.still.flatMap((c) => c.params))
    .run();
  return ((res.meta as { changes?: number } | undefined)?.changes ?? 0) > 0;
}

export interface Condition {
  sql: string;
  params: unknown[];
}
export const when = (sql: string, ...params: unknown[]): Condition => ({ sql, params });
/** Nobody else holds it. */
export const notHeldByOthers = (reviewer: Reviewer, iso: string) => when('(assigned_to IS NULL OR assigned_to = ? OR claim_expires_at IS NULL OR claim_expires_at <= ?)', reviewer.id, iso);
/** No decision is being applied. */
export const notBeingDecided = (iso: string) => when('(deciding_until IS NULL OR deciding_until <= ?)', iso);
/** It is still what the reviewer saw. A client that sends no version is held to the status alone. */
const atVersion = (version: number | undefined): Condition[] => (version === undefined ? [] : [when('version = ?', version)]);

/**
 * Why a write was refused, from the review as it is now: someone else has it (`claimed`: who, until when), or it
 * was decided or changed since the reviewer opened it (`already_decided`: how it stands).
 */
async function refusal(env: ReviewEnv, reviewer: Reviewer, id: string, now: Date, version?: number): Promise<ReviewError> {
  const row = await openReview(env.REPORTS_DB, reviewer, id);
  const deciding = !!row.deciding_until && row.deciding_until > now.toISOString();
  const changed = DECIDED.includes(row.status) || (version !== undefined && version !== row.version);
  if (deciding || (!changed && isClaimed(row, now) && row.assigned_to !== reviewer.id)) {
    const holder = deciding ? row.deciding_by : row.assigned_to;
    const { name, en, ar } = await personName(env, holder);
    return new ReviewError(409, 'claimed', 'Another reviewer has this review', { assignedTo: holder, assignedToName: name, assignedToNameEn: en, assignedToNameAr: ar, claimExpiresAt: deciding ? row.deciding_until : row.claim_expires_at });
  }
  if (!changed) return new ReviewError(409, 'not_open', `This review is ${row.status}`);
  const { name, en, ar } = await personName(env, row.decided_by);
  const decision = row.decision ?? (row.status === 'approved' ? 'approve' : row.status === 'rejected' ? 'reject' : null);
  return new ReviewError(409, 'already_decided', `This review is ${row.status}`, { status: row.status, decision, decidedBy: row.decided_by, decidedByName: name, decidedByNameEn: en, decidedByNameAr: ar, decidedAt: row.decided_at, version: row.version });
}

/** A media object of the review (frames, manifest), only under the subject's own review/ prefix. */
export async function reviewMedia(env: ReviewEnv, reviewer: Reviewer, id: string, key: string) {
  const row = await openReview(env.REPORTS_DB, reviewer, id);
  const prefix = reviewMediaPrefixOf(row);
  if (!prefix || !key.startsWith(prefix) || key.includes('..')) throw new ReviewError(403, 'outside_review', 'Not a file of this review');
  const object = await env.REVIEW_MEDIA?.get(key);
  if (!object) throw new ReviewError(404, 'media_gone', 'The review media was purged or never extracted');
  return object;
}

// ---------- decisions ----------

export async function audit(db: D1Database, input: { reviewId: string; subjectId: string; action: string; actorId: string; reason?: string | null; details?: unknown }, now: string) {
  await db
    .prepare(`INSERT INTO moderation_actions (id, signal_id, subject_type, subject_id, action, actor_type, actor_id, reason, details_json, created_at) VALUES (?, NULL, 'video_review', ?, ?, 'user', ?, ?, ?, ?)`)
    .bind(crypto.randomUUID(), input.subjectId, input.action, input.actorId, input.reason ?? null, JSON.stringify({ reviewId: input.reviewId, ...((input.details as object) ?? {}) }), now)
    .run();
}

export async function secret(value: ReviewEnv['INTERNAL_API_KEY']): Promise<string> {
  return typeof value === 'string' ? value : ((await value?.get()) ?? '');
}

/** Subjects whose state api-videos keeps with the video review machine (decisions can be undone). */
export const VIDEO_LIKE = ['video', 'livestream', 'audio_track'];

/** Where api-videos keeps the review of a video-like subject; null for a malformed audio track id. */
export function videosReviewPath(row: Pick<ReviewRow, 'subject_type' | 'subject_id'>): string | null {
  const id = encodeURIComponent(row.subject_id);
  if (row.subject_type === 'livestream') return `/internal/review/livestream/${id}`;
  if (row.subject_type !== 'audio_track') return `/internal/review/${id}`;
  const track = audioTrackSubjectParts(row.subject_id);
  return track && `/internal/review/audio-track/${encodeURIComponent(track.videoId)}/${encodeURIComponent(track.trackId)}`;
}

/** api-videos applies the decision to the video (or the live stream's recording, VR9) first (single writer). */
async function applyOnVideo(env: ReviewEnv, row: Pick<ReviewRow, 'subject_type' | 'subject_id' | 'trigger'>, body: ReviewDecisionRequest): Promise<void> {
  if (!env.VIDEOS) throw new ReviewError(502, 'not_configured', 'The VIDEOS service binding is not configured');
  const path = videosReviewPath(row);
  if (!path) throw new ReviewError(400, 'bad_subject', 'Not an audio track review');
  const res = await env.VIDEOS.fetch(`https://videos.internal${path}/decision`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-API-Key': await secret(env.INTERNAL_API_KEY) },
    body: JSON.stringify(body),
  });
  // An edited text that was changed again holds nothing any more: approving it only closes the review
  if (res.ok || (res.status === 409 && row.trigger === 'metadata_edit' && body.decision === 'approve')) return;
  const payload = (await res.json().catch(() => null)) as { error?: string } | null;
  throw new ReviewError(res.status === 409 ? 409 : res.status === 400 ? 400 : 502, 'videos_refused', payload?.error ?? `api-videos answered ${res.status}`);
}

/** Images (VR16): a post is published or kept back; an avatar or banner is swapped in or dropped. */
async function applyOnImage(env: ReviewEnv, row: ReviewRow, decision: 'approve' | 'reject', reviewerId: string, reasonCode?: string): Promise<void> {
  if (!env.VIDEOS) throw new ReviewError(502, 'not_configured', 'The VIDEOS service binding is not configured');
  const res = await env.VIDEOS.fetch('https://videos.internal/internal/review/images/decision', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-API-Key': await secret(env.INTERNAL_API_KEY) },
    body: JSON.stringify({ subject: row.subject_type, subjectId: row.subject_id, reviewId: row.id, result: decision, reviewerId, ...(reasonCode ? { reasonCode } : {}) }),
  });
  if (res.ok) return;
  const payload = (await res.json().catch(() => null)) as { error?: string; code?: string; problem?: string } | null;
  if (res.status === 409 && payload?.code === 'edited_since') throw new ReviewError(409, 'edited_since', 'The post was edited after this review began', payload.problem === 'nothing_waits' ? { problem: payload.problem } : {});
  throw new ReviewError(res.status === 409 ? 409 : res.status === 400 ? 400 : 502, 'videos_refused', payload?.error ?? `api-videos answered ${res.status}`);
}

/**
 * Applies a decision at api-videos, which refuses an item under a takedown itself. The reviewer must still be
 * allowed to open the review right before, and a refusal tells them no more than that it is not there.
 */
async function applyDecision(env: ReviewEnv, reviewer: Reviewer, id: string, apply: () => Promise<void>): Promise<void> {
  await openReview(env.REPORTS_DB, reviewer, id);
  try {
    await apply();
  } catch (error) {
    await openReview(env.REPORTS_DB, reviewer, id);
    throw error;
  }
}

export interface DecisionInput {
  decision: 'approve' | 'reject' | 'escalate' | 'undo';
  reasonCode?: string;
  note?: string;
  /** The deciding admin's UI language: the rejection email's language when the creator never picked one */
  locale?: 'en' | 'ar';
  /** The version of the review it was made on */
  version?: number;
}

/** The owner of what is reviewed does not decide about it (lib/moderation/own-item.ts). */
function refuseOwnItem(reviewer: Reviewer, row: ReviewRow): { ownItem?: true } {
  const mine = ownItem(reviewer, row.owner_id);
  if (mine.refused) throw new ReviewError(403, OWN_ITEM, OWN_ITEM_MESSAGE);
  return mine.details;
}

/** VR10: someone other than the person who rejected it decides the appeal (and so nobody else holds it). */
async function refuseOwnAppeal(db: D1Database, reviewer: Reviewer, row: ReviewRow): Promise<void> {
  if (!row.appeal_of) return;
  const original = await db.prepare('SELECT decided_by FROM content_reviews WHERE id = ?').bind(row.appeal_of).first<{ decided_by: string | null }>();
  if (original?.decided_by === reviewer.id) throw new ReviewError(403, 'different_reviewer', 'An appeal is decided by a different reviewer');
}

/** The review after a decision, as the queue shows it. */
async function decided(env: ReviewEnv, reviewer: Reviewer, id: string, now: Date): Promise<{ review: ReviewView }> {
  const row = await env.REPORTS_DB.prepare(`SELECT ${ROW_SQL} FROM content_reviews r WHERE r.id = ?`).bind(id).first<StoredRow>();
  if (!row) throw new ReviewError(404, 'not_found', 'Review not found');
  return { review: (await viewsOf(env, reviewer, [asRow(row)], now)).views[0]! };
}

/**
 * Applies a decision at api-videos and records it, one at a time: the first conditional write takes the review
 * (`free`: what must hold of it), so the loser of two decisions is refused before api-videos hears of it. The second
 * replaces that with the decision; when api-videos refuses, or the review went under a takedown, it is given back.
 */
async function applyOnce(env: ReviewEnv, reviewer: Reviewer, id: string, step: { free: Condition[]; version?: number; apply: () => Promise<void>; set: string; params: unknown[] }, now: Date): Promise<void> {
  const db = env.REPORTS_DB;
  const iso = now.toISOString();
  const token = crypto.randomUUID();
  const taken = await change(db, reviewer, id, {
    set: 'deciding_id = ?, deciding_by = ?, deciding_until = ?',
    params: [token, reviewer.id, new Date(now.getTime() + DECIDING_MINUTES * 60_000).toISOString()],
    still: [...step.free, ...atVersion(step.version), notBeingDecided(iso)],
  });
  if (!taken) throw await refusal(env, reviewer, id, now, step.version);
  let recorded = false;
  try {
    await applyDecision(env, reviewer, id, step.apply);
    recorded = await change(db, reviewer, id, {
      set: `${step.set}, claim_expires_at = NULL, deciding_id = NULL, deciding_by = NULL, deciding_until = NULL, updated_at = ?`,
      params: [...step.params, iso],
      still: [...step.free, when('deciding_id = ?', token)],
    });
  } finally {
    if (!recorded) await db.prepare('UPDATE content_reviews SET deciding_id = NULL, deciding_by = NULL, deciding_until = NULL WHERE id = ? AND deciding_id = ?').bind(id, token).run();
  }
  if (!recorded) throw await refusal(env, reviewer, id, now, step.version);
}

/** The version this review is about is gone: it leaves the queue, decided by nobody. The new version has a review of its own. */
async function closeEdited(db: D1Database, reviewer: Reviewer, row: ReviewRow, iso: string): Promise<void> {
  const closed = await change(db, reviewer, row.id, {
    set: "status = 'shadow', sla_due_at = NULL, assigned_to = NULL, claim_expires_at = NULL, updated_at = ?",
    params: [iso],
    still: [when(statusIn(DECIDABLE)), when('decided_at IS NULL'), notBeingDecided(iso)],
  });
  if (closed) await audit(db, { reviewId: row.id, subjectId: row.subject_id, action: 'review_closed_edited', actorId: reviewer.id }, iso);
}

export async function decideReview(env: ReviewEnv, reviewer: Reviewer, id: string, input: DecisionInput, now = new Date()): Promise<{ review: ReviewView }> {
  const db = env.REPORTS_DB;
  const row = await openReview(db, reviewer, id);
  const iso = now.toISOString();
  const note = typeof input.note === 'string' ? input.note.trim().slice(0, 1000) : undefined;
  const { version } = input;

  if (input.decision === 'escalate') {
    const done = await change(db, reviewer, id, {
      set: 'escalate = 1, assigned_to = NULL, claim_expires_at = NULL, updated_at = ?',
      params: [iso],
      still: [when(statusIn(ACTION_STATUSES)), ...atVersion(version), notHeldByOthers(reviewer, iso), notBeingDecided(iso)],
    });
    if (!done) throw await refusal(env, reviewer, id, now, version);
    await audit(db, { reviewId: id, subjectId: row.subject_id, action: 'review_escalate', actorId: reviewer.id, reason: note }, iso);
    return decided(env, reviewer, id, now);
  }

  if (input.decision === 'undo') {
    if (!row.decided_at || row.decided_by !== reviewer.id) throw new ReviewError(409, 'nothing_to_undo', 'Only your own decision can be undone');
    if (!row.undo_until || iso > row.undo_until) throw new ReviewError(409, 'undo_expired', `Decisions can be undone for ${REVIEW_UNDO_MINUTES} minutes`);
    if (!VIDEO_LIKE.includes(row.subject_type)) throw new ReviewError(409, 'undo_video_only', 'An image decision cannot be undone; decide it again from History');
    await applyOnce(env, reviewer, id, {
      free: [when('decided_at = ?', row.decided_at)],
      version,
      apply: () => applyOnVideo(env, row, { reviewId: id, decision: 'undo', reviewerId: reviewer.id, decidedAt: iso }),
      set: 'status = ?, decision = NULL, decided_at = NULL, decided_by = NULL, reason_code = NULL, note = NULL, undo_until = NULL, media_purge_after = NULL',
      params: [row.appeal_of ? 'appealed' : 'in_review'],
    }, now);
    await audit(db, { reviewId: id, subjectId: row.subject_id, action: 'review_undo', actorId: reviewer.id }, iso);
    return decided(env, reviewer, id, now);
  }

  if (!DECIDABLE.includes(row.status)) throw await refusal(env, reviewer, id, now, version);
  if (input.decision === 'reject' && !isReviewReasonCode(input.reasonCode)) throw new ReviewError(400, 'reason_required', 'Pick a reason to reject');
  const own = refuseOwnItem(reviewer, row);
  await refuseOwnAppeal(db, reviewer, row);
  const { decision } = input;
  // Read first: nothing slow between the decision at api-videos and the row
  const settings = await readVideoReviewSettings(env.global_settings as ReviewSettingsBucket | undefined);
  const purge = new Date(now.getTime() + settings.mediaRetentionDays * 86_400_000).toISOString();
  const undoUntil = new Date(now.getTime() + REVIEW_UNDO_MINUTES * 60_000).toISOString();
  await applyOnce(env, reviewer, id, {
    free: [when(statusIn(DECIDABLE)), notHeldByOthers(reviewer, iso)],
    version,
    apply: () =>
      VIDEO_LIKE.includes(row.subject_type)
        ? applyOnVideo(env, row, { reviewId: id, decision, reasonCode: input.reasonCode as VideoReviewReasonCode | undefined, note, reviewerId: reviewer.id, decidedAt: iso })
        : applyOnImage(env, row, decision, reviewer.id, input.reasonCode),
    set: 'status = ?, decision = ?, reason_code = ?, note = ?, decided_at = ?, decided_by = ?, undo_until = ?, media_purge_after = ?',
    params: [decision === 'approve' ? 'approved' : 'rejected', decision, decision === 'reject' ? input.reasonCode : null, note ?? null, iso, reviewer.id, undoUntil, purge],
  }, now).catch(async (error: unknown) => {
    if (error instanceof ReviewError && error.code === 'edited_since') await closeEdited(db, reviewer, row, iso);
    throw error;
  });
  await audit(db, { reviewId: id, subjectId: row.subject_id, action: `review_${input.decision}`, actorId: reviewer.id, reason: input.reasonCode ?? null, details: { note: note ?? null, ...own } }, iso);
  if (input.decision === 'reject' && row.subject_type === 'video' && row.owner_id) {
    // The creator's email (#1279), sent once the undo window has passed; the decision stands either way
    const job = rejectionMailJob(id, iso, input.locale === 'ar' ? 'ar' : 'en');
    if (!(await enqueueRejectionMail(env, job))) {
      await flagRejectionMailFailure(env as unknown as AdminBindings, job, 'could not queue the email');
    }
  }
  return decided(env, reviewer, id, now);
}

/** Holds the review for CLAIM_MINUTES, or renews the reviewer's own claim. 409 `claimed` while someone else has it. */
export async function claimReview(env: ReviewEnv, reviewer: Reviewer, id: string, now = new Date()): Promise<{ assignedTo: string; claimExpiresAt: string; renewed: boolean }> {
  const db = env.REPORTS_DB;
  const row = await openReview(db, reviewer, id);
  refuseOwnItem(reviewer, row);
  await refuseOwnAppeal(db, reviewer, row);
  const iso = now.toISOString();
  const claimExpiresAt = new Date(now.getTime() + CLAIM_MINUTES * 60_000).toISOString();
  const done = await change(db, reviewer, id, {
    set: 'assigned_to = ?, claim_expires_at = ?, updated_at = ?',
    params: [reviewer.id, claimExpiresAt, iso],
    still: [when(statusIn(DECIDABLE)), notHeldByOthers(reviewer, iso), notBeingDecided(iso)],
  });
  if (!done) throw await refusal(env, reviewer, id, now);
  return { assignedTo: reviewer.id, claimExpiresAt, renewed: isClaimed(row, now) && row.assigned_to === reviewer.id };
}

/** Reveal of a blurred NSFW item: audited (who, what, when). */
export async function recordReveal(db: D1Database, reviewer: Reviewer, id: string, target: string, now = new Date()) {
  await openReview(db, reviewer, id);
  const res = await db
    .prepare(
      `INSERT INTO moderation_actions (id, signal_id, subject_type, subject_id, action, actor_type, actor_id, reason, details_json, created_at)
       SELECT ?, NULL, 'video_review', r.subject_id, 'review_reveal', 'user', ?, NULL, ?, ? FROM content_reviews r WHERE r.id = ?${withheldFrom(reviewer) ? ` AND ${noCaseAboutReviewSql('r')}` : ''}`,
    )
    .bind(crypto.randomUUID(), reviewer.id, JSON.stringify({ reviewId: id, target: String(target).slice(0, 300) }), now.toISOString(), id)
    .run();
  if (!((res.meta as { changes?: number } | undefined)?.changes ?? 0)) throw new ReviewError(404, 'not_found', 'Review not found');
  return { recorded: true };
}

/**
 * What makes an action on this review high-risk (step-up, middleware/step-up-routes.ts): a minor
 * flagged in it (a `minor_present` finding: the pipeline stores one only above the escalate
 * threshold) and whether it is escalated; for an appeal, in the review it is about. null when this reviewer may not open it (missing, under a
 * takedown, escalated for a non-senior): the handler then answers 404 or 403 as usual, so the
 * step-up answer never tells anyone more about an item than the handler would.
 */
export async function reviewRisk(db: D1Database, roles: readonly string[], id: string): Promise<{ minor: boolean; escalated: boolean } | null> {
  const row = await db
    .prepare(
      `SELECT ${escalatedReviewSql('r')} AS escalate, ${minorReviewSql('r')} AS minor
       FROM content_reviews r WHERE r.id = ?${withheldFrom({ id: '', roles }) ? ` AND ${noCaseAboutReviewSql('r')}` : ''}`,
    )
    .bind(id)
    .first<{ escalate: number | null; minor: number | null }>();
  if (!row) return null;
  if (row.escalate && !isSeniorReviewer(roles)) return null;
  return { minor: !!row.minor, escalated: !!row.escalate };
}

// ---------- alerts, stats, retention ----------

export async function setAlerts(db: D1Database, reviewer: Reviewer, on: boolean, now = new Date()) {
  const iso = now.toISOString();
  if (!on) {
    await db.prepare('DELETE FROM review_alert_subscribers WHERE user_id = ?').bind(reviewer.id).run();
    return { alerts: false };
  }
  await db
    .prepare('INSERT INTO review_alert_subscribers (user_id, senior, created_at, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET senior = excluded.senior, updated_at = excluded.updated_at')
    .bind(reviewer.id, isSeniorReviewer(reviewer.roles) ? 1 : 0, iso, iso)
    .run();
  return { alerts: true };
}

export async function alertsOn(db: D1Database, reviewer: Reviewer): Promise<boolean> {
  return !!(await db.prepare('SELECT 1 AS x FROM review_alert_subscribers WHERE user_id = ?').bind(reviewer.id).first());
}

/** `reviewer`: whose page shows them (without it, the numbers of the whole queue). */
export async function reviewStats(db: D1Database, reviewer?: Reviewer, now = new Date()) {
  const shown = reviewer && withheldFrom(reviewer) ? ` AND ${noCaseAboutReviewSql('r')}` : '';
  const day = now.toISOString().slice(0, 10);
  const since = new Date(now.getTime() - 14 * 86_400_000).toISOString();
  // The number of waiting items is the length of the reviewer's own list
  const listed = (reviewer ? shownTo(reviewer) : []).map((c) => ` AND ${c}`).join('');
  const counts = await db.prepare(`SELECT status, COUNT(*) AS n FROM content_reviews r WHERE status IN ('checking', 'in_review', 'appealed')${listed} GROUP BY status`).all<{ status: string; n: number }>();
  const oldest = await db.prepare(`SELECT MIN(sla_due_at) AS t FROM content_reviews r WHERE status IN ('in_review', 'appealed')${listed}`).first<{ t: string | null }>();
  // The live queue time creators see when flagged (VR6): median wait of the last 50 decisions
  const waits = await db
    .prepare(`SELECT (julianday(decided_at) - julianday(sla_due_at)) * 1440 AS m FROM content_reviews r WHERE decided_at IS NOT NULL AND sla_due_at IS NOT NULL${shown} ORDER BY decided_at DESC LIMIT 50`)
    .all<{ m: number }>();
  const sorted = (waits.results ?? []).map((w) => Math.max(0, Number(w.m))).sort((a, b) => a - b);
  const median = sorted.length ? sorted[Math.floor(sorted.length / 2)] : null;
  const cost = await db.prepare(`SELECT COALESCE(SUM(usd), 0) AS usd FROM ai_usage_daily WHERE day = ? AND feature = 'video_review'`).bind(day).first<{ usd: number }>();
  const shadow = await db
    .prepare(`SELECT COUNT(*) AS n, SUM(CASE WHEN route = 'hold' AND COALESCE(hold_cause, '') NOT IN ('check_failed', 'budget') THEN 1 ELSE 0 END) AS held, SUM(CASE WHEN route = 'hold' AND COALESCE(hold_cause, '') IN ('check_failed', 'budget') THEN 1 ELSE 0 END) AS failed, SUM(nsfw) AS nsfw FROM content_reviews r WHERE status = 'shadow' AND mode = 'shadow' AND created_at >= ?${listed}`)
    .bind(since)
    .first<{ n: number; held: number | null; failed: number | null; nsfw: number | null }>();
  return {
    open: Object.fromEntries((counts.results ?? []).map((r) => [r.status, Number(r.n)])),
    oldestWaitingSince: oldest?.t ?? null,
    queueMinutes: median === null ? null : Math.round(median),
    todayCostUsd: Number(cost?.usd ?? 0),
    shadow14d: { checked: Number(shadow?.n ?? 0), wouldHold: Number(shadow?.held ?? 0), noAnswer: Number(shadow?.failed ?? 0), nsfw: Number(shadow?.nsfw ?? 0) },
  };
}

/** What the automated check did today: the UTC day its AI budget counts. Only what this reviewer may see. */
export async function checksToday(db: D1Database, reviewer: Reviewer, now = new Date()): Promise<ReviewChecksToday> {
  const day = now.toISOString().slice(0, 10);
  const start = `${day}T00:00:00.000Z`;
  const resetsAt = new Date(Date.parse(start) + 86_400_000).toISOString();
  const shown = shownTo(reviewer).map((c) => ` AND ${c}`).join('');
  const failed = "COALESCE(hold_cause, '') IN ('check_failed', 'budget')";
  const count = (condition: string) => `SUM(CASE WHEN ${condition} THEN 1 ELSE 0 END)`;
  const today = await db
    .prepare(
      `SELECT COUNT(*) AS checked, ${count("subject_type IN ('video', 'livestream')")} AS videos, ${count("route = 'approve'")} AS passed,
         ${count(`route <> 'approve' AND NOT ${failed}`)} AS held, ${count(`route <> 'approve' AND ${failed}`)} AS failed
       FROM content_reviews r WHERE checked_at >= ? AND checked_at < ?${shown}`,
    )
    .bind(start, resetsAt)
    .first<Record<'checked' | 'videos' | 'passed' | 'held' | 'failed', number | null>>();
  const last = await db.prepare(`SELECT checked_at FROM content_reviews r WHERE checked_at IS NOT NULL${shown} ORDER BY checked_at DESC LIMIT 1`).first<{ checked_at: string }>();
  const n = (key: 'checked' | 'videos' | 'passed' | 'held' | 'failed') => Number(today?.[key] ?? 0);
  return { day, resetsAt, checked: n('checked'), videos: n('videos'), passed: n('passed'), held: n('held'), failed: n('failed'), lastCheckedAt: last?.checked_at ?? null };
}

/** The words of answered findings and flags, which the second look is shown as examples: kept as long as the item, unless an admin set a number of days. */
async function purgeAnsweredExamples(env: ReviewEnv, now: Date): Promise<void> {
  const { exampleRetentionDays: days } = await readVideoReviewSettings(env.global_settings as ReviewSettingsBucket | undefined, true);
  if (days === null) return;
  const before = new Date(now.getTime() - days * 86_400_000).toISOString();
  await env.REPORTS_DB.batch([
    env.REPORTS_DB.prepare('UPDATE content_review_answers SET quote = NULL WHERE quote IS NOT NULL AND updated_at < ?').bind(before),
    env.REPORTS_DB.prepare('UPDATE moderation_signals SET found_json = NULL WHERE found_json IS NOT NULL AND handled_at < ?').bind(before),
  ]);
}

/** Retention (VR12): media and finding text 30 days after the decision; rows' findings after 12 months. */
export async function purgeReviewMedia(env: ReviewEnv, now = new Date(), limit = 50): Promise<{ purged: number }> {
  const iso = now.toISOString();
  const due = await env.REPORTS_DB.prepare(`SELECT id, subject_type, subject_id, trigger FROM content_reviews WHERE media_purge_after IS NOT NULL AND media_purge_after <= ? LIMIT ?`).bind(iso, limit).all<{ id: string; subject_type: string; subject_id: string; trigger: string | null }>();
  let purged = 0;
  for (const row of due.results ?? []) {
    // A check of an edited text has no media: what lies there is for the video's own review, which may still wait
    const mediaPrefix = row.trigger === 'metadata_edit' ? null : reviewMediaPrefixOf(row);
    if (VIDEO_LIKE.includes(row.subject_type) && env.REVIEW_MEDIA && mediaPrefix) {
      // The video's (or recording's, or audio track's) review media; a later review re-extracts them
      let cursor: string | undefined;
      do {
        const page = await env.REVIEW_MEDIA.list({ prefix: mediaPrefix, cursor, limit: 1000 });
        if (page.objects.length) await env.REVIEW_MEDIA.delete(page.objects.map((o) => o.key));
        cursor = page.truncated ? page.cursor : undefined;
      } while (cursor);
    }
    await env.REPORTS_DB.batch([
      env.REPORTS_DB.prepare('UPDATE content_review_findings SET text = NULL, quote = NULL, media_key = NULL WHERE review_id = ?').bind(row.id),
      env.REPORTS_DB.prepare('UPDATE content_reviews SET media_purge_after = NULL, updated_at = ? WHERE id = ?').bind(iso, row.id),
    ]);
    purged++;
  }
  await purgeAnsweredExamples(env, now);
  const yearAgo = new Date(now.getTime() - 365 * 86_400_000).toISOString();
  await env.REPORTS_DB.prepare('DELETE FROM content_review_findings WHERE review_id IN (SELECT id FROM content_reviews WHERE created_at < ? LIMIT 500)').bind(yearAgo).run();
  return { purged };
}
