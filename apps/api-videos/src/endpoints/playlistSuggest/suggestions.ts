/**
 * Suggested playlists and suggested videos in Studio (wiki AUN-PLAYLIST-SUGGEST › API contract).
 * Every route needs playlist.manage on the channel it names; others get 404 not_found.
 */
import {
  can, channelRoleOf, errorLangOf, apiErrorMessage, playlistSuggestErrorCodeSchema,
  playlistSuggestionAcceptSchema, playlistSuggestionChannelQuerySchema, playlistSuggestionDismissSchema,
  playlistSuggestionHeadersSchema, playlistSuggestionJobPathSchema, playlistSuggestionListQuerySchema,
  playlistSuggestionPathSchema, playlistSuggestionRestoreSchema, playlistSuggestionScanSchema, playlistSuggestionSchema,
  playlistSuggestionsPageSchema, playlistSuggestJobSchema, suggestedVideosQuerySchema, suggestedVideosSchema,
  PLAYLIST_SUGGEST_SCAN, PLAYLIST_SUGGEST_SEED_MAX, PLAYLIST_SUGGEST_STALE_DAYS,
  type AdminJob, type ApiErrorLang, type PlaylistSuggestionSummary, type PlaylistSuggestJob,
} from '@al-ummah/shared-types';
import { z } from 'zod';
import { AuthenticatedRoute, type AppContext } from '../../base';
import { getJob, listJobs } from '../../lib/admin/jobs';
import { apiError } from '../../lib/api-error';
import { readDuplicateChannel } from '../../lib/duplicates/access';
import { duplicateActorMayWork } from '../../lib/duplicates/jobs';
import { addAuthToSchema } from '../../lib/openapi-auth';
import { findCopies, withoutCopies } from '../../lib/playlistSuggest/copies';
import { rankSuggestedVideos } from '../../lib/playlistSuggest/group';
import { queueSuggestScan } from '../../lib/playlistSuggest/scan-job';
import {
  needsFullScan, readCopySources, readMemberships, scanState, readPreviews, readRowsForVideos, SUGGEST_KEYS_VERSION, SUGGEST_SYSTEM_ACTOR, toMember, withPlaylistNames, type SuggestEnv,
} from '../../lib/playlistSuggest/store';
import R2Repository from '../../lib/r2Repo';

const json = (schema: z.ZodType) => ({ content: { 'application/json': { schema } } });
const response = (data: z.ZodType) => ({ description: 'Success', ...json(z.object({ success: z.literal(true), data })) });
const errors = Object.fromEntries([400, 401, 403, 404, 409, 429, 503].map((status) => [
  status, { description: 'Request failed', ...json(z.object({
    success: z.literal(false), code: z.string(), message: z.string(), lang: z.enum(['en', 'ar']), action: z.string(),
  })) },
]));
const privateHeaders = { 'Cache-Control': 'private, no-store' };
const TAGS = ['Playlist suggestions'];

function suggestEnv(c: AppContext): SuggestEnv & { playlists: R2Bucket } {
  return c.env as unknown as SuggestEnv & { playlists: R2Bucket };
}

/** null: the caller may use suggestions on the channel; else the error response. */
async function guard(c: AppContext, channelId: string, userId: string): Promise<Response | null> {
  const env = suggestEnv(c);
  if (!env.SEARCH_DB) return apiError(c, 503, 'service_unavailable');
  if (!(await duplicateActorMayWork(env, userId))) return apiError(c, 403, 'forbidden');
  const channel = await readDuplicateChannel(env as never, channelId);
  if (!channel || !can(channelRoleOf(channel, userId), 'playlist.manage')) return apiError(c, 404, 'not_found');
  return null;
}

export function toSuggestJob(job: AdminJob, locale: ApiErrorLang): PlaylistSuggestJob {
  const code = playlistSuggestErrorCodeSchema.safeParse(job.result?.code);
  const reason = code.success ? code.data : job.status === 'failed' ? 'service_unavailable' : null;
  return {
    id: job.id,
    status: reason && job.status === 'succeeded' ? 'failed' : job.status,
    createdAt: job.createdAt,
    finishedAt: job.finishedAt,
    processed: typeof job.result?.processed === 'number' ? job.result.processed : 0,
    error: reason ? { code: reason, message: apiErrorMessage(reason, 409, locale) } : null,
  };
}

const ACTIVE = new Set(['queued', 'running', 'retrying']);

