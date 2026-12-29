/**
 * Original publish dates for videos that are already imported (admin job 'import.original-dates'): the
 * date each was first published, as its publish date (lib/published.ts), so the channel has its
 * original order.
 *
 *   check   reads every imported video and records what would change; writes no video
 *   apply   changes those, on the fresh copy: a video whose date a person chose meanwhile is left alone
 *   undo    puts the dates from before back, where the date is still the one apply set
 *
 * The dates come from admin-api (what the import tool sent for each file) and from the videos' own
 * records (Move from YouTube). A run is one object in global_settings; each phase is one job on it, in
 * steps of STEP videos, and a step may run twice. A failed job gets the usual Errors page item with Retry.
 */
import {
	ORIGINAL_DATE_STATES, ORIGINAL_DATES_PAGE_SIZE, type AdminJob, type OriginalDateItem, type OriginalDateList, type OriginalDateState,
	type OriginalDatesPhase, type OriginalDatesRun, type OriginalDatesView, type SearchDb, type VideoObject,
} from '@al-ummah/shared-types';
import R2Repository from '../r2Repo';
import { patchVideo } from '../videoWrites';
import { applyOriginalDate, FIRST_ORIGINAL_DATE, isPublishedState, originalPublishDate } from '../published';
import { bumpVideoListGenerationNow } from '../videoListCache';
import { createJob, listJobs, type JobEnv, type JobOutcome } from './jobs';

export const ORIGINAL_DATES_JOB_KIND = 'import.original-dates' as const;
const PREFIX = 'admin-import/original-dates/';
const STEP = 40;
const AT_ONCE = 8;
/** D1 binds at most 100 values a statement. */
const IDS = 90;

interface Entry {
	id: string;
	/** What the import sent; after the check, the date to use (null: none is known) */
	date: string | null;
	state?: OriginalDateState;
	/** `chosen`, but released and with a known other date: apply may change it when asked to */
	changeable?: true;
	/** Before apply: the publish date, the stored original date, and whether everyone could see it */
	from?: string | null;
	fromOriginal?: string | null;
	wasPublic?: true;
	outcome?: 'changed' | 'restored' | 'kept';
}

interface RunRecord {
	id: string;
	channelId: string;
	batchId: string | null;
	includeChosen: boolean;
	createdAt: string;
	entries: Entry[];
}

export interface OriginalDatesEnv extends JobEnv {
	videos: R2Bucket;
	global_settings: R2Bucket;
	SEARCH_DB: SearchDb;
}

interface Params { runId: string; batchId: string | null; phase: OriginalDatesPhase; next: number }

export class OriginalDatesError extends Error {
	constructor(readonly status: 404 | 409, readonly code: string, message: string) {
		super(message);
	}
}

const runKey = (id: string) => `${PREFIX}${id}.json`;
const time = (date: string | null | undefined) => (date ? Date.parse(date) : NaN);
const same = (a: string | null | undefined, b: string | null | undefined) => (a || null) === (b || null) || time(a) === time(b);

async function readRun(env: OriginalDatesEnv, id: string): Promise<RunRecord | null> {
	const object = await env.global_settings.get(runKey(id));
	return object ? ((await object.json()) as RunRecord) : null;
}
const saveRun = (env: OriginalDatesEnv, run: RunRecord) =>
	env.global_settings.put(runKey(run.id), JSON.stringify(run), { httpMetadata: { contentType: 'application/json' } });

type Found = Pick<Entry, 'date' | 'state' | 'changeable' | 'from' | 'fromOriginal' | 'wasPublic'>;

