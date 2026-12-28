/**
 * AI moderation checks as a queue (docs/admin/QUEUES.md).
 *
 * Action needed: signals awaiting review (review_status 'pending') that no
 * reviewer has acted on. History: signals a reviewer agreed or disagreed
 * with, hid or restored, or said the AI missed (handled_* columns, migration 0019), with who and when.
 * All: every stored check, also the ones that found nothing or did not run.
 *
 * The takedown filter is part of every tab's WHERE (`base` below), so an item
 * under one is in no tab, count, search or sort of someone who is no super admin.
 */
import {
  AI_ITEM_STATES,
  AI_QUEUE_COUNT_LIMIT,
  AI_REASON_ORDER,
  AI_SUMMARY_DAYS,
  AI_WHERE_ORDER,
  LLAMA_GUARD_CATEGORIES,
  MODERATION_EXTENSION_CATEGORIES,
  aiFound,
  type AdminQueueLink,
  type AiCheckResult,
  type AiItemState,
  type AiQueueItem,
  type AiQueueOutcome,
  type AiQueuePage,
  type AiQueuePlace,
  type AiQueueSummary,
  type AiQueueTab,
  type ModerationDecision,
  type ModerationReviewStatus,
  type ModerationSkipReason,
  type ModerationSubjectType,
  type ModerationSurface,
} from '@al-ummah/shared-types';
import { noCaseAboutSignalSql } from '../csam';
import { logger } from '../logger';
import type { D1Database } from '../types';
import { add, addDateRange, clip, isClipped, pageAndCounts, personOf, where, type QueueFilters, type Where } from './common';
import { matchIds, resolveNames, type IdMatches } from './names';

export interface AiQueueFilters extends Omit<QueueFilters, 'tab'> {
  tab: AiQueueTab;
  /** The reader is no super admin: nothing under a takedown */
  withheld?: boolean | undefined;
  /** What the check itself said */
  result?: AiCheckResult | undefined;
  language?: string | undefined;
}

/** Category codes whose code or name contains the search ("hate" → S10, "scam" → charity_scam). */
export function categoriesMatching(q: string): string[] {
  const term = q.trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (!term) return [];
  const named: [string, string][] = [
    ...Object.entries(LLAMA_GUARD_CATEGORIES),
    ...MODERATION_EXTENSION_CATEGORIES.map((c): [string, string] => [c, c]),
  ];
  return named.filter(([code, name]) => code.toLowerCase() === term || name.includes(term)).map(([code]) => code);
}

/** Ids from the search index that the search matched (names, titles, text) plus matching categories. */
export interface AiSearchMatches {
  ids: IdMatches;
  categories: string[];
}

const IN_JSON = (column: string) => `${column} IN (SELECT value FROM json_each(?))`;

/** The search condition on signals (alias s). */
export function aiSearchCondition(q: string, m: AiSearchMatches): { sql: string; args: unknown[] } {
  const term = q.trim();
  const parts = ['s.id = ?', 's.subject_id = ?', 's.author_id = ?', 's.channel_id = ?'];
  const args: unknown[] = [term, term, term, term];
  const subjects = [...m.ids.videos, ...m.ids.comments, ...m.ids.posts];
  if (subjects.length) {
    parts.push(IN_JSON('s.subject_id'));
    args.push(JSON.stringify(subjects));
  }
  if (m.ids.posts.length) {
    // A comment on a matching post
    parts.push(`(s.subject_type = 'post_comment' AND ${IN_JSON('s.parent_id')})`);
    args.push(JSON.stringify(m.ids.posts));
  }
  if (m.ids.videos.length) {
    // A comment on a matching video
    parts.push(`(s.subject_type = 'comment' AND ${IN_JSON('s.parent_id')})`);
    args.push(JSON.stringify(m.ids.videos));
  }
  if (m.ids.profiles.length) {
    parts.push(IN_JSON('s.author_id'));
    args.push(JSON.stringify(m.ids.profiles));
  }
  if (m.ids.channels.length) {
    parts.push(IN_JSON('s.channel_id'));
    args.push(JSON.stringify(m.ids.channels));
  }
  if (m.categories.length) {
    parts.push(`s.top_category IN (${m.categories.map(() => '?').join(', ')})`);
    args.push(...m.categories);
  }
  return { sql: `(${parts.join(' OR ')})`, args };
}