/**
 * The scan that is moving now. A system regroup still waiting out its batching window (queued after
 * uploads, up to ten minutes ahead) is not one: "Find suggestions" starts a full scan at once rather
 * than handing back a job that sits queued until the window ends.
 */
async function activeJob(env: SuggestEnv, channelId: string, now = Date.now()): Promise<AdminJob | null> {
  const jobs = await listJobs(env, { kind: PLAYLIST_SUGGEST_SCAN, targetKind: 'channel', targetId: channelId, limit: 10 });
  const waiting = (j: AdminJob) => j.status === 'queued' && j.actorId === SUGGEST_SYSTEM_ACTOR &&
    !!j.nextRunAt && Date.parse(j.nextRunAt) > now;
  return jobs.find((j) => ACTIVE.has(j.status) && !waiting(j)) ?? null;
}

interface GroupRow {
  id: string;
  group_key: string;
  kind: 'series' | 'topic';
  revision: string;
  title: string;
  title_en: string | null;
  title_ar: string | null;
  member_ids: string;
  numbers: string;
  member_count: number;
  state: string | null;
}

const GROUP_SELECT = `SELECT g.id, g.group_key, g.kind, g.revision, g.title, g.title_en, g.title_ar, g.member_ids, g.numbers, g.member_count, d.state
  FROM playlist_suggest_groups g
  LEFT JOIN playlist_suggest_decisions d ON d.channel_id = g.channel_id AND d.group_key = g.group_key`;

function parseList<T>(value: string): T[] {
  try { const v = JSON.parse(value); return Array.isArray(v) ? v as T[] : []; } catch { return []; }
}

function numberRange(numbers: (number | null)[]): { first: number; last: number } | null {
  const nums = numbers.filter((n): n is number => typeof n === 'number');
  return nums.length ? { first: Math.min(...nums), last: Math.max(...nums) } : null;
}

async function summaries(db: D1Database, channelId: string, rows: GroupRow[]): Promise<PlaylistSuggestionSummary[]> {
  const firstIds = rows.flatMap((r) => parseList<string>(r.member_ids).slice(0, 4));
  const previews = await readPreviews(db, channelId, firstIds);
  return rows.map((r) => ({
    id: r.id, revision: r.revision, kind: r.kind, title: r.title, titleEn: r.title_en, titleAr: r.title_ar,
    memberCount: Number(r.member_count), numbers: numberRange(parseList<number | null>(r.numbers)),
    previews: parseList<string>(r.member_ids).slice(0, 4).flatMap((id) => {
      const p = previews.get(id);
      return p ? [{ id, title: p.title, titleEn: p.titleEn, titleAr: p.titleAr, thumbnailUrl: p.thumbnailUrl, durationSeconds: p.durationSeconds }] : [];
    }),
    dismissed: r.state === 'dismissed',
  }));
}

function encodeCursor(count: number, id: string): string {
  return btoa(JSON.stringify([count, id])).replace(/=+$/, '');
}
function decodeCursor(cursor: string): [number, string] | null {
  try {
    const v = JSON.parse(atob(cursor));
    return Array.isArray(v) && typeof v[0] === 'number' && typeof v[1] === 'string' ? [v[0], v[1]] : null;
  } catch { return null; }
}

export class PlaylistSuggestionsList extends AuthenticatedRoute {
  schema = addAuthToSchema({
    tags: TAGS, summary: 'List a channel’s suggested playlists',
    description: 'Groups found in the channel’s own videos: numbered series and shared topics or tags, largest first. `status=dismissed` lists the ones set aside with Not now. A channel never searched, or last searched over a week ago, gets a search queued (`activeJob`).',
    request: { query: playlistSuggestionListQuerySchema },
    responses: { 200: response(playlistSuggestionsPageSchema), ...errors },
  }, 'required');

