/**
 * Admin review of AI category suggestions (packages/shared-types/src/category-suggestion.ts).
 *
 * Plain functions over SEARCH_DB (category_suggestions, search_videos),
 * REPORTS_DB (config, usage, audit) and the videos bucket, so they are unit
 * tested without the Workers runtime.
 *
 * Rules: video writes are conditional (only `category`/`categorySource` change,
 * so a concurrent edit or the legacy-channel migration is never undone); the
 * search index row is refreshed after each write; every change is audited in
 * moderation_actions with the admin's id; retries and the backfill only queue
 * jobs (the processor does the AI work, budget-capped).
 */
import { logger } from './logger';
import {
  CATEGORIZE_CONFIG_KEY,
  CATEGORIZE_VISIBILITY_KEY,
  MessageType,
  categoryRestSql,
  getCategorySuggestion,
  isVideoCategory,
  markCategorySuggestionPending,
  parseOptions,
  recordCategoryOutcome,
  resolveCategorizeConfig,
  syncSearchDocument,
  validateCategorizeConfigPatch,
  type CategorizeConfig,
  type CategorySuggestPayload,
  type CategorySuggestionRow,
  type SearchDb,
} from '@al-ummah/shared-types';
import type { OwnItem } from './moderation/own-item';
import { updateJson, type CasBucket } from './r2Cas';
import { isInternalVideoKey } from '@al-ummah/shared-types';
import { pageLimit } from '../middleware/page-limit';

export interface D1StatementLike {
  bind(...values: unknown[]): D1StatementLike;
  first<T = unknown>(col?: string): Promise<T | null>;
  all<T = unknown>(): Promise<{ results?: T[] }>;
  run(): Promise<unknown>;
}
export interface D1Like {
  prepare(sql: string): D1StatementLike;
  batch(statements: D1StatementLike[]): Promise<unknown>;
}
export interface ListableBucket extends CasBucket {
  list(options?: { cursor?: string; limit?: number }): Promise<{ objects: Array<{ key: string }>; truncated: boolean; cursor?: string }>;
}
export type Producer = { send(message: unknown): Promise<unknown>; sendBatch?(messages: Array<{ body: unknown }>): Promise<unknown> };

/** Review queues shown in admin. */
export type SuggestionView = 'review' | 'needs_category' | 'flagged' | 'reviewed' | 'all';
export const SUGGESTION_VIEWS: SuggestionView[] = ['review', 'needs_category', 'flagged', 'reviewed', 'all'];

export const MAX_BULK = 100;

/** On the alias `s`; `flagged` binds the time now: a pending job untouched past its rest (an hour, longer while an outage is waited out) counts as stuck. */
export const SUGGESTION_VIEW_SQL: Record<SuggestionView, string> = {
  // AI wrote the category (it counts for Explore); nobody has confirmed or changed it yet
  review: "s.status = 'done' AND s.applied = 1 AND s.outcome = 'pending'",
  // AI answered but wrote nothing (low confidence, or the uploader left it empty) and nobody chose one
  needs_category: "s.status = 'done' AND s.applied = 0 AND s.final_category IS NULL",
  // Needs an admin: failed, budget-capped, switched off, or stuck
  flagged: `(s.status IN ('failed', 'budget', 'disabled') OR (s.status = 'pending' AND s.updated_at < ? - ${categoryRestSql('s.')}))`,
  reviewed: "s.outcome IN ('accepted', 'changed')",
  all: '1 = 1',
};

export interface SuggestionListItem {
  videoId: string;
  status: string;
  reason: string;
  category: string | null;
  confidence: number | null;
  options: Array<{ category: string; confidence: number }>;
  model: string | null;
  applied: boolean;
  outcome: string;
  finalCategory: string | null;
  reviewedBy: string | null;
  attempts: number;
  lastError: string | null;
  updatedAt: number;
  video: { title: string | null; thumbnailUrl: string | null; channelName: string | null; channelId: string | null; isPublic: boolean | null; category: string | null; categorySource: string | null } | null;
}

interface ListRow extends CategorySuggestionRow {
  payload: string | null;
  /** kids_checks.safety_hold */
  held: number | null;
}