const RESULT_SQL: Record<AiCheckResult, string> = {
  passed: "s.decision = 'none'",
  flagged: "s.decision = 'flag'",
  hidden: "s.decision = 'hide'",
  recorded: "s.decision IN ('would_flag', 'would_hide')",
  not_checked: "s.decision = 'skipped'",
};

/** WHERE of each tab under the same filters. */
export function aiQueueWhere(f: AiQueueFilters, matches?: AiSearchMatches): Record<AiQueueTab, Where> {
  const base = (w: Where) => {
    // Items under a takedown are for super admins
    if (f.withheld) add(w, noCaseAboutSignalSql('s'));
    if (f.type) add(w, 's.surface = ?', f.type);
    if (f.category) add(w, 's.top_category = ?', f.category);
    if (f.language) add(w, 's.language = ?', f.language);
    if (f.result) add(w, RESULT_SQL[f.result]);
    if (f.q && f.q.trim()) {
      const search = aiSearchCondition(f.q, matches ?? { ids: { profiles: [], channels: [], videos: [], comments: [], posts: [] }, categories: [] });
      add(w, search.sql, ...search.args);
    }
    return w;
  };
  const action = add(base(where()), "s.review_status = 'pending' AND s.handled_at IS NULL");
  addDateRange(action, 's.created_at', f.from, f.to);
  const history = add(base(where()), 's.handled_at IS NOT NULL');
  addDateRange(history, 's.handled_at', f.from, f.to);
  if (f.actor) add(history, 's.handled_by_id = ?', f.actor);
  if (f.outcome) add(history, 's.handled_action = ?', f.outcome);
  const all = addDateRange(base(where()), 's.created_at', f.from, f.to);
  return { action, history, all };
}

/** The place of a column's value in a list (a fixed list of codes, never input); a value that is not in it is the last. */
const rankSql = (column: string, order: readonly string[]) => `CASE ${column} ${order.map((v, i) => `WHEN '${v}' THEN ${i}`).join(' ')} ELSE ${order.length} END`;

/** The last hide or restore of the item, by the AI or a person, whichever of its checks it was made on. */
const VISIBILITY_SQL = (column: 'action' | 'actor_type' | 'created_at') =>
  `(SELECT a.${column} FROM moderation_actions a WHERE a.subject_type = s.subject_type AND a.subject_id = s.subject_id AND a.action IN ('hide', 'restore') ORDER BY a.created_at DESC, a.rowid DESC LIMIT 1)`;

/**
 * How the item stands (AI_ITEM_STATES), as its place in that list: what the rows show and the state sort orders by.
 * A restore older than the check says nothing about it: the text was edited and checked again since.
 */
const STATE_RANK_SQL = `CASE
  WHEN ${VISIBILITY_SQL('action')} = 'hide' THEN ${AI_ITEM_STATES.indexOf('hidden')}
  WHEN ${VISIBILITY_SQL('action')} = 'restore' AND ${VISIBILITY_SQL('created_at')} >= s.created_at THEN ${AI_ITEM_STATES.indexOf('restored')}
  WHEN s.decision = 'hide' THEN ${AI_ITEM_STATES.indexOf('hidden')}
  WHEN s.decision = 'none' THEN ${AI_ITEM_STATES.indexOf('passed')}
  WHEN s.decision = 'skipped' THEN ${AI_ITEM_STATES.indexOf('not_checked')}
  WHEN s.decision IN ('would_flag', 'would_hide') THEN ${AI_ITEM_STATES.indexOf('recorded')}
  WHEN s.handled_at IS NULL AND s.review_status = 'n/a' THEN ${AI_ITEM_STATES.indexOf('recorded')}
  WHEN s.handled_at IS NULL THEN ${AI_ITEM_STATES.indexOf('waiting')}
  ELSE ${AI_ITEM_STATES.indexOf('left_up')}
END`;

