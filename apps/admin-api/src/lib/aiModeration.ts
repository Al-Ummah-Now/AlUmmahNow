/**
 * AI moderation review (Epic 28, docs/specs/EPIC-28-PLAN.md §5).
 *
 * Plain functions over D1 + R2 so they are unit tested without the Workers runtime.
 * Rules: nothing is ever deleted; hide sets a reversible `held` status on a video comment
 * (marked `heldBy: 'moderation'` so restore only undoes moderation holds); every action is
 * written to moderation_actions with the reviewer's id.
 */
import { noCaseAboutSignalSql } from './csam';
import { updateJson } from './r2Cas';
import {
  AI_HIDEABLE_CATEGORIES,
  DEFAULT_LIVE_CHAT_SHARE,
  LLAMA_GUARD_CATEGORIES,
  MODERATION_EXTENSION_CATEGORIES,
  type AiMissedCategory,
  type AiModerationConfig,
  type ModerationCategory,
  type ModerationCategoryPolicy,
  type ModerationSignal,
} from '@al-ummah/shared-types';
import { applyModerationHold, DEFAULT_MODERATION_DAILY_NEURON_CAP, isInternalVideoKey, neuronCapProblem, policyInForce, REVIEW_LIMIT_SUGGESTED_MAX, shownPostCommentText, shownPostContent, storedNeuronCap } from '@al-ummah/shared-types';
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

export interface R2Like {
  get(key: string): Promise<{ text(): Promise<string>; etag: string } | null>;
  put(key: string, value: string, options?: unknown): Promise<unknown>;
}

export const ALL_CATEGORIES: readonly string[] = [...Object.keys(LLAMA_GUARD_CATEGORIES), ...MODERATION_EXTENSION_CATEGORIES];

// ---------- signals ----------

export interface SignalFilters {
  review_status?: string | undefined;
  decision?: string | undefined;
  surface?: string | undefined;
  language?: string | undefined;
  category?: string | undefined;
  limit?: number | undefined;
  offset?: number | undefined;
}

type SignalRow = Omit<ModerationSignal, 'categories'> & { categories_json: string; text_hash?: string | null; found_json?: string | null; checked_text?: string | null; review_bulk?: number };

export function parseScores(json: string | null): Record<string, number> {
  try {
    return JSON.parse(json || '{}') as Record<string, number>;
  } catch {
    return {};
  }
}

function toSignal(row: SignalRow): ModerationSignal {
  // The hash is for the repeat check only (processor moderation/answers.ts); it leaves with no answer. The words are in the row (AiQueueItem)
  const { categories_json, text_hash: _hash, found_json: _found, checked_text: _text, review_bulk: _bulk, ...rest } = row;
  return { ...rest, categories: parseScores(categories_json) };
}

export async function listSignals(db: D1Like, filters: SignalFilters, withheld = false) {
  // Items under a takedown are for super admins
  const where: string[] = withheld ? [noCaseAboutSignalSql('s')] : [];
  const params: unknown[] = [];
  const add = (column: string, value: string | undefined) => {
    if (value) {
      where.push(`${column} = ?`);
      params.push(value);
    }
  };
  add('review_status', filters.review_status);
  add('decision', filters.decision);
  add('surface', filters.surface);
  add('language', filters.language);
  add('top_category', filters.category);
  const clause = where.length ? ` WHERE ${where.join(' AND ')}` : '';
  const limit = pageLimit(filters.limit, 50);
  const offset = Math.max(Number(filters.offset) || 0, 0);

  const rows = await db
    .prepare(`SELECT s.* FROM moderation_signals s${clause} ORDER BY priority DESC, created_at DESC LIMIT ? OFFSET ?`)
    .bind(...params, limit, offset)
    .all<SignalRow>();
  const count = await db.prepare(`SELECT COUNT(*) AS count FROM moderation_signals s${clause}`).bind(...params).first<{ count: number }>();
  return { signals: (rows.results ?? []).map(toSignal), total: Number(count?.count ?? 0), limit, offset };
}

