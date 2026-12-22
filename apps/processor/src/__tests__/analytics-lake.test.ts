import { MessageType } from '@al-ummah/shared-types';
import { campaignIsIp, isIpLiteral, lakeEventsOf, LAKE_SCHEMA_VERSION, type LakeEvent } from '../lake/events';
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
			originLanguage: 'ar',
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
			language: 'ar',
			rank_ok: true,
		});
		expect(event.viewer_key).toMatch(/^[0-9a-f]{32}$/);
		const text = JSON.stringify(event);
		expect(text).not.toContain('usr_secret');
		expect(text).not.toContain('session-secret');
	});

	it('drops an interface language the counters do not count', async () => {
		const [event] = await lakeEventsOf(view('m1', { originLanguage: 'fr' }), RX, noViewer);
		expect(event.language).toBeUndefined();
	});

	it('skips views the counters do not count and keeps unqualified views without a viewer key', async () => {
		expect(await lakeEventsOf({ id: 'm2', type: MessageType.VideoView, timestamp: NOW, payload: { videoId: 'vid-1' } }, RX, noViewer)).toEqual([]);
		const [event] = await lakeEventsOf(view('m3'), RX, noViewer);
		expect(event.rank_ok).toBe(false);
		expect(event.viewer_key).toBeUndefined();
	});

	it('keeps a qualified view past its key window as an unranked view; a storage fault still fails', async () => {
		const [event] = await lakeEventsOf(view('m4', { rankViewer: 'a:0123456789abcdef' }), RX, noViewer);
		expect(event).toMatchObject({ event_id: 'm4', rank_ok: false });
		expect(event.viewer_key).toBeUndefined();
		const broken = async () => { throw new Error('R2 down'); };
		await expect(lakeEventsOf(view('m5', { rankViewer: 'a:0123456789abcdef' }), RX, broken)).rejects.toThrow('R2 down');
	});

	it('never keeps an IP literal: referrer hosts, embed origins, visit referrers, campaigns', async () => {
		for (const ip of ['192.0.2.42', '[2001:db8::42]', '2001:db8::42', '3221225994', '0xc000022a', '192.0.2.42.']) expect(isIpLiteral(ip)).toBe(true);
		for (const host of ['example.com', 'blog.example.org', 'xn--mgbh0fb.example', 'a1.b2.io']) expect(isIpLiteral(host)).toBe(false);
		// Every IPv4 spelling the URL parser accepts: hex, octal, short dotted, a single integer
		const spellings = ['0x7f.0.0.1', '0X7F.0x0.0.0x1', '0177.0.0.1', '127.1', '127.0.1', '2130706433', '0x7f000001', '017700000001'];
		for (const ip of spellings) expect(isIpLiteral(ip)).toBe(true);
		for (const [i, ip] of spellings.entries()) {
			const [event] = await lakeEventsOf(view(`ip${i}`, { referrerHost: ip, embedOrigin: `http://${ip}`, originCampaign: ip.toLowerCase() }), RX, noViewer);
			expect(event.referrer_host).toBeUndefined();
			expect(event.embed_origin).toBe('unknown');
			expect(event.campaign).toBeUndefined();
		}
	});

	it('drops a campaign only when a URL parser reads it as an IP address', async () => {
		// Parsed as hosts these are IPv4: 0.0.7.234, 0.0.0.0, 127.0.0.1 …
		const ips = ['2026', '0x', '0', '127.1', '0x7f.0.0.1', '0177.0.0.1', '2130706433', '192.0.2.42', '0.0.0.0'];
		// … and these are not (the parser refuses them, or they are names)
		const names = ['v1.2', 'launch.2', 'spring-sale.v2', 'newsletter', 'black-friday', '1.2.3.4.5', 'x.0x10', 'ramadan_2026'];
		for (const value of ips) expect(campaignIsIp(value)).toBe(true);
		for (const value of names) expect(campaignIsIp(value)).toBe(false);
		for (const [i, value] of [...ips, ...names].entries()) {
			const [event] = await lakeEventsOf(view(`c${i}`, { originCampaign: value }), RX, noViewer);
			expect(event.campaign).toBe(ips.includes(value) ? undefined : value);
		}
		// Hosts keep the stricter check: a host whose last label is a number is never kept
		const [host] = await lakeEventsOf(view('h1', { referrerHost: 'launch.2' }), RX, noViewer);
		expect(host.referrer_host).toBeUndefined();
		const [ipv4] = await lakeEventsOf(view('m6', { referrerHost: '192.0.2.42', embedOrigin: 'https://192.0.2.42:8443' }), RX, noViewer);
		expect(ipv4.referrer_host).toBeUndefined();
		expect(ipv4.embed_origin).toBe('unknown');
		const [ipv6] = await lakeEventsOf(view('m7', { embedOrigin: 'https://[2001:db8::42]', originCampaign: '192.0.2.42' }), RX, noViewer);
		expect(ipv6.embed_origin).toBe('unknown');
		expect(ipv6.campaign).toBeUndefined();
		const visits = await lakeEventsOf({ id: 'b9', type: MessageType.ClientAnalyticsEvent, timestamp: NOW, payload: { kind: 'visit', receivedAt: RX, events: [{ landing: 'home', source: 'search:google', referrerHost: '192.0.2.42' }] } }, RX, noViewer);
		expect(visits).toHaveLength(1);
		expect(visits[0].referrer_host).toBeUndefined();
		expect(JSON.stringify([ipv4, ipv6, visits])).not.toMatch(/192\.0\.2|2001:db8/);
	});

	it('caps watch time like the counters and drops invalid reports', async () => {
		const [event] = await lakeEventsOf({ id: 'w1', type: MessageType.VideoWatchTime, timestamp: NOW, payload: { videoId: 'vid-1', videoChannelId: 'ch-1', seconds: 600, viewerId: 'usr_x' } }, RX, noViewer);
		expect(event).toMatchObject({ type: 'watch_time', watch_s: 60, video_id: 'vid-1', channel_id: 'ch-1' });
		expect(JSON.stringify(event)).not.toContain('usr_x');
		expect(await lakeEventsOf({ id: 'w2', type: MessageType.VideoWatchTime, timestamp: NOW, payload: { videoId: 'vid-1', seconds: -1 } }, RX, noViewer)).toEqual([]);
	});

	it('a watch-time report with buckets is a watch-time and a retention event with their own ids (#864)', async () => {
		const payload = { videoId: 'vid-1', videoChannelId: 'ch-1', seconds: 10, buckets: [1, 0] };
		const events = await lakeEventsOf({ id: 'w3', type: MessageType.VideoWatchTime, timestamp: NOW, payload }, RX, noViewer);
		expect(events).toEqual([
			expect.objectContaining({ event_id: 'w3', type: 'watch_time', watch_s: 10 }),
			expect.objectContaining({ event_id: 'w3:retention', type: 'retention', retention_buckets: [0, 1] }),
		]);
		const bad = await lakeEventsOf({ id: 'w4', type: MessageType.VideoWatchTime, timestamp: NOW, payload: { ...payload, buckets: [999] } }, RX, noViewer);
		expect(bad.map((e) => e.type)).toEqual(['watch_time']);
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

	it('excludes pace-flagged automated visit events from the analytics lake (#2434)', async () => {
		const automatedOnly = await lakeEventsOf(
			{
				id: 'c4',
				type: MessageType.ClientAnalyticsEvent,
				timestamp: NOW,
				payload: {
					kind: 'visit',
					receivedAt: RX,
					events: [
						{ landing: 'watch', source: 'direct', automated: true },
						{ landing: 'home', source: 'direct', automated: true, count: 10 },
					],
				},
			},
			RX,
			noViewer,
		);
		expect(automatedOnly).toEqual([]);

		const mixed = await lakeEventsOf(
			{
				id: 'c5',
				type: MessageType.ClientAnalyticsEvent,
				timestamp: NOW,
				payload: {
					kind: 'visit',
					receivedAt: RX,
					events: [
						{ landing: 'watch', source: 'direct', automated: true, count: 10 },
						{ landing: 'home', source: 'search:google', referrerHost: 'www.google.com' },
					],
				},
			},
			RX,
			noViewer,
		);
		expect(mixed).toHaveLength(1);
		expect(mixed[0]).toMatchObject({ event_id: 'c5:1', type: 'visit', site: 'videos', landing: 'home', source: 'search:google' });
	});
});