/** Whether the item is hidden now (signals alias s). */
export const hiddenSignalSql = `(${STATE_RANK_SQL} = ${AI_ITEM_STATES.indexOf('hidden')})`;

/** ORDER BY of a tab. Always ends with the id, so a page never repeats or skips a row of another. */
export function aiQueueOrder(f: Pick<AiQueueFilters, 'tab' | 'sort'>): string {
  const date = f.tab === 'history' ? 's.handled_at' : 's.created_at';
  const sort = f.sort ?? (f.tab === 'action' ? 'oldest' : 'newest');
  const dir = sort.endsWith('_desc') ? 'DESC' : 'ASC';
  const newest = `${date} DESC, s.id`;
  switch (sort) {
    case 'priority':
      return `s.priority DESC, ${date} ASC, s.id`;
    case 'confidence_asc':
    case 'confidence_desc':
      return `s.top_score IS NULL, s.top_score ${dir}, ${newest}`;
    case 'reason_asc':
    case 'reason_desc':
      return `s.top_category IS NULL, ${rankSql('s.top_category', AI_REASON_ORDER)} ${dir}, ${newest}`;
    case 'where_asc':
    case 'where_desc':
      return `${rankSql('s.surface', AI_WHERE_ORDER)} ${dir}, ${newest}`;
    case 'state_asc':
    case 'state_desc':
      return `state_rank ${dir}, ${newest}`;
    default:
      return `${date} ${sort === 'newest' ? 'DESC' : 'ASC'}, s.id`;
  }
}

interface Row {
  id: string;
  subject_type: ModerationSubjectType;
  subject_id: string;
  parent_id: string | null;
  surface: ModerationSurface;
  author_id: string | null;
  channel_id: string | null;
  language: string | null;
  top_category: string | null;
  top_score: number | null;
  decision: ModerationDecision;
  skip_reason: ModerationSkipReason | null;
  review_status: ModerationReviewStatus;
  priority: number;
  created_at: string;
  handled_action: AiQueueOutcome | null;
  handled_by_id: string | null;
  handled_by_email: string | null;
  handled_at: string | null;
  answered_by_signal: string | null;
  missed_category: string | null;
  state_rank: number;
  visibility_by: 'ai' | 'user' | null;
  found_json: string | null;
  checked_text: string | null;
  ai_reason: string | null;
}

const ROW_SQL = `SELECT s.id, s.subject_type, s.subject_id, s.parent_id, s.surface, s.author_id, s.channel_id, s.language, s.top_category, s.top_score, s.decision, s.skip_reason, s.review_status, s.priority, s.created_at, s.handled_action, s.handled_by_id, s.handled_by_email, s.handled_at, s.answered_by_signal, s.missed_category, s.found_json, s.checked_text,
  (SELECT a.reason FROM moderation_actions a WHERE a.signal_id = s.id AND a.actor_type = 'ai' AND a.reason IS NOT NULL LIMIT 1) AS ai_reason,
  ${STATE_RANK_SQL} AS state_rank, ${VISIBILITY_SQL('actor_type')} AS visibility_by`;

/** Where a signal's row leads in the admin. */
export function aiLink(r: Pick<Row, 'subject_type' | 'subject_id' | 'parent_id' | 'channel_id'>): AdminQueueLink | null {
  switch (r.subject_type) {
    case 'video':
      return { kind: 'video', id: r.subject_id };
    case 'comment':
      return { kind: 'comment', id: r.subject_id, parentId: r.parent_id };
    case 'post':
      return { kind: 'post', id: r.subject_id, parentId: r.channel_id };
    case 'post_comment':
      // Post comments have no admin page: the post they are on
      return r.parent_id ? { kind: 'post', id: r.parent_id, parentId: r.channel_id } : null;
    case 'live_chat':
      // Chat messages and streams have no admin page: the channel the stream is on
      return r.channel_id ? { kind: 'channel', id: r.channel_id } : null;
    default:
      return null;
  }
}