/** The signal, unless what it is about (or on) is under a takedown and the reader is no super admin. */
export async function maySeeSignal(db: D1Like, id: string, superAdmin: boolean): Promise<boolean> {
  if (superAdmin) return true;
  return !!(await db.prepare(`SELECT 1 AS x FROM moderation_signals s WHERE s.id = ? AND ${noCaseAboutSignalSql('s')}`).bind(id).first<{ x: number }>());
}

export async function getSignal(db: D1Like, id: string) {
  const row = await db.prepare('SELECT * FROM moderation_signals WHERE id = ?').bind(id).first<SignalRow>();
  if (!row) return null;
  const actions = await db
    .prepare('SELECT * FROM moderation_actions WHERE subject_type = ? AND subject_id = ? ORDER BY created_at DESC LIMIT 50')
    .bind(row.subject_type, row.subject_id)
    .all();
  return { signal: toSignal(row), actions: actions.results ?? [] };
}

export interface ActionInput {
  signalId?: string | null;
  subjectType?: string | null;
  subjectId?: string | null;
  action: string;
  actorId: string;
  reason?: string | null | undefined;
  details?: unknown;
}

function actionStatement(db: D1Like, input: ActionInput, now: string) {
  return db
    .prepare(
      `INSERT INTO moderation_actions (id, signal_id, subject_type, subject_id, action, actor_type, actor_id, reason, details_json, created_at)
       VALUES (?, ?, ?, ?, ?, 'user', ?, ?, ?, ?)`
    )
    .bind(
      crypto.randomUUID(),
      input.signalId ?? null,
      input.subjectType ?? null,
      input.subjectId ?? null,
      input.action,
      input.actorId,
      input.reason ?? null,
      input.details === undefined ? null : JSON.stringify(input.details),
      now
    );
}

/**
 * A hide or restore of a comment made from its report, not from a check of it: the AI moderation list tells how an item
 * stands from these rows, and an appeal is not decided by who hid the item.
 */
export async function recordCommentVisibility(db: D1Like, p: { on: 'video' | 'post'; commentId: string; hidden: boolean; actorId: string; reason: string | null }, now = new Date()): Promise<void> {
  await db.batch([
    actionStatement(
      db,
      { subjectType: p.on === 'post' ? 'post_comment' : 'comment', subjectId: p.commentId, action: p.hidden ? 'hide' : 'restore', actorId: p.actorId, reason: p.reason ?? undefined, details: { source: 'report' } },
      now.toISOString()
    ),
  ]);
}

/** The reviewer: an id, or the id and email (the email names them on the History tab when no profile does). */
export type Reviewer = string | { id: string; email?: string | null | undefined };
const reviewerOf = (r: Reviewer) => (typeof r === 'string' ? { id: r, email: null } : { id: r.id, email: r.email ?? null });

/** Records the reviewer's latest decision on the signal: it moves to the History tab (docs/admin/QUEUES.md). */
function handledStatement(db: D1Like, signalId: string, action: 'agree' | 'disagree' | 'hide' | 'restore' | 'missed', reviewer: Reviewer, iso: string) {
  const r = reviewerOf(reviewer);
  return db
    .prepare('UPDATE moderation_signals SET handled_action = ?, handled_by_id = ?, handled_by_email = ?, handled_at = ? WHERE id = ?')
    .bind(action, r.id, r.email, iso, signalId);
}

export type AiVerdict = 'agree' | 'disagree';

/**
 * Whether a check takes this answer. One that passed said nothing that could be right or wrong (what it missed has its own
 * way, markMissed), and one that did not run can only be marked as looked at.
 */
export const takesAnswer = (decision: string, verdict: AiVerdict) => decision !== 'none' && (decision !== 'skipped' || verdict === 'agree');

