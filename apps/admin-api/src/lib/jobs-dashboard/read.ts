/**
 * Reads of the jobs dashboard (docs/admin/JOBS-DASHBOARD.md, API). Every query is one indexed seek with a limit;
 * nothing counts or scans jobs: totals come from job_gauge, job_hour and job_spend. The scopes a caller may see
 * go into every one of them, so restricted work is missing from totals as well as from lists.
 */
import {
  ADMIN_JOB_PIPELINES, JOB_ATTEMPTS_PAGE, JOB_EVENTS_PAGE, JOB_LIST_DEFAULT, JOB_LIST_MAX, JOB_PIPELINES, JOB_RANGE_MAX_DAYS, JOB_SOURCE_STALE_MS, JOB_STATE_FILTER_KEYS, JOB_STATE_FILTERS,
  isJobPipeline, jobStateFilterOf,
  type AdminJobKind, type JobAttempt, type JobAttemptLog, type JobAttemptRow, type JobAttemptsPage, type JobEventRow, type JobExport, type JobHead, type JobPipeline, type JobPipelineSummary,
  type JobScope, type JobsPage, type JobsQuery, type JobsSummary, type JobState, type JobStateFilter, type JobSummary,
} from '@al-ummah/shared-types';
import { logger } from '../logger';
import { resolveNames } from '../queue/names';
import type { D1Database } from '../types';

const HOUR_MS = 3_600_000;
const QUARTER_MS = 900_000;
const DAY_MS = 86_400_000;
const marks = (list: readonly unknown[]): string => list.map(() => '?').join(', ');

/** A time zone the runtime knows, or null */
export function validZone(zone: string | undefined): string | null {
  if (!zone || zone.length > 64) return null;
  try {
    // locale-format: machine
    return new Intl.DateTimeFormat('en-US', { timeZone: zone }).resolvedOptions().timeZone;
  } catch {
    return null;
  }
}

/** The last midnight in `zone`, whatever its offset was then (a day can be 23 or 25 hours long). */
export function zoneMidnight(now: number, zone: string): number {
  // locale-format: machine (the offset of a zone, never shown)
  const format = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' });
  const wall = (at: number) => {
    const p = Object.fromEntries(format.formatToParts(at).map((x) => [x.type, Number(x.value)]));
    return Date.UTC(p.year!, p.month! - 1, p.day!, p.hour!, p.minute!, p.second!);
  };
  const today = Math.floor(wall(now) / DAY_MS) * DAY_MS;
  // The offset at midnight can differ from the one now: correct the guess with the offset found there
  let at = today - (wall(now) - Math.floor(now / 1000) * 1000);
  for (let i = 0; i < 2; i++) at = today - (wall(at) - at);
  return at;
}