/** What the item is on, with its name. */
function placeOf(r: Row, names: Awaited<ReturnType<typeof resolveNames>>): AiQueuePlace | null {
  const channel = (): AiQueuePlace | null => (r.channel_id ? { kind: 'channel', id: r.channel_id, name: names.channels.get(r.channel_id) ?? null, link: { kind: 'channel', id: r.channel_id } } : null);
  const videoId = r.subject_type === 'video' ? r.subject_id : r.subject_type === 'comment' ? r.parent_id : null;
  if (videoId) return { kind: 'video', id: videoId, name: names.videos.get(videoId) ?? null, link: { kind: 'video', id: videoId } };
  if (r.subject_type === 'post_comment' && r.parent_id) return { kind: 'post', id: r.parent_id, name: names.posts.get(r.parent_id) ?? null, link: { kind: 'post', id: r.parent_id, parentId: r.channel_id } };
  return channel();
}

/** The text of a comment on a post, which no index has: read from where it is stored, for the rows of one page only. */
export type PostCommentText = (postId: string, commentId: string) => Promise<string | null>;

async function postCommentTexts(rows: Row[], read: PostCommentText | undefined): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!read) return out;
  await Promise.all(
    rows.map(async (r) => {
      if (r.subject_type !== 'post_comment' || !r.parent_id) return;
      try {
        const text = clip(await read(r.parent_id, r.subject_id));
        if (text) out.set(r.subject_id, text);
      } catch (error) {
        logger.warn('[Queues] Text of a post comment unavailable', { id: r.subject_id, error: error instanceof Error ? error.message : String(error) });
      }
    }),
  );
  return out;
}

async function toItems(search: D1Database | undefined, rows: Row[], postComment?: PostCommentText): Promise<AiQueueItem[]> {
  const [names, postComments] = await Promise.all([
    resolveNames(search, {
      profiles: rows.flatMap((r) => [r.author_id, r.handled_by_id]),
      channels: rows.map((r) => r.channel_id),
      videos: rows.map((r) => (r.subject_type === 'video' ? r.subject_id : r.subject_type === 'comment' ? r.parent_id : null)),
      comments: rows.filter((r) => r.subject_type === 'comment').map((r) => r.subject_id),
      posts: rows.map((r) => (r.subject_type === 'post' ? r.subject_id : r.subject_type === 'post_comment' ? r.parent_id : null)),
      chats: rows.filter((r) => r.subject_type === 'live_chat').map((r) => r.subject_id),
    }),
    postCommentTexts(rows, postComment),
  ]);
  const labels: Record<ModerationSubjectType, Map<string, string>> = { video: names.videos, comment: names.comments, post: names.posts, live_chat: names.chats, post_comment: postComments };
  return rows.map((r): AiQueueItem => {
    const state: AiItemState = AI_ITEM_STATES[r.state_rank] ?? 'waiting';
    const label = labels[r.subject_type]?.get(r.subject_id) ?? null;
    const found = aiFound(r.found_json).find((f) => f.category === r.top_category);
    return {
      id: r.id,
      surface: r.surface,
      subjectType: r.subject_type,
      subjectId: r.subject_id,
      subjectLabel: label,
      subjectLabelClipped: isClipped(label),
      quote: found?.quote ?? null,
      field: found?.field ?? null,
      rationale: found?.rationale ?? r.ai_reason,
      checkedText: r.checked_text,
      link: aiLink(r),
      place: placeOf(r, names),
      author: personOf(r.author_id, names.profiles),
      channel: r.channel_id ? { id: r.channel_id, name: names.channels.get(r.channel_id) ?? null } : null,
      category: r.top_category,
      score: r.top_score,
      decision: r.decision,
      skipReason: r.skip_reason,
      answeredBefore: !!r.answered_by_signal,
      missedCategory: r.missed_category,
      reviewStatus: r.review_status,
      state,
      hiddenBy: state !== 'hidden' ? null : r.visibility_by === 'user' ? 'person' : 'ai',
      canHide: r.subject_type === 'live_chat' || ((r.subject_type === 'comment' || r.subject_type === 'post_comment') && !!r.parent_id),
      priority: r.priority,
      language: r.language,
      createdAt: r.created_at,
      handled: r.handled_at && r.handled_action ? { outcome: r.handled_action, by: personOf(r.handled_by_id, names.profiles, r.handled_by_email), at: r.handled_at } : null,
    };
  });
}