/** What to do with a video now. `sent`: the date its import came with. `premiered`: it was shown as a premiere here. */
export function classifyOriginalDate(video: VideoObject | null, channelId: string, sent: string | null, premiered: boolean, now = Date.now()): Found {
	if (!video || video.isDeleted || video.channelId !== channelId) return { date: sent, state: 'gone' };
	const usable = time(sent) >= FIRST_ORIGINAL_DATE && time(sent) <= now;
	const date = usable ? new Date(sent!).toISOString() : originalPublishDate(video, now);
	const wasPublic = !!video.publishedAt || isPublishedState(video);
	const found = { date, from: video.publishedAt ?? null, fromOriginal: video.originalPublishedAt ?? null, ...(wasPublic ? { wasPublic: true as const } : {}) };
	const scheduled = video.scheduledPublishStatus === 'scheduled' || video.scheduledPublishStatus === 'publishing';
	const chosen = premiered || video.publishedViaSchedule === true || scheduled || !!video.premiereHold;
	if (!date) return { ...found, state: chosen ? 'chosen' : 'unknown' };
	if (wasPublic ? same(video.publishedAt, date) : !chosen && same(originalPublishDate(video, now), date)) return { ...found, state: 'right' };
	return chosen ? { ...found, state: 'chosen', ...(wasPublic ? { changeable: true as const } : {}) } : { ...found, state: 'change' };
}

/** Which of these videos were premieres here. */
async function premieres(env: OriginalDatesEnv, ids: string[]): Promise<Set<string>> {
	if (!ids.length) return new Set();
	const { results } = await env.SEARCH_DB
		.prepare(`SELECT premiere_video_id AS id FROM live_stream_metadata WHERE premiere_video_id IN (${ids.map(() => '?').join(', ')}) AND status IN ('live', 'ended')`)
		.bind(...ids)
		.all<{ id: string }>();
	return new Set((results ?? []).map((r) => r.id));
}

async function step(env: OriginalDatesEnv, run: RunRecord, phase: OriginalDatesPhase, entries: Entry[]): Promise<boolean> {
	const repo = new R2Repository<VideoObject>(env.videos);
	const todo = entries.filter((e) => (phase === 'check' ? true : phase === 'apply' ? e.state === 'change' || (run.includeChosen && e.changeable) : e.outcome === 'changed'));
	const shown = phase === 'undo' ? new Set<string>() : await premieres(env, todo.map((e) => e.id));
	let listed = false;
	const one = async (e: Entry) => {
		if (phase === 'check') {
			Object.assign(e, classifyOriginalDate(await repo.getObject(e.id), run.channelId, e.date, shown.has(e.id)));
			return;
		}
		const date = e.date!;
		let outcome: Entry['outcome'] = 'kept';
		let before: Found | null = null;
		const saved = await patchVideo(repo, e.id, (fresh) => {
			outcome = 'kept';
			before = null;
			if (phase === 'apply') {
				const found = classifyOriginalDate(fresh, run.channelId, date, shown.has(e.id));
				// Its date is right by now: an earlier try of this step wrote it
				if (found.state === 'right') outcome = 'changed';
				if (found.state !== 'change' && !(run.includeChosen && found.changeable)) return false;
				before = found;
				applyOriginalDate(fresh, date);
				if (found.wasPublic) fresh.publishedAt = date;
			} else {
				if (fresh.isDeleted) return false;
				const mine = same(fresh.originalPublishedAt, date) && (e.wasPublic ? same(fresh.publishedAt, date) : !fresh.publishedAt);
				if (!mine) {
					// Put back by an earlier try of this step
					if (same(fresh.publishedAt, e.from) && same(fresh.originalPublishedAt, e.fromOriginal)) outcome = 'restored';
					return false;
				}
				if (e.from) fresh.publishedAt = e.from;
				else delete fresh.publishedAt;
				if (e.fromOriginal) fresh.originalPublishedAt = e.fromOriginal;
				else delete fresh.originalPublishedAt;
			}
			outcome = phase === 'apply' ? 'changed' : 'restored';
			return {};
		});
		e.outcome = saved.status === 'ok' ? outcome : 'kept';
		if (saved.status === 'ok' && saved.changed) {
			if (before) Object.assign(e, { from: (before as Found).from, fromOriginal: (before as Found).fromOriginal, wasPublic: (before as Found).wasPublic });
			if (isPublishedState(saved.video)) listed = true;
		}
	};
	for (let i = 0; i < todo.length; i += AT_ONCE) await Promise.all(todo.slice(i, i + AT_ONCE).map(one));
	return listed;
}