  async handle(c: AppContext) {
    const { query } = await this.getValidatedData<(typeof this)['schema']>();
    const userId = this.getUserId(c);
    const denied = await guard(c, query.channelId, userId);
    if (denied) return denied;
    const env = suggestEnv(c);
    const db = env.SEARCH_DB;
    const after = query.cursor ? decodeCursor(query.cursor) : null;
    if (query.cursor && !after) return apiError(c, 400, 'invalid_cursor');
    const where = query.status === 'dismissed' ? "d.state = 'dismissed'" : 'd.state IS NULL';
    const { results } = await db.prepare(`${GROUP_SELECT}
      WHERE g.channel_id = ? AND ${where} ${after ? 'AND (g.member_count < ? OR (g.member_count = ? AND g.id > ?))' : ''}
      ORDER BY g.member_count DESC, g.id LIMIT ?`)
      .bind(...[query.channelId, ...(after ? [after[0], after[0], after[1]] : []), query.limit + 1]).all<GroupRow>();
    const rows = results ?? [];
    const page = rows.slice(0, query.limit);
    const last = page[page.length - 1];
    const state = await scanState(db, query.channelId);
    const scanned = state?.lastScannedAt ?? null;
    const job = await visitScan(env, query.channelId, state);
    return c.json({
      success: true,
      data: {
        items: await summaries(db, query.channelId, page),
        nextCursor: rows.length > query.limit && last ? encodeCursor(Number(last.member_count), last.id) : null,
        lastScannedAt: scanned,
        activeJob: job ? toSuggestJob(job, errorLangOf(c.req.raw)) : null,
      },
    }, 200, privateHeaders);
  }
}

/**
 * The scan a Studio visit starts: a channel never fully scanned (its videos from before the feature, or
 * only regroups after uploads), scanned with older keys, or last scanned over a week ago gets one full
 * scan, at most one a day and keys version whoever visits (so a release with new keys rescans the same day). Returns the scan that is moving, if any.
 */
async function visitScan(env: SuggestEnv, channelId: string, state: Awaited<ReturnType<typeof scanState>>): Promise<AdminJob | null> {
  const job = await activeJob(env, channelId);
  if (job || !needsFullScan(state, PLAYLIST_SUGGEST_STALE_DAYS) || !env.ADMIN_JOBS_QUEUE) return job;
  const queued = await queueSuggestScan(env, channelId, SUGGEST_SYSTEM_ACTOR, `visit:v${SUGGEST_KEYS_VERSION}:${new Date().toISOString().slice(0, 10)}`);
  return ACTIVE.has(queued.status) ? queued : null;
}

async function readGroup(db: D1Database, channelId: string, id: string): Promise<GroupRow | null> {
  return db.prepare(`${GROUP_SELECT} WHERE g.channel_id = ? AND g.id = ?`).bind(channelId, id).first<GroupRow>();
}

export class PlaylistSuggestionDetail extends AuthenticatedRoute {
  schema = addAuthToSchema({
    tags: TAGS, summary: 'One suggested playlist with its videos in order',
    request: { params: playlistSuggestionPathSchema, query: playlistSuggestionChannelQuerySchema },
    responses: { 200: response(playlistSuggestionSchema), ...errors },
  }, 'required');

  async handle(c: AppContext) {
    const { params, query } = await this.getValidatedData<(typeof this)['schema']>();
    const userId = this.getUserId(c);
    const denied = await guard(c, query.channelId, userId);
    if (denied) return denied;
    const db = suggestEnv(c).SEARCH_DB;
    const row = await readGroup(db, query.channelId, params.id);
    if (!row) return apiError(c, 404, 'not_found');
    const ids = parseList<string>(row.member_ids);
    const numbers = parseList<number | null>(row.numbers);
    const [previews, memberships] = await Promise.all([readPreviews(db, query.channelId, ids), readMemberships(db, query.channelId, ids).then((m) => withPlaylistNames(suggestEnv(c), m))]);
    const members = ids.flatMap((id, i) => {
      const p = previews.get(id);
      return p ? [toMember(id, p, row.kind === 'series' ? numbers[i] ?? null : null, memberships.get(id) ?? [])] : [];
    });
    const [summary] = await summaries(db, query.channelId, [row]);
    return c.json({ success: true, data: { ...summary, members, moreCount: Math.max(0, Number(row.member_count) - ids.length) } }, 200, privateHeaders);
  }
}

async function decide(db: D1Database, channelId: string, groupKey: string, state: 'dismissed' | 'created', actorId: string, playlistId: string | null) {
  await db.prepare(`INSERT INTO playlist_suggest_decisions (channel_id, group_key, state, playlist_id, actor_id, decided_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(channel_id, group_key) DO UPDATE SET state = excluded.state, playlist_id = excluded.playlist_id,
      actor_id = excluded.actor_id, decided_at = excluded.decided_at`).bind(channelId, groupKey, state, playlistId, actorId, Date.now()).run();
}