export async function listAiQueue(db: D1Database, search: D1Database | undefined, f: AiQueueFilters, postComment?: PostCommentText): Promise<AiQueuePage> {
  const matches = f.q && f.q.trim() ? { ids: await matchIds(search, f.q), categories: categoriesMatching(f.q) } : undefined;
  const { rows, counts, more } = await pageAndCounts<Row, AiQueueTab>(db, {
    select: ROW_SQL,
    from: 'moderation_signals s',
    order: aiQueueOrder(f),
    tab: f.tab,
    tabs: aiQueueWhere(f, matches),
    limit: f.limit,
    offset: f.offset,
    countUpTo: AI_QUEUE_COUNT_LIMIT,
  });
  return { tab: f.tab, items: await toItems(search, rows, postComment), total: more.includes(f.tab) ? null : counts[f.tab], counts, more, limit: f.limit, offset: f.offset };
}

/** One check as its row in the queue. The caller has made sure that the reader may see it (maySeeSignal). */
export async function aiQueueItem(db: D1Database, search: D1Database | undefined, id: string): Promise<AiQueueItem | null> {
  const row = await db.prepare(`${ROW_SQL} FROM moderation_signals s WHERE s.id = ?`).bind(id).first<Row>();
  return row ? (await toItems(search, [row]))[0]! : null;
}

/** The same for several, by id. The caller has made sure that the reader may see them. */
export async function aiQueueItems(db: D1Database, search: D1Database | undefined, ids: string[], postComment?: PostCommentText): Promise<Map<string, AiQueueItem>> {
  if (ids.length === 0) return new Map();
  const { results } = await db.prepare(`${ROW_SQL} FROM moderation_signals s WHERE s.id IN (SELECT value FROM json_each(?))`).bind(JSON.stringify(ids)).all<Row>();
  return new Map((await toItems(search, results ?? [], postComment)).map((item) => [item.id, item]));
}

/** How much was checked in the last days, without what the reader may not see. */
export async function aiQueueSummary(db: D1Database, withheld: boolean, now = new Date()): Promise<AiQueueSummary> {
  const since = new Date(now.getTime() - AI_SUMMARY_DAYS * 86_400_000).toISOString();
  const shown = withheld ? ` AND ${noCaseAboutSignalSql('s')}` : '';
  const [counts, last] = await db.batch([
    db
      .prepare(
        `SELECT COUNT(*) AS n, SUM(CASE WHEN s.decision = 'none' THEN 1 ELSE 0 END) AS passed, SUM(CASE WHEN s.decision = 'skipped' THEN 1 ELSE 0 END) AS skipped
         FROM moderation_signals s WHERE s.created_at >= ?${shown}`,
      )
      .bind(since),
    db.prepare(`SELECT s.created_at AS at FROM moderation_signals s WHERE s.decision <> 'skipped'${shown} ORDER BY s.created_at DESC LIMIT 1`),
  ]);
  const c = (counts as { results?: { n: number; passed: number | null; skipped: number | null }[] }).results?.[0];
  const notChecked = Number(c?.skipped ?? 0);
  const checked = Number(c?.n ?? 0) - notChecked;
  const passed = Number(c?.passed ?? 0);
  return { days: AI_SUMMARY_DAYS, checked, passed, found: checked - passed, notChecked, lastCheckedAt: (last as { results?: { at: string }[] }).results?.[0]?.at ?? null };
}
