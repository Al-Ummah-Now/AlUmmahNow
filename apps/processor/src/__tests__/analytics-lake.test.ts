import { MessageType } from '@al-ummah/shared-types';
import { lakeEventsOf, LAKE_SCHEMA_VERSION, type LakeEvent } from '../lake/events';
import { clearViewerKeyCache, hashViewer, purgeViewerKeys, VIEWER_KEY_PREFIX } from '../lake/viewer-keys';
import { arrivalPrefix, readLakeObject, writeLakeObject } from '../lake/writer';
import { ingestBatchToLake, LAKE_HOLD_DELAYS } from '../lake/ingest';
import { MemoryLakeBucket } from './fixtures/lake-bucket';

const NOW = Date.parse('2026-12-03T14:25:00Z');
const RX = new Date(NOW).toISOString();
const noViewer = async () => null;
const quiet = { error: jest.fn(), debug: jest.fn() };

function view(id: string, extra: Record<string, unknown> = {}) {
	return {
		id,
		type: MessageType.VideoView,
		timestamp: NOW,
		payload: {
			videoId: 'vid-1',
			videoChannelId: 'ch-1',
			trackedView: true,
			viewerId: 'usr_secret',
			sessionId: 'session-secret',
			trafficSource: 'external',
			referrerHost: 'Example.COM',
			source: 'embed',
			embedOrigin: 'https://blog.example.org',
			autoplay: false,
			originSurface: 'web',
			originDevice: 'phone',
			originCountry: 'EG',
			originCampaign: 'newsletter',
			timestamp: '2026-12-03T14:20:00.000Z',
			...extra,
		},
	};
}

function queueMessage(body: unknown, attempts = 1) {
	return { body: body as never, attempts, retry: jest.fn() };
}

beforeEach(() => {
	clearViewerKeyCache();
	quiet.error.mockClear();
	quiet.debug.mockClear();
});