/** Why this answer cannot be given, before anything is changed for it. */
export async function answerProblem(db: D1Like, id: string, verdict: AiVerdict): Promise<'not_found' | 'not_flagged' | null> {
  const row = await db.prepare('SELECT decision FROM moderation_signals WHERE id = ?').bind(id).first<{ decision: string }>();
  if (!row) return 'not_found';
  return takesAnswer(row.decision, verdict) ? null : 'not_flagged';
}

/** What a person or the AI last did to the item itself: whether it stays shown or hidden when an answer is taken back; null: nothing was done */
const STAYS_SQL = `(SELECT CASE a.action WHEN 'hide' THEN 'hidden' ELSE 'shown' END FROM moderation_actions a WHERE a.subject_type = s.subject_type AND a.subject_id = s.subject_id AND a.action IN ('hide', 'restore') ORDER BY a.created_at DESC, a.rowid DESC LIMIT 1)`;

/**
 * Feedback label (spec §6): the reviewer agrees or disagrees with the AI; `null` takes the answer back, and changes nothing
 * about the item. `bulk`: given for several at once, which says less. Null when there is no such check to answer (answerProblem).
 */
export async function reviewSignal(db: D1Like, id: string, verdict: AiVerdict | null, reviewer: Reviewer, note?: string, now = new Date(), bulk = false) {
  const reviewerId = reviewerOf(reviewer).id;
  const row = await db
    .prepare(`SELECT s.subject_type, s.subject_id, s.decision, s.top_category, s.reviewer_decision, ${STAYS_SQL} AS stays FROM moderation_signals s WHERE s.id = ?`)
    .bind(id)
    .first<{ subject_type: string; subject_id: string; decision: string; top_category: string | null; reviewer_decision: string | null; stays: 'shown' | 'hidden' | null }>();
  if (!row || !takesAnswer(row.decision, verdict ?? 'agree')) return null;
  const iso = now.toISOString();
  const action = (name: string, details?: unknown) => actionStatement(db, { signalId: id, subjectType: row.subject_type, subjectId: row.subject_id, action: name, actorId: reviewerId, reason: note, details }, iso);
  if (verdict === null) {
    if (!row.reviewer_decision) return { id, review_status: 'pending', stays: row.stays, category: row.top_category };
    await db.batch([
      db
        .prepare("UPDATE moderation_signals SET review_status = 'pending', reviewer_id = NULL, reviewer_decision = NULL, reviewed_at = NULL, review_bulk = 0, handled_action = NULL, handled_by_id = NULL, handled_by_email = NULL, handled_at = NULL WHERE id = ?")
        .bind(id),
      action('answer_undone', { was: row.reviewer_decision }),
    ]);
    return { id, review_status: 'pending', stays: row.stays, category: row.top_category };
  }
  const status = verdict === 'agree' ? 'agreed' : 'disagreed';
  await db.batch([
    db
      .prepare('UPDATE moderation_signals SET review_status = ?, reviewer_id = ?, reviewer_decision = ?, reviewed_at = ?, review_bulk = ? WHERE id = ?')
      .bind(status, reviewerId, verdict, iso, bulk ? 1 : 0, id),
    action(verdict, bulk ? { bulk } : undefined),
    handledStatement(db, id, verdict, reviewer, iso),
  ]);
  return { id, review_status: status, stays: row.stays, category: row.top_category };
}

/**
 * A person says what the AI missed in a text it let through, or takes that back (`category` null). Only on a check that
 * passed. It is counted next to the category's answers, and the same text is no longer taken for fine. `reviewed_at` keeps
 * when it was said: a later hide or restore of the item changes handled_at only.
 */
