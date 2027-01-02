/**
 * The admin side of the kids check (shared-types kids-check.ts and search/kids-checks.ts): the list, one video,
 * what a person may decide, and the settings.
 *
 * The state lives in the search D1 (`kids_checks`); the list reads it with the search row's title and picture,
 * never the videos bucket. A person's decision is about the content they looked at: `contentKey` comes back with
 * it, and an edit since then is a conflict. Changing the category or the mark writes the video record (compare and
 * swap) and re-indexes it, which closes or restarts its check. Every action is audited in moderation_actions.
 */
import {
  KIDS_CHECKS_TABLE,
  KIDS_CHECK_CONFIG_KEY,
  KIDS_CHECK_FEATURE,
  KIDS_CHECK_STATES,
  decideKidsCheck,
  getKidsCheck,
  isAgeRestricted,
  isKidsCategory,
  isMarkedForKids,
  requeueKidsCheck,
  resolveKidsCheckConfig,
  sendDueKidsChecks,
  syncSearchDocument,
  toKidsCheckView,
  validateKidsCheckConfigPatch,
  wakeKidsChecks,
  type ContentFlagFields,
  type KidsCheckConfig,
  type KidsCheckRow,
  type KidsCheckView,
  type SearchDb,
} from '@al-ummah/shared-types';
import { applyAdminCategory, type D1Like, type Producer } from './categorySuggestions';
import { logger } from './logger';
import type { OwnItem } from './moderation/own-item';
import { updateJson, type CasBucket } from './r2Cas';

/** `decide`: a person is needed, whatever the reason. The other views are the states themselves. */
export const KIDS_CHECK_VIEWS = ['decide', ...KIDS_CHECK_STATES, 'all'] as const;
export type KidsCheckListView = (typeof KIDS_CHECK_VIEWS)[number];

export interface KidsCheckEnv {
  db: SearchDb;
  reports: D1Like;
  videos: CasBucket;
  queue?: Producer | undefined;
  /** Kept with what is done (lib/moderation/own-item.ts). */
  own?: OwnItem['details'];
}

export interface KidsCheckListItem extends Omit<KidsCheckView, 'log'> {
  title: string | null;
  titleLocalized: Record<string, string> | null;
  thumbnailUrl: string | null;
  channelName: string | null;
}

const text = (v: unknown) => (typeof v === 'string' && v ? v : null);

function listItem(row: KidsCheckRow & { payload: string | null }): KidsCheckListItem {
  const { log: _log, ...view } = toKidsCheckView(row);
  let video: Record<string, unknown> = {};
  try {
    video = row.payload ? (JSON.parse(row.payload) as Record<string, unknown>) : {};
  } catch {
    // A row without a readable payload still has its state and id
  }
  return {
    ...view,
    title: text(video.title),
    titleLocalized: video.titleLocalized && typeof video.titleLocalized === 'object' ? (video.titleLocalized as Record<string, string>) : null,
    thumbnailUrl: text(video.thumbnailUrl),
    channelName: text(video.channelName),
  };
}

/** Views read one partial index each (idx_kids_checks_*), in its order. */
export const KIDS_VIEW_SQL: Record<KidsCheckListView, string> = {
  decide: 'k.active = 1 AND k.needs_decision = 1',
  waiting: "k.active = 1 AND k.state = 'waiting'",
  suitable: "k.active = 1 AND k.state = 'suitable'",
  not_suitable: "k.active = 1 AND k.state = 'not_suitable'",
  needs_person: "k.active = 1 AND k.state = 'needs_person'",
  failed: "k.active = 1 AND k.state = 'failed'",
  all: 'k.active = 1',
};

/** Leaves out the videos the reader may not see (`hiddenVideoIds`), from the rows and the totals alike. */
const without = (column: string, hide: readonly string[]) => (hide.length ? { sql: ` AND ${column} NOT IN (SELECT value FROM json_each(?))`, binds: [JSON.stringify(hide)] } : { sql: '', binds: [] });

