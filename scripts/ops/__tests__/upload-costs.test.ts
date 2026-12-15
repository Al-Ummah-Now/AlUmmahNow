import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
	ALL_SQL,
	SEARCH_D1,
	bucketsFor,
	byChannel,
	chunk,
	classifyPath,
	csvField,
	marks,
	median,
	partsCount,
	publicSummary,
	ratesOn,
	reconcile,
	retryDelayMs,
	layoutOf,
	containerUsage,
	ladderMaxrates,
	todayRow,
	todayCounts,
	todayPublic,
	renderTodayHtml,
	prebuiltWhy,
	prebuiltSection,
	singleFileFits,
	singleFileLimitSeconds,
	uploadListOps,
	prebuiltStagingPuts,
	renderHtml,
	summarize,
	toCsv,
	videoCost,
	type Rates,
	type VideoInput,
} from '../upload-costs.ts';

const RATES: Rates = {
	containerInstanceSecond: 0.0001,
	r2GbMonth: 0.015,
	r2ClassAPerMillion: 4.5,
	r2ClassBPerMillion: 0.36,
	bunnyStorageGbMonthPerRegion: 0.01,
	bunnyRegions: 2,
	bunnyEgressGb: 0.01,
	workersRequestsPerMillion: 0.3,
	queueOpsPerMillion: 0.4,
};
const GB = 1024 ** 3;
const until = Date.parse('2026-12-15T00:00:00Z');
const window = { since: until - 30 * 86_400_000, until };
const names = { channel: (id: string) => `Name of ${id}` };
const cost = (v: VideoInput) => videoCost(v, window, () => RATES, names);

test('every statement is a bounded SELECT, no writes, no LIKE', () => {
	for (const sql of ALL_SQL) {
		assert.match(sql, /^\s*SELECT\b/i);
		assert.match(sql, /\bLIMIT \d+/);
		assert.doesNotMatch(sql, /\bLIKE\b|\b(INSERT|UPDATE|DELETE|DROP|ALTER|REPLACE|PRAGMA)\b/i);
	}
});

test('reads the api-videos search D1 and the record buckets of production and stage only', () => {
	assert.deepEqual(Object.keys(SEARCH_D1).sort(), ['production', 'stage']);
	const wrangler = readFileSync(new URL('../../../apps/api-videos/wrangler.jsonc', import.meta.url), 'utf8');
	for (const id of Object.values(SEARCH_D1)) assert.ok(wrangler.includes(id), id);
	assert.equal(bucketsFor('production').videos, 'videos');
	assert.equal(bucketsFor('stage').channels, 'channels-stage');
	assert.deepEqual(bucketsFor('production').media, ['al-ummah-now-media', 'al-ummah-now-media-private', 'al-ummah-now-media-originals']);
});

test('path: explicit import rows win, then the record mark, then backfill, else upload', () => {
	assert.equal(classifyPath({ id: 'a', yt: {} }).path, 'youtube-import');
	assert.deepEqual(classifyPath({ id: 'a', social: { network: 'telegram' } }), { path: 'social-import', network: 'telegram' });
	assert.equal(classifyPath({ id: 'a', pull: {} }).path, 'link-pull');
	assert.equal(classifyPath({ id: 'a', record: { importedFrom: { platform: 'youtube' } } }).path, 'youtube-import');
	assert.equal(classifyPath({ id: 'a', backfill: { updated_at: '2026-12-01T00:00:00Z' } }).path, 'backfill');
	assert.equal(classifyPath({ id: 'a' }).path, 'upload');
});