describe('lake events', () => {
	it('maps a tracked view with the counters dimensions and no personal fields', async () => {
		const bucket = new MemoryLakeBucket();
		const [event] = await lakeEventsOf(view('m1', { rankViewer: 'u:usr_secret' }), RX, (v, d) => hashViewer(bucket, v, d, NOW));
		expect(event).toMatchObject({
			v: LAKE_SCHEMA_VERSION,
			event_id: 'm1',
			type: 'view',
			day: '2026-12-03',
			ts: '2026-12-03T14:20:00.000Z',
			received_at: RX,
			video_id: 'vid-1',
			channel_id: 'ch-1',
			traffic: 'external',
			referrer_host: 'example.com',
			playback: 'embed',
			embed_origin: 'https://blog.example.org',
			autoplay: false,
			surface: 'web',
			device: 'phone',
			country: 'EG',
			campaign: 'newsletter',
			rank_ok: true,
		});
		expect(event.viewer_key).toMatch(/^[0-9a-f]{32}$/);
		const text = JSON.stringify(event);
		expect(text).not.toContain('usr_secret');
		expect(text).not.toContain('session-secret');
	});

	it('skips views the counters do not count and keeps unqualified views without a viewer key', async () => {
		expect(await lakeEventsOf({ id: 'm2', type: MessageType.VideoView, timestamp: NOW, payload: { videoId: 'vid-1' } }, RX, noViewer)).toEqual([]);
		const [event] = await lakeEventsOf(view('m3'), RX, noViewer);
		expect(event.rank_ok).toBe(false);
		expect(event.viewer_key).toBeUndefined();
	});

	it('fails a qualified view whose viewer key cannot be made (the batch is retried, never written without it)', async () => {
		await expect(lakeEventsOf(view('m4', { rankViewer: 'a:0123456789abcdef' }), RX, noViewer)).rejects.toThrow('viewer key unavailable');
	});

	it('caps watch time like the counters and drops invalid reports', async () => {
		const [event] = await lakeEventsOf({ id: 'w1', type: MessageType.VideoWatchTime, timestamp: NOW, payload: { videoId: 'vid-1', videoChannelId: 'ch-1', seconds: 600, viewerId: 'usr_x' } }, RX, noViewer);
		expect(event).toMatchObject({ type: 'watch_time', watch_s: 60, video_id: 'vid-1', channel_id: 'ch-1' });
		expect(JSON.stringify(event)).not.toContain('usr_x');
		expect(await lakeEventsOf({ id: 'w2', type: MessageType.VideoWatchTime, timestamp: NOW, payload: { videoId: 'vid-1', seconds: -1 } }, RX, noViewer)).toEqual([]);
	});

	it('keeps sanitized retention buckets', async () => {
		const [event] = await lakeEventsOf({ id: 'r1', type: MessageType.VideoRetention, timestamp: NOW, payload: { videoId: 'vid-1', buckets: [3, 0, 3, 1] } }, RX, noViewer);
		expect(event).toMatchObject({ type: 'retention', retention_buckets: [0, 1, 3] });
		expect(await lakeEventsOf({ id: 'r2', type: MessageType.VideoRetention, timestamp: NOW, payload: { videoId: 'vid-1', buckets: [999] } }, RX, noViewer)).toEqual([]);
	});

	it('maps site visits (first five of a batch, one id each) and short link clicks', async () => {
		const visit = { landing: 'home', source: 'search:google', referrerHost: 'www.google.com', device: 'desktop' };
		const events = await lakeEventsOf(
			{ id: 'c1', type: MessageType.ClientAnalyticsEvent, timestamp: NOW, payload: { kind: 'visit', receivedAt: '2026-12-02T23:59:59.000Z', events: Array(7).fill(visit) } },
			RX,
			noViewer,
		);
		expect(events).toHaveLength(5);
		expect(events.map((e) => e.event_id)).toEqual(['c1:0', 'c1:1', 'c1:2', 'c1:3', 'c1:4']);
		expect(events[0]).toMatchObject({ type: 'visit', day: '2026-12-02', site: 'videos', landing: 'home', source: 'search:google', device: 'desktop' });
		const clicks = await lakeEventsOf(
			{ id: 'c2', type: MessageType.ClientAnalyticsEvent, timestamp: NOW, payload: { kind: 'short_link', receivedAt: RX, events: [{ type: 'video', source: 'direct' }] } },
			RX,
			noViewer,
		);
		expect(clicks).toEqual([expect.objectContaining({ type: 'short_link', site: 'short-links', link_type: 'video', source: 'direct', event_id: 'c2:0' })]);
		expect(await lakeEventsOf({ id: 'c3', type: MessageType.ClientAnalyticsEvent, timestamp: NOW, payload: { kind: 'performance', events: [{}] } }, RX, noViewer)).toEqual([]);
	});
});

describe('daily viewer keys', () => {
	it('gives a viewer one hash per day, the same in every isolate, and another the next day', async () => {
		const bucket = new MemoryLakeBucket();
		const a = await hashViewer(bucket, 'u:1', '2026-12-03', NOW);
		clearViewerKeyCache(); // another isolate: reads the stored key
		expect(await hashViewer(bucket, 'u:1', '2026-12-03', NOW)).toBe(a);
		expect(await hashViewer(bucket, 'u:2', '2026-12-03', NOW)).not.toBe(a);
		expect(await hashViewer(bucket, 'u:1', '2026-12-02', NOW)).not.toBe(a);
	});

	it('agrees on the first stored key when two isolates create it at once', async () => {
		const bucket = new MemoryLakeBucket();
		const first = hashViewer(bucket, 'u:1', '2026-12-03', NOW);
		clearViewerKeyCache();
		const second = hashViewer(bucket, 'u:1', '2026-12-03', NOW);
		expect(await first).toBe(await second);
		expect([...bucket.objects.keys()].filter((k) => k.startsWith(VIEWER_KEY_PREFIX))).toEqual([`${VIEWER_KEY_PREFIX}2026-12-03`]);
	});

	it('refuses days past D+3 and purges their keys', async () => {
		const bucket = new MemoryLakeBucket();
		await hashViewer(bucket, 'u:1', '2026-11-30', NOW);
		await hashViewer(bucket, 'u:1', '2026-12-03', NOW);
		await expect(hashViewer(bucket, 'u:1', '2026-11-29', NOW)).rejects.toThrow('past its keep window');
		const later = Date.parse('2026-12-04T01:00:00Z');
		expect(await purgeViewerKeys(bucket, later)).toEqual(['2026-11-30']);
		expect(bucket.objects.has(`${VIEWER_KEY_PREFIX}2026-11-30`)).toBe(false);
		expect(bucket.objects.has(`${VIEWER_KEY_PREFIX}2026-12-03`)).toBe(true);
	});
});