describe('daily viewer keys', () => {
	it('loads a key independently of another request whose R2 read fails', async () => {
		const bucket = new MemoryLakeBucket();
		const get = bucket.get.bind(bucket);
		let fail!: (error: Error) => void;
		const pending = new Promise<never>((_, reject) => { fail = reject; });
		bucket.get = jest.fn().mockReturnValueOnce(pending).mockImplementation(get);
		clearViewerKeyCache();
		const first = hashViewer(bucket, 'u:1', '2026-12-03', NOW);
		const failure = expect(first).rejects.toThrow('request that has since ended');
		const second = hashViewer(bucket, 'u:1', '2026-12-03', NOW);
		fail(new Error('This promise was created by a request that has since ended, so it can never settle.'));
		await failure;
		expect(await second).toMatch(/^[0-9a-f]{32}$/);
	});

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

	it('uses day D\'s key until D+3 00:00 UTC (72 hours), then gives null and purges it', async () => {
		const bucket = new MemoryLakeBucket();
		expect(await hashViewer(bucket, 'u:1', '2026-12-01', NOW)).toMatch(/^[0-9a-f]{32}$/);
		await hashViewer(bucket, 'u:1', '2026-12-03', NOW);
		// 2026-11-30's window closed at 2026-12-03T00:00Z: no key is made or read for it
		expect(await hashViewer(bucket, 'u:1', '2026-11-30', NOW)).toBeNull();
		expect(bucket.objects.has(`${VIEWER_KEY_PREFIX}2026-11-30`)).toBe(false);
		expect(await hashViewer(bucket, 'u:1', '2026-12-01', Date.parse('2026-12-03T23:59:59Z'))).toMatch(/^[0-9a-f]{32}$/);
		expect(await hashViewer(bucket, 'u:1', '2026-12-01', Date.parse('2026-12-04T00:00:00Z'))).toBeNull();
		expect(await purgeViewerKeys(bucket, Date.parse('2026-12-03T23:59:59Z'))).toEqual([]);
		expect(await purgeViewerKeys(bucket, Date.parse('2026-12-04T00:05:00Z'))).toEqual(['2026-12-01']);
		expect(bucket.objects.has(`${VIEWER_KEY_PREFIX}2026-12-01`)).toBe(false);
		expect(bucket.objects.has(`${VIEWER_KEY_PREFIX}2026-12-03`)).toBe(true);
	});
});

