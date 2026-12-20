/**
 * "Translate titles" in Studio's bulk edit (shared-types bulk-translate.ts): one queued, resumable job
 * per request translates each video's title, and description when asked, from its own other language.
 *
 * - Nothing is written to a video. Each translation is kept beside the video's captions
 *   (`subtitles/<video>/metadata-translations/<to>-<field>.json`, deleted with the video) with the
 *   hash of the text it was made from, so a repeated step, a retry or a second run over the same
 *   videos never pays twice. The creator reviews them and PATCH /api/videos/bulk saves them.
 * - Every call goes through translateInline: the kill switch, fair use, the cache, the audit row and
 *   the processor's budget. `bulk` mode refuses Quran outside {…} instead of translating it.
 * - When the allowance is used up the job waits and continues by itself. The creator only sees
 *   `queued`; why, and when it resets, is the job's note in the admin (Jobs).
 * - A text that still fails after MAX_TRIES fails the job once the rest is done: that raises its
 *   Errors page item with Retry, and the creator gets Retry too. Both run only what failed.
 */
import {
	BULK_TRANSLATE_JOB, INLINE_TRANSLATE_LIMITS, dateTimeFormat, otherTitleLanguage, resolveNeedsAction, textByLanguage,
	type AdminJob, type BulkTranslateField, type BulkTranslateItem, type BulkTranslateRow, type BulkTranslateRun, type BulkTranslateState,
	type ErrorReporterEnv, type TitleLanguage, type VideoObject,
} from '@al-ummah/shared-types';
import R2Repository from '../r2Repo';
import { canOnVideo, loadChannelRecord, memoChannels } from '../channelAccess';
import { adminJobFailedKey, flagAdminJobFailed, type JobEnv, type JobOutcome } from '../admin/jobs';
import { readCaptionSettings } from '../captions/jobs';
import { logger } from '../logger';
import { TranslateHttpError, nextUtcMidnight, sha256Hex, translateInline, type InlineTranslateEnv, type InlineTranslateResult } from './inline';

/** Videos one step reads */
const STEP = 20;
/** Titles sent together; descriptions are long and go a few at a time */
const TITLES_PER_CALL = 10;
const DESCRIPTION_CHARS_PER_CALL = 6000;
/** Times a text is tried before it counts as failed */
const MAX_TRIES = 3;
const TRY_DELAY_SECONDS = 30;
/** A waiting job looks again at least this often, so a raised budget is picked up the same day */
const MAX_WAIT_SECONDS = 3 * 3600;

export type BulkTranslateEnv = Omit<JobEnv & InlineTranslateEnv, 'subtitles'> & { videos: R2Bucket; channels: R2Bucket; subtitles?: R2Bucket };

export interface BulkTranslateParams {
	ids: string[];
	from: TitleLanguage;
	descriptions: boolean;
	replace: boolean;
	/** An earlier run of this job failed: its Errors page item is open */
	failedBefore?: true;
}
/** `tries`: calls that failed for this video's remaining texts */
type Progress = BulkTranslateItem & { tries?: number };
interface Saved {
	source: string;
	text: string;
	quran?: true;
}
interface Work {
	item: Progress;
	video: VideoObject;
	field: BulkTranslateField;
	text: string;
	hash: string;
}

const paramsOf = (job: AdminJob) => job.params as unknown as BulkTranslateParams;
const fieldsOf = (params: BulkTranslateParams): BulkTranslateField[] => (params.descriptions ? ['title', 'description'] : ['title']);
const progressOf = (job: AdminJob): Progress[] => {
	const params = paramsOf(job);
	return (job.result?.items as Progress[] | undefined)
		?? params.ids.map((videoId) => ({ videoId, title: 'queued', ...(params.descriptions ? { description: 'queued' as const } : {}) }));
};
const savedKey = (videoId: string, to: TitleLanguage, field: BulkTranslateField) => `${videoId}/metadata-translations/${to}-${field}.json`;

