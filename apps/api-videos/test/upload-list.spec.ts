/** The admin's list of uploads: what it says of each one, and whom it leaves out (lib/uploads/upload-list.ts). */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createUploadsInternalRouter, MAX_HIDE } from '../src/endpoints/video/uploadsInternal';
import { createJob } from '../src/lib/admin/jobs';
import { BUNNY_SEND_JOB, bunnySendJobId } from '../src/lib/uploads/bunny-lost';
import { endProgress, noteProgress, type ProgressNote } from '../src/lib/uploads/progress';
import { itemKey, writeReaperConfig } from '../src/lib/uploads/reaper';
import { listUploads } from '../src/lib/uploads/upload-list';
import { MemoryBucket, MemoryQueue, videoFixture } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';

const NOW = Date.parse('2026-12-28T10:00:00.000Z');
const ago = (minutes: number) => new Date(NOW - minutes * 60_000);
const DAY = 24 * 60;
const note = (videoId: string, over: Partial<ProgressNote> = {}): ProgressNote => ({ videoId, uploadKey: `k-${videoId}`, target: 'r2', fileSize: 1000, stored: 400, came: true, bytes: 500, ms: 2000, stopped: null, app: 'aun-studio/ios', appVersion: '2.9.0', ...over });
const video = (id: string, over: object = {}) => videoFixture({
	id, title: `Title ${id}`, userId: 'alice', channelId: 'ch', uploadStatus: 'uploading', fileSize: 1000, dateCreated: ago(DAY).toISOString(), dateModified: ago(DAY).toISOString(),
	media: { providers: { r2: { ref: id, status: 'pending' } } }, tusUpload: { sessionId: `k-${id}`, target: 'r2', fileSize: 1000, createdAt: ago(DAY).toISOString() }, ...over,
}) as any;

async function setup(videos: Record<string, any>) {
	return {
		SEARCH_DB: new SqliteD1(), videos: new MemoryBucket(videos), global_settings: new MemoryBucket(), ADMIN_JOBS_QUEUE: new MemoryQueue(),
		channels: new MemoryBucket({ ch: { id: 'ch', name: 'Noor Channel', nameLocalized: { ar: 'قناة نور' } } }),
	} as any;
}
const only = async (env: any) => (await listUploads(env, { limit: 10 }, NOW)).items[0]!;