export async function markMissed(db: D1Like, id: string, category: AiMissedCategory | null, reviewer: Reviewer, note?: string, now = new Date()): Promise<{ ok: true } | { ok: false; error: 'not_found' | 'not_passed' }> {
  const row = await db
    .prepare('SELECT id, subject_type, subject_id, decision, missed_category, handled_action FROM moderation_signals WHERE id = ?')
    .bind(id)
    .first<{ id: string; subject_type: string; subject_id: string; decision: string; missed_category: string | null; handled_action: string | null }>();
  if (!row) return { ok: false, error: 'not_found' };
  if (row.decision !== 'none') return { ok: false, error: 'not_passed' };
  const iso = now.toISOString();
  const statements = [
    db.prepare('UPDATE moderation_signals SET missed_category = ?, reviewed_at = ? WHERE id = ?').bind(category, category ? iso : null, id),
    actionStatement(
      db,
      { signalId: id, subjectType: row.subject_type, subjectId: row.subject_id, action: category ? 'missed' : 'missed_undone', actorId: reviewerOf(reviewer).id, reason: note, details: { category: category ?? row.missed_category } },
      iso
    ),
  ];
  if (category) statements.push(handledStatement(db, id, 'missed', reviewer, iso));
  // Taken back: nobody has said anything about it. A hide or restore made since stays on record.
  else if (row.handled_action === 'missed') statements.push(db.prepare('UPDATE moderation_signals SET handled_action = NULL, handled_by_id = NULL, handled_by_email = NULL, handled_at = NULL WHERE id = ?').bind(id));
  await db.batch(statements);
  return { ok: true };
}

// ---------- subject content (live from R2, never from D1) ----------

interface StoredComment {
  id: string;
  text?: string;
  userId?: string;
  status?: string;
  heldBy?: string;
  isDeleted?: boolean;
  replies?: StoredComment[];
}

function findComment(list: StoredComment[], id: string): StoredComment | null {
  for (const comment of list) {
    if (comment.id === id) return comment;
    const reply = (comment.replies ?? []).find((r) => r.id === id);
    if (reply) return reply;
  }
  return null;
}

async function readJson<T>(bucket: R2Like | undefined, key: string): Promise<T | null> {
  if (!bucket) return null;
  const object = await bucket.get(key);
  if (!object) return null;
  return JSON.parse(await object.text()) as T;
}

/** A video's record; a key of the bucket that is not a video's is none. */
const readVideo = async <T>(videos: R2Like, id: string): Promise<T | null> => (isInternalVideoKey(id) ? null : readJson<T>(videos, id));

export interface SubjectContent {
  available: boolean;
  text: string | null;
  hidden: boolean;
  hiddenByModeration: boolean;
  /** Whether hide/restore is supported for this subject (comments and live chat messages). */
  canHide: boolean;
}

interface StoredPostComment {
  content?: string;
  status?: string;
  heldBy?: string;
  isDeleted?: boolean;
  deletedAt?: string | null;
}

/** A comment on a post, or a reply (found through its parent's pointer, as api-videos locatePostComment does). */
async function readPostComment(posts: R2Like | undefined, postId: string, commentId: string): Promise<StoredPostComment | null> {
  const top = await readJson<StoredPostComment>(posts, `comments/${postId}/top-level/${commentId}.json`);
  if (top) return top;
  const parent = (await readJson<{ parentCommentId?: string }>(posts, `comments/${postId}/reply-parents/${commentId}.json`))?.parentCommentId;
  return parent ? readJson<StoredPostComment>(posts, `comments/${postId}/replies/${parent}/${commentId}.json`) : null;
}

/** The text of a comment on a post, from where it is stored; null when the comment is gone. */
export async function postCommentText(posts: R2Like | undefined, postId: string, commentId: string): Promise<string | null> {
  const comment = await readPostComment(posts, postId, commentId);
  return comment ? shownPostCommentText(comment.content) : null;
}

/** Hides or shows again a comment on a post, which api-videos owns; `hidden` false lifts only moderation's hold. */
export type PostCommentVisibility = (postId: string, commentId: string, hidden: boolean) => Promise<{ found: boolean; changed: boolean }>;