/** A video's title or description per language. */
export function videoText(video: Pick<VideoObject, 'title' | 'description'>, field: BulkTranslateField): Record<TitleLanguage, string> {
	const v = video as Record<string, unknown>;
	return textByLanguage(v[field] as string | undefined, v[`${field}Localized`] as Record<string, string> | undefined);
}

function editable(env: BulkTranslateEnv, channelId: string, actorId: string) {
	const access = memoChannels(env as never);
	return async (video: VideoObject | null): Promise<boolean> => {
		if (!video || video.isDeleted || video.channelId !== channelId) return false;
		const channel = await loadChannelRecord(access, channelId);
		return !!channel && !channel.isDeleted && canOnVideo(access, video as never, actorId, 'video.edit');
	};
}

async function readSaved(env: BulkTranslateEnv, videoId: string, to: TitleLanguage, field: BulkTranslateField): Promise<Saved | null> {
	const object = await env.subtitles!.get(savedKey(videoId, to, field));
	if (!object) return null;
	try {
		const saved = JSON.parse(await object.text()) as Saved;
		return typeof saved?.source === 'string' && typeof saved.text === 'string' ? saved : null;
	} catch {
		return null;
	}
}

/** The run as its creator sees it. A text that failed but will be tried again is still queued. */
export function bulkTranslateRun(job: AdminJob): BulkTranslateRun {
	const params = paramsOf(job);
	return {
		id: job.id,
		status: job.status === 'succeeded' ? 'done' : job.status === 'failed' || job.status === 'cancelled' ? job.status : 'working',
		from: params.from,
		to: otherTitleLanguage(params.from),
		descriptions: params.descriptions,
		replace: params.replace,
		items: progressOf(job).map(({ tries: _tries, ...item }) => {
			const out: BulkTranslateItem = { ...item };
			// A job stopped for good leaves nothing queued: what is left can be retried
			if (job.status === 'failed') for (const field of fieldsOf(params)) if (out[field] === 'queued') out[field] = 'failed';
			return out;
		}),
	};
}

/** The texts of some of the run's videos, to review: the source as it is now and its translation. */
export async function bulkTranslateRows(env: BulkTranslateEnv, job: AdminJob, ids: string[]): Promise<BulkTranslateRow[]> {
	const params = paramsOf(job);
	const to = otherTitleLanguage(params.from);
	const mine = new Set(params.ids);
	const mayEdit = editable(env, job.targetId, job.actorId);
	const repo = new R2Repository<VideoObject>(env.videos);
	const rows = await Promise.all(ids.filter((id) => mine.has(id)).map(async (videoId): Promise<BulkTranslateRow | null> => {
		const video = await repo.getObject(videoId);
		if (!(await mayEdit(video))) return null;
		const row: BulkTranslateRow = { videoId };
		for (const field of fieldsOf(params)) {
			const text = videoText(video!, field);
			const source = text[params.from];
			if (!source.trim()) continue;
			const saved = await readSaved(env, videoId, to, field);
			// Edited since: the old translation is not offered for the new text
			const translation = saved && !saved.quran && saved.source === (await sha256Hex(source)) ? saved.text : '';
			row[field] = { source, current: text[to], translation };
		}
		return row;
	}));
	return rows.filter((row): row is BulkTranslateRow => !!row);
}

/** The site's allowance is used up (or translation is off): the rest of the run waits. */
class Waiting extends Error {
	constructor(readonly note: string, readonly seconds: number) { super(note); }
}

