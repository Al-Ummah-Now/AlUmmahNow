/**
 * Go live from a Studio app's own camera (docs/live-broadcast/APP-GO-LIVE.md): the app can only push HTTPS HLS, so
 * asking for its settings with `protocol=https-hls` moves a stream nothing was sent to yet to the self-hosted edge.
 */
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { insertSession, readSession, updateSession } from '../src/lib/live/store';
import { streamIngest } from '../src/lib/live/streams';
import { MemoryBucket } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';

const NOW = Date.now();
const BUNNY = '00000000-0000-4000-8000-00000000000b';

beforeEach(() => mock.method(globalThis, 'fetch', async () => Response.json({ guid: 'ref', streamKey: 'obs-key' })));
afterEach(() => mock.restoreAll());

async function setup(status: 'provisioned' | 'live', selfHosted = true) {
	const d1 = new SqliteD1() as unknown as D1Database;
	await insertSession(d1, {
		id: BUNNY, stream_id: 's1', channel_id: 'ch-1', provider: 'bunny', provider_ref: 'ref', reason: 'round_robin', preferred: null, seq: 1,
		failover_from: null, failover_error: null, low_latency: 0, is_test: 0, created_at: NOW, playback_url: null, owner_id: 'alice', limit_minutes: null,
	});
	if (status === 'live') await updateSession(d1, BUNNY, { status: 'live', first_segment_at: NOW, last_segment_at: NOW });
	const stream = { id: 's1', title: 'T', userId: 'alice', channelId: 'ch-1', status: 'scheduled', provider: 'bunny', sessionId: BUNNY };
	const videos = new MemoryBucket({ 'livestream:s1': stream });
	const env = { SEARCH_DB: d1, videos, LIVE_MEDIA: new MemoryBucket(), LIVE_PUBLIC_HOST: selfHosted ? 'live.test' : undefined, LIVE_INGEST_SECRET: 'x'.repeat(40), 'bunny-stream-key': 'k', bunny_stream_library_id: '1', BUNNY_LIVE_INGEST_URL: 'rtmp://bunny.test/live' };
	return { d1, videos, env: env as never, stream: stream as never };
}

describe('encoder settings for a Studio app', () => {
	it('moves a stream nothing was sent to yet to the self-hosted edge, once', async () => {
		const { d1, videos, env, stream } = await setup('provisioned');
		const first = await streamIngest(env, stream, {}, { httpsHls: true });
		assert.equal(first.ingest?.protocol, 'https-hls');
		assert.equal(first.session?.provider, 'selfhosted');
		assert.equal((await readSession(d1, BUNNY))?.status, 'ended');
		const stored = videos.read('livestream:s1');
		assert.deepEqual([stored.provider, stored.sessionId], ['selfhosted', first.session?.id]);
		const again = await streamIngest(env, stored, {}, { httpsHls: true });
		assert.equal(again.session?.id, first.session?.id, 'the same session, so the stream key stays');
	});

	it('leaves a stream that is on air from another encoder', async () => {
		const { d1, env, stream } = await setup('live');
		const out = await streamIngest(env, stream, {}, { httpsHls: true });
		assert.equal(out.session?.id, BUNNY);
		assert.equal(out.ingest?.protocol, 'rtmp');
		assert.equal((await readSession(d1, BUNNY))?.status, 'live');
	});

	it('without the option nothing moves (OBS keeps its settings)', async () => {
		const { env, stream } = await setup('provisioned');
		assert.equal((await streamIngest(env, stream)).session?.id, BUNNY);
	});
});
