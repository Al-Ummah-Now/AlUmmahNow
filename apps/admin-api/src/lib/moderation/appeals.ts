/**
 * Appeals against a text decision (docs/specs/EPIC-28-PLAN.md §6): the author of a hidden comment or live chat message asks
 * for a person to look again. Upheld, it stays hidden; overturned, it is shown again. Each is written to moderation_actions.
 *
 * An appeal about something under a takedown is in no list, count or answer of someone who is no super admin.
 */
import type { AppealOutcome, AppealQueueItem } from '@al-ummah/shared-types';
import { setCommentHidden, type D1Like, type PostCommentVisibility, type R2Like, type Reviewer } from '../aiModeration';
import { noCaseAboutAppealSql } from '../csam';
import { aiQueueItems, type PostCommentText } from '../queue/ai-queue';
import { add, addDateRange, pageAndCounts, personOf, where, type QueueFilters, type Where } from '../queue/common';
import { resolveNames } from '../queue/names';
import type { D1Database } from '../types';

export interface AppealFilters extends Omit<QueueFilters, 'q' | 'assignee' | 'category'> {
  /** The reader is no super admin: nothing under a takedown */
  withheld: boolean;
}

interface Row {
  id: string;
  signal_id: string | null;
  subject_type: string;
  subject_id: string;
  user_id: string;
  message: string | null;
  status: 'open' | AppealOutcome;
  reviewer_id: string | null;
  resolved_at: string | null;
  created_at: string;
}
const ROW_SQL = 'SELECT a.id, a.signal_id, a.subject_type, a.subject_id, a.user_id, a.message, a.status, a.reviewer_id, a.resolved_at, a.created_at';

function tabsOf(f: AppealFilters): Record<QueueFilters['tab'], Where> {
  const base = () => {
    const w = where();
    if (f.withheld) add(w, noCaseAboutAppealSql('a'));
    if (f.type) add(w, 'EXISTS (SELECT 1 FROM moderation_signals s WHERE s.id = a.signal_id AND s.surface = ?)', f.type);
    return w;
  };
  const action = addDateRange(add(base(), "a.status = 'open'"), 'a.created_at', f.from, f.to);
  const history = addDateRange(add(base(), "a.status IN ('upheld', 'overturned')"), 'a.resolved_at', f.from, f.to);
  if (f.actor) add(history, 'a.reviewer_id = ?', f.actor);
  if (f.outcome) add(history, 'a.status = ?', f.outcome);
  return { action, history };
}

async function toItems(db: D1Database, search: D1Database | undefined, rows: Row[], postComment?: PostCommentText): Promise<AppealQueueItem[]> {
  const [names, items] = await Promise.all([
    resolveNames(search, { profiles: rows.flatMap((r) => [r.user_id, r.reviewer_id]) }),
    aiQueueItems(db, search, rows.flatMap((r) => (r.signal_id ? [r.signal_id] : [])), postComment),
  ]);
  return rows.map((r) => ({
    id: r.id,
    message: r.message,
    author: personOf(r.user_id, names.profiles),
    createdAt: r.created_at,
    item: (r.signal_id && items.get(r.signal_id)) || null,
    handled: r.status !== 'open' && r.resolved_at ? { outcome: r.status, by: personOf(r.reviewer_id, names.profiles), at: r.resolved_at } : null,
  }));
}

export async function listAppeals(db: D1Database, search: D1Database | undefined, f: AppealFilters, postComment?: PostCommentText) {
  const date = f.tab === 'history' ? 'a.resolved_at' : 'a.created_at';
  const newest = (f.sort ?? (f.tab === 'history' ? 'newest' : 'oldest')) === 'newest';
  const { rows, counts } = await pageAndCounts<Row>(db, {
    select: ROW_SQL,
    from: 'moderation_appeals a',
    order: `${date} ${newest ? 'DESC' : 'ASC'}, a.id`,
    tab: f.tab,
    tabs: tabsOf(f),
    limit: f.limit,
    offset: f.offset,
  });
  return { tab: f.tab, items: await toItems(db, search, rows, postComment), total: counts[f.tab], counts, limit: f.limit, offset: f.offset };
}

const readRow = (db: D1Database, id: string, superAdmin: boolean) =>
  db.prepare(`${ROW_SQL} FROM moderation_appeals a WHERE a.id = ?${superAdmin ? '' : ` AND ${noCaseAboutAppealSql('a')}`}`).bind(id).first<Row>();

