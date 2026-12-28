/**
 * Where a kids check stands, in the search D1 (`kids_checks`, api-videos migration 0182).
 *
 * `syncSearchDocument` (store.ts) calls `openKidsCheck` before it writes a video that is for kids: a video
 * whose content is new starts waiting, and leaves the kids categories in the same transaction. The queue job
 * and people's decisions are written only while the row still describes the content they judged.
 *
 * `search_videos.kids` is the listing's copy: 0 not for kids, 1 for kids but not found suitable, 2 suitable.
 * Only `kidsColumnStatement` writes it.
 */
import type { SearchDb, SearchStatement } from './store';
import { MessageType } from '../queue';
import { isAudibleTrack, ORIGINAL_AUDIO_TRACK_ID, type AudioTrack } from '../audio-tracks';
import { isAgeRestricted } from '../content-flags';
import { MEDIA_THUMBNAIL } from '../media-delivery';
import { CAPTION_JOB_TERMINAL, captionJobLostCutoffs, captionJobLostSql, editedMediaOf } from '../caption-jobs';
import {
  KIDS_TEXT_LIMITS,
  parseKidsReasons,
  type KidsChecked,
  type KidsCheckPayload,
  type KidsCheckState,
  type KidsReason,
  type KidsResult,
  type KidsWaitReason,
} from '../kids-check';

export const KIDS_CHECKS_TABLE = 'kids_checks';
/** A queued message that never arrived is sent again after this long. */
export const KIDS_CHECK_LEASE_MS = 60 * 60_000;
/** A check waiting for a caption job is looked at again after this long, whatever woke it or did not. */
export const KIDS_TRANSCRIPT_WAIT_MS = 6 * 60 * 60_000;
/** Lines kept of the current attempt. */
const LOG_LINES = 20;

export interface KidsCheckRow {
  video_id: string;
  channel_id: string | null;
  category: string | null;
  active: number;
  state: KidsCheckState;
  wait_reason: KidsWaitReason | null;
  needs_decision: number;
  /** Sent to child safety reports. No edit or new check clears it: only a decision with `held` */
  safety_hold: number;
  /** A person said "not suitable". Edited content is checked again, but only a person can then say "suitable" */
  person_refused: number;
  content_key: string;
  source_version: number;
  run_id: string | null;
  reasons_json: string | null;
  checked_json: string | null;
  model: string | null;
  decided_by: 'ai' | 'person' | null;
  decided_user: string | null;
  decided_at: number | null;
  asked_at: number | null;
  /** The caption job this check waits for, or last waited for. NULL while waiting: it is in line for one */
  transcript_job: string | null;
  /** When a person last asked for a new check: a transcript that failed before then may be tried again */
  transcript_from: number;
  attempts: number;
  log_json: string | null;
  last_error: string | null;
  next_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface KidsLogLine {
  at: number;
  event: string;
  detail?: string;
}

type Raw = Record<string, unknown>;
const changes = (result: unknown) => Number((result as { meta?: { changes?: number } } | null)?.meta?.changes ?? 0);

/** Object keys in one order, so the same titles always give the same key. */
function ordered(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(ordered);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value as Raw).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, ordered(v)]));
  return value ?? null;
}

/**
 * The added audio tracks viewers can pick. By the track, not by the package that plays it: a rebuilt package has the
 * same sound, and must not undo a person's decision.
 */
export function kidsDubs(video: unknown): AudioTrack[] {
  const tracks = (video as { audioTracks?: unknown } | null)?.audioTracks;
  return (Array.isArray(tracks) ? (tracks as AudioTrack[]) : []).filter((t) => t && t.id !== ORIGINAL_AUDIO_TRACK_ID && isAudibleTrack(t));
}

/**
 * A video's own frame is kept under pub/ or priv/ as the video is shown or hidden (media-delivery.ts), and follows a
 * moment later. The same revision is the same picture, so its public address stands for both.
 */
