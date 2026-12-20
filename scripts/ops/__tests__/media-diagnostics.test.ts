import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BUDGET_SQL, CAPTIONS_SQL, captionSettingFacts, REPORTS_D1, SETTINGS_BUCKET, COST_INPUT_SQL, namesFor, percentile, SEARCH_D1, SLOWEST_STARTS_SQL, START_TIMES_SQL, startTimeSummary, STATUS_SQL, recordFacts, uaFamily, clientClass, fallbackFacts } from '../media-diagnostics.ts';
import { readFileSync } from 'node:fs';

test('production names are the al-ummah media resources only', () => {
	const n = namesFor('production');
	assert.equal(n.media, 'al-ummah-now-media');
	assert.equal(n.queue, 'al-ummah-now-transcode');
	assert.equal(n.dlq, 'al-ummah-now-transcode-dlq');
	assert.equal(n.videos, 'videos');
	assert.equal(n.admin, 'al-ummah-admin-api');
});

test('stage names carry the -stage suffix', () => {
	const n = namesFor('stage');
	assert.equal(n.media, 'al-ummah-now-media-stage');
	assert.equal(n.queue, 'al-ummah-now-transcode-stage');
	assert.equal(n.dlq, 'al-ummah-now-transcode-dlq-stage');
});

test('start times: nearest-rank percentiles and a summary without ids', () => {
	assert.equal(percentile([], 50), null);
	assert.equal(percentile([1000, 2000, 3000, 4000], 50), 2000);
	assert.equal(percentile([1000, 2000, 3000, 4000], 95), 4000);
	assert.equal(startTimeSummary([4000, 1000, 2000, 3000]), '4 transcodes: p50 2.0 s, p95 4.0 s, fastest 1.0 s, slowest 4.0 s');
	assert.equal(startTimeSummary([]), 'no transcodes started in the last 30 days');
});

test('start times read only: one SELECT, first attempts, and the D1 ids are the api-videos search databases', () => {
	assert.match(START_TIMES_SQL, /^SELECT /);
	assert.match(SLOWEST_STARTS_SQL, /^SELECT [\s\S]* LIMIT 3$/);
	assert.doesNotMatch(SLOWEST_STARTS_SQL, /\b(INSERT|UPDATE|DELETE|DROP|ALTER|title|user)/i);
	assert.doesNotMatch(START_TIMES_SQL, /\b(INSERT|UPDATE|DELETE|DROP|ALTER|video_id|job_id)\b/i);
	const root = new URL('../../../apps/api-videos/', import.meta.url);
	const prod = readFileSync(new URL('wrangler.jsonc', root), 'utf8');
	assert.ok(prod.includes(SEARCH_D1.production) && prod.includes(SEARCH_D1.stage));
	assert.ok(readFileSync(new URL('wrangler.qa.jsonc', root), 'utf8').includes(SEARCH_D1.qa));
});

test('cost inputs are read-only aggregates without ids', () => {
	for (const sql of Object.values(COST_INPUT_SQL)) {
		assert.match(sql, /^SELECT /);
		assert.doesNotMatch(sql, /\b(INSERT|UPDATE|DELETE|DROP|ALTER|video_id|job_id|user)/i);
	}
});

test('status mode is read-only, bounded and names no person', () => {
	for (const [name, sql] of Object.entries(STATUS_SQL)) {
		assert.match(sql, /^SELECT /, name);
		assert.doesNotMatch(sql, /\b(INSERT|UPDATE|DELETE|DROP|ALTER|REPLACE|title|owner_id|channel_id|user)\b/i, name);
		if (name !== 'counts') assert.match(sql, /LIMIT \d+$/, name);
	}
});

test('a record is read for its processing state only', () => {
	const facts = recordFacts({ title: 'Secret title', userId: 'u1', channelId: 'c1', originalFilename: '/Users/x/a.mp4', uploadStatus: 'processing', r2: { status: 'queued', jobId: 'j', queuedAt: 't' }, media: { providers: { r2: { status: 'pending', ref: 'x' } } }, processingCheck: { outcome: 'pending', loopId: 'l' } });
	const text = JSON.stringify(facts);
	for (const hidden of ['Secret title', 'u1', 'c1', 'a.mp4', '"ref"', 'loopId']) assert.ok(!text.includes(hidden), hidden);
	assert.equal((facts.r2 as { status: string }).status, 'queued');
	assert.deepEqual(recordFacts(null), { record: 'missing' });
});

test('captions mode is read only: SELECTs through the status index and the day keys, on the right databases', () => {
	for (const sql of [...Object.values(CAPTIONS_SQL), ...Object.values(BUDGET_SQL)]) {
		assert.match(sql, /^SELECT /);
		assert.doesNotMatch(sql, /\b(INSERT|UPDATE|DELETE|DROP|ALTER|REPLACE|PRAGMA|title|email)\b/i);
	}
	// No full scan of caption_jobs: every query filters on status (idx_caption_jobs_status)
	for (const sql of Object.values(CAPTIONS_SQL)) assert.match(sql, /WHERE status (IN|NOT IN|=) /);
	for (const sql of Object.values(BUDGET_SQL)) assert.match(sql, /WHERE day >= date\('now', '-21 days'\)/);
	const root = new URL('../../../apps/', import.meta.url);
	const prod = readFileSync(new URL('processor/wrangler.jsonc', root), 'utf8');
	assert.ok(prod.includes(REPORTS_D1.production) && prod.includes(REPORTS_D1.stage));
	assert.ok(readFileSync(new URL('processor/wrangler.qa.jsonc', root), 'utf8').includes(REPORTS_D1.qa));
	const api = readFileSync(new URL('api-videos/wrangler.jsonc', root), 'utf8');
	assert.ok(api.includes(`"${SETTINGS_BUCKET.production}"`) && api.includes(`"${SETTINGS_BUCKET.stage}"`));
	assert.ok(readFileSync(new URL('api-videos/wrangler.qa.jsonc', root), 'utf8').includes(`"${SETTINGS_BUCKET.qa}"`));
});