/** Null when there is none, or it is about something under a takedown and the reader is no super admin. */
export async function getAppeal(db: D1Database, search: D1Database | undefined, id: string, superAdmin: boolean, postComment?: PostCommentText): Promise<AppealQueueItem | null> {
  const row = await readRow(db, id, superAdmin);
  return row ? (await toItems(db, search, [row], postComment))[0]! : null;
}

export type AppealProblem = 'not_found' | 'already_decided' | 'different_reviewer' | 'unsupported';

export interface AppealDecision {
  id: string;
  outcome: AppealOutcome;
  note?: string | undefined;
  reviewer: Exclude<Reviewer, string>;
  superAdmin: boolean;
}

/**
 * Whether this person has taken the item away by hand: from the AI moderation queue, or by acting on a report about it.
 * Every report outcome counts apart from the two that leave the item up, so a new outcome is covered from its first day.
 */
async function hidItself(db: D1Database, row: Pick<Row, 'subject_type' | 'subject_id'>, userId: string): Promise<boolean> {
  const found = await db
    .prepare(
      `SELECT EXISTS (SELECT 1 FROM moderation_actions WHERE subject_type = ?1 AND subject_id = ?2 AND action = 'hide' AND actor_type = 'user' AND actor_id = ?3)
        OR EXISTS (SELECT 1 FROM reports WHERE entity_type = ?1 AND entity_id = ?2 AND action NOT IN ('warning', 'dismissed') AND moderator_id = ?3) AS hid`,
    )
    .bind(row.subject_type, row.subject_id, userId)
    .first<{ hid: number }>();
  return found?.hid === 1;
}

/**
 * Decides an open appeal. Nobody decides on their own appeal, or on one against their own hiding of the item. Overturned, the item is shown
 * again first: when that fails nothing is recorded, so the appeal is still waiting. An item its author has deleted since
 * has nothing to show, and the appeal closes all the same (`restored` false).
 */
export async function decideAppeal(
  db: D1Database,
  videos: R2Like,
  d: AppealDecision,
  chat: Parameters<typeof setCommentHidden>[7],
  onPost: PostCommentVisibility | undefined,
  now = new Date(),
): Promise<{ ok: true; restored: boolean } | { ok: false; error: AppealProblem }> {
  const like = db as unknown as D1Like;
  const row = await readRow(db, d.id, d.superAdmin);
  if (!row) return { ok: false, error: 'not_found' };
  if (row.status !== 'open') return { ok: false, error: 'already_decided' };
  if (row.user_id === d.reviewer.id || (await hidItself(db, row, d.reviewer.id))) return { ok: false, error: 'different_reviewer' };

  const setHidden = (hidden: boolean) => setCommentHidden(like, videos, row.signal_id!, hidden, d.reviewer, d.note, now, chat, onPost);
  let restored = false;
  if (d.outcome === 'overturned') {
    if (!row.signal_id) return { ok: false, error: 'unsupported' };
    const shown = await setHidden(false);
    if ('error' in shown && shown.error !== 'subject_missing') return { ok: false, error: 'unsupported' };
    restored = 'changed' in shown && shown.changed;
  }

  const iso = now.toISOString();
  const { results } = await db
    .prepare("UPDATE moderation_appeals SET status = ?, reviewer_id = ?, resolved_at = ? WHERE id = ? AND status = 'open' RETURNING id")
    .bind(d.outcome, d.reviewer.id, iso, d.id)
    .all<{ id: string }>();
  if (!results?.length) {
    // Someone else decided it in between: theirs stands, so what was shown for this one is hidden again
    const other = await readRow(db, d.id, true);
    if (restored && other?.status === 'upheld') await setHidden(true);
    return { ok: false, error: 'already_decided' };
  }
  await db
    .prepare(
      `INSERT INTO moderation_actions (id, signal_id, subject_type, subject_id, action, actor_type, actor_id, reason, details_json, created_at)
       SELECT ?, a.signal_id, a.subject_type, a.subject_id, ?, 'user', ?, ?, ?, ? FROM moderation_appeals a WHERE a.id = ?`,
    )
    .bind(crypto.randomUUID(), `appeal_${d.outcome}`, d.reviewer.id, d.note ?? null, JSON.stringify({ appealId: d.id, restored }), iso, d.id)
    .run();
  return { ok: true, restored };
}