export async function readSummary(db: D1Database, scopes: readonly JobScope[], zone: string, bound: readonly string[], now = Date.now()): Promise<JobsSummary> {
  const since = Math.floor(now / HOUR_MS) - 23;
  const midnight = zoneMidnight(now, zone);
  const IN = marks(scopes);
  const [gauges, hours, spend, sources] = await db.batch([
    db.prepare(`SELECT pipeline, state, SUM(n) AS n FROM job_gauge WHERE scope IN (${IN}) GROUP BY pipeline, state`).bind(...scopes),
    db.prepare(`SELECT hour, SUM(done) AS done, SUM(failed) AS failed FROM job_hour WHERE scope IN (${IN}) AND hour >= ? GROUP BY hour`).bind(...scopes, since),
    db.prepare(`SELECT pipeline, SUM(micros) AS micros FROM job_spend WHERE scope IN (${IN}) AND quarter >= ? GROUP BY pipeline`).bind(...scopes, Math.floor(midnight / QUARTER_MS)),
    db.prepare('SELECT name, read_ms, error FROM job_source'),
  ]);
  const rows = new Map<JobPipeline, JobPipelineSummary>(JOB_PIPELINES.map((pipeline) => [pipeline, { pipeline, running: 0, queued: 0, waiting: 0, failed: 0, dlq: 0, oldestQueuedAt: null, spendMicros: 0 }]));
  for (const g of (gauges!.results ?? []) as { pipeline: string; state: JobState; n: number }[]) {
    const row = isJobPipeline(g.pipeline) ? rows.get(g.pipeline) : undefined;
    const key = jobStateFilterOf(g.state);
    if (row && key in row) row[key as 'running' | 'queued' | 'waiting' | 'failed' | 'dlq'] += Math.max(0, g.n);
  }
  for (const s of (spend!.results ?? []) as { pipeline: string; micros: number }[]) if (isJobPipeline(s.pipeline)) rows.get(s.pipeline)!.spendMicros = s.micros;

  // Only a pipeline with queued work has a wait to look up. Work due later is not waiting yet
  const waiting = [...rows.values()].filter((r) => r.queued > 0).flatMap((r) => scopes.map((scope) => ({ pipeline: r.pipeline, scope })));
  if (waiting.length) {
    const found = await db.batch(waiting.map((w) => db.prepare('SELECT queued_ms FROM job_head WHERE scope = ? AND pipeline = ? AND queued_ms IS NOT NULL AND queued_ms <= ? ORDER BY queued_ms LIMIT 1').bind(w.scope, w.pipeline, now)));
    waiting.forEach((w, i) => {
      const at = (found[i]!.results?.[0] as { queued_ms: number } | undefined)?.queued_ms;
      const row = rows.get(w.pipeline)!;
      if (at !== undefined) row.oldestQueuedAt = Math.min(row.oldestQueuedAt ?? at, at);
    });
  }

  const byHour = new Map(((hours!.results ?? []) as { hour: number; done: number; failed: number }[]).map((h) => [h.hour, h]));
  const list = Array.from({ length: 24 }, (_, i) => ({ at: (since + i) * HOUR_MS, succeeded: byHour.get(since + i)?.done ?? 0, failed: byHour.get(since + i)?.failed ?? 0 }));
  const succeeded = list.reduce((n, h) => n + h.succeeded, 0);
  const failed = list.reduce((n, h) => n + h.failed, 0);
  const pipelines = [...rows.values()];
  const oldest = pipelines.filter((p) => p.oldestQueuedAt !== null).sort((a, b) => a.oldestQueuedAt! - b.oldestQueuedAt!)[0];
  const read = new Map(((sources!.results ?? []) as { name: string; read_ms: number; error: string | null }[]).map((s) => [s.name, s]));
  return {
    asOf: now,
    zone,
    pipelines,
    totals: { succeeded, failed, failureRate: succeeded + failed ? failed / (succeeded + failed) : null, oldest: oldest ? { pipeline: oldest.pipeline, at: oldest.oldestQueuedAt! } : null, spendMicros: pipelines.reduce((n, p) => n + p.spendMicros, 0) },
    hours: list,
    sources: bound.map((name) => {
      const s = read.get(name);
      return { name, readAt: s?.read_ms || null, behind: !s || !!s.error || now - s.read_ms > JOB_SOURCE_STALE_MS };
    }),
  };
}

// ── The list ──────────────────────────────────────────────────────────────

export class BadJobsQuery extends Error {}

