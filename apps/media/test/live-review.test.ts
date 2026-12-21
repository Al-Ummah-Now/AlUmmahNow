/**
 * Live recording review (VR9, AlUmmahNow#1295): the media worker reads one variant of the
 * recording's HLS VOD, only under its directory, and writes review media under review/<stream>/<rev>/.
 * Pure: no container, no ffmpeg.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { isLiveReviewJobMessage } from '@al-ummah/shared-types';
import { brandOf } from '@al-ummah/tenancy';
import { reviewVariant } from '../container/review.mjs';
import { fetchLiveVod, liveReviewPrefix, liveReviewQueueAction, liveVodSource, liveVodTarget } from '../src/jobs';

const SID = '11111111-2222-4333-8444-555555555555';
const BUNNY = 'https://vz-cb79844a-c5d.b-cdn.net/bcdn_token=abc_-&expires=1763000000&token_path=%2Faaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee%2F/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee/playlist.m3u8';

describe('the recording the container may read', () => {
	it('self-hosted: the session directory and vod.m3u8', () => {
		assert.deepEqual(liveVodSource('https://live.qa.alummahnow.net/hls/sess-1/vod.m3u8', brandOf()), { base: 'https://live.qa.alummahnow.net/hls/sess-1/', file: 'vod.m3u8' });
		// Signed for the review: the token is part of the directory, so every file under it keeps it
		const token = `r.1764000000.${'a'.repeat(40)}`;
		const signed = liveVodSource(`https://live.qa.alummahnow.net/hls/sess-1/${token}/vod.m3u8`, brandOf())!;
		assert.deepEqual(signed, { base: `https://live.qa.alummahnow.net/hls/sess-1/${token}/`, file: 'vod.m3u8' });
		assert.equal(liveVodTarget(signed.base, '720/seg_1.m4s'), `https://live.qa.alummahnow.net/hls/sess-1/${token}/720/seg_1.m4s`);
	});

	it('Bunny: the signed token path is kept verbatim, so relative segments stay signed', () => {
		const s = liveVodSource(BUNNY, brandOf())!;
		assert.equal(s.file, 'playlist.m3u8');
		assert.ok(s.base.includes('token_path=%2Faaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee%2F/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee/'));
		assert.equal(liveVodTarget(s.base, '720p/video.m3u8'), `${s.base}720p/video.m3u8`);
	});

	it('refuses anything but an https playlist', () => {
		for (const bad of ['http://x.example/a/vod.m3u8', 'https://u:p@x.example/a/vod.m3u8', 'https://x.example/a/video.mp4', 'not a url', 'https://x.example/a/v d.m3u8']) assert.equal(liveVodSource(bad, brandOf()), null, bad);
	});

	it('only accepts recordings on the platform delivery hosts', () => {
		assert.equal(liveVodSource('https://other.example.test/recordings/vod.m3u8', brandOf()), null);
		assert.equal(liveVodSource('https://live.qa.alummahnow.net:8443/recordings/vod.m3u8', brandOf()), null);
	});

	it('vod.internal serves only relative paths under the recording', () => {
		const base = 'https://live.qa.alummahnow.net/hls/sess-1/';
		assert.equal(liveVodTarget(base, '720/vod.m3u8'), `${base}720/vod.m3u8`);
		assert.equal(liveVodTarget(base, '720/seg_00001.m4s?x=1'), `${base}720/seg_00001.m4s?x=1`);
		for (const bad of ['', '../sess-2/vod.m3u8', '720/../../x', '/etc/passwd', 'https://evil.example/x', '//evil.example/x', 'a\\b', 'file:x']) assert.equal(liveVodTarget(base, bad), null, bad);
	});

	it('requires ordinary path segments and retains a separate query string', () => {
		const base = 'https://live.qa.alummahnow.net/hls/session/';
		assert.equal(liveVodTarget(base, '720/./segment.m4s'), null);
		assert.equal(liveVodTarget(base, '720/segment.m4s?quality=720&v=a%2Fb'), base + '720/segment.m4s?quality=720&v=a%2Fb');
	});

	it('forwards the recording range and refuses upstream redirects', async (t) => {
		const base = 'https://live.qa.alummahnow.net/hls/session/';
		const request = new Request('http://vod.internal/720/segment.m4s', { headers: { Range: 'bytes=0-9' } });
		const partial = new Response('0123456789', { status: 206, headers: { 'Content-Range': 'bytes 0-9/16' } });
		const redirected = Response.redirect('https://other.example.test/segment.m4s', 302);
		const fetcher = t.mock.method(globalThis, 'fetch', async () => partial);
		fetcher.mock.mockImplementationOnce(async () => redirected, 1);
		const result = await fetchLiveVod(request, base);
		assert.equal(result.status, 206);
		assert.equal(result.headers.get('Content-Range'), 'bytes 0-9/16');
		assert.equal(await result.text(), '0123456789');
		const refusal = await fetchLiveVod(request, base);
		assert.equal(refusal.status, 502);
		assert.equal(refusal.headers.get('Location'), null);
		assert.equal(fetcher.mock.callCount(), 2);
		for (const { arguments: [url, init] } of fetcher.mock.calls) {
			assert.equal(url, `${base}720/segment.m4s`);
			assert.equal(init?.redirect, 'manual');
			assert.equal(new Headers(init?.headers).get('Range'), 'bytes=0-9');
		}
	});

	it('review media go under review/<streamId>/<rev>/', () => {
		assert.equal(liveReviewPrefix(SID, 'abcdef0123456789'), `review/${SID}/abcdef0123456789/`);
	});
});

describe('one variant of the master', () => {
	const master = [
		'#EXTM3U',
		'#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1280x720',
		'720/vod.m3u8',
		'#EXT-X-STREAM-INF:BANDWIDTH=850000,RESOLUTION=640x360',
		'360/vod.m3u8',
		'#EXT-X-STREAM-INF:BANDWIDTH=1400000,RESOLUTION=854x480',
		'480/vod.m3u8',
		'',
	].join('\n');

	it('the smallest at least 360 px tall', () => assert.equal(reviewVariant(master), '360/vod.m3u8'));
	it('else the tallest there is', () => {
		assert.equal(reviewVariant('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=200000,RESOLUTION=320x180\nlow.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=400000,RESOLUTION=426x240\nmid.m3u8\n'), 'mid.m3u8');
	});
	it('a media playlist is read as is', () => assert.equal(reviewVariant('#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4.0,\nseg_1.m4s\n#EXT-X-ENDLIST\n'), null));
	it('Bunny masters (no RESOLUTION on some lines) still pick one', () => {
		assert.equal(reviewVariant('#EXTM3U\r\n#EXT-X-STREAM-INF:PROGRAM-ID=1,BANDWIDTH=1000000\r\nvideo.m3u8\r\n'), 'video.m3u8');
	});
});

describe('the queue', () => {
	it('busy waits, a passing failure retries, a final or fatal one gives up (api-videos then checks without frames)', () => {
		assert.deepEqual(liveReviewQueueAction({ outcome: 'ready' }, 1), { ack: true, giveUp: false });
		assert.equal(liveReviewQueueAction({ outcome: 'busy' }, 1).ack, false);
		assert.equal(liveReviewQueueAction({ outcome: 'failed' }, 1).ack, false);
		assert.deepEqual(liveReviewQueueAction({ outcome: 'failed', fatal: true }, 1), { ack: true, giveUp: true });
		assert.deepEqual(liveReviewQueueAction({ outcome: 'failed' }, 3), { ack: true, giveUp: true });
	});

	it('the job guard (shared-types) refuses unsafe ids and non-https recordings', () => {
		const job = { kind: 'live_review', streamId: SID, reviewId: 'r1', rev: 'abcdef0123456789', vodUrl: 'https://live.qa.alummahnow.net/hls/s/vod.m3u8', review: { maxFrames: 1200 }, queuedAt: 'x' };
		assert.ok(isLiveReviewJobMessage(job));
		assert.ok(isLiveReviewJobMessage({ ...job, vodUrl: BUNNY }));
		for (const bad of [{ streamId: '../x' }, { rev: 'ABC' }, { vodUrl: 'http://x/vod.m3u8' }, { vodUrl: 'https://x/a.mp4' }, { kind: 'transcode' }]) assert.equal(isLiveReviewJobMessage({ ...job, ...bad }), false, JSON.stringify(bad));
	});
});