export async function listKidsChecks(db: SearchDb, query: { view: KidsCheckListView; category?: string | undefined; limit: number; offset: number; hide?: readonly string[] }): Promise<{ items: KidsCheckListItem[]; total: number }> {
  const hidden = without('k.video_id', query.hide ?? []);
  const where = `${KIDS_VIEW_SQL[query.view]}${query.category ? ' AND k.category = ?' : ''}${hidden.sql}`;
  const binds = [...(query.category ? [query.category] : []), ...hidden.binds];
  // Who has waited longest for a person comes first; the rest newest first
  const order = query.view === 'decide' ? 'k.updated_at ASC' : 'k.updated_at DESC';
  const [page, count] = await Promise.all([
    db
      .prepare(`SELECT k.*, v.payload AS payload FROM ${KIDS_CHECKS_TABLE} k LEFT JOIN search_videos v ON v.id = k.video_id WHERE ${where} ORDER BY ${order} LIMIT ? OFFSET ?`)
      .bind(...binds, query.limit, query.offset)
      .all<KidsCheckRow & { payload: string | null }>(),
    db.prepare(`SELECT COUNT(*) AS n FROM ${KIDS_CHECKS_TABLE} k WHERE ${where}`).bind(...binds).first<{ n: number }>(),
  ]);
  return { items: (page.results ?? []).map(listItem), total: Number(count?.n ?? 0) };
}

/** How many there are in each view: two index-only counts when there is nothing to leave out. */
export async function kidsCheckCounts(db: SearchDb, hide: readonly string[] = []): Promise<Record<KidsCheckListView, number>> {
  const hidden = without('video_id', hide);
  const [states, decide] = await Promise.all([
    db.prepare(`SELECT state, COUNT(*) AS n FROM ${KIDS_CHECKS_TABLE} WHERE active = 1${hidden.sql} GROUP BY state`).bind(...hidden.binds).all<{ state: string; n: number }>(),
    db.prepare(`SELECT COUNT(*) AS n FROM ${KIDS_CHECKS_TABLE} WHERE active = 1 AND needs_decision = 1${hidden.sql}`).bind(...hidden.binds).first<{ n: number }>(),
  ]);
  const counts = Object.fromEntries(KIDS_CHECK_VIEWS.map((v) => [v, 0])) as Record<KidsCheckListView, number>;
  for (const row of states.results ?? []) {
    counts.all += Number(row.n);
    if (row.state in counts) counts[row.state as KidsCheckListView] = Number(row.n);
  }
  counts.decide = Number(decide?.n ?? 0);
  return counts;
}

// ---------- one video ----------

export interface KidsCheckDetail extends KidsCheckView {
  video: {
    title: string | null;
    titleLocalized: Record<string, string> | null;
    description: string | null;
    descriptionLocalized: Record<string, string> | null;
    tags: string[];
    thumbnailUrl: string | null;
    duration: number | null;
    category: string | null;
    /** The category itself is for kids: then only another category takes it out */
    kidsCategory: boolean;
    /** Marked made for kids by its creator or on YouTube */
    marked: boolean;
    /** Then nobody can call it suitable */
    ageRestricted: boolean;
  } | null;
  history: Array<{ action: string; actorId: string | null; at: string; details: unknown }>;
}

export const KIDS_ACTIONS = ['kids_suitable', 'kids_not_suitable', 'kids_unmark', 'kids_recheck'] as const;

/** The stored video. Null when it is gone or its record is damaged: the check then ends as failed, and its page must still open. */
/** Who uploaded the video; null when there is none. */
export const videoOwner = async (env: KidsCheckEnv, videoId: string): Promise<unknown> => (await readVideo(env, videoId))?.userId ?? null;

async function readVideo(env: KidsCheckEnv, videoId: string): Promise<Record<string, unknown> | null> {
  const object = await env.videos.get(videoId);
  if (!object) return null;
  try {
    return JSON.parse(await object.text()) as Record<string, unknown> | null;
  } catch (error) {
    logger.warn('[KidsCheck] The video record is damaged', { videoId, error: error instanceof Error ? error.message : String(error) });
    return null;
  }
}

