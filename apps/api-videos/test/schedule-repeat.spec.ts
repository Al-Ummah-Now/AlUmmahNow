/**
 * Scheduling a video again with the same request (AUN-959): on a bad line the answer is lost and the app asks again. It
 * must not be refused, nothing may happen twice, and a schedule the scheduler never heard of must be completed.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { MessageType } from '@al-ummah/shared-types';
import { UploadCompleteEndpoint } from '../src/endpoints/video/uploadComplete';
import { VideoScheduleCreate } from '../src/endpoints/video/scheduleCreate';
import { VideoUpdate } from '../src/endpoints/video/videoUpdate';
import { publishVideo } from '../../scheduler/src/publisher';
import { JobsQueue, MemoryBucket, MemoryQueue, SlowBucket, buildApp, videoFixture } from './helpers';

type Json = Record<string, any>;
const MINUTE = 60_000;
const at = (ms: number) => new Date(Date.now() + ms).toISOString();
const keyOf = (date: string, id = 'v1') => `${date.slice(0, 10)}/${date.slice(11, 13)}/${id}.json`;
const ZONE = 'America/New_York';

function setup(video: Json = {}, Bucket: typeof MemoryBucket = MemoryBucket) {
	const videos = new Bucket({ v1: { ...videoFixture(), id: 'v1', userId: 'owner', channelId: 'ch1', isPublic: false, isDraft: true, uploadStatus: 'ready', title: 'Lecture', ...video } });
	const entries = new Bucket();
	const env = {
		videos, SCHEDULED_VIDEOS: entries, queue: new MemoryQueue(), global_settings: new MemoryBucket(),
		channels: new MemoryBucket({ ch1: { id: 'ch1', userId: 'owner', name: 'Channel', members: [{ userId: 'admin', role: 'admin' }] } }),
	};
	const ask = async (scheduledPublishDate: string, { userId = 'owner', timezone = ZONE, ...more }: Json = {}) => {
		const app = buildApp((r) => r.post('/api/videos/:id/schedule', VideoScheduleCreate), { userId });
		const res = await app.request('/api/videos/v1/schedule', { method: 'POST', headers: { 'Content-Type': 'application/json', channelId: 'ch1' }, body: JSON.stringify({ scheduledPublishDate, timezone, ...more }) }, env as never);
		return { status: res.status, body: (await res.json()) as Json };
	};
	return { env, videos, entries, ask, video: () => videos.read('v1') as Json, events: () => env.queue.messages.filter((m) => m.type === MessageType.VideoEdit).length, keys: () => [...entries.store.keys()] };
}
/** The video as the request left it, `date` being in the past when it is asked for again */
const scheduled = (date: string, over: Json = {}) => ({ isDraft: false, scheduledPublishDate: date, scheduledPublishTimezone: ZONE, scheduledPublishStatus: 'scheduled', scheduledBy: 'owner', scheduledAt: at(-60 * MINUTE), ...over });

describe('the same schedule request again', () => {
	it('gets the first answer, and nothing is done twice', async () => {
		const t = setup();
		const date = at(120 * MINUTE);
		const first = await t.ask(date);
		assert.equal(first.status, 200);
		const [video, entry] = [t.videos.store.get('v1'), t.entries.store.get(keyOf(date))];
		// Written another way, it is the same moment
		for (const again of [date, date.replace('Z', '+00:00')]) assert.deepEqual(await t.ask(again), first);
		assert.deepEqual([t.videos.store.get('v1'), t.entries.store.get(keyOf(date)), t.entries.versions.get(keyOf(date)), t.events()], [video, entry, 1, 1]);
	});

	it('leaves the scheduler\'s entry as it is now', async () => {
		const t = setup();
		const date = at(120 * MINUTE);
		await t.ask(date, { notifyOnPublish: false });
		assert.equal((await t.ask(date)).status, 200);
		assert.equal(t.entries.read(keyOf(date))!.notifyOnPublish, false);
	});

	it('after the schedule published the video: succeeds, says so and changes nothing', async () => {
		const date = at(-3 * MINUTE);
		const t = setup(scheduled(date));
		assert.equal(await publishVideo(t.videos as never, { videoId: 'v1', scheduledPublishDate: date } as never), 'published');
		const stored = t.videos.store.get('v1');
		const again = await t.ask(date);
		assert.deepEqual([again.status, again.body.result.status], [200, 'published']);
		assert.deepEqual([t.videos.store.get('v1'), t.keys(), t.events()], [stored, [], 0]);
	});

	it('while it is being published: succeeds and changes nothing', async () => {
		const date = at(-MINUTE);
		const t = setup(scheduled(date, { scheduledPublishStatus: 'publishing' }));
		assert.deepEqual([(await t.ask(date)).status, t.keys(), t.events()], [200, [], 0]);
	});

	for (const [when, ms] of [['before', 120 * MINUTE], ['after', -20 * MINUTE]] as const) {
		it(`completes a schedule whose entry was never written, ${when} its date`, async () => {
			const date = at(ms);
			const t = setup(scheduled(date));
			const stored = t.videos.store.get('v1');
			const version = t.videos.versions.get('v1') ?? 0;
			const again = await t.ask(date);
			assert.deepEqual([again.status, again.body.result.status], [200, 'scheduled']);
			assert.deepEqual(t.entries.read(keyOf(date)), { videoId: 'v1', title: 'Lecture', channelId: 'ch1', userId: 'owner', scheduledPublishDate: date, timezone: ZONE, localScheduledDate: again.body.result.localScheduledDate, notifyOnPublish: true, retryCount: 0 });
			assert.equal(t.videos.store.get('v1'), stored, 'the record keeps every field');
			assert.equal(t.videos.versions.get('v1'), version + 1, 'and is written once more, for its index row');
			await t.ask(date);
			assert.deepEqual([t.keys().length, t.events()], [1, 1]);
		});
	}

	it('a failed write of the entry is an error, and the next try completes it', async () => {
		const t = setup();
		const date = at(120 * MINUTE);
		const put = t.entries.put.bind(t.entries);
		t.entries.put = async () => Promise.reject(new Error('R2 down'));
		assert.equal((await t.ask(date)).status, 500);
		t.entries.put = put;
		assert.equal((await t.ask(date)).status, 200);
		assert.deepEqual([t.keys(), t.events()], [[keyOf(date)], 1]);
	});

	it('makes no second entry while the scheduler tries again, or gave up and an admin has it', async () => {
		const date = at(-10 * MINUTE);
		for (const key of [keyOf(at(4 * MINUTE)), `failed/${keyOf(date)}`]) {
			const t = setup(scheduled(date));
			await t.entries.put(key, JSON.stringify({ videoId: 'v1', retryCount: 2 }));
			assert.deepEqual([(await t.ask(date)).status, t.keys(), t.events()], [200, [key], 0], key);
		}
	});

	it('two at the same time: both succeed, one schedule', async () => {
		for (let round = 0; round < 10; round++) {
			const t = setup({}, SlowBucket);
			const date = at(120 * MINUTE);
			const answers = await Promise.all([t.ask(date), t.ask(date)]);
			assert.deepEqual(answers.map((a) => a.status), [200, 200]);
			assert.deepEqual(answers[0], answers[1]);
			assert.deepEqual(t.keys(), [keyOf(date)]);
			assert.equal(t.video().scheduledPublishStatus, 'scheduled');
		}
	});
});