test('caption settings facts: the budget numbers and switches only', () => {
	assert.deepEqual(captionSettingFacts({ monthlyBudgetUsd: 100, translation: { enabled: true, provider: 'deepl', model: 'm', deeplLanguages: ['en', 'fr'], secret: 'x' }, inline: { monthlyBudgetUsd: 20 } }), {
		monthlyBudgetUsd: 100, dailyBudgetUsd: 3.33, translation: { enabled: true, provider: 'deepl', model: 'm', deeplLanguages: 2 }, inlineMonthlyBudgetUsd: 20,
	});
	assert.match(String(captionSettingFacts(null).settings), /^missing/);
});

test('fallbacks: user agents become a family word, crawlers and headless browsers are bots', () => {
	assert.equal(uaFamily('Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)'), 'googlebot');
	assert.equal(uaFamily('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/131.0.0.0 Safari/537.36'), 'headless');
	assert.equal(uaFamily('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'), 'chrome');
	assert.equal(uaFamily('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1'), 'safari');
	assert.equal(uaFamily(undefined), 'none');
	assert.equal(clientClass({ family: 'googlebot' }), 'bot');
	assert.equal(clientClass({ family: 'chrome' }), 'viewer');
	assert.equal(clientClass({ family: 'chrome', verifiedBot: true }), 'bot');
	assert.equal(clientClass({ family: 'headless', signedIn: true }), 'viewer', 'a signed-in call is a viewer');
	assert.equal(clientClass({ family: 'none' }), 'unknown');
});

test('fallbacks: request facts keep no IP, raw user agent, token or query', () => {
	const facts = fallbackFacts({
		$workers: {
			requestId: 'r1',
			event: {
				request: {
					url: 'https://videos.alummahnow.net/api/videos/v1/playback?exclude=bunny&reason=manifest_4xx',
					headers: { 'user-agent': 'Mozilla/5.0 (compatible; Googlebot/2.1)', 'cf-connecting-ip': '203.0.113.9', referer: 'https://alummahnow.net/en/video/v1?x=secret', cookie: 'session=abc' },
					cf: { country: 'US', asOrganization: 'Google LLC', verifiedBotCategory: 'Search Engine Crawler', botManagement: { score: 1, verifiedBot: true } },
				},
			},
		},
	});
	assert.deepEqual(facts, { family: 'googlebot', client: 'bot', verifiedBot: true, botCategory: 'Search Engine Crawler', botScore: 1, signedIn: false, country: 'US', asOrg: 'Google LLC', refererHost: 'alummahnow.net' });
	const text = JSON.stringify(facts);
	for (const hidden of ['203.0.113.9', 'secret', 'session', 'Mozilla']) assert.ok(!text.includes(hidden), hidden);
	// Header pairs, an Authorization header (value redacted by Workers Logs) and a native client
	const app = fallbackFacts({ $workers: { event: { request: { headers: [['User-Agent', 'okhttp/4'], ['Authorization', 'REDACTED'], ['X-AUN-Client', 'android/2026.12.1 (Android 15)']] } } } });
	assert.equal(app.client, 'viewer');
	assert.equal(app.signedIn, true);
	assert.equal(app.app, 'android/2026.12.1');
});

test('fallbacks: a record is read for its library hints only (hosts and schemes, never paths)', async () => {
	const { libraryHintFacts, urlKind, BUNNY_ONLY_SQL } = await import('../media-diagnostics.ts');
	const hosts = { primary: 'vz-p.b-cdn.net', legacy: 'vz-l.b-cdn.net' };
	assert.equal(urlKind('https://vz-l.b-cdn.net/abc/playlist.m3u8', hosts), 'https:bunny-legacy');
	assert.equal(urlKind('vz-p.b-cdn.net/abc/playlist.m3u8', hosts), 'schemeless:bunny-primary');
	assert.equal(urlKind('//images.alummahnow.net/Secret title.jpg', hosts), 'proto-relative:ours');
	assert.equal(urlKind(undefined, hosts), 'none');
	const facts = libraryHintFacts({ id: 'v1', title: 'Secret title', userId: 'u1', playUrl: 'http://vz-l.b-cdn.net/v1/playlist.m3u8', thumbnailUrl: 'images.alummahnow.net/Secret.jpg' }, hosts);
	assert.deepEqual(facts, { uploadStatus: null, bunnyLibraryId: null, providerLibraryId: null, providerRefIsId: null, bunnyRemoved: undefined, hasMedia: false, playUrl: 'http:bunny-legacy', thumbnailUrl: 'schemeless:ours', imported: undefined });
	assert.ok(!JSON.stringify(facts).includes('Secret'));
	assert.match(BUNNY_ONLY_SQL, /^SELECT v\.id, v\.upload_status FROM /);
	assert.ok(!/\b(INSERT|UPDATE|DELETE|DROP|ALTER)\b/i.test(BUNNY_ONLY_SQL));
});

test('fallbacks: history reads are SELECTs of daily aggregates', async () => {
	const { FALLBACK_HISTORY_SQL } = await import('../media-diagnostics.ts');
	for (const sql of Object.values(FALLBACK_HISTORY_SQL)) {
		assert.match(sql, /^SELECT /);
		assert.ok(!/\b(INSERT|UPDATE|DELETE|DROP|ALTER)\b/i.test(sql));
	}
});