const shownFrame = (url: unknown): unknown =>
  typeof url === 'string' && url.endsWith(`/${MEDIA_THUMBNAIL}`) ? url.replace(/^(https?:\/\/[^/]+)\/priv\/[^/]+\//, '$1/pub/') : url;

/** Which save of the captions is live, the same number before and after a track became a caption version: that alone changes nothing. */
const captionEdit = (t: Raw): unknown => (t.versionId ? (t.origin === 'upload' && t.versionEdit === 1 ? 0 : t.versionEdit) : (t.version ?? 0));

/**
 * What a result is about: title, description, tags, thumbnail, captions, added audio tracks, an age restriction and which Studio edit plays. Views, likes and other edits leave
 * it alone, so a person's decision stands until one of these changes.
 */
export async function kidsContentKey(video: unknown): Promise<string> {
  const v = (video ?? {}) as Raw;
  const thumbnail = v.thumbnailPending === true && v.thumbnailType !== 'custom' ? null : shownFrame(v.thumbnailUrl);
  const captions = (Array.isArray(v.subtitles) ? (v.subtitles as Raw[]) : [])
    .filter((t) => t?.status !== 'error' && t?.status !== 'processing')
    .map((t) => [t.language, t.storedAs ?? '', t.id, captionEdit(t), t.uploadedAt, t.fileSize].map((x) => String(x ?? '')).join('|'))
    .sort();
  const dubs = kidsDubs(v)
    .map((t) => [t.id, t.language, t.jobId, t.review?.reviewId].map((x) => String(x ?? '')).join('|'))
    .sort();
  const text = JSON.stringify(ordered([v.title, v.titleLocalized, v.description, v.descriptionLocalized, Array.isArray(v.tags) ? v.tags : [], thumbnail, captions, dubs, isAgeRestricted(v as never), editedMediaOf(v as never)]));
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** `search_videos.kids` from the row, in one statement: writes nothing when it is right already. */
export function kidsColumnStatement(db: SearchDb, videoId: string): SearchStatement {
  const value = `COALESCE((SELECT CASE WHEN active = 0 THEN 0 WHEN state = 'suitable' THEN 2 ELSE 1 END FROM ${KIDS_CHECKS_TABLE} WHERE video_id = ?1), 0)`;
  return db.prepare(`UPDATE search_videos SET kids = ${value} WHERE id = ?1 AND kids <> ${value}`).bind(videoId);
}

/** The columns a new check starts from. */
const FRESH = `state = 'waiting', wait_reason = 'queued', needs_decision = 0, run_id = NULL, reasons_json = NULL, checked_json = NULL, model = NULL,
  decided_by = NULL, decided_user = NULL, decided_at = NULL, asked_at = NULL, attempts = 0, log_json = NULL, last_error = NULL`;

/**
 * A public video that is for kids was written. New content, or a video that was never checked, starts waiting
 * and is hidden from the kids categories at once; the same content keeps its result. An older write than the
 * one the row is about changes nothing.
 */
export async function openKidsCheck(db: SearchDb, videoId: string, video: unknown, version: number, now = Date.now()): Promise<'opened' | 'kept' | 'stale'> {
  const key = await kidsContentKey(video);
  const v = (video ?? {}) as Raw;
  const channelId = typeof v.channelId === 'string' ? v.channelId : null;
  const category = typeof v.category === 'string' && v.category ? v.category : null;
  const row = await db
    .prepare(`SELECT active, state, content_key, source_version, channel_id, category FROM ${KIDS_CHECKS_TABLE} WHERE video_id = ?`)
    .bind(videoId)
    .first<Pick<KidsCheckRow, 'active' | 'state' | 'content_key' | 'source_version' | 'channel_id' | 'category'>>();
  if (row && Number(row.source_version) > version) return 'stale';
  if (row && Number(row.active) === 1 && row.content_key === key && row.channel_id === channelId && row.category === category) return 'kept';
  // A check that failed is no result to come back to, and its item on the Errors page was closed when the video left (store.ts)
  const changed = `(${KIDS_CHECKS_TABLE}.content_key <> excluded.content_key OR (${KIDS_CHECKS_TABLE}.active = 0 AND ${KIDS_CHECKS_TABLE}.state = 'failed'))`;
  const fresh = FRESH.split(',').map((part) => {
    const [column, value] = part.split('=').map((s) => s.trim());
    return `${column} = CASE WHEN ${changed} THEN ${value} ELSE ${KIDS_CHECKS_TABLE}.${column} END`;
  }).join(', ');
  await db.batch([
    db
      .prepare(
        `INSERT INTO ${KIDS_CHECKS_TABLE} (video_id, channel_id, category, active, state, wait_reason, content_key, source_version, next_at, created_at, updated_at)
         VALUES (?1, ?2, ?3, 1, 'waiting', 'queued', ?4, ?5, ?6, ?6, ?6)
         ON CONFLICT(video_id) DO UPDATE SET ${fresh},
           next_at = CASE WHEN ${changed} OR (${KIDS_CHECKS_TABLE}.active = 0 AND ${KIDS_CHECKS_TABLE}.state = 'waiting') THEN excluded.next_at ELSE ${KIDS_CHECKS_TABLE}.next_at END,
           updated_at = CASE WHEN ${changed} OR ${KIDS_CHECKS_TABLE}.active = 0 THEN excluded.updated_at ELSE ${KIDS_CHECKS_TABLE}.updated_at END,
           channel_id = excluded.channel_id, category = excluded.category, active = 1, content_key = excluded.content_key, source_version = excluded.source_version
         WHERE excluded.source_version >= ${KIDS_CHECKS_TABLE}.source_version`,
      )
      .bind(videoId, channelId, category, key, version, now),
    kidsColumnStatement(db, videoId),
  ]);
  return row && row.content_key === key && !(Number(row.active) === 0 && row.state === 'failed') ? 'kept' : 'opened';
}

/** The video is no longer public or no longer for kids. The row keeps its result for when it comes back. Answers the state it was in. */
export function closeKidsCheckStatements(db: SearchDb, videoId: string, version: number): SearchStatement[] {
  return [
    db.prepare(`UPDATE ${KIDS_CHECKS_TABLE} SET active = 0, next_at = NULL, source_version = ?2 WHERE video_id = ?1 AND active = 1 AND source_version <= ?2 RETURNING state`).bind(videoId, version),
  ];
}

/** Deleted for good. Answers the state it was in. */
export function removeKidsCheckStatement(db: SearchDb, videoId: string): SearchStatement {
  return db.prepare(`DELETE FROM ${KIDS_CHECKS_TABLE} WHERE video_id = ? RETURNING state`).bind(videoId);
}

/** True when one of a batch's results is a failed check that was closed or removed: its item on the Errors page has nothing left to retry. */
export const closedFailedKidsCheck = (results: unknown): boolean =>
  Array.isArray(results) && results.some((r) => (r as { results?: Array<{ state?: unknown }> } | null)?.results?.some?.((row) => row?.state === 'failed'));

export async function getKidsCheck(db: SearchDb, videoId: string): Promise<KidsCheckRow | null> {
  return db.prepare(`SELECT * FROM ${KIDS_CHECKS_TABLE} WHERE video_id = ?`).bind(videoId).first<KidsCheckRow>();
}

// ---------- the queue ----------

type Producer = { send(message: unknown): Promise<unknown>; sendBatch?(messages: Array<{ body: unknown }>): Promise<unknown> };

export function kidsCheckMessage(videoId: string, now = Date.now()) {
  const payload: KidsCheckPayload = { videoId };
  return { id: crypto.randomUUID(), type: MessageType.KidsCheck, payload, timestamp: now };
}

/**
 * Sends the checks that are due: one video's, or up to `limit` of all. A row is claimed before it is sent, so
 * two callers never send it twice; a send that fails gives the claim back.
 */
export async function sendDueKidsChecks(db: SearchDb, queue: Producer, options: { videoId?: string; limit?: number; now?: number } = {}): Promise<number> {
  const now = options.now ?? Date.now();
  const lease = now + KIDS_CHECK_LEASE_MS;
  const due = options.videoId
    ? db.prepare(`UPDATE ${KIDS_CHECKS_TABLE} SET next_at = ?1 WHERE video_id = ?3 AND next_at <= ?2 AND active = 1 AND state = 'waiting' RETURNING video_id`).bind(lease, now, options.videoId)
    : db
        .prepare(
          `UPDATE ${KIDS_CHECKS_TABLE} SET next_at = ?1 WHERE active = 1 AND state = 'waiting' AND next_at <= ?2
             AND video_id IN (SELECT video_id FROM ${KIDS_CHECKS_TABLE} WHERE next_at IS NOT NULL AND next_at <= ?2 ORDER BY next_at LIMIT ?3) RETURNING video_id`,
        )
        .bind(lease, now, Math.min(100, options.limit ?? 100));
  const ids = ((await due.all<{ video_id: string }>()).results ?? []).map((r) => r.video_id);
  if (!ids.length) return 0;
  try {
    const bodies = ids.map((id) => kidsCheckMessage(id, now));
    if (queue.sendBatch) await queue.sendBatch(bodies.map((body) => ({ body })));
    else for (const body of bodies) await queue.send(body);
  } catch (error) {
    await db.batch(ids.map((id) => db.prepare(`UPDATE ${KIDS_CHECKS_TABLE} SET next_at = ?1 WHERE video_id = ?2 AND state = 'waiting' AND next_at = ?3`).bind(now + 60_000, id, lease)));
    throw error;
  }
  return ids.length;
}

/**
 * Public videos that are for kids but whose index row says otherwise (`kids = 0`): written by a Worker from before the
 * kids check, during a deploy. Two partial indexes hold only such rows and the videos that are not for kids
 * (idx_search_videos_kids_missed*), so with nothing missed this reads nothing.
 */
export async function missedKidsVideos(db: SearchDb, categories: readonly string[], limit: number): Promise<string[]> {
  const marked = db.prepare(`SELECT id FROM search_videos WHERE kids = 0 AND visible = 1 AND json_extract(payload, '$.madeForKids') = 1 LIMIT ?`).bind(limit);
  const byCategory = categories.length
    ? [db.prepare(`SELECT id FROM search_videos WHERE kids = 0 AND visible = 1 AND category IN (${categories.map(() => '?').join(', ')}) LIMIT ?`).bind(...categories, limit)]
    : [];
  const found = (await db.batch([marked, ...byCategory])) as Array<{ results?: Array<{ id: string }> }>;
  return [...new Set(found.flatMap((r) => (r.results ?? []).map((row) => row.id)))].slice(0, limit);
}

/**
 * Such a video whose record could not be indexed again (unreadable): it waits for the job, which reads it itself and
 * ends as failed when it can't. Whatever an earlier check found is not kept, since the content is not known.
 */
export async function openUnreadKidsCheck(db: SearchDb, videoId: string, now = Date.now()): Promise<void> {
  await db.batch([
    db
      .prepare(
        `INSERT INTO ${KIDS_CHECKS_TABLE} (video_id, channel_id, category, active, state, wait_reason, next_at, created_at, updated_at)
         SELECT id, channel_id, category, 1, 'waiting', 'queued', ?2, ?2, ?2 FROM search_videos WHERE id = ?1
         ON CONFLICT(video_id) DO UPDATE SET ${FRESH}, active = 1, next_at = excluded.next_at, updated_at = excluded.updated_at`,
      )
      .bind(videoId, now),
    kidsColumnStatement(db, videoId),
  ]);
}

/** Budget raised or the check switched on: what waited for it is due now. */
export async function wakeKidsChecks(db: SearchDb, now = Date.now()): Promise<number> {
  return changes(
    await db.prepare(`UPDATE ${KIDS_CHECKS_TABLE} SET next_at = ?1, wait_reason = 'queued' WHERE active = 1 AND state = 'waiting' AND next_at IS NOT NULL AND wait_reason IN ('budget', 'off')`).bind(now).run(),
  );
}

/** A check that cannot go on without a transcript. */
const NEEDS_TRANSCRIPT = `active = 1 AND state = 'waiting' AND wait_reason = 'transcript'`;
/** `j`, a caption job, has not ended. */
const JOB_ACTIVE = `j.status NOT IN (${CAPTION_JOB_TERMINAL.map((s) => `'${s}'`).join(', ')})`;
const DUE_NOW = `next_at = ?1, wait_reason = 'queued', updated_at = ?1`;

/** What an admin allows now. `longest`: minutes, null for no limit. */
export interface KidsTranscriptLimits {
  on: boolean;
  longest: number | null;
}

/** True when a check waits for a job that waits for the budget: only then do the limits matter to the wake-up. */
export async function kidsTranscriptsWaitForBudget(db: SearchDb): Promise<boolean> {
  const found = await db
    .prepare(
      `SELECT 1 AS found FROM ${KIDS_CHECKS_TABLE} k INDEXED BY idx_kids_checks_transcript JOIN caption_jobs j ON j.id = k.transcript_job
         WHERE k.active = 1 AND k.state = 'waiting' AND k.wait_reason = 'transcript' AND k.transcript_job IS NOT NULL AND j.status = 'waiting_budget' LIMIT 1`,
    )
    .first();
  return !!found;
}

/**
 * The transcripts checks waited for, once a minute. Due now: every check whose caption job ended, is gone or is not worth
 * waiting for (lost, or waiting for a budget that `limits` no longer give it; api-videos kidsTranscripts.ts decides by the
 * same rules), and, oldest first, as many of those in line as `slots` jobs of ours allow at a time. So a category of
 * thousands is listened to a few videos at a time, and a budget that stops the jobs stops the line with them, until both
 * go on by themselves. The line is read anew every minute, so a wake-up that got lost comes again.
 */
export async function wakeKidsTranscripts(db: SearchDb, slots: number, now = Date.now(), limits: KidsTranscriptLimits = { on: true, longest: null }): Promise<number> {
  const [ended, started] = await db.batch([
    db
      .prepare(
        `UPDATE ${KIDS_CHECKS_TABLE} INDEXED BY idx_kids_checks_transcript SET ${DUE_NOW} WHERE ${NEEDS_TRANSCRIPT} AND transcript_job IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM caption_jobs j WHERE j.id = ${KIDS_CHECKS_TABLE}.transcript_job AND ${JOB_ACTIVE}
             AND NOT ${captionJobLostSql('j', ['?2', '?3', '?4'])}
             AND (j.status <> 'waiting_budget' OR (?5 = 1 AND (j.kids_media IS NULL OR ?6 IS NULL OR j.minutes_reserved <= ?6))))`,
      )
      .bind(now, ...captionJobLostCutoffs(now), limits.on ? 1 : 0, limits.longest),
    db
      .prepare(
        `UPDATE ${KIDS_CHECKS_TABLE} SET ${DUE_NOW} WHERE video_id IN (SELECT video_id FROM ${KIDS_CHECKS_TABLE} INDEXED BY idx_kids_checks_transcript WHERE ${NEEDS_TRANSCRIPT} AND transcript_job IS NULL ORDER BY created_at, video_id
           LIMIT max(0, ?2 - (SELECT COUNT(*) FROM caption_jobs j INDEXED BY idx_caption_jobs_kids_active WHERE j.kids_media IS NOT NULL AND ${JOB_ACTIVE})))`,
      )
      .bind(now, slots),
  ]);
  return changes(ended) + changes(started);
}

/** Our own jobs at work that no check waits for any more: decided by a person, moved, hidden or deleted meanwhile. */
export async function unneededKidsTranscripts(db: SearchDb): Promise<Array<{ id: string; videoId: string }>> {
  const found = await db
    .prepare(
      `SELECT j.id AS id, j.video_id AS videoId FROM caption_jobs j INDEXED BY idx_caption_jobs_kids_active WHERE j.kids_media IS NOT NULL AND ${JOB_ACTIVE}
         AND NOT EXISTS (SELECT 1 FROM ${KIDS_CHECKS_TABLE} k WHERE k.video_id = j.video_id AND k.active = 1 AND (k.state = 'waiting' OR (k.state = 'needs_person' AND k.transcript_job = j.id)))
       LIMIT 50`,
    )
    .all<{ id: string; videoId: string }>();
  return found.results ?? [];
}

/** A job we stopped ourselves was no attempt: the transcript may be asked for again. */
export async function forgetKidsTranscript(db: SearchDb, jobId: string, videoId: string): Promise<void> {
  await db.prepare(`UPDATE ${KIDS_CHECKS_TABLE} SET transcript_job = NULL WHERE video_id = ?1 AND transcript_job = ?2`).bind(videoId, jobId).run();
}

/**
 * A transcript is there after all (Retry on the Errors page): the check that gave up waiting for it and left the video
 * to a person runs again. What a person decided stays.
 */
export async function reopenKidsCheckForTranscript(db: SearchDb, videoId: string, jobId: string, now = Date.now()): Promise<boolean> {
  const [written] = await db.batch([
    db
      .prepare(`UPDATE ${KIDS_CHECKS_TABLE} SET ${FRESH}, next_at = ?3, updated_at = ?3 WHERE video_id = ?1 AND transcript_job = ?2 AND active = 1 AND state = 'needs_person' AND decided_by = 'ai'`)
      .bind(videoId, jobId, now),
    kidsColumnStatement(db, videoId),
  ]);
  return changes(written) > 0;
}

// ---------- the job ----------

const log = (lines: readonly KidsLogLine[]) => JSON.stringify(lines.slice(-LOG_LINES).map((l) => ({ ...l, ...(l.detail ? { detail: l.detail.slice(0, 300) } : {}) })));

/**
 * An attempt starts on exactly this content. Its log replaces the last attempt's. False: the row moved on
 * (another edit, a person decided, or it is no longer for kids).
 */
export async function startKidsRun(db: SearchDb, run: { videoId: string; runId: string; contentKey: string; version: number; attempt: number; log: KidsLogLine[]; now: number }): Promise<boolean> {
  return changes(
    await db
      .prepare(
        `UPDATE ${KIDS_CHECKS_TABLE} SET run_id = ?2, content_key = ?3, source_version = max(source_version, ?4), wait_reason = 'running', attempts = ?5, log_json = ?6, last_error = NULL,
           next_at = ?7, updated_at = ?8
         WHERE video_id = ?1 AND active = 1 AND state = 'waiting' AND (content_key = ?3 OR source_version <= ?4)`,
      )
      .bind(run.videoId, run.runId, run.contentKey, run.version, run.attempt, log(run.log), run.now + KIDS_CHECK_LEASE_MS, run.now)
      .run(),
  ) > 0;
}

/** Still this run's row: not edited, not decided, not taken by a newer run. */
const THIS_RUN = `video_id = ?1 AND run_id = ?2 AND content_key = ?3 AND state = 'waiting' AND active = 1`;

/**
 * The run's result, and the kids column with it. False: stale, nothing written. `hold`: this run found something for
 * child safety. While a hold is on, or once a person refused an earlier version, a clean result waits for a person.
 */
export async function finishKidsRun(
  db: SearchDb,
  run: { videoId: string; runId: string; contentKey: string },
  result: { state: KidsResult; reasons: KidsReason[]; checked: KidsChecked; /** null: decided by a fact about the video, without a model */ model: string | null; log: KidsLogLine[]; hold?: boolean; /** The caption job whose failure it is about */ transcriptJob?: string | null },
  now = Date.now(),
): Promise<boolean> {
  const [written] = await db.batch([
    db
      .prepare(
        `UPDATE ${KIDS_CHECKS_TABLE} SET state = CASE WHEN (safety_hold = 1 OR person_refused = 1) AND ?4 = 'suitable' THEN 'needs_person' ELSE ?4 END, wait_reason = NULL,
           needs_decision = max(?5, safety_hold, person_refused), safety_hold = max(?11, safety_hold), reasons_json = ?6, checked_json = ?7, model = ?8, decided_by = 'ai', decided_user = NULL,
           decided_at = ?9, transcript_job = COALESCE(?12, transcript_job), log_json = ?10, last_error = NULL, next_at = NULL, updated_at = ?9 WHERE ${THIS_RUN}`,
      )
      .bind(run.videoId, run.runId, run.contentKey, result.state, result.state === 'suitable' ? 0 : 1, JSON.stringify(result.reasons), JSON.stringify(result.checked), result.model, now, log(result.log), result.hold ? 1 : 0, result.transcriptJob ?? null),
    kidsColumnStatement(db, run.videoId),
  ]);
  return changes(written) > 0;
}

/** The run ended without a result: it waits (a transcript, budget, off, a retry) until `nextAt` (null: until it is woken), or it gave up. `transcriptJob`: the caption job it waits for, null when it is in line for one. */
export async function parkKidsRun(
  db: SearchDb,
  run: { videoId: string; runId: string; contentKey: string },
  park: { wait: Exclude<KidsWaitReason, 'queued' | 'running'>; nextAt: number | null; transcriptJob?: string | null } | { failed: string },
  lines: KidsLogLine[],
  now = Date.now(),
  error: string | null = null,
): Promise<boolean> {
  const failed = 'failed' in park;
  return changes(
    await db
      .prepare(`UPDATE ${KIDS_CHECKS_TABLE} SET state = ?4, wait_reason = ?5, needs_decision = ?6, last_error = ?7, next_at = ?8, log_json = ?9, updated_at = ?10,
           transcript_job = CASE WHEN ?5 = 'transcript' THEN ?11 ELSE transcript_job END WHERE ${THIS_RUN}`)
      .bind(run.videoId, run.runId, run.contentKey, failed ? 'failed' : 'waiting', failed ? null : park.wait, failed ? 1 : 0, (failed ? park.failed : error)?.slice(0, 500) ?? null, failed ? null : park.nextAt, log(lines), now, failed ? null : (park.transcriptJob ?? null))
      .run(),
  ) > 0;
}

// ---------- people ----------

/** Check again: a failed row, or one an admin wants read once more. A transcript that failed is tried again too. The kids column follows. */
export async function requeueKidsCheck(db: SearchDb, videoId: string, now = Date.now()): Promise<boolean> {
  const [written] = await db.batch([
    db.prepare(`UPDATE ${KIDS_CHECKS_TABLE} SET ${FRESH}, transcript_job = NULL, transcript_from = ?2, next_at = ?2, updated_at = ?2 WHERE video_id = ?1 AND active = 1`).bind(videoId, now),
    kidsColumnStatement(db, videoId),
  ]);
  return changes(written) > 0;
}

/**
 * A person's decision about the content they looked at. It stands until that content changes: nothing the
 * job writes can replace it. False: the video was edited meanwhile, is no longer for kids, or is held for child
 * safety and the caller did not say `held` (a senior reviewer, who knows it is). "Suitable" then lifts the hold.
 */
export async function decideKidsCheck(db: SearchDb, input: { videoId: string; contentKey: string; suitable: boolean; userId: string; held?: boolean; now?: number }): Promise<boolean> {
  const now = input.now ?? Date.now();
  const [written] = await db.batch([
    db
      .prepare(
        `UPDATE ${KIDS_CHECKS_TABLE} SET state = ?3, wait_reason = NULL, needs_decision = 0, run_id = NULL, decided_by = 'person', decided_user = ?4, decided_at = ?5, last_error = NULL, next_at = NULL, updated_at = ?5,
           person_refused = CASE WHEN ?3 = 'suitable' THEN 0 ELSE 1 END, safety_hold = CASE WHEN ?3 = 'suitable' THEN 0 ELSE safety_hold END
         WHERE video_id = ?1 AND content_key = ?2 AND content_key <> '' AND active = 1 AND (safety_hold = 0 OR ?6 = 1)`,
      )
      .bind(input.videoId, input.contentKey, input.suitable ? 'suitable' : 'not_suitable', input.userId, now, input.held ? 1 : 0),
    kidsColumnStatement(db, input.videoId),
  ]);
  return changes(written) > 0;
}

/** The creator asks for another look: once per version of the content, and only when it was found not suitable. */
export async function askKidsCheckAgain(db: SearchDb, videoId: string, now = Date.now()): Promise<boolean> {
  return changes(
    await db.prepare(`UPDATE ${KIDS_CHECKS_TABLE} SET asked_at = ?2, needs_decision = 1, updated_at = ?2 WHERE video_id = ?1 AND active = 1 AND state = 'not_suitable' AND asked_at IS NULL`).bind(videoId, now).run(),
  ) > 0;
}

// ---------- views ----------

export interface KidsCheckView {
  videoId: string;
  channelId: string | null;
  category: string | null;
  state: KidsCheckState;
  waitReason: KidsWaitReason | null;
  needsDecision: boolean;
  /** Sent to child safety reports: the picture is not shown here, and only senior reviewers decide */
  held: boolean;
  contentKey: string;
  reasons: KidsReason[];
  checked: KidsChecked | null;
  model: string | null;
  decidedBy: 'ai' | 'person' | null;
  decidedUser: string | null;
  decidedAt: number | null;
  askedAt: number | null;
  /** The caption job that writes down what is said, while the check waits for it or when it failed */
  transcriptJob: string | null;
  attempts: number;
  log: KidsLogLine[];
  lastError: string | null;
  nextAt: number | null;
  updatedAt: number;
}

function parsed<T>(json: string | null): T | null {
  try {
    return json ? (JSON.parse(json) as T) : null;
  } catch {
    return null;
  }
}

export function toKidsCheckView(row: KidsCheckRow): KidsCheckView {
  const lines = parsed<KidsLogLine[]>(row.log_json);
  const held = Number(row.safety_hold) === 1;
  const reasons = parseKidsReasons(row.reasons_json).map((r) => ({ ...r, ...(r.quote ? { quote: r.quote.slice(0, KIDS_TEXT_LIMITS.quote) } : {}) }));
  if (Number(row.person_refused) === 1 && row.decided_by === 'ai') reasons.unshift({ code: 'refused_before', level: 'possible' });
  // Found by an earlier check: whoever opens it now still learns why it is held
  if (held && !reasons.some((r) => r.code === 'child_safety')) reasons.unshift({ code: 'child_safety', level: 'possible' });
  return {
    videoId: row.video_id,
    channelId: row.channel_id,
    category: row.category,
    state: row.state,
    waitReason: row.wait_reason,
    needsDecision: Number(row.needs_decision) === 1,
    held,
    contentKey: row.content_key,
    reasons,
    checked: parsed<KidsChecked>(row.checked_json),
    model: row.model,
    decidedBy: row.decided_by,
    decidedUser: row.decided_user,
    decidedAt: row.decided_at,
    askedAt: row.asked_at,
    transcriptJob: (row.state === 'waiting' && row.wait_reason === 'transcript') || reasons.some((r) => r.code === 'transcript_failed') ? row.transcript_job : null,
    attempts: Number(row.attempts) || 0,
    log: Array.isArray(lines) ? lines : [],
    lastError: row.last_error,
    nextAt: row.next_at,
    updatedAt: row.updated_at,
  };
}