export async function readKidsCheck(env: KidsCheckEnv, videoId: string): Promise<KidsCheckDetail | null> {
  const row = await getKidsCheck(env.db, videoId);
  if (!row || Number(row.active) !== 1) return null;
  const [video, history] = await Promise.all([
    readVideo(env, videoId),
    env.reports
      .prepare(
        `SELECT action, actor_id, created_at, details_json FROM moderation_actions
         WHERE subject_type = 'video' AND subject_id = ? AND action IN (${[...KIDS_ACTIONS, 'category_set'].map(() => '?').join(', ')}) ORDER BY created_at DESC LIMIT 20`,
      )
      .bind(videoId, ...KIDS_ACTIONS, 'category_set')
      .all<{ action: string; actor_id: string | null; created_at: string; details_json: string | null }>(),
  ]);
  const localized = (v: unknown) => (v && typeof v === 'object' ? (v as Record<string, string>) : null);
  return {
    ...toKidsCheckView(row),
    video: video && {
      title: text(video.title),
      titleLocalized: localized(video.titleLocalized),
      description: text(video.description),
      descriptionLocalized: localized(video.descriptionLocalized),
      tags: Array.isArray(video.tags) ? video.tags.filter((t): t is string => typeof t === 'string') : [],
      thumbnailUrl: text(video.thumbnailUrl),
      duration: typeof video.duration === 'number' ? video.duration : null,
      category: text(video.category),
      kidsCategory: isKidsCategory(video.category),
      marked: isMarkedForKids(video as ContentFlagFields),
      ageRestricted: isAgeRestricted(video as ContentFlagFields),
    },
    history: (history.results ?? []).map((h) => ({ action: h.action, actorId: h.actor_id, at: h.created_at, details: h.details_json ? JSON.parse(h.details_json) : null })),
  };
}

// ---------- what a person does ----------

export type KidsActionResult = { ok: true } | { ok: false; error: 'not_found' | 'changed_since' | 'kids_category' | 'not_marked' | 'still_kids' | 'video_missing' | 'age_restricted' };

function audit(reports: D1Like, action: (typeof KIDS_ACTIONS)[number] | 'kids_check_config', actorId: string, videoId: string | null, details: unknown, now: number) {
  return reports
    .prepare(
      `INSERT INTO moderation_actions (id, signal_id, subject_type, subject_id, action, actor_type, actor_id, category, details_json, created_at)
       VALUES (?, NULL, ?, ?, ?, 'user', ?, NULL, ?, ?)`,
    )
    .bind(crypto.randomUUID(), videoId ? 'video' : null, videoId, action, actorId, JSON.stringify(details), new Date(now).toISOString())
    .run();
}

export async function decideKids(env: KidsCheckEnv, input: { videoId: string; contentKey: string; suitable: boolean; held?: boolean }, actorId: string, now = Date.now()): Promise<KidsActionResult> {
  const row = await getKidsCheck(env.db, input.videoId);
  if (!row || Number(row.active) !== 1) return { ok: false, error: 'not_found' };
  if (input.suitable) {
    const video = await readVideo(env, input.videoId);
    if (!video) return { ok: false, error: 'video_missing' };
    if (isAgeRestricted(video as ContentFlagFields)) return { ok: false, error: 'age_restricted' };
  }
  if (!(await decideKidsCheck(env.db, { ...input, userId: actorId, now }))) return { ok: false, error: 'changed_since' };
  await audit(env.reports, input.suitable ? 'kids_suitable' : 'kids_not_suitable', actorId, input.videoId, { from: row.state, contentKey: input.contentKey, ...env.own }, now);
  return { ok: true };
}

/** To a category that is not for kids: the check ends with it, unless the video itself is marked made for kids. */
export async function moveOutOfKids(env: KidsCheckEnv, videoId: string, category: string, actorId: string, now = Date.now()): Promise<KidsActionResult> {
  if (isKidsCategory(category)) return { ok: false, error: 'still_kids' };
  const [result] = await applyAdminCategory({ db: env.db, reports: env.reports, videos: env.videos, ...(env.own ? { own: env.own } : {}) }, [videoId], { kind: 'set', category }, actorId, now);
  return result?.ok ? { ok: true } : { ok: false, error: 'video_missing' };
}

