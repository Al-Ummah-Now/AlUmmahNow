import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { originalManifestKey, syncOwnership } from '@al-ummah/shared-types';
import { ChannelReprocess } from '../src/endpoints/channel/channelReprocess';
import { applyJobEvent } from '../src/lib/media/r2-delivery';
import { REPROCESS_CHANNEL_LIMIT, REPROCESS_COOLDOWN_MS, reserveStudioRetry, studioProcessingFailures } from '../src/lib/media/studio-reprocess';
import { SqliteD1 } from './search-sqlite-d1';
import { MemoryBucket, buildApp, videoFixture } from './helpers';

const CHANNEL = 'studio-channel';
const VIDEO = 'studio-video-0001';
const OTHER = 'studio-video-0002';
const now = '2026-11-30T12:00:00.000Z';

function failed(id = VIDEO, channelId = CHANNEL, error = 'attempt_timeout') {
	return videoFixture({
		id, channelId, userId: 'owner', uploadStatus: 'failed', dateModified: now,
		media: { providers: { r2: { ref: id, status: 'failed', addedAt: now } } },
		r2: { status: 'failed', jobId: 'failed-job', rev: 'old', access: 'priv', queuedAt: now, attempts: 3, error },
	});
}

function setup(entries = [failed(), failed(OTHER, 'other-channel')]) {
	const db = new SqliteD1();
	const sent: Array<{ jobId: string; videoId: string }> = [];
	const videos = new MemoryBucket(Object.fromEntries(entries.map((video) => [video.id, video])));
	const originals = new MemoryBucket(Object.fromEntries(entries.map((video) => [originalManifestKey(video.id), { size: 200 }])));
	const env = {
		SEARCH_DB: db, videos, MEDIA_ORIGINALS: originals,
		channels: new MemoryBucket({
			[CHANNEL]: { userId: 'owner', members: [{ userId: 'editor', role: 'editor' }, { userId: 'moderator', role: 'moderator' }] },
		}),
		TRANSCODE_QUEUE: { async send(job: { jobId: string; videoId: string }) { sent.push(job); } },
	};
	const request = (userId: string, body: unknown) => buildApp((app) => app.post('/api/channels/:id/content/reprocess', ChannelReprocess), { userId })
		.request(`/api/channels/${CHANNEL}/content/reprocess`, {
			method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
		}, env as never);
	const retry = async (userId = 'owner', id = VIDEO) => {
		const res = await request(userId, { videoId: id });
		assert.equal(res.status, 200, await res.clone().text());
		return (await res.json() as { result: { results: Array<{ outcome: string }> } }).result.results[0]?.outcome;
	};
	const state = async (videoId = VIDEO) => (await videos.get(videoId))?.json() as Promise<ReturnType<typeof failed>>;
	return { db, env, originals, videos, sent, request, retry, state };
}

describe('Studio reprocess admission', () => {
	it('serializes the cooldown across requests and applies the rolling daily video limit', async () => {
		const db = new SqliteD1();
		const at = Date.parse(now);
		const attempt = (id: string, time: number) => reserveStudioRetry(db as never, {
			id, channelId: CHANNEL, videoId: VIDEO, actorId: id, now: time,
		});
		assert.deepEqual(await Promise.all([attempt('a', at), attempt('b', at)]), ['reserved', 'cooldown']);
		assert.equal(await attempt('c', at + REPROCESS_COOLDOWN_MS), 'reserved');
		assert.equal(await attempt('d', at + 2 * REPROCESS_COOLDOWN_MS), 'reserved');
		assert.equal(await attempt('e', at + 3 * REPROCESS_COOLDOWN_MS), 'team_review');
		assert.equal(await attempt('f', at + 24 * 60 * 60_000), 'reserved');
		assert.equal(db.count('studio_reprocess_attempts'), 6);
	});
});

describe('POST /api/channels/:id/content/reprocess', () => {
	it('allows a channel editor and denies a moderator and a non-member without queueing', async () => {
		const s = setup();
		for (const caller of ['moderator', 'non-member']) assert.equal((await s.request(caller, { videoId: VIDEO })).status, 403);
		assert.equal(s.sent.length, 0);
		assert.equal(await s.retry('editor', OTHER), 'skipped');
		assert.equal(await s.retry('editor'), 'queued');
		assert.equal((await s.state()).uploadStatus, 'processing');
		assert.equal(s.sent.length, 1);
		assert.equal(s.db.count('studio_reprocess_attempts'), 4);
	});

	it('queues once, then shows the new recorded reason and enforces cooldown', async () => {
		const s = setup();
		assert.deepEqual((await Promise.all([s.retry(), s.retry()])).sort(), ['cooldown', 'queued']);
		const job = s.sent[0]!;
		const event = { type: 'failed', final: true, attempt: 3, error: 'container_stopped', at: new Date().toISOString(), ...job } as const;
		assert.equal((await applyJobEvent(s.env as never, undefined, event)).applied, true);
		const video = await s.state();
		assert.equal(video.uploadStatus, 'failed');
		assert.deepEqual((await studioProcessingFailures(s.env as never, [video as never])).get(VIDEO), {
			reason: 'container_stopped', recovery: 'process_again',
		});
		assert.equal(await s.retry(), 'cooldown');
		assert.equal(s.sent.length, 1);
	});

	it('recommends a new upload for file errors or a missing original', async () => {
		const s = setup([failed(), failed(OTHER, CHANNEL, 'colour_unsupported')]);
		await s.originals.delete(originalManifestKey(VIDEO));
		assert.equal(await s.retry(), 'upload_again');
		assert.equal(await s.retry('owner', OTHER), 'upload_again');
		assert.equal(s.sent.length, 0);
	});

	it('pages across the channel and reports its cap for otherwise eligible videos', async () => {
		const entries = Array.from({ length: REPROCESS_CHANNEL_LIMIT + 1 }, (_, i) => failed(`bulk-video-${String(i).padStart(4, '0')}`));
		const s = setup([...entries, failed(OTHER, 'other-channel')]);
		for (const video of [...entries, failed(OTHER, 'other-channel')]) await syncOwnership(s.db as never, 'video', video.id, video);
		const response = await s.request('owner', { all: true });
		assert.equal(response.status, 200, await response.clone().text());
		const { result } = await response.json() as { result: { cursor: string; results: Array<{ outcome: string }> } };
		assert.equal(result.results.length, REPROCESS_CHANNEL_LIMIT);
		assert.ok(result.results.every(({ outcome }) => outcome === 'queued'));
		const next = await s.request('owner', { all: true, cursor: result.cursor });
		assert.deepEqual((await next.json() as { result: unknown }).result, {
			results: [{ videoId: entries.at(-1)!.id, outcome: 'team_review' }], cursor: null,
		});
		assert.equal(s.sent.length, REPROCESS_CHANNEL_LIMIT);
	});

	it('restores the failed record and releases allowance when sending to the queue fails', async () => {
		const s = setup();
		const send = s.env.TRANSCODE_QUEUE.send;
		s.env.TRANSCODE_QUEUE.send = async () => { throw new Error('queue offline'); };
		assert.equal(await s.retry(), 'unavailable');
		assert.equal((await s.state()).uploadStatus, 'failed');
		assert.equal((await s.state()).r2.status, 'failed');
		s.env.TRANSCODE_QUEUE.send = send;
		assert.equal(await s.retry(), 'queued');
	});
});
