/**
 * The admin job 'import.original-dates' (lib/admin/originalDates.ts): a check that writes nothing, apply,
 * undo, dates a person chose, repeated steps, and the routes admin-api calls.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import type { OriginalDatesView } from '@al-ummah/shared-types';
import { classifyOriginalDate, runOriginalDates } from '../src/lib/admin/originalDates';
import { attachExistingDate } from '../src/lib/admin/importExistingSidecar';
import { getJob } from '../src/lib/admin/jobs';
import { withSearchSync } from '../src/lib/search/sync';
import adminInternalRouter from '../src/routers/admin.router';
import { JobsQueue, MemoryBucket, MemoryQueue, drainJobs, videoFixture } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';

const ADMIN = 'usr_' + 'a'.repeat(32);
const IMPORTED = '2026-12-20T10:00:00.000Z';
const OLD = '2021-05-01T00:00:00.000Z';
const PUBLIC = { isPublic: true, uploadStatus: 'ready', publishedAt: IMPORTED };

function setup(videos: Record<string, Record<string, unknown>>) {
	const db = new SqliteD1();
	const env = withSearchSync({
		SEARCH_DB: db,
		videos: new MemoryBucket(Object.fromEntries(Object.entries(videos).map(([id, v]) => [id, videoFixture({ id, title: `Lesson ${id}`, userId: 'owner', channelId: 'ch', duration: 600, dateCreated: IMPORTED, ...v })]))),
		channels: new MemoryBucket(), playlists: new MemoryBucket(), community_posts: new MemoryBucket(), global_settings: new MemoryBucket(),
		queue: new MemoryQueue(), ADMIN_JOBS_QUEUE: new JobsQueue(),
	}, { waitUntil: () => undefined }) as any;
	const app = new Hono();
	app.route('/internal/admin', adminInternalRouter as never);
	const call = async (method: string, path: string, body?: unknown) => {
		const res = await app.request(`/internal/admin/import/original-dates${path}`, { method, headers: { 'Content-Type': 'application/json', 'X-Admin-Actor': ADMIN }, ...(body ? { body: JSON.stringify(body) } : {}) }, env);
		const json = (await res.json()) as any;
		return { status: res.status, code: json.code, result: json.result };
	};
	const premiered = (id: string, status = 'ended') => db.db.prepare("INSERT INTO live_stream_metadata (stream_id, channel_id, kind, premiere_video_id, status) VALUES (?, 'ch', 'premiere', ?, ?)").run(`s-${id}`, id, status);
	const read = (id: string) => env.videos.read(id) as Record<string, any>;
	return {
		db, env, call, read, premiered,
		check: async (dates: Record<string, string | null>, batchId: string | null = null) => {
			const res = await call('POST', '', { channelId: 'ch', batchId, videos: Object.entries(dates).map(([videoId, date]) => ({ videoId, date })) });
			assert.equal(res.status, 202, JSON.stringify(res));
			await drainJobs(env);
			return latest(batchId);
		},
		latest,
	};
	async function latest(batchId: string | null = null, list = ''): Promise<OriginalDatesView> {
		return (await call('GET', `?channelId=ch${batchId ? `&batchId=${batchId}` : ''}${list ? `&list=${list}` : ''}`)).result;
	}
}

describe('classifyOriginalDate', () => {
	const of = (video: Record<string, unknown>, sent: string | null = OLD, premiered = false) => {
		const { state, changeable } = classifyOriginalDate({ id: 'v', channelId: 'ch', ...video } as never, 'ch', sent, premiered);
		return changeable ? `${state}+` : state;
	};
	it('says what each video needs', () => {
		assert.equal(of(PUBLIC), 'change');
		assert.equal(of({ ...PUBLIC, publishedAt: OLD }), 'right');
		assert.equal(of({ isPublic: false }), 'change', 'private: the date is stored for later');
		assert.equal(of({ isPublic: false, originalPublishedAt: OLD }), 'right');
		assert.equal(of(PUBLIC, null), 'unknown');
		assert.equal(of(PUBLIC, '1999-01-01T00:00:00Z'), 'unknown', 'an absurd date is none');
		assert.equal(of({ ...PUBLIC, importedFrom: { platform: 'youtube', publishedAt: OLD } }, null), 'change', 'moved from YouTube as private');
		assert.equal(of({ ...PUBLIC, publishedViaSchedule: true }), 'chosen+');
		assert.equal(of(PUBLIC, OLD, true), 'chosen+', 'a premiere');
		assert.equal(of({ isPublic: false, scheduledPublishStatus: 'scheduled' }), 'chosen', 'not released: nothing to change yet');
		assert.equal(of({ ...PUBLIC, publishedViaSchedule: true }, null), 'chosen');
		assert.equal(of({ ...PUBLIC, isDeleted: true }), 'gone');
		assert.equal(of({ ...PUBLIC, channelId: 'other' }), 'gone');
	});
});

describe('original dates of a channel’s imports', () => {
	const VIDEOS = {
		a: PUBLIC, b: { ...PUBLIC, publishedAt: OLD }, c: { isPublic: false, uploadStatus: 'ready' }, d: PUBLIC, e: { ...PUBLIC, publishedViaSchedule: true },
		yt: { ...PUBLIC, importedFrom: { platform: 'youtube', videoId: 'y', publishedAt: '2019-03-03T08:30:00Z', madeForKids: false, importId: 'i' } },
	};
	const DATES = { a: OLD, b: OLD, c: OLD, d: null, e: OLD, missing: OLD };

	it('checks without writing, applies, and undoes', async () => {
		const h = setup(VIDEOS);
		h.db.db.prepare("INSERT INTO yt_import_items (id, import_id, channel_id, yt_video_id, title, yt_visibility, video_id, updated_at) VALUES ('1', 'i', 'ch', 'y', 'T', 'private', 'yt', ?)").run(IMPORTED);
		const before = Object.fromEntries(Object.keys(VIDEOS).map((id) => [id, h.read(id)]));
		assert.equal((await h.latest()).run, null);

		const { run } = await h.check(DATES);
		assert.deepEqual([run!.phase, run!.job.status, run!.total, run!.counts, run!.chosenChangeable], ['check', 'succeeded', 7, { change: 3, right: 1, chosen: 1, unknown: 1, gone: 1 }, 1]);
		for (const id of Object.keys(VIDEOS)) assert.deepEqual(h.read(id), before[id], `${id} is as it was`);
		const { list } = await h.latest(null, 'unknown');
		assert.deepEqual([list!.total, list!.items.map((i) => i.videoId)], [1, ['d']]);

		assert.equal((await h.call('POST', `/${run!.id}/apply`, { includeChosen: false })).status, 202);
		assert.equal((await h.call('POST', '', { channelId: 'ch', batchId: null, videos: [] })).code, 'original_dates_running');
		await drainJobs(h.env);
		assert.deepEqual([h.read('a').publishedAt, h.read('c').publishedAt, h.read('c').originalPublishedAt, h.read('d').publishedAt, h.read('e').publishedAt, h.read('yt').publishedAt],
			[OLD, undefined, OLD, IMPORTED, IMPORTED, '2019-03-03T08:30:00.000Z']);
		const row = h.db.db.prepare("SELECT created_at FROM content_ownership WHERE kind = 'video' AND id = 'a'").get() as any;
		assert.equal(Number(row.created_at), Date.parse(OLD), 'the index row follows the record');
		assert.equal((await h.latest()).run!.changed, 3);
		assert.equal((await h.call('POST', `/${run!.id}/apply`, { includeChosen: false })).code, 'original_dates_stale');

		assert.equal((await h.call('POST', `/${run!.id}/undo`, {})).status, 202);
		await drainJobs(h.env);
		for (const id of ['a', 'c', 'yt']) {
			assert.equal(h.read(id).publishedAt, before[id].publishedAt, id);
			assert.equal(h.read(id).originalPublishedAt, undefined, id);
		}
		const undone = (await h.latest()).run!;
		assert.deepEqual([undone.phase, undone.changed, undone.restored, undone.kept], ['undo', 0, 3, 0]);
	});

	it('changes a date a person chose here only when asked to', async () => {
		const h = setup(VIDEOS);
		const { run } = await h.check(DATES);
		await h.call('POST', `/${run!.id}/apply`, { includeChosen: true });
		await drainJobs(h.env);
		assert.equal(h.read('e').publishedAt, OLD);
		await h.call('POST', `/${run!.id}/undo`, {});
		await drainJobs(h.env);
		assert.equal(h.read('e').publishedAt, IMPORTED);
	});

	it('lists a video that premiered here as dated by a person, and changes it only when asked to', async () => {
		const h = setup({ a: PUBLIC, shown: PUBLIC, cancelled: PUBLIC });
		h.premiered('shown');
		h.premiered('cancelled', 'cancelled');
		const dates = { a: OLD, shown: OLD, cancelled: OLD };
		const { run } = await h.check(dates);
		assert.deepEqual([run!.counts.change, run!.counts.chosen, run!.chosenChangeable], [2, 1, 1]);
		assert.deepEqual((await h.latest(null, 'chosen')).list!.items.map((i) => i.videoId), ['shown']);
		await h.call('POST', `/${run!.id}/apply`, { includeChosen: false });
		await drainJobs(h.env);
		assert.deepEqual([h.read('a').publishedAt, h.read('shown').publishedAt, h.read('cancelled').publishedAt], [OLD, IMPORTED, OLD]);
		const again = (await h.check(dates)).run!;
		await h.call('POST', `/${again.id}/apply`, { includeChosen: true });
		await drainJobs(h.env);
		assert.equal(h.read('shown').publishedAt, OLD);
	});

	it('leaves alone what a person changed between the steps, and lists it', async () => {
		const h = setup({ a: PUBLIC, b: PUBLIC });
		const { run } = await h.check({ a: OLD, b: OLD });
		await h.env.videos.put('a', JSON.stringify({ ...h.read('a'), publishedViaSchedule: true, publishedAt: '2026-12-24T00:00:00.000Z' }));
		await h.call('POST', `/${run!.id}/apply`, { includeChosen: false });
		await drainJobs(h.env);
		assert.equal(h.read('a').publishedAt, '2026-12-24T00:00:00.000Z');
		assert.deepEqual((await h.latest(null, 'kept')).list!.items.map((i) => i.videoId), ['a']);
		await h.env.videos.put('b', JSON.stringify({ ...h.read('b'), publishedAt: '2026-12-25T00:00:00.000Z' }));
		await h.call('POST', `/${run!.id}/undo`, {});
		await drainJobs(h.env);
		assert.equal(h.read('b').publishedAt, '2026-12-25T00:00:00.000Z', 'undo only takes back its own date');
	});

	it('a step that runs twice changes nothing more, and undo still knows the dates from before', async () => {
		const h = setup(Object.fromEntries(Array.from({ length: 45 }, (_, i) => [`v${i}`, PUBLIC])));
		const { run } = await h.check(Object.fromEntries(Array.from({ length: 45 }, (_, i) => [`v${i}`, OLD])));
		assert.equal(run!.counts.change, 45, 'over two steps');
		const key = `admin-import/original-dates/${run!.id}.json`;
		const unsaved = h.env.global_settings.store.get(key)!;
		const { result } = await h.call('POST', `/${run!.id}/apply`, { includeChosen: false });
		const job = (await getJob(h.env, result.run.job.id))!;
		// The first try wrote the videos and was cut off before it saved the run
		await runOriginalDates(h.env, job);
		h.env.global_settings.store.set(key, unsaved);
		await drainJobs(h.env);
		assert.equal((await h.latest()).run!.changed, 45);
		await h.call('POST', `/${run!.id}/undo`, {});
		await drainJobs(h.env);
		for (let i = 0; i < 45; i++) assert.equal(h.read(`v${i}`).publishedAt, IMPORTED, `v${i}`);
	});

	it('keeps the runs of a batch and of the channel apart', async () => {
		const batch = '22222222-2222-4222-8222-222222222222';
		const h = setup(VIDEOS);
		await h.check({ a: OLD }, batch);
		assert.equal((await h.latest()).run, null);
		assert.equal((await h.latest(batch)).run!.total, 1);
	});
});

describe('attachExistingDate: the import tool run again on a folder', () => {
	it('gives a video without one its date, and never replaces another', async () => {
		const h = setup({ a: PUBLIC, b: { ...PUBLIC, publishedViaSchedule: true } });
		assert.equal(await attachExistingDate(h.env, h.read('a') as never, OLD), 'added');
		assert.equal(h.read('a').publishedAt, OLD);
		assert.equal(await attachExistingDate(h.env, h.read('a') as never, OLD), 'unchanged');
		assert.equal(await attachExistingDate(h.env, h.read('a') as never, '2018-01-01T00:00:00.000Z'), 'kept');
		assert.equal(h.read('a').publishedAt, OLD);
		assert.equal(await attachExistingDate(h.env, h.read('b') as never, OLD), 'kept');
		assert.equal(h.read('b').publishedAt, IMPORTED);
	});

	it('keeps the date of a premiere, and stores the original one', async () => {
		const h = setup({ a: PUBLIC });
		h.premiered('a');
		assert.equal(await attachExistingDate(h.env, h.read('a') as never, OLD), 'kept');
		assert.deepEqual([h.read('a').publishedAt, h.read('a').originalPublishedAt], [IMPORTED, OLD]);
	});
});