/** Takes the made-for-kids mark off. A category for kids makes it for kids whatever the mark says: move it instead. */
export async function removeKidsMark(env: KidsCheckEnv, videoId: string, actorId: string, now = Date.now()): Promise<KidsActionResult> {
  let refusal: Extract<KidsActionResult, { ok: false }>['error'] | null = null;
  const written = await updateJson<ContentFlagFields & { isDeleted?: boolean }>(env.videos, videoId, (video) => {
    refusal = !video || video.isDeleted ? 'video_missing' : isKidsCategory(video.category) ? 'kids_category' : !isMarkedForKids(video) ? 'not_marked' : null;
    // Kept as false: it also overrides what the import recorded
    return refusal ? undefined : { ...video, madeForKids: false };
  });
  if (refusal || !written) return { ok: false, error: refusal ?? 'video_missing' };
  if (written.written) await syncSearchDocument(env.db, 'video', videoId, written.value, { version: written.version ?? now });
  await audit(env.reports, 'kids_unmark', actorId, videoId, { ...env.own }, now);
  return { ok: true };
}

export async function recheckKids(env: KidsCheckEnv, videoId: string, actorId: string, now = Date.now()): Promise<KidsActionResult> {
  if (!(await requeueKidsCheck(env.db, videoId, now))) return { ok: false, error: 'not_found' };
  await audit(env.reports, 'kids_recheck', actorId, videoId, {}, now);
  // Not sent now: api-videos' cron sends it within a minute
  if (env.queue) await sendDueKidsChecks(env.db, env.queue, { videoId, now }).catch(() => 0);
  return { ok: true };
}

// ---------- settings ----------

export async function readKidsCheckConfig(reports: D1Like): Promise<KidsCheckConfig & { updatedAt: string | null; updatedBy: string | null }> {
  const row = await reports.prepare('SELECT value, updated_by, updated_at FROM moderation_config WHERE key = ?').bind(KIDS_CHECK_CONFIG_KEY).first<{ value: string; updated_by: string | null; updated_at: string }>();
  let stored: unknown;
  try {
    stored = row?.value ? JSON.parse(row.value) : undefined;
  } catch {
    stored = undefined;
  }
  return { ...resolveKidsCheckConfig(stored), updatedAt: row?.updated_at ?? null, updatedBy: row?.updated_by ?? null };
}

/** Saves the settings; what waited for the day's budget, or for the check to be on, is sent again. */
export async function writeKidsCheckConfig(env: Pick<KidsCheckEnv, 'db' | 'reports'>, patch: Partial<KidsCheckConfig>, actorId: string, now = Date.now()): Promise<{ error: string } | { config: KidsCheckConfig; woken: number }> {
  const error = validateKidsCheckConfigPatch(patch);
  if (error) return { error };
  const { enabled, dailyNeuronCap } = await readKidsCheckConfig(env.reports);
  const before: KidsCheckConfig = { enabled, dailyNeuronCap };
  const next: KidsCheckConfig = { enabled: patch.enabled ?? enabled, dailyNeuronCap: patch.dailyNeuronCap ?? dailyNeuronCap };
  await env.reports
    .prepare('INSERT INTO moderation_config (key, value, updated_by, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = excluded.updated_at')
    .bind(KIDS_CHECK_CONFIG_KEY, JSON.stringify(next), actorId, new Date(now).toISOString())
    .run();
  await audit(env.reports, 'kids_check_config', actorId, null, { before, after: next }, now);
  const more = next.enabled && (!before.enabled || next.dailyNeuronCap > before.dailyNeuronCap);
  return { config: next, woken: more ? await wakeKidsChecks(env.db, now) : 0 };
}

export async function readKidsCheckUsage(reports: D1Like, now = Date.now()) {
  const day = new Date(now).toISOString().slice(0, 10);
  const row = await reports
    .prepare('SELECT COALESCE(SUM(calls), 0) AS calls, COALESCE(SUM(neurons), 0) AS neurons, COALESCE(SUM(usd), 0) AS usd FROM ai_usage_daily WHERE feature = ? AND day = ?')
    .bind(KIDS_CHECK_FEATURE, day)
    .first<{ calls: number; neurons: number; usd: number }>();
  return { day, calls: Number(row?.calls ?? 0), neurons: Number(row?.neurons ?? 0), usd: Number(row?.usd ?? 0) };
}