export class PlaylistSuggestionDismiss extends AuthenticatedRoute {
  schema = addAuthToSchema({
    tags: TAGS, summary: 'Set a suggestion aside (Not now)',
    description: 'Kept for the channel across later searches, even when new videos join the group; `restore` brings it back.',
    request: { params: playlistSuggestionPathSchema, headers: playlistSuggestionHeadersSchema, body: json(playlistSuggestionDismissSchema) },
    responses: { 200: response(z.object({ id: z.string() })), ...errors },
  }, 'required');

  async handle(c: AppContext) {
    const { params, body } = await this.getValidatedData<(typeof this)['schema']>();
    const userId = this.getUserId(c);
    const denied = await guard(c, body.channelId, userId);
    if (denied) return denied;
    const db = suggestEnv(c).SEARCH_DB;
    const row = await readGroup(db, body.channelId, params.id);
    if (!row) return apiError(c, 404, 'not_found');
    if (row.state !== 'dismissed' && row.revision !== body.revision) return apiError(c, 409, 'stale_revision');
    if (row.state !== 'dismissed') await decide(db, body.channelId, row.group_key, 'dismissed', userId, null);
    return c.json({ success: true, data: { id: row.id } }, 200, privateHeaders);
  }
}

export class PlaylistSuggestionRestore extends AuthenticatedRoute {
  schema = addAuthToSchema({
    tags: TAGS, summary: 'Show a dismissed suggestion again',
    request: { params: playlistSuggestionPathSchema, headers: playlistSuggestionHeadersSchema, body: json(playlistSuggestionRestoreSchema) },
    responses: { 200: response(z.object({ id: z.string() })), ...errors },
  }, 'required');

  async handle(c: AppContext) {
    const { params, body } = await this.getValidatedData<(typeof this)['schema']>();
    const userId = this.getUserId(c);
    const denied = await guard(c, body.channelId, userId);
    if (denied) return denied;
    const db = suggestEnv(c).SEARCH_DB;
    const row = await readGroup(db, body.channelId, params.id);
    if (!row) return apiError(c, 404, 'not_found');
    await db.prepare("DELETE FROM playlist_suggest_decisions WHERE channel_id = ? AND group_key = ? AND state = 'dismissed'")
      .bind(body.channelId, row.group_key).run();
    return c.json({ success: true, data: { id: row.id } }, 200, privateHeaders);
  }
}

export class PlaylistSuggestionAccept extends AuthenticatedRoute {
  schema = addAuthToSchema({
    tags: TAGS, summary: 'Record that a suggestion became a playlist',
    description: 'Call after `POST /api/playlists` created the playlist from the suggestion; the suggestion leaves the list.',
    request: { params: playlistSuggestionPathSchema, headers: playlistSuggestionHeadersSchema, body: json(playlistSuggestionAcceptSchema) },
    responses: { 200: response(z.object({ id: z.string() })), ...errors },
  }, 'required');

  async handle(c: AppContext) {
    const { params, body } = await this.getValidatedData<(typeof this)['schema']>();
    const userId = this.getUserId(c);
    const denied = await guard(c, body.channelId, userId);
    if (denied) return denied;
    const env = suggestEnv(c);
    const row = await readGroup(env.SEARCH_DB, body.channelId, params.id);
    if (!row) return apiError(c, 404, 'not_found');
    const playlist = await new R2Repository<{ channelId?: string; isDeleted?: boolean }>(env.playlists).getObject(body.playlistId);
    if (!playlist || playlist.channelId !== body.channelId || playlist.isDeleted) return apiError(c, 404, 'not_found');
    await decide(env.SEARCH_DB, body.channelId, row.group_key, 'created', userId, body.playlistId);
    return c.json({ success: true, data: { id: row.id } }, 200, privateHeaders);
  }
}

export class PlaylistSuggestionScan extends AuthenticatedRoute {
  schema = addAuthToSchema({
    tags: TAGS, summary: 'Search the channel’s videos for playlist suggestions now',
    description: 'Queued (202). Repeating the same `Idempotency-Key` returns the same job.',
    request: { headers: playlistSuggestionHeadersSchema, body: json(playlistSuggestionScanSchema) },
    responses: { 202: response(playlistSuggestJobSchema), ...errors },
  }, 'required');

  async handle(c: AppContext) {
    const { headers, body } = await this.getValidatedData<(typeof this)['schema']>();
    const userId = this.getUserId(c);
    const denied = await guard(c, body.channelId, userId);
    if (denied) return denied;
    const env = suggestEnv(c);
    if (!env.ADMIN_JOBS_QUEUE) return apiError(c, 503, 'service_unavailable');
    const running = await activeJob(env, body.channelId);
    const job = running ?? await queueSuggestScan(env, body.channelId, userId, headers['idempotency-key'] ?? crypto.randomUUID());
    return c.json({ success: true, data: toSuggestJob(job, errorLangOf(c.req.raw)) }, 202, privateHeaders);
  }
}