describe('still refused', () => {
	it('another date, timezone or person', async () => {
		const t = setup();
		const date = at(120 * MINUTE);
		await t.ask(date);
		const stored = t.videos.store.get('v1');
		for (const [other, more] of [[at(180 * MINUTE), {}], [date, { timezone: 'Asia/Riyadh' }], [date, { userId: 'admin' }]] as const) {
			const answer = await t.ask(other, more);
			assert.deepEqual([answer.status, answer.body.code], [409, 'SCH004']);
		}
		assert.deepEqual([(await t.ask(date, { userId: 'stranger' })).body.code, t.videos.store.get('v1'), t.keys(), t.events()], ['SCH003', stored, [keyOf(date)], 1]);
	});

	it('a premiere, a video public for another reason, a deleted one, and a canceled schedule whose date has passed', async () => {
		const [ahead, past] = [at(120 * MINUTE), at(-20 * MINUTE)];
		const cases: Array<[Json, string, number, string]> = [
			[{ premiereHold: { streamId: 's1', heldAt: at(0) } }, ahead, 409, 'premiere_scheduled'],
			[{ ...scheduled(ahead), premiereHold: { streamId: 's1', heldAt: at(0) } }, ahead, 409, 'premiere_scheduled'],
			[scheduled(ahead, { isPublic: true }), ahead, 409, 'SCH005'],
			[scheduled(ahead, { isPublic: true, scheduledPublishStatus: 'published', publishedViaSchedule: false }), ahead, 409, 'SCH005'],
			[scheduled(ahead, { isDeleted: true }), ahead, 409, 'SCH004'],
			[scheduled(past, { scheduledPublishStatus: 'cancelled' }), past, 400, 'SCH001'],
			[{}, past, 400, 'SCH001'],
		];
		for (const [video, date, status, code] of cases) {
			const t = setup(video);
			const answer = await t.ask(date);
			assert.deepEqual([answer.status, answer.body.code, t.keys(), t.events()], [status, code, [], 0], JSON.stringify(video));
		}
	});

	it('someone who lost the right to schedule, although it was their request', async () => {
		const date = at(120 * MINUTE);
		const t = setup(scheduled(date, { scheduledBy: 'gone' }));
		assert.deepEqual([(await t.ask(date, { userId: 'gone' })).body.code, t.keys()], ['SCH003', []]);
	});
});

describe('the other steps after the last byte, asked for again', () => {
	const send = async (env: Json, method: string, path: string, body: Json) => {
		const app = buildApp((r) => {
			r.post('/api/videos/upload/complete', UploadCompleteEndpoint);
			r.put('/api/videos/:id', VideoUpdate);
		}, { userId: 'owner' });
		return (await app.request(path, { method, headers: { 'Content-Type': 'application/json', channelId: 'ch1' }, body: JSON.stringify(body) }, env as never)).status;
	};

	it('complete: one processing check, and a video that is ready stays ready', async () => {
		const { env, video } = setup({ uploadStatus: 'uploading', bunnyVideoId: 'guid-1' });
		const checks = new JobsQueue();
		const complete = () => send({ ...env, PROCESSING_CHECK_QUEUE: checks }, 'POST', '/api/videos/upload/complete', { videoId: 'v1', fileSize: 1000 });
		assert.deepEqual([await complete(), await complete(), video().uploadStatus], [200, 200, 'processing']);
		assert.equal(checks.sent.length, 1);
		await env.videos.put('v1', JSON.stringify({ ...video(), uploadStatus: 'ready', processingAnnounced: 'ready' }));
		assert.deepEqual([await complete(), video().uploadStatus, video().processingAnnounced], [200, 'ready', 'ready']);
	});

	it('language: the same record', async () => {
		const { env, video } = setup();
		const set = () => send(env, 'PUT', '/api/videos/v1', { language: 'ar' });
		const kept = () => ({ ...video(), dateModified: null });
		assert.equal(await set(), 200);
		const first = kept();
		assert.deepEqual([await set(), kept()], [200, first]);
		assert.equal(first.language, 'ar');
	});
});