test('a transcoded upload: writes, reads, containers, storage and requests priced per component', () => {
	const v = cost({
		id: 'v1',
		job: { status: 'ready', attempts: 2, queued_at: '2026-12-14T00:00:00Z', duration_seconds: 600, bytes: 2 * GB, objects: 400, rungs: '360p,720p', container_seconds: 300 },
		original: { bytes: GB, parts: 200, completed_at: '2026-12-14T00:00:00Z' },
		captions: { jobs: 1, usd: 0.05 },
		record: { title: 'T', channelId: 'c1' },
	});
	assert.equal(v.path, 'upload');
	// 200 parts + manifest, one listing per PATCH + the completion's, 400 rendition objects
	assert.equal(v.objectsWritten, 201 + 201 + 400);
	assert.deepEqual(v.classA, { originalPuts: 201, uploadLists: 201, renditionPuts: 400, prebuiltStaging: 0 });
	assert.equal(v.classBReads, 201 * 2);
	assert.equal(v.workersRequests, 206);
	assert.equal(v.queueOps, 6);
	assert.equal(v.bytesWritten, 3 * GB);
	assert.ok(Math.abs(v.usd.container - 0.03) < 1e-12);
	assert.ok(Math.abs(v.usd.r2ClassA - (802 / 1e6) * 4.5) < 1e-12);
	assert.ok(Math.abs(v.usd.r2ClassB - (402 / 1e6) * 0.36) < 1e-12);
	// One day held: 3 GB × 1 day at 0.015/GB-month
	assert.ok(Math.abs(v.storageGbDays - 3) < 1e-9);
	assert.ok(Math.abs(v.usd.r2Storage - (3 * 0.015) / 30) < 1e-12);
	assert.equal(v.usd.ai, 0.05);
	assert.equal(v.usd.bunny, 0);
	assert.ok(Math.abs(v.total - Object.values(v.usd).reduce((a, b) => a + b, 0)) < 1e-12);
	assert.equal(v.channelName, 'Name of c1');
});

test('a deleted original stops counting storage at its deletion; Bunny copy stored in every region', () => {
	const v = cost({
		id: 'v2',
		original: { bytes: GB, parts: 10, completed_at: '2026-12-10T00:00:00Z', deleted_at: '2026-12-12T00:00:00Z' },
		bunnyRef: true,
		record: { fileSize: GB },
	});
	assert.ok(Math.abs(v.storageGbDays - 2) < 1e-9);
	assert.ok(Math.abs(v.usd.bunny - (1 * 5 * 0.01 * 2) / 30) < 1e-12);
	assert.equal(v.channelName, '(no channel recorded)');
});

test('a backfill copy without an originals row: parts from the item, Bunny egress priced', () => {
	assert.equal(partsCount('[1,2,3]'), 3);
	assert.equal(partsCount('{"count":4}'), 4);
	assert.equal(partsCount('nope'), 0);
	const v = cost({ id: 'v3', backfill: { updated_at: '2026-12-01T00:00:00Z', parts: '[1,2]', egress_bytes: 2 * GB, copied_bytes: 2 * GB, channel_id: 'c9' } });
	assert.equal(v.path, 'backfill');
	assert.equal(v.objectsWritten, 3);
	assert.ok(Math.abs(v.usd.bunny - 0.02) < 1e-12);
	assert.equal(v.channelId, 'c9');
});

test('channels by total with videos newest first; summary median, max and top component', () => {
	const a = cost({ id: 'a', job: { status: 'ready', attempts: 1, queued_at: '2026-12-01T00:00:00Z', container_seconds: 1000 }, record: { channelId: 'x' } });
	const b = cost({ id: 'b', job: { status: 'ready', attempts: 1, queued_at: '2026-12-05T00:00:00Z', container_seconds: 100 }, record: { channelId: 'x' } });
	const c = cost({ id: 'c', job: { status: 'ready', attempts: 1, queued_at: '2026-12-03T00:00:00Z', container_seconds: 10 }, record: { channelId: 'y' } });
	const channels = byChannel([a, b, c]);
	assert.equal(channels[0]!.channelId, 'x');
	assert.deepEqual(channels[0]!.videoIds, ['b', 'a']);
	const s = summarize([a, b, c]);
	assert.equal(s.videos, 3);
	assert.equal(s.channels, 2);
	assert.equal(s.topComponent, 'container');
	assert.equal(s.maxPerVideo, a.total);
	assert.equal(s.medianPerVideo, b.total);
	assert.equal(median([1, 2, 3, 4]), 2.5);
	assert.equal(median([]), 0);
});

test('reconciliation: unattributed share of Cloudflare media figure, never negative', () => {
	const s = summarize([cost({ id: 'a', job: { status: 'ready', attempts: 1, queued_at: '2026-12-01T00:00:00Z', container_seconds: 10_000 } })]);
	const cf = (total: number) => ({ r2Ops: 0, r2Storage: 0, containers: total, total, envTotal: total * 2, lines: [], errors: [] });
	assert.ok(Math.abs(reconcile(s, cf(4), null).unattributedShare! - 0.75) < 1e-9);
	assert.equal(reconcile(s, cf(0.5), null).unattributedShare, 0);
	assert.equal(reconcile(s, null, null).unattributedShare, null);
	assert.equal(reconcile(s, cf(0), null).unattributedShare, null);
	assert.match(reconcile(s, null, null).note, /not available/);
});