async function videoSummary(videos: CasBucket | undefined, id: string, payload: string | null): Promise<SuggestionListItem['video']> {
  // The search row exists for public ready videos; others are read from R2
  let raw: Record<string, unknown> | null = null;
  if (videos && !isInternalVideoKey(id)) {
    const object = await videos.get(id).catch(() => null);
    if (object) raw = JSON.parse(await object.text()) as Record<string, unknown>;
  }
  if (!raw && payload) {
    try {
      raw = JSON.parse(payload) as Record<string, unknown>;
    } catch {
      raw = null;
    }
  }
  if (!raw) return null;
  const str = (v: unknown) => (typeof v === 'string' && v ? v : null);
  const channel = raw.channel as { name?: string } | string | undefined;
  return {
    title: str(raw.title),
    thumbnailUrl: str(raw.thumbnailUrl),
    channelName: str(raw.channelName) ?? (typeof channel === 'object' ? str(channel?.name) : str(channel)),
    channelId: str(raw.channelId),
    isPublic: typeof raw.isPublic === 'boolean' ? raw.isPublic : null,
    category: str(raw.category),
    categorySource: str(raw.categorySource) ?? (str(raw.category) ? 'uploader' : null),
  };
}

/** A video held for possible child abuse: its picture is never shown here (the same rule as the kids check's pages). */
const withoutHeldPicture = (video: SuggestionListItem['video'], held: number | null) => (video && Number(held ?? 0) === 1 ? { ...video, thumbnailUrl: null } : video);

/** Leaves out the videos the reader may not see (`hiddenVideoIds`), from the rows and the totals alike. */
const without = (column: string, hide: readonly string[]) => (hide.length ? { sql: ` AND ${column} NOT IN (SELECT value FROM json_each(?))`, params: [JSON.stringify(hide)] } : { sql: '', params: [] });

export async function listSuggestions(
  db: SearchDb,
  videos: CasBucket | undefined,
  filters: { view?: SuggestionView | undefined; category?: string | undefined; videoId?: string | undefined; limit?: number | undefined; offset?: number | undefined; hide?: readonly string[] | undefined },
  now: number = Date.now(),
): Promise<{ items: SuggestionListItem[]; total: number; limit: number; offset: number }> {
  const view = filters.view && SUGGESTION_VIEWS.includes(filters.view) ? filters.view : 'review';
  const where = ["s.subject_type = 'video'", SUGGESTION_VIEW_SQL[view]];
  const params: unknown[] = [];
  if (view === 'flagged') params.push(now);
  if (filters.category && isVideoCategory(filters.category)) {
    where.push('s.category = ?');
    params.push(filters.category);
  }
  if (filters.videoId) {
    where.push('s.subject_id = ?');
    params.push(filters.videoId);
  }
  const hidden = without('s.subject_id', filters.hide ?? []);
  params.push(...hidden.params);
  const clause = `${where.join(' AND ')}${hidden.sql}`;
  const limit = pageLimit(filters.limit, 25);
  const offset = Math.max(Number(filters.offset) || 0, 0);
  // Least confident first: those are the ones most worth a look
  const order = view === 'review' || view === 'needs_category' ? 's.confidence ASC, s.updated_at DESC' : 's.updated_at DESC';
  const { results } = await db
    .prepare(`SELECT s.*, v.payload AS payload, k.safety_hold AS held FROM category_suggestions s LEFT JOIN search_videos v ON v.id = s.subject_id LEFT JOIN kids_checks k ON k.video_id = s.subject_id WHERE ${clause} ORDER BY ${order} LIMIT ? OFFSET ?`)
    .bind(...params, limit, offset)
    .all<ListRow>();
  const count = await db.prepare(`SELECT COUNT(*) AS n FROM category_suggestions s WHERE ${clause}`).bind(...params).first<{ n: number }>();
  const items = await Promise.all(
    (results ?? []).map(async (row): Promise<SuggestionListItem> => ({
      videoId: row.subject_id,
      status: row.status,
      reason: row.reason,
      category: row.category,
      confidence: row.confidence,
      options: parseOptions(row.options_json),
      model: row.model,
      applied: row.applied === 1,
      outcome: row.outcome,
      finalCategory: row.final_category,
      reviewedBy: row.reviewed_by,
      attempts: row.attempts,
      lastError: row.last_error,
      updatedAt: row.updated_at,
      video: withoutHeldPicture(await videoSummary(videos, row.subject_id, row.payload), row.held),
    })),
  );
  return { items, total: Number(count?.n ?? 0), limit, offset };
}