export async function getSubjectContent(
  buckets: { videos: R2Like; community_posts?: R2Like | undefined },
  signal: Pick<ModerationSignal, 'subject_type' | 'subject_id' | 'parent_id' | 'channel_id'>,
  /** Live chat messages live in api-videos' D1 (reportMeta.ts lookupMany) */
  chat?: (id: string) => Promise<{ title: string | null; isHidden: boolean | null } | null>,
): Promise<SubjectContent> {
  const none: SubjectContent = { available: false, text: null, hidden: false, hiddenByModeration: false, canHide: false };
  if (signal.subject_type === 'comment' && signal.parent_id) {
    const video = await readVideo<{ comments?: StoredComment[] }>(buckets.videos, signal.parent_id);
    const comment = video ? findComment(video.comments ?? [], signal.subject_id) : null;
    if (!comment) return { ...none, canHide: true };
    return { available: true, text: comment.text ?? null, hidden: comment.status === 'held', hiddenByModeration: comment.isDeleted !== true && comment.heldBy === 'moderation', canHide: true };
  }
  if (signal.subject_type === 'live_chat') {
    const message = chat ? await chat(signal.subject_id) : null;
    if (!message) return { ...none, canHide: true };
    return { available: true, text: message.title, hidden: message.isHidden === true, hiddenByModeration: message.isHidden === true, canHide: true };
  }
  if (signal.subject_type === 'video') {
    const video = await readVideo<{ title?: string; description?: string; tags?: string[] }>(buckets.videos, signal.subject_id);
    if (!video) return none;
    return { ...none, available: true, text: [video.title, video.description, (video.tags ?? []).join(' ')].filter(Boolean).join('\n') };
  }
  if (signal.subject_type === 'post' && signal.channel_id) {
    const post = await readJson<{ type?: string; content?: string }>(buckets.community_posts, `posts/${signal.channel_id}/${signal.subject_id}.json`);
    return post ? { ...none, available: true, text: typeof post.content === 'string' ? shownPostContent(post.type, post.content) : null } : none;
  }
  if (signal.subject_type === 'post_comment' && signal.parent_id) {
    const comment = await readPostComment(buckets.community_posts, signal.parent_id, signal.subject_id);
    if (!comment) return none;
    const deleted = comment.isDeleted === true || !!comment.deletedAt;
    return { available: true, text: shownPostCommentText(comment.content), hidden: comment.status === 'held', hiddenByModeration: !deleted && comment.heldBy === 'moderation', canHide: !deleted };
  }
  return none;
}

/**
 * Reviewer hide/restore of a comment. Reversible: hide sets status 'held' with
 * heldBy 'moderation'; restore clears it only when moderation set it (a creator's own
 * "hold for approval" is left alone).
 */