describe('uploads for the admin', () => {
	it('says how far, how fast and from which app; moving until two minutes without a byte, also right after a break', async () => {
		const env = await setup({ v: video('v', { titleLocalized: { ar: 'خطبة' } }) });
		await noteProgress(env, note('v', { stopped: 'interrupted' }), ago(1));
		const row = await only(env);
		assert.deepEqual(row, {
			videoId: 'v', uploadId: 'k-v', title: 'Title v', titleLocalized: { ar: 'خطبة' }, channelId: 'ch', channelName: 'Noor Channel', channelNameLocalized: { ar: 'قناة نور' },
			state: 'uploading', reason: null, said: null, stored: 400, fileSize: 1000, speed: 250, averageSpeed: 250, breaks: 1, lastBreakAt: ago(1).toISOString(), storageFailed: false,
			startedAt: ago(1).toISOString(), lastByteAt: ago(1).toISOString(), app: 'aun-studio/ios', appVersion: '2.9.0', finishBy: null, bunnySend: null,
		});
		assert.equal((await listUploads(env, { limit: 10 }, NOW + 2 * 60_000)).items[0]!.state, 'waiting');
	});

	it('stopped only with a reason, and with the one its creator reads', async () => {
		const issue = (code: string, uploadStatus = 'failed') => ({ uploadStatus, processingIssue: { kind: 'needs_reupload', code, reason: 'raw', at: 'x' } });
		for (const [name, over, stopped, expected] of [
			['deleted', { isDeleted: true }, null, ['stopped', 'deleted', null]],
			['gone', null, null, ['stopped', 'deleted', null]],
			['its app gave up', { uploadStatus: 'failed', processingIssue: { kind: 'needs_reupload', reason: 'The file was moved', at: 'x' } }, null, ['stopped', 'needs_reupload', 'The file was moved']],
			['its app gave up, part of the file is here', { uploadStatus: 'failed', processingIssue: { kind: 'needs_reupload', reason: 'The line broke', at: 'x', canContinue: true } }, null, ['stopped', 'upload_stopped', 'The line broke']],
			['too long', issue('too_long'), null, ['stopped', 'too_long', null]],
			['changed on the way', issue('source_changed'), null, ['stopped', 'source_changed', null]],
			['may not upload', {}, 'refused', ['stopped', 'account', null]],
			['our storage failed', {}, 'storage', ['uploading', null, null]],
			['complete, its end not noted', { uploadStatus: 'processing' }, null, ['uploaded', null, null]],
		] as const) {
			const env = await setup(over ? { v: video('v', over) } : {});
			await noteProgress(env, note('v', { stopped: stopped as any }), ago(1));
			const row = await only(env);
			assert.deepEqual([row.state, row.reason, row.said], expected, name);
		}
		const env = await setup({ v: video('v', { uploadStatus: 'ready' }) });
		await noteProgress(env, note('v'), ago(30));
		await endProgress(env, 'v', ago(29));
		const done = await only(env);
		assert.deepEqual([done.state, done.stored, done.finishBy], ['uploaded', 1000, null]);
	});

	it('names a last day only while automatic deletion is on, and not for one an admin keeps', async () => {
		const env = await setup({ v: video('v') });
		await noteProgress(env, note('v'), ago(5 * DAY));
		assert.equal((await only(env)).finishBy, null, 'never set');
		await writeReaperConfig(env, 'dry-run', 'a', ago(100 * DAY));
		assert.equal((await only(env)).finishBy, null, 'dry run');
		await writeReaperConfig(env, 'live', 'a', ago(100 * DAY));
		assert.equal((await only(env)).finishBy, '2027-01-10');
		await env.global_settings.put(itemKey('v'), JSON.stringify({ videoId: 'v', status: 'kept' }));
		assert.equal((await only(env)).finishBy, null, 'kept');
	});

	it('shows the send to Bunny with its job, from before it is queued until Bunny has the file', async () => {
		const bunnyCopy = { uploadKey: 'k-v', fileSize: 1000, lostAt: 'x' };
		const env = await setup({ v: video('v', { bunnyCopy }) });
		await noteProgress(env, note('v'), ago(1));
		assert.deepEqual((await only(env)).bunnySend, { sent: 0, fileSize: 1000, job: null });
		await env.videos.put('v', JSON.stringify(video('v', { bunnyCopy, uploadStatus: 'processing' })));
		await createJob(env, { id: bunnySendJobId('k-v'), kind: BUNNY_SEND_JOB, targetKind: 'video', targetId: 'v', params: { uploadKey: 'k-v', fileSize: 1000, sent: 300 }, actorId: 'system' });
		const { bunnySend, state } = await only(env);
		assert.deepEqual([state, bunnySend?.sent, bunnySend?.job?.id, bunnySend?.job?.status, bunnySend?.job?.lastError], ['uploaded', 300, 'bunny-copy-k-v', 'queued', null]);
		await env.videos.put('v', JSON.stringify(video('v', { uploadStatus: 'ready' })));
		assert.equal((await only(env)).bunnySend, null);
	});

	it('pages through all of them once, without the ones a reader may not see', async () => {
		const ids = ['a', 'b', 'c', 'd', 'e'];
		const env = await setup(Object.fromEntries(ids.map((id) => [id, video(id)])));
		// Two at the same moment: the id decides
		for (const [i, id] of ids.entries()) await noteProgress(env, note(id), ago(Math.floor(i / 2)));
		const app = createUploadsInternalRouter();
		const pages = async (hide: string[] | null) => {
			const seen: string[][] = [];
			let cursor: string | null = null;
			do {
				const query: string = new URLSearchParams({ limit: '2', ...(cursor ? { cursor } : {}) }).toString();
				const res = hide
					? await app.request('/list', { method: 'POST', body: JSON.stringify({ limit: 2, ...(cursor ? { cursor } : {}), hide }) }, env)
					: await app.request(`/list?${query}`, {}, env);
				assert.equal(res.status, 200);
				const { result } = (await res.json()) as any;
				seen.push(result.items.map((r: any) => r.videoId));
				cursor = result.nextCursor;
			} while (cursor);
			return seen;
		};
		assert.deepEqual(await pages(null), [['b', 'a'], ['d', 'c'], ['e']]);
		assert.deepEqual(await pages(['a', 'e']), [['b', 'd'], ['c']]);
	});

	it('refuses a list of hidden videos it cannot take whole, and a cursor that is none', async () => {
		const env = await setup({});
		const app = createUploadsInternalRouter();
		const post = async (body: unknown) => (await app.request('/list', { method: 'POST', body: JSON.stringify(body) }, env)).status;
		assert.deepEqual([await post({}), await post({ hide: 'a' }), await post({ hide: ['a', 1] }), await post({ hide: Array.from({ length: MAX_HIDE + 1 }, (_, i) => `v${i}`) }), await post({ hide: [] })], [400, 400, 400, 413, 200]);
		assert.equal((await app.request('/list?cursor=nope', {}, env)).status, 400);
	});
});