test('the public summary carries no ids, titles or channel names', () => {
	const v = cost({ id: 'secret-video-id', job: { status: 'ready', attempts: 1, queued_at: '2026-12-01T00:00:00Z', container_seconds: 60 }, record: { title: 'Secret title', channelId: 'secret-channel' } });
	const s = summarize([v]);
	const out = publicSummary({ env: 'production', days: 30, summary: s, reconciliation: reconcile(s, null, null), errors: 0, sealed: true });
	assert.doesNotMatch(out, /secret/i);
	assert.match(out, /videos: 1 in 1 channels/);
});

test('HTML escapes user text and is self-contained; CSV neutralises formulas', () => {
	const v = cost({ id: 'v', job: { status: 'ready', attempts: 1, queued_at: '2026-12-01T00:00:00Z', container_seconds: 60 }, record: { title: '<script>alert(1)</script>', channelId: 'c' } });
	const s = summarize([v]);
	const html = renderHtml({ env: 'stage', days: 30, since: '2026-11-15T00:00:00Z', until: '2026-12-15T00:00:00Z', generatedAt: '2026-12-15T00:00:00Z', summary: s, channels: byChannel([v]), videos: [v], reconciliation: reconcile(s, null, null), ratesSource: 'built-in', errors: [] });
	assert.ok(!html.includes("<script>alert"));
	assert.match(html, /&lt;script&gt;/);
	assert.doesNotMatch(html, /<link |src="http/);
	assert.equal(csvField('=SUM(A1)'), `"'=SUM(A1)"`);
	assert.equal(csvField('a"b'), '"a""b"');
	const csv = toCsv([v]).split('\n');
	assert.match(csv[0]!, /^channel_id,channel,video_id/);
	assert.equal(csv.length, 3);
});

test('rates come from the shared cost rates (standard-4 instance-second, R2 per million)', () => {
	const r = ratesOn('2026-12-01', null);
	assert.ok(r.containerInstanceSecond > 0);
	assert.equal(r.r2ClassAPerMillion, 4.5);
	assert.equal(r.r2ClassBPerMillion, 0.36);
	assert.equal(r.workersRequestsPerMillion, 0.3);
});

test('batches of at most 90 parameters', () => {
	assert.deepEqual(chunk([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);
	assert.equal(marks(3), '?1, ?2, ?3');
});

test('a rate-limited call waits for Retry-After, else backs off, never past 5 minutes', () => {
	assert.equal(retryDelayMs('12', 0), 12_000);
	assert.equal(retryDelayMs(null, 0), 30_000);
	assert.equal(retryDelayMs(null, 1), 60_000);
	assert.equal(retryDelayMs('9999', 0), 300_000);
	assert.equal(retryDelayMs(null, 20), 300_000);
});

test('a video without a readable record keeps its search title', () => {
	assert.equal(cost({ id: 'x', searchTitle: 'From search' }).title, 'From search');
	assert.equal(cost({ id: 'x', searchTitle: 'From search', record: { title: 'Record' } }).title, 'Record');
});

test('single files up to the ladder bound: ~1 h 49 min with a 1080p top rung, ~3 h 15 min 720p, ~11 h 360p', () => {
	assert.equal(Math.round(singleFileLimitSeconds(5_000_000) / 60), 109);
	assert.equal(Math.round(singleFileLimitSeconds(2_800_000) / 60), 195);
	assert.equal(Math.round(singleFileLimitSeconds(800_000) / 3600), 11);
	assert.equal(singleFileFits(6000, [800_000, 2_800_000, 5_000_000]), true);
	assert.equal(singleFileFits(7000, [800_000, 2_800_000, 5_000_000]), false);
	assert.equal(singleFileFits(0, [800_000]), false);
});

test('layout: objects reaching the segment count mean segment files; otherwise single files; else the rule', () => {
	const rungs = [{ name: '360p', maxrate: 800_000, segments: 600, bytes: 1e8 }, { name: '1080p', maxrate: 5_000_000, segments: 600, bytes: 2e9 }];
	assert.equal(layoutOf({ result: { objects: 1210, rungs, durationSeconds: 3600 } }, 3600).layout, 'segments');
	assert.equal(layoutOf({ result: { objects: 14, rungs, durationSeconds: 3600 } }, 3600).layout, 'single-file');
	assert.equal(layoutOf({ result: { rungs: [{ name: '1080p', maxrate: 5_000_000 }], durationSeconds: 8000 } }, 8000).layout, 'segments');
	assert.equal(layoutOf(undefined, 100).layout, 'unknown');
	const v = cost({ id: 'p', original: { bytes: 1, parts: 1, completed_at: '2026-12-10T00:00:00Z' }, bunnyRef: true, record: { r2: { result: { objects: 14, rungs, durationSeconds: 3600, prebuilt: { used: true } } } } });
	assert.equal(v.prebuilt, 'used');
	assert.equal(v.classA.uploadLists, 0);
	assert.equal(v.largestRenditionBytes, 2e9);
	assert.equal(v.layout, 'single-file');
});

test('upload listing: one ListObjects per PATCH while under 1,000 parts, more past it; staging PUTs per 32 MiB part', () => {
	assert.equal(uploadListOps(0), 0);
	assert.equal(uploadListOps(3), 4);
	assert.equal(uploadListOps(1001), 1000 + 2 + 2);
	const r2 = { result: { rungs: [{ name: '720p', bytes: 100 * 1024 * 1024, segments: 10 }] } };
	assert.equal(prebuiltStagingPuts(r2, 'single-file'), 4 + 1 + 1);
	assert.equal(prebuiltStagingPuts(r2, 'segments'), 11 + 1 + 1);
});

test('containers: Cloudflare usage gives awake seconds (memory over 12 GiB) and a cost per awake second', () => {
	const GiB = 1024 ** 3;
	const u = containerUsage([{ sum: { cpuTimeSec: 1000, allocatedMemory: 12 * GiB * 3600, allocatedDisk: 20e9 * 3600, txBytes: 2e9 } }], ['al-ummah-now-media-transcoder'], { vcpuS: 0.00002, gibS: 0.0000025, gbDiskS: 0.00000007, egressGb: 0.025 })!;
	assert.equal(u.awakeSeconds, 3600);
	const expected = 1000 * 0.00002 + 12 * 3600 * 0.0000025 + 20 * 3600 * 0.00000007 + 2 * 0.025;
	assert.ok(Math.abs(u.usd - expected) < 1e-12);
	assert.ok(Math.abs(u.ratePerSecond - expected / 3600) < 1e-15);
	assert.equal(containerUsage([], [], { vcpuS: 1, gibS: 1, gbDiskS: 1, egressGb: 1 }), null);
});

test("today: ladder by the source's short side, as ladder.mjs ladderFor", () => {
	assert.deepEqual(ladderMaxrates(1920, 1080), [800_000, 2_800_000, 5_000_000]);
	assert.deepEqual(ladderMaxrates(1916, 1076), [800_000, 2_800_000, 5_000_000]);
	assert.deepEqual(ladderMaxrates(1280, 720), [800_000, 2_800_000]);
	assert.deepEqual(ladderMaxrates(720, 1280), [800_000, 2_800_000]);
	assert.deepEqual(ladderMaxrates(320, 240), [800_000]);
	assert.deepEqual(ladderMaxrates(0, 0), []);
});

test("today: state, path and layout (final once done, the ladder's rule before), counts and a cursor", () => {
	const rungs = [{ name: '360p', maxrate: 800_000, segments: 1300, bytes: 1e8 }, { name: '1080p', maxrate: 5_000_000, segments: 1300, bytes: 3e9 }];
	const at = '2026-12-15T12:00:00Z';
	const done = { id: 'vid-done-1', job: { status: 'ready', attempts: 1, queued_at: at, objects: 2610, duration_seconds: 7800 }, original: { bytes: 1, parts: 3, completed_at: at }, record: { title: 'SECRET-TITLE', r2: { status: 'ready', result: { objects: 2610, durationSeconds: 7800, rungs, source: { width: 1920, height: 1080 } } } } };
	const pre = { id: 'p', job: { status: 'transcoding', attempts: 1, queued_at: at }, record: { duration: 600, r2: { status: 'transcoding', prebuilt: { stagingId: 's', rungs: ['360p', '720p'] } } } };
	const up = { id: 'u', record: { duration: 0 } };
	const long = { id: 'l', job: { status: 'queued', attempts: 1, queued_at: at }, record: { duration: 9000, r2: { status: 'queued', result: { source: { width: 1920, height: 1080 } } } } };
	const failed = { id: 'f', job: { status: 'failed', attempts: 2, queued_at: at }, record: { r2: { status: 'failed', error: 'decode error' } } };
	const rows = [done, pre, up, long, failed].map((v) => todayRow(v as any, cost(v as any), at));
	const [d, p, u, l, f] = rows;
	assert.deepEqual([d!.state, d!.layout, d!.layoutFinal, d!.path, d!.sourceHeight, d!.topRung], ['done', 'segments', true, 'transcode', 1080, '1080p']);
	assert.deepEqual([p!.state, p!.path, p!.layout, p!.layoutFinal, p!.topRung], ['running', 'pre-encoded, verifying', 'single-file', false, '720p']);
	assert.deepEqual([u!.state, u!.path, u!.layout], ['uploading', 'not started', 'unknown']);
	assert.deepEqual([l!.state, l!.layout], ['queued', 'segments']);
	assert.deepEqual([f!.state, f!.error, f!.attempts], ['failed', 'decode error', 2]);
	assert.equal(d!.classAPuts, 2610 + 4 + uploadListOps(3));
	const c = todayCounts(rows);
	assert.deepEqual([c.videos, c.singleFile, c.segments, c.processing, c.failed, c.expectedSingleFile, c.expectedSegments, c.expectedUnknown, c.preEncoded], [5, 0, 1, 3, 1, 1, 1, 1, 1]);
	const t = { since: '2026-12-14T12:00:00.000Z', until: '2026-12-15T13:00:00.000Z', nextSince: at, counts: c, rows };
	const pub = todayPublic(t);
	assert.ok(pub.includes('single-file: 0') && pub.includes('segments: 1') && pub.includes('still processing: 3'));
	assert.ok(!pub.includes('SECRET') && !pub.includes('vid-done-1'));
	const html = renderTodayHtml('production', { ...t, rows: [{ ...d!, title: '<script>alert(1)</script>' }] }, []);
	assert.ok(!html.includes('<script>alert') && html.includes('--since 2026-12-15T12:00:00Z'));
});

test('a pre-encode not used: why, which rendition, where and the message, in the report, the CSV and Today (#2557)', () => {
	assert.equal(prebuiltWhy({ reason: 'error', rung: '1080p', at: '1080p/stream.mp4', detail: 'staged 1080p/stream.mp4 HTTP 503' }), 'error (1080p) at 1080p/stream.mp4: staged 1080p/stream.mp4 HTTP 503');
	assert.equal(prebuiltWhy({ reason: 'content_mismatch', rung: '360p' }), 'content_mismatch (360p)');
	const at = '2026-12-15T13:20:00Z';
	const v = cost({ id: 'vid-pre-1', job: { status: 'ready', attempts: 1, queued_at: at, objects: 14 }, record: { title: '<b>T</b>', r2: { result: { objects: 14, prebuilt: { used: false, reason: 'error', rung: '1080p', at: '1080p/stream.mp4', detail: 'staged 1080p/stream.mp4 HTTP 503' } } } } });
	assert.deepEqual(v.prebuiltRejection, { reason: 'error', rung: '1080p', at: '1080p/stream.mp4', detail: 'staged 1080p/stream.mp4 HTTP 503' });
	assert.equal(v.prebuilt, 'rejected: error');
	const html = prebuiltSection([v, cost({ id: 'vid-used', record: { r2: { result: { prebuilt: { used: true } } } } })]);
	assert.ok(html.includes('Pre-encodes not used') && html.includes('ترميزات مسبقة لم تُستخدم') && html.includes('(1)'));
	assert.ok(html.includes('1080p/stream.mp4') && html.includes('HTTP 503') && html.includes('&lt;b&gt;T&lt;/b&gt;') && !html.includes('vid-used'));
	assert.equal(prebuiltSection([]), '');
	const csv = toCsv([v]);
	assert.ok(csv.split('\n')[0]!.includes('prebuilt_rung,prebuilt_at,prebuilt_detail'));
	assert.ok(csv.includes('"1080p","1080p/stream.mp4","staged 1080p/stream.mp4 HTTP 503"'));
	const row = todayRow({ id: 'vid-pre-1', job: { status: 'ready', attempts: 1, queued_at: at }, record: { r2: { status: 'ready', result: { prebuilt: { used: false, reason: 'error', rung: '1080p', at: '1080p/stream.mp4', detail: 'boom' } } } } } as never, v, at);
	assert.equal(row.path, 'transcode (pre-encode rejected)');
	assert.equal(row.prebuiltReason, 'error (1080p) at 1080p/stream.mp4: boom');
});
