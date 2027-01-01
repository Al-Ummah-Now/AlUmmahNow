/** The fully blurred version of a video: when it is asked for, where its files lie, and that none is left behind or lost. */
import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { blurPlay, forgetFeatureSwitches, isVeilJobMessage, writeFeatureSwitch } from '@al-ummah/shared-types';
import { blurWomenOn, forgetBlurWomen } from '../src/lib/blur-women';
import { applyVeilReport, queueVeil, retryVeil, sweepVeils, VEIL_AGAIN_MS, VEIL_LOST_MS, veilWork } from '../src/lib/media/blur-veil';
import { applyJobEvent, desiredAccess, enqueueTranscode, isMediaMoveMessage, moveMedia, onVideoWritten, purgeVideoRenditions } from '../src/lib/media/r2-delivery';
import { writeAnswer } from '../src/lib/media/video-blur-answer';
import { MemoryBucket, MemoryQueue } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';

const ID = '912859ed-e618-4d04-8438-874a74a251dd';
const CLEAR = 'aaaaaaaa11111111';
const NEXT = 'aaaaaaaa22222222';
const VEIL = 'bbbbbbbb11111111';
const RESULT = { rungs: [{ name: '360p', width: 640, height: 360, maxrate: 1, bandwidth: 1, bytes: 1, segments: 1 }], objects: 1, bytes: 1, durationSeconds: 60, source: {}, timings: {}, thumbnail: 'thumb.jpg' };
const ready = (rev = CLEAR, access = 'priv') => ({ status: 'ready', jobId: 'encode-job-1', rev, access, attempts: 1, queuedAt: '2027-01-01T00:00:00.000Z', readyAt: '2027-01-01T00:01:00.000Z', result: RESULT });

beforeEach(() => {
	forgetFeatureSwitches();
	forgetBlurWomen();
});

async function setup(video: Record<string, unknown>, { on = true } = {}) {
	const record = { id: ID, userId: 'u', channelId: 'c', title: 't', visibility: 'public', isPublic: true, uploadStatus: 'ready', media: { providers: { r2: { status: 'ready' } } }, ...video };
	const env = {
		videos: new MemoryBucket({ [ID]: record }), global_settings: new MemoryBucket(), MEDIA: new MemoryBucket(), MEDIA_PRIVATE: new MemoryBucket(),
		TRANSCODE_QUEUE: new MemoryQueue(), PROCESSING_CHECK_QUEUE: new MemoryQueue(), SEARCH_DB: new SqliteD1() as never, MEDIA_PUBLIC_HOST: 'media.qa.alummahnow.net',
	} as any;
	// As R2 gives it: with a body
	for (const bucket of [env.MEDIA, env.MEDIA_PRIVATE]) {
		const get = bucket.get.bind(bucket);
		bucket.get = async (key: string) => { const o = await get(key); return o && { ...o, body: await o.text() }; };
	}
	if (on) {
		await writeFeatureSwitch(env, { key: 'blurWomen', enabled: true, expectedVersion: 0, actorId: 'usr_admin1', currentStored: false });
		forgetFeatureSwitches();
	}
	await blurWomenOn(env);
	const get = async () => JSON.parse(env.videos.store.get(ID));
	const jobs = () => env.TRANSCODE_QUEUE.messages.map((m: any) => m.body ?? m).filter(isVeilJobMessage) as { videoId: string; jobId: string }[];
	const note = () => JSON.parse(env.global_settings.store.get(`ops/blur-veils/${ID}.json`) ?? 'null');
	/** apps/media: asks, writes, tells */
	const make = async () => {
		const job = jobs().at(-1)!;
		const work = (await veilWork(env, job))!;
		assert.ok(work);
		for (const file of ['master.m3u8', 'thumb.jpg', '240p/stream.mp4']) await env.MEDIA_PRIVATE.put(`priv/${ID}/${work.rev}/${file}`, 'blurred');
		return { ...job, rev: work.rev };
	};
	/** The queue's moves, until none is left */
	const settle = async () => {
		for (let i = 0; i < 10; i++) {
			const moves = env.PROCESSING_CHECK_QUEUE.messages.splice(0).map((m: any) => m.body ?? m).filter(isMediaMoveMessage);
			if (!moves.length) return;
			for (const m of moves) await moveMedia(env, m);
		}
	};
	const edit = async (change: (v: any) => void) => {
		const v = await get();
		change(v);
		await env.videos.put(ID, JSON.stringify(v));
		await onVideoWritten(env, v);
		await settle();
	};
	const folders = () => [...new Set([...env.MEDIA.store.keys(), ...env.MEDIA_PRIVATE.store.keys()].map((k: string) => k.split('/').slice(0, 3).join('/')))].sort();
	return { env, get, jobs, note, make, settle, edit, folders };
}
const unchecked = { r2: ready(), womenBlur: { of: CLEAR } };