export async function suggestionStats(db: SearchDb, now: number = Date.now(), hide: readonly string[] = []) {
  const hidden = without('s.subject_id', hide);
  const counts: Record<string, number> = {};
  for (const view of SUGGESTION_VIEWS) {
    const params = view === 'flagged' ? [now] : [];
    const row = await db.prepare(`SELECT COUNT(*) AS n FROM category_suggestions s WHERE s.subject_type = 'video' AND ${SUGGESTION_VIEW_SQL[view]}${hidden.sql}`).bind(...params, ...hidden.params).first<{ n: number }>();
    counts[view] = Number(row?.n ?? 0);
  }
  const byStatus = await db.prepare(`SELECT s.status AS status, COUNT(*) AS n FROM category_suggestions s WHERE s.subject_type = 'video'${hidden.sql} GROUP BY s.status`).bind(...hidden.params).all<{ status: string; n: number }>();
  // What Explore shows now: public ready videos per category, and how many of them the AI set
  const byCategory = await db
    .prepare(
      `SELECT v.category AS category, COUNT(*) AS videos, SUM(CASE WHEN s.applied = 1 AND s.outcome = 'pending' THEN 1 ELSE 0 END) AS aiUnreviewed
       FROM search_videos v LEFT JOIN category_suggestions s ON s.subject_id = v.id
       WHERE v.visible = 1 AND v.category IS NOT NULL GROUP BY v.category ORDER BY videos DESC`,
    )
    .all<{ category: string; videos: number; aiUnreviewed: number }>();
  const uncategorized = await db.prepare('SELECT COUNT(*) AS n FROM search_videos WHERE visible = 1 AND category IS NULL').first<{ n: number }>();
  return {
    views: counts,
    byStatus: Object.fromEntries((byStatus.results ?? []).map((r) => [r.status, Number(r.n)])),
    byCategory: (byCategory.results ?? []).map((r) => ({ category: r.category, videos: Number(r.videos), aiUnreviewed: Number(r.aiUnreviewed ?? 0) })),
    publicUncategorized: Number(uncategorized?.n ?? 0),
  };
}

// ---------- audit ----------

function audit(reports: D1Like, action: string, actorId: string, subjectId: string | null, details: unknown, now: number, subjectType = 'video') {
  return reports
    .prepare(
      `INSERT INTO moderation_actions (id, signal_id, subject_type, subject_id, action, actor_type, actor_id, category, details_json, created_at)
       VALUES (?, NULL, ?, ?, ?, 'user', ?, ?, ?, ?)`,
    )
    .bind(crypto.randomUUID(), subjectId ? subjectType : null, subjectId, action, actorId, (details as { category?: string } | null)?.category ?? null, JSON.stringify(details), new Date(now).toISOString())
    .run();
}

// ---------- accept / set ----------

interface StoredVideo {
  id?: string;
  category?: string;
  categorySource?: string;
  isDeleted?: boolean;
  [key: string]: unknown;
}

export interface BulkResult {
  videoId: string;
  ok: boolean;
  error?: string;
  category?: string | null;
}

/**
 * Accept (keep the suggested category) or set a category on each video. The
 * category becomes the admin's (`categorySource: 'admin'`), so the AI never
 * replaces it; the search row is refreshed; the suggestion's outcome is recorded.
 */