export async function setCommentHidden(
  db: D1Like,
  videos: R2Like,
  signalId: string,
  hidden: boolean,
  reviewer: Reviewer,
  reason?: string,
  now = new Date(),
  /** Hides or restores a live chat message through api-videos */
  chat?: (id: string, action: 'removed' | 'restored') => Promise<{ found: boolean; changed: boolean }>,
  /** Hides or shows again a comment on a post through api-videos */
  postComment?: PostCommentVisibility,
): Promise<{ ok: true; changed: boolean } | { ok: false; error: 'not_found' | 'unsupported' | 'subject_missing' }> {
  const row = await db
    .prepare('SELECT id, subject_type, subject_id, parent_id FROM moderation_signals WHERE id = ?')
    .bind(signalId)
    .first<{ id: string; subject_type: string; subject_id: string; parent_id: string | null }>();
  if (!row) return { ok: false, error: 'not_found' };
  const isChat = row.subject_type === 'live_chat' && !!chat;
  const onPost = row.subject_type === 'post_comment' && !!row.parent_id && !!postComment;
  if (!isChat && !onPost && (row.subject_type !== 'comment' || !row.parent_id)) return { ok: false, error: 'unsupported' };

  // Conditional write on the current video (SCALABILITY-AUDIT AA-2): a comment
  // posted or an edit made meanwhile is kept, and cannot undo the hide.
  let missing = false;
  let changed = false;
  if (isChat || onPost) {
    const done = await (isChat ? chat!(row.subject_id, hidden ? 'removed' : 'restored') : postComment!(row.parent_id!, row.subject_id, hidden));
    if (!done.found) return { ok: false, error: 'subject_missing' };
    changed = done.changed;
  } else {
    if (isInternalVideoKey(row.parent_id)) return { ok: false, error: 'subject_missing' };
    const result = await updateJson<{ comments?: StoredComment[] } & Record<string, unknown>>(videos, row.parent_id!, (video) => {
      // The same hold the processor's AI auto-hide applies (shared-types applyModerationHold)
      const outcome = video ? applyModerationHold(video.comments ?? [], row.subject_id, hidden) : 'missing';
      missing = outcome === 'missing';
      changed = outcome === true;
      return changed ? video! : undefined;
    });
    if (missing || !result) return { ok: false, error: 'subject_missing' };
  }

  const iso = now.toISOString();
  await db.batch([
    actionStatement(
      db,
      { signalId, subjectType: row.subject_type, subjectId: row.subject_id, action: hidden ? 'hide' : 'restore', actorId: reviewerOf(reviewer).id, reason, details: { changed } },
      iso
    ),
    handledStatement(db, signalId, hidden ? 'hide' : 'restore', reviewer, iso),
  ]);
  return { ok: true, changed };
}

// ---------- config ----------

export async function readConfig(db: D1Like): Promise<AiModerationConfig & { updatedAt: string | null; updatedBy: string | null }> {
  const rows = await db.prepare('SELECT key, value, updated_by, updated_at FROM moderation_config').all<{ key: string; value: string; updated_by: string | null; updated_at: string }>();
  const map = new Map((rows.results ?? []).map((r) => [r.key, r]));
  const parse = <T>(key: string): T | undefined => {
    const r = map.get(key);
    if (!r) return undefined;
    try {
      return JSON.parse(r.value) as T;
    } catch {
      return undefined;
    }
  };
  const latest = [...map.values()].sort((a, b) => (a.updated_at < b.updated_at ? 1 : -1))[0];
  const cap = parse<number>('daily_neuron_cap');
  const share = parse<number>('live_chat_share');
  return {
    enabled: parse<boolean>('enabled') === true,
    // One source (#1427): the admin's value, else the code default (no deploy-time copy)
    dailyNeuronCap: storedNeuronCap(cap) ?? DEFAULT_MODERATION_DAILY_NEURON_CAP,
    liveChatShare: typeof share === 'number' && share >= 0 && share <= 1 ? share : DEFAULT_LIVE_CHAT_SHARE,
    extensionsEnabled: parse<boolean>('extensions_enabled') === true,
    policies: parse<AiModerationConfig['policies']>('policies') ?? {},
    updatedAt: latest?.updated_at ?? null,
    updatedBy: latest?.updated_by ?? null,
  };
}

export interface ConfigPatch {
  enabled?: boolean | undefined;
  dailyNeuronCap?: number | undefined;
  /** Live chat's part of the daily cap, 0 to 1 (wiki E17-D4) */
  liveChatShare?: number | undefined;
  extensionsEnabled?: boolean | undefined;
  policies?: Record<string, Partial<ModerationCategoryPolicy>> | undefined;
}