const clockTime = (at: Date, timeZone: string) =>
	dateTimeFormat('en-US', { timeZone, month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(at);

async function waitFor(env: BulkTranslateEnv, code: string, now: Date): Promise<Waiting> {
	if (code === 'translation_paused') return new Waiting('Waiting: title translation is switched off in Captions & translation.', MAX_WAIT_SECONDS);
	const monthly = code === 'budget_spent' && (await readCaptionSettings(env)).budgetDailyShare === null;
	const reset = monthly ? new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)) : new Date(nextUtcMidnight(now));
	const why = code === 'budget_spent' ? `${monthly ? "this month's" : "today's"} translation budget is spent` : 'this person has used the daily number of translations';
	// Spread over the minutes after the reset, so waiting runs do not all start at once
	const untilReset = Math.ceil((reset.getTime() - now.getTime()) / 1000) + Math.floor(Math.random() * 300);
	return new Waiting(`Waiting: ${why}. Resets ${clockTime(reset, 'UTC')} UTC (${clockTime(reset, 'America/New_York')} ET).`, Math.min(MAX_WAIT_SECONDS, untilReset));
}
const WAIT_CODES = new Set(['fair_use_limit', 'budget_spent', 'translation_paused']);

/** Translates one call's worth of texts and keeps the results. Throws Waiting when the rest must wait. */
async function translateBatch(env: BulkTranslateEnv, job: AdminJob, batch: Work[], now: Date): Promise<void> {
	const { from } = paramsOf(job);
	const to = otherTitleLanguage(from);
	const field = batch[0]!.field;
	const context = field === 'description' && batch.length === 1 ? videoText(batch[0]!.video, 'title')[from] : '';
	let result: InlineTranslateResult;
	try {
		result = await translateInline(env, {
			userId: job.actorId, from, to, field, mode: 'bulk',
			items: batch.map((w) => ({ id: w.item.videoId, text: w.text })),
			...(batch.length === 1 ? { videoId: batch[0]!.item.videoId } : {}),
			...(context.trim() ? { context: { title: context.slice(0, 200) } } : {}),
		}, now);
	} catch (error) {
		const code = error instanceof TranslateHttpError ? error.code : '';
		if (code === 'fair_use_limit') {
			// What is left of the day's allowance is used before waiting
			const { limit, used } = (error as TranslateHttpError).extra as { limit: number; used: number };
			const left = Math.max(0, limit - used);
			if (left > 0 && left < batch.length) await translateBatch(env, job, batch.slice(0, left), now);
		}
		if (WAIT_CODES.has(code)) throw await waitFor(env, code, now);
		// One text the model cannot do must not hold back the others in its call
		if (code === 'translation_failed' && batch.length > 1) {
			for (const work of batch) await translateBatch(env, job, [work], now);
			return;
		}
		for (const { item } of batch) item.tries = (item.tries ?? 0) + 1;
		logger.warn('[BulkTranslate] Translation failed', { jobId: job.id, field, texts: batch.length, reason: code || (error instanceof Error ? error.message : String(error)) });
		return;
	}
	const byId = new Map(result.items.map((i) => [i.id, i]));
	for (const work of batch) {
		const answer = byId.get(work.item.videoId);
		const quran = answer?.refused === 'quran';
		if (!quran && !answer?.text.trim()) {
			work.item.tries = (work.item.tries ?? 0) + 1;
			continue;
		}
		const saved: Saved = { source: work.hash, text: quran ? '' : answer!.text, ...(quran ? { quran: true } : {}) };
		await env.subtitles!.put(savedKey(work.item.videoId, to, field), JSON.stringify(saved), { httpMetadata: { contentType: 'application/json' } });
		work.item[field] = quran ? 'quran' : 'ready';
	}
}

function batches(work: Work[]): Work[][] {
	const out: Work[][] = [];
	const titles = work.filter((w) => w.field === 'title');
	for (let i = 0; i < titles.length; i += TITLES_PER_CALL) out.push(titles.slice(i, i + TITLES_PER_CALL));
	let batch: Work[] = [];
	let chars = 0;
	for (const w of work.filter((x) => x.field === 'description')) {
		if (batch.length && chars + w.text.length > DESCRIPTION_CHARS_PER_CALL) {
			out.push(batch);
			batch = [];
			chars = 0;
		}
		batch.push(w);
		chars += w.text.length;
	}
	if (batch.length) out.push(batch);
	return out;
}