describe('lake objects', () => {
	it('writes gzip NDJSON under the arrival hour and reads it back', async () => {
		const bucket = new MemoryLakeBucket();
		const events = await lakeEventsOf(view('m1'), RX, noViewer);
		const key = await writeLakeObject(bucket, events, { now: NOW, id: 'batch-1' });
		expect(key).toBe(`events/v1/dt=2026-12-03/hr=14/${String(NOW).padStart(13, '0')}-batch-1.ndjson.gz`);
		expect(arrivalPrefix(NOW)).toBe('events/v1/dt=2026-12-03/hr=14/');
		const stored = bucket.objects.get(key)!;
		expect([stored.bytes[0], stored.bytes[1]]).toEqual([0x1f, 0x8b]);
		expect(stored.customMetadata).toEqual({ events: '1', schema: '1' });
		expect(await readLakeObject(bucket, key)).toEqual({ events, bad: 0 });
	});
});

describe('ingestBatchToLake', () => {
	it('writes one object per batch and leaves other messages alone', async () => {
		const bucket = new MemoryLakeBucket();
		const messages = [queueMessage(view('m1')), queueMessage({ id: 'x', type: MessageType.VideoLike, timestamp: NOW, payload: {} }), queueMessage(view('m2'))];
		const outcome = await ingestBatchToLake(messages, bucket, quiet, { now: NOW });
		expect(outcome.events).toBe(2);
		expect(outcome.remaining).toEqual(messages);
		const read = await readLakeObject(bucket, outcome.key!);
		expect(read!.events.map((e: LakeEvent) => e.event_id)).toEqual(['m1', 'm2']);
	});

	it('does nothing when the lake is not bound', async () => {
		const messages = [queueMessage(view('m1'))];
		expect(await ingestBatchToLake(messages, undefined, quiet, { now: NOW })).toEqual({ remaining: messages, events: 0, held: [], unwritten: 0 });
	});

	it('holds analytics messages back with backoff when R2 refuses, then lets them through on the last attempt', async () => {
		const bucket = new MemoryLakeBucket();
		bucket.failPuts = 1;
		const first = queueMessage(view('m1'), 1);
		const second = queueMessage(view('m2'), 2);
		const last = queueMessage(view('m3'), 3);
		const other = queueMessage({ id: 'x', type: MessageType.VideoLike, timestamp: NOW, payload: {} }, 1);
		const onUnwritten = jest.fn();
		const outcome = await ingestBatchToLake([first, second, last, other], bucket, quiet, { now: NOW, onUnwritten });
		expect(first.retry).toHaveBeenCalledWith({ delaySeconds: LAKE_HOLD_DELAYS[0] });
		expect(second.retry).toHaveBeenCalledWith({ delaySeconds: LAKE_HOLD_DELAYS[1] });
		expect(last.retry).not.toHaveBeenCalled();
		expect(other.retry).not.toHaveBeenCalled();
		expect(outcome.remaining).toEqual([last, other]);
		expect(outcome.held).toEqual(['m1', 'm2']);
		expect(onUnwritten).toHaveBeenCalledWith({ events: 1, error: 'R2 put failed (test)' });
		expect(quiet.error).toHaveBeenCalled();
	});
});