const ID = /^[A-Za-z0-9_.:@|-]{1,200}$/;
/** Reads and checks the list's filters. Legacy names (status, the admin job kinds) are the page's to translate. */
export function parseJobsQuery(q: Record<string, string | undefined>, now = Date.now()): JobsQuery {
  const bad = (what: string): never => {
    throw new BadJobsQuery(what);
  };
  const id = (name: 'channelId' | 'kind' | 'targetKind' | 'targetId') => (!q[name] ? undefined : ID.test(q[name]!) ? q[name]! : bad(`${name} is not valid`));
  const time = (name: 'from' | 'to') => {
    if (!q[name]) return undefined;
    const at = /^\d{10,14}$/.test(q[name]!) ? Number(q[name]) : Date.parse(q[name]!);
    return Number.isFinite(at) ? at : bad(`${name} is not a time`);
  };
  if (q.pipeline && !isJobPipeline(q.pipeline)) bad('pipeline is not valid');
  if (q.state && !JOB_STATE_FILTER_KEYS.includes(q.state as JobStateFilter)) bad('state is not valid');
  const from = time('from');
  const to = time('to');
  if (from !== undefined && ((to ?? now) < from || (to ?? now) - from > JOB_RANGE_MAX_DAYS * DAY_MS)) bad(`The time range must be at most ${JOB_RANGE_MAX_DAYS} days`);
  if (from === undefined && to !== undefined) bad('to needs from');
  if (!!q.targetKind !== !!q.targetId) bad('targetKind and targetId go together');
  const limit = q.limit === undefined ? JOB_LIST_DEFAULT : Number(q.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > JOB_LIST_MAX) bad(`limit must be 1 to ${JOB_LIST_MAX}`);
  const kind = id('kind');
  // A kind lives in one pipeline: naming it makes the seek exact
  const known = kind && Object.prototype.hasOwnProperty.call(ADMIN_JOB_PIPELINES, kind) ? ADMIN_JOB_PIPELINES[kind as AdminJobKind] : undefined;
  return {
    pipeline: (q.pipeline as JobPipeline | undefined) ?? known,
    state: q.state as JobStateFilter | undefined,
    channelId: id('channelId'),
    kind,
    targetKind: id('targetKind'),
    targetId: id('targetId'),
    from,
    to,
    cursor: q.cursor || undefined,
    limit,
  };
}