export class PlaylistSuggestionJob extends AuthenticatedRoute {
  schema = addAuthToSchema({
    tags: TAGS, summary: 'State of a suggestion search',
    request: { params: playlistSuggestionJobPathSchema, query: playlistSuggestionChannelQuerySchema },
    responses: { 200: response(playlistSuggestJobSchema), ...errors },
  }, 'required');

  async handle(c: AppContext) {
    const { params, query } = await this.getValidatedData<(typeof this)['schema']>();
    const userId = this.getUserId(c);
    const denied = await guard(c, query.channelId, userId);
    if (denied) return denied;
    const job = await getJob(suggestEnv(c), params.jobId);
    if (!job || job.kind !== PLAYLIST_SUGGEST_SCAN || job.targetId !== query.channelId) return apiError(c, 404, 'not_found');
    return c.json({ success: true, data: toSuggestJob(job, errorLangOf(c.req.raw)) }, 200, privateHeaders);
  }
}

/** Videos of a playlist the picker reads for its seed (the newest end of a long playlist). */
const PLAYLIST_SEED_MAX = 200;
/** Ranked videos looked at for copies before the answer is cut to its limit. */
const COPY_CANDIDATES = 200;

export class SuggestedVideosList extends AuthenticatedRoute {
  schema = addAuthToSchema({
    tags: TAGS, summary: 'Videos to suggest while choosing videos for a playlist',
    description: 'From the playlist (`playlistId`) or the videos picked so far (`seed`): the next numbers of its series first, then numbers missing inside it, then related videos of the channel (a shared title part or tag). Videos already in the playlist or the seed are left out, and so are other uploads of the same video (same title and number, about the same length); of several such uploads one is suggested.',
    request: { query: suggestedVideosQuerySchema },
    responses: { 200: response(suggestedVideosSchema), ...errors },
  }, 'required');

  async handle(c: AppContext) {
    const { query } = await this.getValidatedData<(typeof this)['schema']>();
    const userId = this.getUserId(c);
    const denied = await guard(c, query.channelId, userId);
    if (denied) return denied;
    const env = suggestEnv(c);
    const db = env.SEARCH_DB;
    const seed = (query.seed ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    if (seed.length > PLAYLIST_SUGGEST_SEED_MAX) return apiError(c, 400, 'invalid_request');
    let inPlaylist: string[] = [];
    if (query.playlistId) {
      const playlist = await new R2Repository<{ channelId?: string; isDeleted?: boolean; videos?: string[] }>(env.playlists).getObject(query.playlistId);
      if (!playlist || playlist.channelId !== query.channelId || playlist.isDeleted) return apiError(c, 404, 'not_found');
      inPlaylist = (playlist.videos ?? []).filter((v): v is string => typeof v === 'string');
    }
    // A channel never fully scanned has no keys for its older videos yet: start the scan (the picker shows
    // what is indexed meanwhile)
    await visitScan(env, query.channelId, await scanState(db, query.channelId));
    const exclude = new Set([...inPlaylist, ...seed]);
    const basis = [...new Set([...inPlaylist.slice(-PLAYLIST_SEED_MAX), ...seed])];
    const { own, channel } = await readRowsForVideos(db, query.channelId, basis);
    // One copy of a video uploaded twice, and none when the playlist or the picks have one (D23)
    const candidates = rankSuggestedVideos(own, channel, exclude, COPY_CANDIDATES);
    const copyOf = findCopies(await readCopySources(db, query.channelId, [...exclude, ...candidates.map((r) => r.videoId)]), exclude);
    const ranked = withoutCopies(candidates, copyOf, exclude).slice(0, query.limit);
    const ids = ranked.map((r) => r.videoId);
    const [previews, memberships] = await Promise.all([readPreviews(db, query.channelId, ids), readMemberships(db, query.channelId, ids).then((m) => withPlaylistNames(suggestEnv(c), m))]);
    const items = ranked.flatMap((r) => {
      const p = previews.get(r.videoId);
      return p ? [{ video: toMember(r.videoId, p, r.num, memberships.get(r.videoId) ?? []), reason: r.reason, number: r.num }] : [];
    });
    return c.json({ success: true, data: { items } }, 200, privateHeaders);
  }
}