describe('viewer keys at the deadline', () => {
	const DEADLINE = Date.parse('2026-12-04T00:00:00Z'); // day 2026-12-01's window closes

	/** A bucket whose writes take `putMs` on a shared clock, optionally with a purge running meanwhile. */
	class SlowBucket extends MemoryLakeBucket {
		constructor(public t: { now: number }, private putMs: number, private purgeDuringPut = false) { super(); }
		override async put(...args: Parameters<MemoryLakeBucket['put']>) {
			if (this.purgeDuringPut) await purgeViewerKeys(this, DEADLINE + 1);
			const out = await super.put(...args);
			this.t.now += this.putMs;
			return out;
		}
	}

	it('deletes a key whose create crossed the deadline, and hashes nothing with it', async () => {
		const t = { now: DEADLINE - 100 };
		const bucket = new SlowBucket(t, 200);
		expect(await hashViewer(bucket, 'u:1', '2026-12-01', DEADLINE - 100, () => t.now)).toBeNull();
		expect(bucket.objects.has(`${VIEWER_KEY_PREFIX}2026-12-01`)).toBe(false);
	});

	it('never recreates an expired key for a batch stamped before midnight, even right after a purge', async () => {
		const t = { now: DEADLINE + 17 * 60_000 }; // the live clock is past the :17 purge
		const bucket = new SlowBucket(t, 0, true);
		expect(await hashViewer(bucket, 'u:1', '2026-12-01', DEADLINE - 1, () => t.now)).toBeNull();
		expect([...bucket.objects.keys()].filter((k) => k.startsWith(VIEWER_KEY_PREFIX))).toEqual([]);
	});

	it('stops using a cached key once the live clock passes the deadline', async () => {
		const t = { now: DEADLINE - 1000 };
		const bucket = new MemoryLakeBucket();
		expect(await hashViewer(bucket, 'u:1', '2026-12-01', DEADLINE - 1000, () => t.now)).toMatch(/^[0-9a-f]{32}$/);
		t.now = DEADLINE;
		expect(await hashViewer(bucket, 'u:1', '2026-12-01', DEADLINE - 1000, () => t.now)).toBeNull();
		// The key still on R2 (until the purge) is never rewritten or replaced
		const before = await (await bucket.get(`${VIEWER_KEY_PREFIX}2026-12-01`))!.text();
		expect(await hashViewer(bucket, 'u:1', '2026-12-01', DEADLINE - 1000, () => t.now)).toBeNull();
		expect(await (await bucket.get(`${VIEWER_KEY_PREFIX}2026-12-01`))!.text()).toBe(before);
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

	it('writes the batch when one qualified view is past its key window, keeping the fresh one ranked', async () => {
		const bucket = new MemoryLakeBucket();
		const late = view('late', { rankViewer: 'u:a', timestamp: '2026-11-29T10:00:00.000Z' });
		const fresh = view('fresh', { rankViewer: 'u:b' });
		const messages = [queueMessage(late), queueMessage(fresh)];
		const outcome = await ingestBatchToLake(messages, bucket, quiet, { now: NOW });
		expect(outcome.held).toEqual([]);
		const read = await readLakeObject(bucket, outcome.key!);
		expect(read!.events.map((e: LakeEvent) => [e.event_id, e.day, e.rank_ok])).toEqual([['late', '2026-11-29', false], ['fresh', '2026-12-03', true]]);
		expect(messages.every((m) => m.retry.mock.calls.length === 0)).toBe(true);
	});

	it('skips messages the processor rejects as malformed (they are dead-lettered, never counted)', async () => {
		const bucket = new MemoryLakeBucket();
		const bad = { ...view('bad'), timestamp: 'not a time' };
		const outcome = await ingestBatchToLake([queueMessage(bad), queueMessage(view('ok'))], bucket, quiet, { now: NOW });
		const read = await readLakeObject(bucket, outcome.key!);
		expect(read!.events.map((e: LakeEvent) => e.event_id)).toEqual(['ok']);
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