interface Cursor {
  u: number;
  i: string;
  /** The filters it continues */
  f: string;
}
const filterKey = (q: JobsQuery, scopes: readonly JobScope[]): string => JSON.stringify([q.pipeline, q.state, q.channelId, q.kind, q.targetKind, q.targetId, q.from, q.to, scopes]);
const encode = (c: Cursor): string => btoa(unescape(encodeURIComponent(JSON.stringify(c)))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
/** A cursor names a place in a list the caller may see anyway: the filters and the scope come from the request, never from it. */
function decode(text: string, f: string): Cursor {
  try {
    const c = JSON.parse(decodeURIComponent(escape(atob(text.replace(/-/g, '+').replace(/_/g, '/'))))) as Cursor;
    if (Number.isFinite(c.u) && typeof c.i === 'string' && c.f === f) return c;
  } catch {
    // Not ours: the same answer as one of another list
  }
  throw new BadJobsQuery('The cursor belongs to another list');
}

interface Stream {
  where: string;
  args: (string | number)[];
}

/** The index seeks behind one set of filters; their results are merged newest first. */
export function listStreams(q: JobsQuery, scopes: readonly JobScope[], present: readonly { pipeline: string; state: string }[]): Stream[] {
  const states = q.state ? (JOB_STATE_FILTERS[q.state] as readonly JobState[]) : null;
  const rest: Stream = { where: '', args: [] };
  const and = (sql: string, ...args: (string | number)[]) => {
    rest.where += ` AND ${sql}`;
    rest.args.push(...args);
  };
  if (q.kind) and('kind = ?', q.kind);
  if (q.from !== undefined) and('updated_ms >= ?', q.from);
  if (q.to !== undefined) and('updated_ms < ?', q.to);
  const scopeIn = `scope IN (${marks(scopes)})`;
  if (q.targetId || q.channelId) {
    if (q.pipeline) and('pipeline = ?', q.pipeline);
    if (states) and(`state IN (${marks(states)})`, ...states);
    if (q.targetId && q.channelId) and('channel_id = ?', q.channelId);
    const head: Stream = q.targetId ? { where: 'item_id = ? AND item_kind = ?', args: [q.targetId, q.targetKind!] } : { where: 'channel_id = ?', args: [q.channelId!] };
    return [{ where: `${head.where} AND ${scopeIn}${rest.where}`, args: [...head.args, ...scopes, ...rest.args] }];
  }
  if (!states) return scopes.map((scope) => ({ where: `scope = ?${q.pipeline ? ' AND pipeline = ?' : ''}${rest.where}`, args: [scope, ...(q.pipeline ? [q.pipeline] : []), ...rest.args] }));
  // A state across pipelines: one seek for each pipeline that has such a job now
  const pairs = new Set(present.filter((p) => (states as readonly string[]).includes(p.state) && (!q.pipeline || p.pipeline === q.pipeline)).map((p) => `${p.pipeline} ${p.state}`));
  return scopes.flatMap((scope) => [...pairs].map((pair) => ({ where: `scope = ? AND pipeline = ? AND state = ?${rest.where}`, args: [scope, ...pair.split(' '), ...rest.args] })));
}

export const LIST_SQL = (where: string, after: boolean): string => `SELECT * FROM job_head WHERE ${where}${after ? ' AND (updated_ms, id) < (?, ?)' : ''} ORDER BY updated_ms DESC, id DESC LIMIT ?`;

export async function readList(db: D1Database, search: D1Database | undefined, scopes: readonly JobScope[], q: JobsQuery, now = Date.now()): Promise<JobsPage> {
  const limit = q.limit ?? JOB_LIST_DEFAULT;
  const f = filterKey(q, scopes);
  const after = q.cursor ? decode(q.cursor, f) : null;
  const gauges = ((await db.prepare(`SELECT pipeline, state, SUM(n) AS n FROM job_gauge WHERE scope IN (${marks(scopes)}) AND n > 0 GROUP BY pipeline, state`).bind(...scopes).all<{ pipeline: string; state: JobState; n: number }>()).results ?? []) as { pipeline: string; state: JobState; n: number }[];
  const streams = listStreams(q, scopes, gauges);
  const pages = streams.length ? await db.batch<JobHead>(streams.map((s) => db.prepare(LIST_SQL(s.where, !!after)).bind(...s.args, ...(after ? [after.u, after.i] : []), limit + 1))) : [];
  const merged = pages.flatMap((p) => p.results ?? []).sort((a, b) => b.updated_ms - a.updated_ms || (a.id < b.id ? 1 : -1));
  const rows = merged.slice(0, limit);
  const last = rows.at(-1);
  const counted = !q.channelId && !q.targetId && !q.kind && q.from === undefined;
  const states = q.state ? (JOB_STATE_FILTERS[q.state] as readonly JobState[]) : null;
  return {
    asOf: now,
    jobs: await withTranscriptCounts(search, await withNames(search, rows)),
    nextCursor: merged.length > limit && last ? encode({ u: last.updated_ms, i: last.id, f }) : null,
    total: counted ? gauges.filter((g) => (!q.pipeline || g.pipeline === q.pipeline) && (!states || states.includes(g.state))).reduce((n, g) => n + g.n, 0) : null,
  };
}

/** Titles and channel names as they are now, one read for the whole page. The projection never keeps them. */
export async function withNames(search: D1Database | undefined, rows: readonly JobHead[]): Promise<JobSummary[]> {
  const of = (kind: string) => rows.filter((r) => r.item_kind === kind).map((r) => r.item_id);
  const names = await resolveNames(search, { videos: of('video'), channels: [...of('channel'), ...rows.map((r) => r.channel_id)], posts: of('post'), profiles: [] });
  const title = (r: JobHead): string | null => (r.item_kind === 'video' ? names.videos : r.item_kind === 'channel' ? names.channels : r.item_kind === 'post' ? names.posts : null)?.get(r.item_id!) ?? null;
  return rows.map((r) => ({
    id: r.id,
    pipeline: r.pipeline,
    kind: r.kind,
    item: r.item_kind && r.item_id ? { kind: r.item_kind, id: r.item_id, title: title(r) } : null,
    channel: r.channel_id ? { id: r.channel_id, name: names.channels.get(r.channel_id) ?? null } : null,
    state: r.state,
    phase: r.phase,
    reason: r.reason,
    attempt: r.attempt,
    maxAttempts: r.max_attempts,
    progress: r.progress,
    createdAt: r.created_ms,
    updatedAt: r.updated_ms,
    startedAt: r.started_ms,
    finishedAt: r.finished_ms,
    nextRunAt: r.next_run_ms,
  }));
}

const TRANSCRIPTS_KIND: AdminJobKind = 'captions.recover-transcripts';
const ADMIN_ID = 'admin:';

/**
 * What the lost transcripts job has counted, from the job itself: the projection keeps no results. These two
 * numbers only, never another result, and a read only when the page has such a job. The list never fails over them.
 */
async function withTranscriptCounts(search: D1Database | undefined, jobs: JobSummary[]): Promise<JobSummary[]> {
  const ids = jobs.filter((j) => j.kind === TRANSCRIPTS_KIND && j.id.startsWith(ADMIN_ID)).map((j) => j.id.slice(ADMIN_ID.length));
  if (!search || !ids.length) return jobs;
  try {
    const { results } = await search
      .prepare(`SELECT id, json_extract(result, '$.recovered') AS recovered, json_extract(result, '$.gone') AS gone FROM admin_jobs WHERE id IN (SELECT value FROM json_each(?)) AND kind = ?`)
      .bind(JSON.stringify(ids), TRANSCRIPTS_KIND)
      .all<{ id: string; recovered: unknown; gone: unknown }>();
    const counts = new Map((results ?? []).map(({ id, recovered, gone }) => [ADMIN_ID + id, typeof recovered === 'number' && typeof gone === 'number' ? { recovered, gone } : null]));
    return jobs.map((j) => (counts.has(j.id) ? { ...j, transcripts: counts.get(j.id)! } : j));
  } catch (error) {
    logger.warn('[Jobs] The transcript counts could not be read', { error: error instanceof Error ? error.message : String(error) });
    return jobs;
  }
}

// ── One job ───────────────────────────────────────────────────────────────

export const readHead = (db: D1Database, scopes: readonly JobScope[], id: string): Promise<JobHead | null> => db.prepare(`SELECT * FROM job_head WHERE id = ? AND scope IN (${marks(scopes)})`).bind(id, ...scopes).first<JobHead>();

const attemptOf = (a: JobAttemptRow): JobAttempt => ({ seq: a.seq, run: a.generation, attempt: a.attempt, state: a.state, reason: a.reason, startedAt: a.started_ms, finishedAt: a.finished_ms });
const lineOf = (l: JobEventRow) => ({ at: l.at_ms, code: l.code, phase: l.phase, reason: l.reason, progress: l.progress });

/** The attempts before the current one, newest first */
export async function readAttempts(db: D1Database, head: JobHead, before?: number): Promise<JobAttemptsPage> {
  const { results } = await db.prepare('SELECT * FROM job_attempt WHERE job_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?').bind(head.id, before ?? head.attempt_seq, JOB_ATTEMPTS_PAGE + 1).all<JobAttemptRow>();
  const rows = results ?? [];
  const page = rows.slice(0, JOB_ATTEMPTS_PAGE);
  return { attempts: page.map(attemptOf), nextBefore: rows.length > JOB_ATTEMPTS_PAGE ? page.at(-1)!.seq : null };
}

/** One attempt's log, oldest line first; `after` is the last answer's nextAfter */
export async function readAttemptLog(db: D1Database, id: string, seq: number, after?: string): Promise<JobAttemptLog | null> {
  const m = after ? /^(\d{1,15})\.(.{1,200})$/.exec(after) : null;
  if (after && !m) throw new BadJobsQuery('after is not valid');
  const [attempt, lines] = await db.batch([
    db.prepare('SELECT * FROM job_attempt WHERE job_id = ? AND seq = ?').bind(id, seq),
    db.prepare('SELECT * FROM job_event WHERE job_id = ? AND seq = ? AND (at_ms, eid) > (?, ?) ORDER BY at_ms, eid LIMIT ?').bind(id, seq, m ? Number(m[1]) : 0, m ? m[2]! : '', JOB_EVENTS_PAGE + 1),
  ]);
  const row = attempt!.results?.[0] as JobAttemptRow | undefined;
  if (!row) return null;
  const rows = (lines!.results ?? []) as JobEventRow[];
  const page = rows.slice(0, JOB_EVENTS_PAGE);
  const last = page.at(-1);
  return { ...attemptOf(row), lines: page.map(lineOf), nextAfter: rows.length > JOB_EVENTS_PAGE && last ? `${last.at_ms}.${last.eid}` : null };
}

/** False when the first line kept is not the job's beginning: it was under way when the dashboard first saw it. */
export async function startsComplete(db: D1Database, id: string): Promise<boolean> {
  const first = await db.prepare('SELECT code FROM job_event WHERE job_id = ? ORDER BY seq, at_ms, eid LIMIT 1').bind(id).first<{ code: string }>();
  return first?.code === 'created' || first?.code === 'waiting';
}

const iso = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());
/** An export holds at most this many lines; a job with more says so in `gaps` */
export const EXPORT_LINES = 5000;