/** One step of a phase. */
export async function runOriginalDates(env: OriginalDatesEnv, job: AdminJob): Promise<JobOutcome> {
	const params = job.params as unknown as Params;
	const run = await readRun(env, params.runId);
	if (!run) throw new Error('import.original-dates: the run is gone');
	const listed = await step(env, run, params.phase, run.entries.slice(params.next, params.next + STEP));
	await saveRun(env, run);
	// Places in the public lists changed
	if (listed) await bumpVideoListGenerationNow(env);
	const next = params.next + STEP;
	const { total, counts, changed, restored, kept } = summary(run);
	const result = { processed: Math.min(next, total), total, ...counts, changed, restored, kept };
	return next >= total ? { done: true, result } : { done: false, params: { ...params, next }, result };
}

function summary(run: RunRecord) {
	const counts = Object.fromEntries(ORIGINAL_DATE_STATES.map((s) => [s, 0])) as Record<OriginalDateState, number>;
	const outcomes = { changed: 0, restored: 0, kept: 0 };
	let chosenChangeable = 0;
	for (const e of run.entries) {
		if (e.state) counts[e.state]++;
		if (e.changeable) chosenChangeable++;
		if (e.outcome) outcomes[e.outcome]++;
	}
	return { total: run.entries.length, counts, chosenChangeable, ...outcomes };
}

const view = (run: RunRecord, job: AdminJob): OriginalDatesRun => ({
	id: run.id,
	channelId: run.channelId,
	batchId: run.batchId,
	phase: (job.params as unknown as Params).phase,
	includeChosen: run.includeChosen,
	...summary(run),
	job: {
		id: job.id, kind: job.kind, status: job.status, attempts: job.attempts, maxAttempts: job.maxAttempts, nextRunAt: job.nextRunAt,
		lastError: job.lastError, actorId: job.actorId, createdAt: job.createdAt, updatedAt: job.updatedAt,
	},
});

const channelJobs = (env: OriginalDatesEnv, channelId: string) => listJobs(env, { kind: ORIGINAL_DATES_JOB_KIND, targetKind: 'channel', targetId: channelId, limit: 100 });

/** Runs of one channel follow each other: two at once would each keep the other's dates as "before". */
async function refuseWhileRunning(env: OriginalDatesEnv, channelId: string): Promise<AdminJob[]> {
	const jobs = await channelJobs(env, channelId);
	if (jobs.some((j) => j.status === 'queued' || j.status === 'running' || j.status === 'retrying')) throw new OriginalDatesError(409, 'original_dates_running', 'Another run of this channel is not finished yet');
	return jobs;
}

/** The id is the run's phase: two presses at once make one job. */
const queue = (env: OriginalDatesEnv, run: RunRecord, phase: OriginalDatesPhase, actorId: string) =>
	createJob(env, { id: `${run.id}-${phase}`, kind: ORIGINAL_DATES_JOB_KIND, targetKind: 'channel', targetId: run.channelId, params: { runId: run.id, batchId: run.batchId, phase, next: 0 } satisfies Params as unknown as Record<string, unknown>, actorId });

export interface OriginalDatesInput { channelId: string; batchId: string | null; videos: Array<{ videoId: string; date: string | null }> }

