/** The day an unfinished upload must be finished by: named only while it is really removed (lib/uploads/finish-by.ts). */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { UploadResumeEndpoint } from '../src/endpoints/video/uploadResume';
import { VideoUploadStatus } from '../src/endpoints/video/videoUploadStatus';
import { finishByOf, finishByOfOpened } from '../src/lib/uploads/finish-by';
import { noteProgress } from '../src/lib/uploads/progress';
import { itemKey, writeReaperConfig } from '../src/lib/uploads/reaper';
import { buildApp, MemoryBucket, MemoryQueue, videoFixture } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';

const D = 24 * 3600_000;
const NOW = Date.parse('2026-12-28T10:00:00.000Z');
const at = (days: number) => new Date(NOW - days * D);
const record = (days: number, over: object = {}) => videoFixture({
	id: 'v1', userId: 'alice', channelId: 'ch', uploadStatus: 'uploading', fileSize: 1000, dateCreated: at(days).toISOString(), dateModified: at(days).toISOString(),
	media: { providers: { r2: { ref: 'v1', status: 'pending' } } }, tusUpload: { sessionId: 'k', target: 'r2', fileSize: 1000, createdAt: at(days).toISOString() }, ...over,
}) as any;
const makeEnv = () => ({ global_settings: new MemoryBucket(), SEARCH_DB: new SqliteD1() }) as any;
const live = (env: any, since = at(100)) => writeReaperConfig(env, 'live', 'a', since);

describe('finish by', () => {
	it('automatic deletion off (never set, or a dry run): no day, however old the upload is', async () => {
		const env = makeEnv();
		for (const set of [async () => undefined, () => writeReaperConfig(env, 'dry-run', 'a')]) {
			await set();
			assert.deepEqual(await finishByOfOpened(env, NOW), {});
			for (const days of [0, 13, 40]) assert.deepEqual(await finishByOf(env, 'v1', record(days), NOW), {});
		}
	});

	it('on: 14 days after the last sign of life, and every byte moves it', async () => {
		const env = makeEnv();
		await live(env);
		assert.deepEqual(await finishByOfOpened(env, NOW), { finishBy: '2027-01-11' });
		assert.deepEqual(await finishByOf(env, 'v1', record(5), NOW), { finishBy: '2027-01-06' });
		await noteProgress(env, { videoId: 'v1', uploadKey: 'k', target: 'r2', fileSize: 1000, stored: 100, came: true, bytes: 100, ms: 10, stopped: null }, at(1));
		assert.deepEqual(await finishByOf(env, 'v1', record(5), NOW), { finishBy: '2027-01-10' });
	});

	it('never less than 2 days when deletion was just turned on or the notice is still to come; the day the notice named after that', async () => {
		const env = makeEnv();
		await live(env, at(0.1));
		assert.deepEqual(await finishByOf(env, 'v1', record(40), NOW), { finishBy: '2026-12-30' });
		await live(env);
		assert.deepEqual(await finishByOf(env, 'v1', record(40), NOW), {}, 'nothing stored: it can go any hour');
		await noteProgress(env, { videoId: 'v1', uploadKey: 'k', target: 'r2', fileSize: 1000, stored: 100, came: true, bytes: 100, ms: 10, stopped: null }, at(39));
		assert.deepEqual(await finishByOf(env, 'v1', record(40), NOW), { finishBy: '2026-12-30' });
		await env.global_settings.put(itemKey('v1'), JSON.stringify({ videoId: 'v1', status: 'warned', warnedAt: at(1).toISOString() }));
		assert.deepEqual(await finishByOf(env, 'v1', record(40), NOW), { finishBy: '2026-12-29' });
	});

	it('no day for what is not removed: finished, closed, or kept by an admin; and none when the stores fail', async () => {
		const env = makeEnv();
		await live(env);
		for (const over of [{ uploadStatus: 'ready' }, { uploadStatus: 'processing' }, { isDeleted: true }, { uploadStatus: 'failed', processingIssue: { kind: 'encode_failed', code: 'too_long' } }]) {
			assert.deepEqual(await finishByOf(env, 'v1', record(1, over), NOW), {}, JSON.stringify(over));
		}
		await env.global_settings.put(itemKey('v1'), JSON.stringify({ videoId: 'v1', status: 'kept' }));
		assert.deepEqual(await finishByOf(env, 'v1', record(1), NOW), {});
		assert.deepEqual(await finishByOf({ ...env, SEARCH_DB: { prepare: () => { throw new Error('down'); } } } as any, 'v1', record(1), NOW), {});
	});

	it('is in the answers of resume and upload-status only then', async () => {
		const kv = { store: new Map<string, string>(), async get(k: string) { return this.store.get(k) ?? null; }, async put(k: string, v: string) { this.store.set(k, v); }, async delete(k: string) { this.store.delete(k); } };
		const env = { ...makeEnv(), TUS_SESSIONS: kv, channels: new MemoryBucket(), profiles: new MemoryBucket(), queue: new MemoryQueue(), 'bunny-stream-key': 'k', bunny_stream_library_id: '1' } as any;
		const app = buildApp((r: any) => { r.post('/api/videos/upload/resume/:videoId', UploadResumeEndpoint); r.get('/api/videos/:id/upload-status', VideoUploadStatus); }, { userId: 'alice' });
		const answers = async () => {
			env.videos = new MemoryBucket({ v1: record(0, { dateCreated: new Date().toISOString() }) });
			const status = (await (await app.request('/api/videos/v1/upload-status', {}, env)).json()) as any;
			const resume = (await (await app.request('/api/videos/upload/resume/v1', { method: 'POST' }, env)).json()) as any;
			assert.deepEqual([status.success, resume.success], [true, true], JSON.stringify([status, resume]));
			return [status.result.finishBy, resume.result.finishBy];
		};
		assert.deepEqual(await answers(), [undefined, undefined]);
		await live(env);
		const day = new Date(Date.now() + 14 * D).toISOString().slice(0, 10);
		assert.deepEqual(await answers(), [day, day]);
	});
});