export async function runBulkTranslate(env: BulkTranslateEnv, job: AdminJob, now = new Date()): Promise<JobOutcome> {
	if (!env.subtitles) throw new Error('subtitles bucket is not bound');
	const params = paramsOf(job);
	const fields = fieldsOf(params);
	const to = otherTitleLanguage(params.from);
	const items = progressOf(job).map((item) => ({ ...item }));
	const open = (item: Progress) => fields.some((f) => item[f] === 'queued');
	const result = () => ({ items });

	const repo = new R2Repository<VideoObject>(env.videos);
	const mayEdit = editable(env, job.targetId, job.actorId);
	const next = items.filter((i) => open(i) && (i.tries ?? 0) < MAX_TRIES).sort((a, b) => (a.tries ?? 0) - (b.tries ?? 0)).slice(0, STEP);
	const work: Work[] = [];
	await Promise.all(next.map(async (item) => {
		try {
			const video = await repo.getObject(item.videoId);
			if (!(await mayEdit(video))) {
				item.unavailable = true;
				for (const field of fields) delete item[field];
				return;
			}
			for (const field of fields) {
				if (item[field] !== 'queued') continue;
				const text = videoText(video!, field);
				const source = text[params.from];
				const settle = (state: BulkTranslateState) => { item[field] = state; };
				if (!source.trim()) settle('no_source');
				else if (text[to].trim() && !params.replace) settle('has_target');
				else if (source.length > INLINE_TRANSLATE_LIMITS.textChars) settle('failed');
				else {
					const hash = await sha256Hex(source);
					const saved = await readSaved(env, item.videoId, to, field);
					if (saved?.source === hash) settle(saved.quran ? 'quran' : 'ready');
					else work.push({ item, video: video!, field, text: source, hash });
				}
			}
		} catch (error) {
			item.tries = (item.tries ?? 0) + 1;
			logger.warn('[BulkTranslate] Video could not be read', { jobId: job.id, videoId: item.videoId, error: error instanceof Error ? error.message : String(error) });
		}
	}));

	const settled = await Promise.allSettled(batches(work).map((batch) => translateBatch(env, job, batch, now)));
	const stopped = settled.flatMap((s) => (s.status === 'rejected' ? [s.reason as unknown] : []));
	const unexpected = stopped.find((reason) => !(reason instanceof Waiting));
	// The results so far are saved beside the videos: the retry of this step finds them
	if (unexpected) throw unexpected;
	const waiting = stopped[0] as Waiting | undefined;
	if (waiting) return { done: false, params: job.params, result: result(), delaySeconds: waiting.seconds, note: waiting.note };

	const left = items.filter((i) => open(i) && (i.tries ?? 0) < MAX_TRIES);
	if (left.length) {
		const again = left.every((i) => (i.tries ?? 0) > 0);
		return { done: false, params: job.params, result: result(), note: null, ...(again ? { delaySeconds: TRY_DELAY_SECONDS } : {}) };
	}

	const failed = items.filter((i) => open(i) || fields.some((f) => i[f] === 'failed'));
	if (failed.length) {
		const reason = `${failed.length} of ${items.length} videos could not be translated. The other translations are ready; Retry translates only these.`;
		flagAdminJobFailed(env, job, reason);
		// Tried afresh by Retry
		for (const item of failed) {
			delete item.tries;
			for (const field of fields) if (item[field] === 'failed') item[field] = 'queued';
		}
		return { dependencyFailed: reason, params: { ...params, failedBefore: true }, result: result() };
	}
	if (params.failedBefore) resolveNeedsAction(env as ErrorReporterEnv, undefined, adminJobFailedKey(job.id));
	logger.info('[BulkTranslate] Finished', { jobId: job.id, videos: items.length, ready: items.filter((i) => fields.some((f) => i[f] === 'ready')).length });
	return { done: true, result: result() };
}

export { BULK_TRANSLATE_JOB };