/** Starts a check. For a whole channel, the videos its creator moved from YouTube are part of it. */
export async function startOriginalDatesCheck(env: OriginalDatesEnv, input: OriginalDatesInput, actorId: string): Promise<OriginalDatesRun> {
	await refuseWhileRunning(env, input.channelId);
	const entries = new Map<string, Entry>(input.videos.map((v) => [v.videoId, { id: v.videoId, date: v.date }]));
	if (!input.batchId) {
		const { results } = await env.SEARCH_DB
			.prepare('SELECT DISTINCT video_id AS id FROM yt_import_items WHERE channel_id = ? AND video_id IS NOT NULL')
			.bind(input.channelId)
			.all<{ id: string }>();
		for (const { id } of results ?? []) if (!entries.has(id)) entries.set(id, { id, date: null });
	}
	const run: RunRecord = { id: crypto.randomUUID(), channelId: input.channelId, batchId: input.batchId, includeChosen: false, createdAt: new Date().toISOString(), entries: [...entries.values()] };
	await saveRun(env, run);
	return view(run, await queue(env, run, 'check', actorId));
}

async function latest(env: OriginalDatesEnv, jobs: AdminJob[], batchId: string | null): Promise<{ run: RunRecord; job: AdminJob } | null> {
	const job = jobs.find((j) => ((j.params as unknown as Params).batchId ?? null) === batchId);
	const run = job && (await readRun(env, (job.params as unknown as Params).runId));
	return run ? { run, job } : null;
}

/** Applies the latest check, or undoes the latest apply. The run named must still be the latest. */
export async function continueOriginalDates(env: OriginalDatesEnv, runId: string, phase: 'apply' | 'undo', includeChosen: boolean, actorId: string): Promise<OriginalDatesRun> {
	const run = await readRun(env, runId);
	if (!run) throw new OriginalDatesError(404, 'original_dates_not_found', 'No such run');
	const now = await latest(env, await refuseWhileRunning(env, run.channelId), run.batchId);
	const was = now?.run.id === runId ? (now.job.params as unknown as Params).phase : null;
	const ready = phase === 'apply' ? was === 'check' && now!.job.status === 'succeeded' : was === 'apply';
	if (!ready) throw new OriginalDatesError(409, 'original_dates_stale', 'Another run followed this one: check again');
	if (phase === 'apply') {
		run.includeChosen = includeChosen;
		await saveRun(env, run);
	}
	return view(run, await queue(env, run, phase, actorId));
}

/** The latest run of a channel's imports (or of one batch), and a page of one of its lists. */
export async function readOriginalDates(env: OriginalDatesEnv, query: { channelId: string; batchId: string | null; list?: OriginalDateList; offset?: number; limit?: number }): Promise<OriginalDatesView> {
	const found = await latest(env, await channelJobs(env, query.channelId), query.batchId);
	if (!found) return { run: null };
	const out: OriginalDatesView = { run: view(found.run, found.job) };
	if (query.list) {
		const offset = query.offset ?? 0;
		const entries = found.run.entries.filter((e) => (query.list === 'kept' ? e.outcome === 'kept' : e.state === query.list));
		const page = entries.slice(offset, offset + (query.limit ?? ORIGINAL_DATES_PAGE_SIZE));
		const titles = await titlesOf(env, page.map((e) => e.id));
		out.list = {
			name: query.list, total: entries.length, offset,
			items: page.map((e): OriginalDateItem => ({ videoId: e.id, title: titles.get(e.id) ?? null, from: e.from ?? null, date: e.date })),
		};
	}
	return out;
}

async function titlesOf(env: OriginalDatesEnv, ids: string[]): Promise<Map<string, string>> {
	const titles = new Map<string, string>();
	for (let i = 0; i < ids.length; i += IDS) {
		const part = ids.slice(i, i + IDS);
		const { results } = await env.SEARCH_DB
			.prepare(`SELECT id, admin_title AS title FROM content_ownership WHERE kind = 'video' AND id IN (${part.map(() => '?').join(', ')})`)
			.bind(...part)
			.all<{ id: string; title: string | null }>();
		for (const r of results ?? []) if (r.title) titles.set(r.id, r.title);
	}
	return titles;
}