describe('the fully blurred version', () => {
	it('is asked for when an encode is ready, made in the private folder, and lies in the public one of a public video', async () => {
		const s = await setup({ uploadStatus: 'processing', r2: { ...ready(), status: 'transcoding', result: undefined, readyAt: undefined }, womenBlur: { of: CLEAR } });
		const done = await applyJobEvent(s.env, undefined, { type: 'ready', videoId: ID, jobId: 'encode-job-1', at: '2027-01-01T00:02:00.000Z', attempt: 1, result: RESULT } as never);
		assert.equal(done.applied, true);
		assert.deepEqual([(await s.get()).uploadStatus, s.jobs().length], ['ready', 1]);
		assert.equal(blurPlay(await s.get()).play, 'wait');
		assert.deepEqual((await veilWork(s.env, s.jobs()[0]!))?.source, { rev: CLEAR, access: 'priv' });
		const report = await s.make();
		assert.deepEqual(await applyVeilReport(s.env, { ...report, type: 'ready' }), { applied: true });
		assert.deepEqual(blurPlay(await s.get()), { play: 'veil', rendition: { rev: report.rev, access: 'priv' } });
		await s.settle();
		assert.deepEqual(blurPlay(await s.get()), { play: 'veil', rendition: { rev: report.rev, access: 'pub' } });
		assert.deepEqual(s.folders(), [`pub/${ID}/${report.rev}`]);
		assert.equal(s.note(), null);
		// The same encode told again asks for nothing more
		await applyJobEvent(s.env, undefined, { type: 'ready', videoId: ID, jobId: 'encode-job-1', at: '2027-01-01T00:02:00.000Z', attempt: 1, result: RESULT } as never);
		assert.equal(s.jobs().length, 1);
	});

	it('costs nothing while the switch is off', async () => {
		const s = await setup({ r2: { ...ready(CLEAR, 'pub'), status: 'transcoding' } }, { on: false });
		await applyJobEvent(s.env, undefined, { type: 'ready', videoId: ID, jobId: 'encode-job-1', at: '2027-01-01T00:02:00.000Z', attempt: 1, result: RESULT } as never);
		assert.equal(s.jobs().length, 0);
		const before = s.env.global_settings.calls;
		await sweepVeils(s.env);
		assert.equal(s.env.global_settings.calls, before);
		const old = await setup(unchecked, { on: false });
		assert.deepEqual(await queueVeil(old.env, ID), { queued: false, why: 'switched off' });
	});

	it('that can not be asked for does not fail the encode', async () => {
		const s = await setup({ uploadStatus: 'processing', r2: { ...ready(), status: 'transcoding' }, womenBlur: { of: CLEAR } });
		s.env.global_settings.put = async () => { throw new Error('away'); };
		s.env.TRANSCODE_QUEUE.send = async () => { throw new Error('away'); };
		assert.equal((await applyJobEvent(s.env, undefined, { type: 'ready', videoId: ID, jobId: 'encode-job-1', at: '2027-01-01T00:02:00.000Z', attempt: 1, result: RESULT } as never)).applied, true);
		assert.deepEqual([(await s.get()).uploadStatus, (await s.get()).r2.status], ['ready', 'ready']);
	});

	it('goes where the video goes: to the private folder when it is made private, and back', async () => {
		const s = await setup(unchecked);
		await queueVeil(s.env, ID);
		const report = await s.make();
		await applyVeilReport(s.env, { ...report, type: 'ready' });
		await s.settle();
		await s.edit((v) => Object.assign(v, { visibility: 'private', isPublic: false }));
		assert.deepEqual(s.folders(), [`priv/${ID}/${report.rev}`]);
		assert.deepEqual(blurPlay(await s.get()), { play: 'veil', rendition: { rev: report.rev, access: 'priv' } });
		await s.edit((v) => Object.assign(v, { visibility: 'public', isPublic: true }));
		assert.deepEqual(s.folders(), [`pub/${ID}/${report.rev}`]);
		// The one with only the women blurred goes the same way
		await s.env.MEDIA.put(`pub/${ID}/cccccccc11111111/master.m3u8`, 'women blurred');
		await s.edit((v) => { v.womenBlur = { ...v.womenBlur, result: 'women', blurred: { rev: 'cccccccc11111111', access: 'pub' } }; });
		await s.edit((v) => Object.assign(v, { visibility: 'private', isPublic: false }));
		assert.deepEqual(s.folders(), [`priv/${ID}/${report.rev}`, `priv/${ID}/cccccccc11111111`].sort());
	});

	it('never brings a clear encode to the public folder, whatever the record calls it', () => {
		const video = { visibility: 'public', isPublic: true, r2: { rev: CLEAR }, womenBlur: { of: CLEAR, veil: { rev: CLEAR, access: 'priv' } } } as never;
		assert.equal(desiredAccess(video, CLEAR), 'priv');
		assert.equal(desiredAccess({ ...(video as object), womenBlur: { of: CLEAR } } as never, VEIL), 'priv');
	});

	it('of the encode before goes on playing until the new one has its own, then it goes after its time', async () => {
		const s = await setup({ ...unchecked, womenBlur: { of: CLEAR, result: 'none', veil: { rev: VEIL, access: 'pub', of: CLEAR } }, r2: ready(CLEAR, 'pub') });
		await s.env.MEDIA.put(`pub/${ID}/${VEIL}/master.m3u8`, 'blurred');
		await s.edit((v) => { v.r2 = { ...ready(NEXT), previous: undefined }; });
		assert.deepEqual(blurPlay(await s.get()), { play: 'veil', rendition: { rev: VEIL, access: 'pub' } });
		await queueVeil(s.env, ID);
		const report = await s.make();
		await applyVeilReport(s.env, { ...report, type: 'ready' });
		await s.settle();
		const { r2, womenBlur } = await s.get();
		assert.equal(womenBlur.veil.rev, report.rev);
		assert.deepEqual(r2.retired.map((r: any) => [r.rev, r.blurred]), [[VEIL, true]]);
		assert.ok(s.folders().includes(`pub/${ID}/${VEIL}`), 'who watches it may end');
		// Made private: what is public goes at once
		const queued = s.env.PROCESSING_CHECK_QUEUE;
		queued.messages.length = 0;
		await s.env.videos.put(ID, JSON.stringify({ ...(await s.get()), visibility: 'private', isPublic: false }));
		await onVideoWritten(s.env, await s.get());
		assert.ok(queued.messages.map((m: any) => m.body ?? m).some((m: any) => m.kind === 'media-retire' && m.rev === VEIL));
	});

	it('is asked for before a new encode of a video without one, which would play nothing', async () => {
		const s = await setup({ ...unchecked, womenBlur: { of: CLEAR, result: 'none' }, r2: ready(CLEAR, 'pub') });
		assert.equal((await enqueueTranscode(s.env, ID, 'retry', { force: true })).queued, true);
		assert.equal(s.jobs().length, 1);
		assert.deepEqual((await veilWork(s.env, s.jobs()[0]!))?.source, { rev: CLEAR, access: 'pub' });
		const report = await s.make();
		assert.equal((await applyVeilReport(s.env, { ...report, type: 'ready' })).applied, true);
		assert.equal(blurPlay(await s.get()).play, 'clear');
		await applyJobEvent(s.env, undefined, { type: 'ready', videoId: ID, jobId: (await s.get()).r2.jobId, at: '2027-01-01T00:02:00.000Z', attempt: 1, result: RESULT } as never);
		const now = await s.get();
		assert.equal(now.r2.previous, undefined);
		assert.deepEqual([blurPlay(now).play, now.womenBlur.veil.rev], ['veil', report.rev]);
		assert.equal(s.jobs().length, 2, 'its own is asked for too');
	});

	it('stays when the check has answered', async () => {
		const s = await setup({ ...unchecked, womenBlur: { of: CLEAR, veil: { rev: VEIL, access: 'pub', of: CLEAR } } });
		await writeAnswer(s.env.videos, ID, { of: CLEAR, result: 'none', version: 0, versions: {} });
		assert.deepEqual((await s.get()).womenBlur, { of: CLEAR, veil: { rev: VEIL, access: 'pub', of: CLEAR }, result: 'none' });
	});

	it('leaves no file when the video is deleted, taken down or encoded anew while it is made', async () => {
		for (const change of ['deleted', 'takedown', 'another job'] as const) {
			const s = await setup(unchecked);
			await queueVeil(s.env, ID);
			const report = await s.make();
			if (change === 'deleted') s.env.videos.store.delete(ID);
			else if (change === 'takedown') await s.edit((v) => { v.csamTakedown = { caseId: 'c' }; });
			else await queueVeil(s.env, ID, { force: true });
			// Written after the folder was emptied
			await s.env.MEDIA_PRIVATE.put(`priv/${ID}/${report.rev}/late.mp4`, 'x');
			assert.equal((await applyVeilReport(s.env, { ...report, type: 'ready' })).applied, false, change);
			assert.deepEqual(s.folders(), [], change);
		}
		const s = await setup(unchecked);
		await queueVeil(s.env, ID);
		await applyVeilReport(s.env, { ...(await s.make()), type: 'ready' });
		await s.settle();
		await purgeVideoRenditions(s.env, ID);
		assert.deepEqual(s.folders(), []);
	});

	it('told twice stays where it is', async () => {
		const s = await setup(unchecked);
		await queueVeil(s.env, ID);
		const report = await s.make();
		await applyVeilReport(s.env, { ...report, type: 'ready' });
		await applyVeilReport(s.env, { ...report, type: 'ready' });
		assert.deepEqual(s.folders(), [`priv/${ID}/${report.rev}`]);
	});

	it('that failed is on the Errors page, can be made again there, and is tried again once a day, three times', async () => {
		const s = await setup(unchecked);
		const posts: any[] = [];
		Object.assign(s.env, { ERRORS_INGEST_URL: 'https://errors.test/internal/errors', INTERNAL_API_KEY: 'test-internal-key-0123456789' });
		const real = globalThis.fetch;
		globalThis.fetch = (async (_url: string, init: RequestInit) => (posts.push(JSON.parse(String(init.body))), new Response('{}'))) as typeof fetch;
		const work: Promise<unknown>[] = [];
		const ctx = { waitUntil: (p: Promise<unknown>) => void work.push(p) } as never;
		try {
			await queueVeil(s.env, ID);
			const report = await s.make();
			const start = Date.now();
			await applyVeilReport(s.env, { ...report, type: 'failed', error: 'ffmpeg exited with 1' }, ctx, start);
			await Promise.all(work);
			const event = posts.find((p) => p.events)?.events[0];
			assert.equal(event.action.key, `blur-veil:${ID}`);
			assert.deepEqual(event.action.retry, { kind: 'service', service: 'api-videos', path: '/internal/media/veil/retry', body: { videoId: ID } });
			assert.deepEqual(s.folders(), [], 'what was written is gone');
			const seen = s.jobs().length;
			let at = start;
			const sweep = async (after: number) => { at += after; await sweepVeils(s.env, ctx, at); return s.jobs().length - seen; };
			assert.equal(await sweep(VEIL_LOST_MS + 1), 0);
			for (let day = 1; day <= 5; day++) {
				const n = await sweep(VEIL_AGAIN_MS + 1);
				assert.equal(n, Math.min(day, 3), `day ${day}`);
				if (day <= 3) await applyVeilReport(s.env, { ...s.jobs().at(-1)!, type: 'failed', error: 'again' }, ctx, at);
			}
			assert.equal(s.note(), null);
			assert.equal((await retryVeil(s.env, ID, ctx)).queued, true);
			await applyVeilReport(s.env, { ...(await s.make()), type: 'ready' }, ctx);
			await Promise.all(work);
			assert.ok(posts.some((p) => p.resolved?.some((r: any) => r.key === `blur-veil:${ID}`)));
		} finally {
			globalThis.fetch = real;
		}
	});

	it('that waits for money is tried every day, under one item for all videos', async () => {
		const s = await setup(unchecked);
		await queueVeil(s.env, ID);
		let at = Date.now();
		for (let day = 1; day <= 6; day++) {
			await applyVeilReport(s.env, { ...s.jobs().at(-1)!, type: 'failed', error: 'limit', limit: true }, undefined, at);
			at += VEIL_AGAIN_MS + 1;
			await sweepVeils(s.env, undefined, at);
			assert.equal(s.jobs().length, day + 1);
		}
	});

	it('whose job was lost is asked for again, and given up when nobody answers', async () => {
		const s = await setup(unchecked);
		await queueVeil(s.env, ID);
		const first = s.jobs()[0]!.jobId;
		let at = Date.now();
		const sweep = async () => { at += VEIL_LOST_MS + 60_000; return sweepVeils(s.env, undefined, at); };
		assert.deepEqual(await sweepVeils(s.env, undefined, at), { sent: 0, failed: 0 });
		s.env.global_settings.uploaded.set(`ops/blur-veils/${ID}.json`, new Date(at));
		for (let i = 0; i < 2; i++) {
			assert.deepEqual(await sweep(), { sent: 1, failed: 0 });
			s.env.global_settings.uploaded.set(`ops/blur-veils/${ID}.json`, new Date(at));
		}
		assert.deepEqual(s.jobs().map((j) => j.jobId), [first, first, first], 'the same job: one that still runs is not doubled');
		assert.deepEqual(await sweep(), { sent: 0, failed: 1 });
		assert.ok(s.note().failed);
	});
});