export async function applyAdminCategory(
  env: { db: SearchDb; reports: D1Like; videos: CasBucket; /** Called when a move ended a kids check that had failed */ kidsCheckClosed?: (videoId: string) => void; /** Kept with the change (lib/moderation/own-item.ts) */ own?: OwnItem['details'] },
  videoIds: string[],
  action: { kind: 'accept' } | { kind: 'set'; category: string },
  actorId: string,
  now: number = Date.now(),
): Promise<BulkResult[]> {
  const ids = [...new Set(videoIds)].slice(0, MAX_BULK);
  const results: BulkResult[] = [];
  for (const videoId of ids) {
    try {
      let target: string | null = null;
      let refusal: string | null = null;
      let before: { category: string | null; categorySource: string | null } = { category: null, categorySource: null };
      if (action.kind === 'accept') {
        const row = await getCategorySuggestion(env.db, videoId);
        if (!row || row.status !== 'done' || !row.category) {
          results.push({ videoId, ok: false, error: 'no_suggestion' });
          continue;
        }
        target = row.category;
      } else {
        target = action.category;
      }
      const written = await updateJson<StoredVideo>(env.videos, videoId, (video) => {
        refusal = null;
        if (!video || video.isDeleted || isInternalVideoKey(videoId)) {
          refusal = 'video_missing';
          return undefined;
        }
        before = { category: video.category ?? null, categorySource: video.categorySource ?? null };
        // Accepting is for an AI category still on the video: an owner who changed it since wins
        if (action.kind === 'accept' && (video.category !== target || (video.categorySource && video.categorySource !== 'ai'))) {
          if (video.category === target) return undefined;
          refusal = 'changed_since';
          return undefined;
        }
        if (video.category === target && video.categorySource === 'admin') return undefined;
        return { ...video, category: target!, categorySource: 'admin' };
      });
      if (refusal || !written) {
        results.push({ videoId, ok: false, error: refusal ?? 'video_missing' });
        continue;
      }
      if (written.written) await syncSearchDocument(env.db, 'video', videoId, written.value, { version: written.version ?? now, onFailedKidsCheckClosed: () => env.kidsCheckClosed?.(videoId) });
      await recordCategoryOutcome(env.db, videoId, target, actorId, now);
      await audit(env.reports, action.kind === 'accept' ? 'category_accept' : 'category_set', actorId, videoId, { category: target, before, ...env.own }, now);
      results.push({ videoId, ok: true, category: target });
    } catch (error) {
      results.push({ videoId, ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return results;
}

// ---------- retry / backfill (queue only) ----------

function message(payload: CategorySuggestPayload, now: number) {
  return { id: crypto.randomUUID(), type: MessageType.CategorySuggest, payload, timestamp: now };
}

async function sendAll(queue: Producer, payloads: CategorySuggestPayload[], now: number) {
  for (let i = 0; i < payloads.length; i += 100) {
    const chunk = payloads.slice(i, i + 100).map((p) => message(p, now));
    if (queue.sendBatch) await queue.sendBatch(chunk.map((body) => ({ body })));
    else for (const body of chunk) await queue.send(body);
  }
}

/** Re-queue flagged suggestions (keeps each one's reason, so a backfill stays a backfill). */
export async function retrySuggestions(env: { db: SearchDb; reports: D1Like; queue: Producer }, videoIds: string[], actorId: string, now: number = Date.now()): Promise<BulkResult[]> {
  const ids = [...new Set(videoIds)].slice(0, MAX_BULK);
  const results: BulkResult[] = [];
  const payloads: CategorySuggestPayload[] = [];
  for (const videoId of ids) {
    if (isInternalVideoKey(videoId)) {
      results.push({ videoId, ok: false, error: 'video_missing' });
      continue;
    }
    const row = await getCategorySuggestion(env.db, videoId);
    if (!row) {
      await markCategorySuggestionPending(env.db, { subjectId: videoId, subjectType: 'video', reason: 'retry', now });
    } else {
      await env.db
        .prepare("UPDATE category_suggestions SET status = 'pending', attempts = 0, last_error = NULL, updated_at = ? WHERE subject_id = ?")
        .bind(now, videoId)
        .run();
    }
    payloads.push({ subjectId: videoId, subjectType: 'video', reason: 'retry', requestedBy: actorId });
    results.push({ videoId, ok: true });
  }
  await sendAll(env.queue, payloads, now);
  if (ids.length) await audit(env.reports, 'category_retry', actorId, ids.length === 1 ? ids[0] : null, { videoIds: ids }, now);
  return results;
}

export interface BackfillPage {
  dryRun: boolean;
  scanned: number;
  candidates: number;
  queued: number;
  alreadyHandled: number;
  withCategory: number;
  nextCursor: string | null;
  done: boolean;
}

/** Keys of the videos bucket that hold a video record (not likes/, index:, livestream: …). */
export function isVideoKey(key: string): boolean {
  return !!key && !key.includes('/') && !key.includes(':');
}

/**
 * One page of the one-off backfill over every video without a category
 * (public or not). Dry run counts only. A video that already has a suggestion
 * row is skipped, so re-running queues nothing twice; the processor's job is
 * idempotent too (same text, stored answer; never over a person's category).
 */
export async function backfillPage(
  env: { db: SearchDb; reports: D1Like; videos: ListableBucket; queue: Producer },
  opts: { dryRun: boolean; cursor?: string | undefined; limit?: number | undefined },
  actorId: string,
  now: number = Date.now(),
): Promise<BackfillPage> {
  const limit = pageLimit(opts.limit, 100);
  const listed = await env.videos.list({ cursor: opts.cursor, limit });
  const page: BackfillPage = { dryRun: opts.dryRun, scanned: 0, candidates: 0, queued: 0, alreadyHandled: 0, withCategory: 0, nextCursor: listed.truncated ? listed.cursor ?? null : null, done: !listed.truncated };
  const toQueue: CategorySuggestPayload[] = [];
  for (const { key } of listed.objects) {
    if (!isVideoKey(key)) continue;
    const object = await env.videos.get(key);
    if (!object) continue;
    let video: StoredVideo;
    try {
      video = JSON.parse(await object.text()) as StoredVideo;
    } catch {
      continue;
    }
    if (video.id !== key || typeof video.title !== 'string' || video.isDeleted) continue;
    page.scanned++;
    if (video.category) {
      page.withCategory++;
      continue;
    }
    page.candidates++;
    if (opts.dryRun) {
      if (await getCategorySuggestion(env.db, key)) page.alreadyHandled++;
      continue;
    }
    const created = await markCategorySuggestionPending(
      env.db,
      { subjectId: key, subjectType: 'video', reason: 'backfill', userId: typeof video.userId === 'string' ? video.userId : null, channelId: typeof video.channelId === 'string' ? video.channelId : null, now },
      { onlyIfAbsent: true },
    );
    if (!created) {
      page.alreadyHandled++;
      continue;
    }
    toQueue.push({ subjectId: key, subjectType: 'video', reason: 'backfill', requestedBy: actorId });
  }
  if (toQueue.length) await sendAll(env.queue, toQueue, now);
  page.queued = toQueue.length;
  // The run's totals so far: those of the page it continues, and this one
  const before = opts.cursor ? await newestBackfill(env.reports, opts.dryRun) : null;
  const run = before?.page.nextCursor === opts.cursor ? before?.totals : undefined;
  const totals = { scanned: (run?.scanned ?? 0) + page.scanned, queued: (run?.queued ?? 0) + page.queued };
  await audit(env.reports, backfillAction(opts.dryRun), actorId, backfillAction(opts.dryRun), { ...page, cursor: opts.cursor ?? null, totals }, now, BACKFILL_SUBJECT);
  return page;
}

export interface LastBackfill {
  /** The last page it ran: its counts and where to continue */
  page: BackfillPage;
  /** Every page of that run together */
  totals: { scanned: number; queued: number };
  at: string;
}

const BACKFILL_ACTIONS = { dry: 'category_backfill_dry_run', real: 'category_backfill' } as const;
const backfillAction = (dryRun: boolean) => (dryRun ? BACKFILL_ACTIONS.dry : BACKFILL_ACTIONS.real);
/** What a page's audit row is about: the backfill itself, by its action, so the newest one is found by the subject index */
const BACKFILL_SUBJECT = 'category_backfill';
/** An older run is not offered again */
const LAST_BACKFILL_MS = 30 * 86_400_000;

/**
 * The newest page of a dry or a real run: one row read, however long the log is (idx_modact_subject keeps rows of one
 * subject in the order they were written). Each row carries its run's totals, so the pages before it are not read.
 */
async function newestBackfill(reports: D1Like, dryRun: boolean): Promise<LastBackfill | null> {
  const row = await reports
    .prepare('SELECT details_json, created_at FROM moderation_actions WHERE subject_type = ? AND subject_id = ? ORDER BY rowid DESC LIMIT 1')
    .bind(BACKFILL_SUBJECT, backfillAction(dryRun))
    .first<{ details_json: string; created_at: string }>();
  if (!row) return null;
  const { totals, dryRun: dry, scanned, candidates, queued, alreadyHandled, withCategory, nextCursor, done } = JSON.parse(row.details_json) as BackfillPage & { totals: LastBackfill['totals'] };
  return { page: { dryRun: dry, scanned, candidates, queued, alreadyHandled, withCategory, nextCursor, done }, totals, at: row.created_at };
}

/** The last backfill run, dry or real, from the audit rows its pages leave: two rows read at most. */
export async function lastBackfill(reports: D1Like, now: number = Date.now()): Promise<LastBackfill | null> {
  const runs = await Promise.all([newestBackfill(reports, true), newestBackfill(reports, false)]);
  const recent = runs.filter((r): r is LastBackfill => !!r && Date.parse(r.at) >= now - LAST_BACKFILL_MS);
  return recent.sort((a, b) => b.at.localeCompare(a.at))[0] ?? null;
}

// ---------- config + usage ----------

export async function readCategorizeConfig(reports: D1Like) {
  const row = await reports.prepare('SELECT value, updated_by, updated_at FROM moderation_config WHERE key = ?').bind(CATEGORIZE_CONFIG_KEY).first<{ value: string; updated_by: string | null; updated_at: string }>();
  let stored: unknown;
  try {
    stored = row?.value ? JSON.parse(row.value) : undefined;
  } catch {
    stored = undefined;
  }
  const { enabled, dailyNeuronCap, threshold } = resolveCategorizeConfig(stored);
  return { enabled, dailyNeuronCap, threshold, updatedAt: row?.updated_at ?? null, updatedBy: row?.updated_by ?? null };
}

type MirrorBucket = { put(key: string, value: string, options?: unknown): Promise<unknown> };

export async function writeCategorizeConfig(reports: D1Like, patch: Partial<CategorizeConfig>, actorId: string, now: number = Date.now(), mirror?: MirrorBucket): Promise<string | null> {
  const error = validateCategorizeConfigPatch(patch);
  if (error) return error;
  const current = await reports.prepare('SELECT value FROM moderation_config WHERE key = ?').bind(CATEGORIZE_CONFIG_KEY).first<{ value: string }>();
  let stored: Record<string, unknown> = {};
  try {
    stored = current?.value ? (JSON.parse(current.value) as Record<string, unknown>) : {};
  } catch {
    stored = {};
  }
  const next = { ...stored, ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)) };
  const iso = new Date(now).toISOString();
  await reports
    .prepare('INSERT INTO moderation_config (key, value, updated_by, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = excluded.updated_at')
    .bind(CATEGORIZE_CONFIG_KEY, JSON.stringify(next), actorId, iso)
    .run();
  await audit(reports, 'categorize_config_change', actorId, null, patch, now);
  // The upload form shows the AI hint only while this is on (api-videos reads the copy)
  if (mirror) {
    try {
      await mirror.put(CATEGORIZE_VISIBILITY_KEY, JSON.stringify({ enabled: next.enabled !== false, updatedAt: iso }), { httpMetadata: { contentType: 'application/json' } });
    } catch (error) {
      logger.error('[CategorySuggestions] Visibility copy not written', { error: error instanceof Error ? error.message : String(error) });
      return 'Saved, but the upload form could not be updated. Save again.';
    }
  }
  return null;
}

export async function readCategorizeUsage(reports: D1Like, now: number = Date.now()) {
  const today = new Date(now).toISOString().slice(0, 10);
  const row = await reports
    .prepare("SELECT COALESCE(SUM(calls), 0) AS calls, COALESCE(SUM(neurons), 0) AS neurons, COALESCE(SUM(usd), 0) AS usd FROM ai_usage_daily WHERE feature = 'categorize' AND day = ?")
    .bind(today)
    .first<{ calls: number; neurons: number; usd: number }>();
  return { day: today, calls: Number(row?.calls ?? 0), neurons: Number(row?.neurons ?? 0), usd: Number(row?.usd ?? 0) };
}