/** Validates a config patch. Refuses `hide` outside spam/charity_scam (spec M2). */
export function validateConfigPatch(patch: ConfigPatch): string | null {
  if (patch.dailyNeuronCap !== undefined) {
    const problem = neuronCapProblem(patch.dailyNeuronCap);
    if (problem) return problem;
  }
  if (patch.liveChatShare !== undefined && (!Number.isFinite(patch.liveChatShare) || patch.liveChatShare < 0 || patch.liveChatShare > 1)) return 'liveChatShare must be between 0 and 1';
  for (const [category, policy] of Object.entries(patch.policies ?? {})) {
    if (!ALL_CATEGORIES.includes(category)) return `Unknown category: ${category}`;
    if (policy.threshold !== undefined && (typeof policy.threshold !== 'number' || policy.threshold < 0 || policy.threshold > 1)) return `${category}: threshold must be between 0 and 1`;
    if (policy.mode !== undefined && policy.mode !== 'shadow' && policy.mode !== 'enforce') return `${category}: mode must be shadow or enforce`;
    if (policy.action !== undefined && !['none', 'flag', 'hide'].includes(policy.action)) return `${category}: action must be none, flag or hide`;
    if (policy.action === 'hide' && !AI_HIDEABLE_CATEGORIES.includes(category as ModerationCategory)) return `${category}: only spam and charity_scam may be hidden automatically`;
    if (category === 'religious_authenticity' && policy.action === 'hide') return 'religious_authenticity is flag-only';
  }
  return null;
}

/** The first category whose limit this would raise above 0.90; null: none. A lower limit, and one that is already there, are always allowed. */
export function raisedTooHigh(patch: ConfigPatch, policies: AiModerationConfig['policies']): string | null {
  for (const [category, { threshold }] of Object.entries(patch.policies ?? {})) {
    if (threshold !== undefined && threshold > REVIEW_LIMIT_SUGGESTED_MAX && threshold > policyInForce(category as ModerationCategory, policies).threshold) return category;
  }
  return null;
}

export async function writeConfig(db: D1Like, patch: ConfigPatch, actorId: string, now = new Date()) {
  const iso = now.toISOString();
  const statements: D1StatementLike[] = [];
  const upsert = (key: string, value: unknown) =>
    statements.push(
      db
        .prepare('INSERT INTO moderation_config (key, value, updated_by, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = excluded.updated_at')
        .bind(key, JSON.stringify(value), actorId, iso)
    );
  if (patch.enabled !== undefined) upsert('enabled', patch.enabled);
  if (patch.dailyNeuronCap !== undefined) upsert('daily_neuron_cap', patch.dailyNeuronCap);
  if (patch.liveChatShare !== undefined) upsert('live_chat_share', patch.liveChatShare);
  if (patch.extensionsEnabled !== undefined) upsert('extensions_enabled', patch.extensionsEnabled);
  if (patch.policies !== undefined) {
    const current = await readConfig(db);
    const merged: Record<string, Partial<ModerationCategoryPolicy>> = { ...(current.policies as Record<string, Partial<ModerationCategoryPolicy>>) };
    for (const [category, policy] of Object.entries(patch.policies)) merged[category] = { ...merged[category], ...policy };
    upsert('policies', merged);
  }
  statements.push(actionStatement(db, { action: 'config_change', actorId, details: patch }, iso));
  await db.batch(statements);
}

// ---------- usage ----------

export async function readUsage(db: D1Like, days: number, now = new Date()) {
  const n = Math.min(Math.max(Math.floor(days) || 30, 1), 90);
  const since = new Date(now.getTime() - (n - 1) * 86_400_000).toISOString().slice(0, 10);
  const rows = await db
    .prepare('SELECT day, model, calls, input_tokens, output_tokens, neurons, usd FROM ai_usage_daily WHERE feature = ? AND day >= ? ORDER BY day DESC, model')
    .bind('moderation', since)
    .all();
  const today = now.toISOString().slice(0, 10);
  const todayRow = await db
    .prepare('SELECT COALESCE(SUM(neurons), 0) AS neurons, COALESCE(SUM(usd), 0) AS usd FROM ai_usage_daily WHERE feature = ? AND day = ?')
    .bind('moderation', today)
    .first<{ neurons: number; usd: number }>();
  return { days: n, since, rows: rows.results ?? [], today: { day: today, neurons: Number(todayRow?.neurons ?? 0), usd: Number(todayRow?.usd ?? 0) } };
}