/** Everything kept about one job, whatever the page shows. Ids only: an erasure cannot reach a file somebody already downloaded. */
export async function exportJob(db: D1Database, head: JobHead, now = Date.now()): Promise<JobExport> {
  const [attempts, lines] = await db.batch([
    db.prepare('SELECT * FROM job_attempt WHERE job_id = ? ORDER BY seq').bind(head.id),
    db.prepare('SELECT * FROM job_event WHERE job_id = ? ORDER BY seq, at_ms, eid LIMIT ?').bind(head.id, EXPORT_LINES + 1),
  ]);
  const complete = await startsComplete(db, head.id);
  const all = (lines!.results ?? []) as JobEventRow[];
  const bySeq = new Map<number, JobEventRow[]>();
  for (const l of all.slice(0, EXPORT_LINES)) bySeq.set(l.seq, [...(bySeq.get(l.seq) ?? []), l]);
  const [job] = await withNames(undefined, [head]);
  const { createdAt, updatedAt, startedAt, finishedAt, nextRunAt, item, channel, ...shown } = job!;
  const rows = (attempts!.results ?? []) as JobAttemptRow[];
  return {
    exportedAt: new Date(now).toISOString(),
    job: { ...shown, item: item && { kind: item.kind, id: item.id }, channel: channel && { id: channel.id }, createdAt: iso(createdAt)!, updatedAt: iso(updatedAt)!, startedAt: iso(startedAt), finishedAt: iso(finishedAt), nextRunAt: iso(nextRunAt), spendUsd: head.spend / 1_000_000 },
    attempts: rows.map((a, i) => ({
      run: a.generation,
      attempt: a.attempt,
      state: a.state,
      reason: a.reason,
      startedAt: iso(a.started_ms),
      finishedAt: iso(a.finished_ms),
      lines: (bySeq.get(a.seq) ?? []).map((l) => ({ at: iso(l.at_ms)!, event: l.code, phase: l.phase, reason: l.reason, progress: l.progress })),
      gap: (i === 0 && !complete) || !bySeq.has(a.seq),
    })),
    gaps: [...(complete ? [] : ['before_first_record']), ...(all.length > EXPORT_LINES ? ['too_many_lines'] : [])],
  };
}
