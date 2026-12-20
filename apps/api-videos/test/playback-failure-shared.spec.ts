/**
 * Playback failure captures (packages/shared-types/src/playback-failure.ts): signed URLs keep their
 * host and path, never the signature; headers never carry cookies or client addresses; who sent it.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { playbackClientOf, redactSignedUrl, sanitizeResponseHeaders, scrubPlaybackCapture, splitPlaybackFailures } from '@al-ummah/shared-types';

const NOW = Date.parse('2026-12-20T12:00:00Z');
const FUTURE = Math.floor(NOW / 1000) + 3600;
const PAST = Math.floor(NOW / 1000) - 3600;

describe('redactSignedUrl', () => {
	it('replaces a Bunny path token with when it expires and whether it was valid', () => {
		const url = `https://vz-1.b-cdn.net/bcdn_token=SECRETSIG&expires=${FUTURE}&token_path=%2Fv1%2F/v1/playlist.m3u8`;
		const out = redactSignedUrl(url, NOW);
		assert.equal(out, `https://vz-1.b-cdn.net/[signed, expires ${new Date(FUTURE * 1000).toISOString()}, valid at request: yes]/v1/playlist.m3u8`);
		assert.ok(!out.includes('SECRETSIG'));
		assert.match(redactSignedUrl(url.replace(String(FUTURE), String(PAST)), NOW), /valid at request: no\]/);
	});
	it('drops query signatures (Bunny file tokens, R2 private tokens, S3) and keeps other parameters', () => {
		const out = redactSignedUrl(`https://media.alummahnow.net/priv/v1/master.m3u8?token=SECRETSIG&exp=${PAST}&lang=ar`, NOW);
		assert.ok(!out.includes('SECRETSIG'));
		assert.match(out, /^https:\/\/media\.alummahnow\.net\/priv\/v1\/master\.m3u8\?lang=ar \[signed, expires .*, valid at request: no\]$/);
		assert.ok(!redactSignedUrl('https://x.example/a?X-Amz-Signature=abc&X-Amz-Credential=k', NOW).includes('abc'));
		assert.equal(redactSignedUrl('https://user:pass@x.example/a', NOW), 'https://x.example/a');
		assert.equal(redactSignedUrl('javascript:alert(1)', NOW), '[not a URL]');
		assert.equal(redactSignedUrl(undefined, NOW), '');
	});
});

describe('sanitizeResponseHeaders', () => {
	it('keeps CDN headers, drops cookies and client addresses, from a header string or object', () => {
		const h = sanitizeResponseHeaders('Server: BunnyCDN-IL1-1070\r\nCDN-RequestId: abc\r\nSet-Cookie: s=1\r\nCF-Connecting-IP: 203.0.113.9\r\ncontent-type: text/html\r\n');
		assert.deepEqual(h, { server: 'BunnyCDN-IL1-1070', 'cdn-requestid': 'abc', 'content-type': 'text/html' });
		assert.deepEqual(sanitizeResponseHeaders(new Headers({ 'x-forwarded-for': '1.2.3.4', 'cache-control': 'no-store' })), { 'cache-control': 'no-store' });
	});
});

describe('scrubPlaybackCapture', () => {
	it('stores a safe copy: redacted URL, referer origin only, 2 KB body, no cookies', () => {
		const c = scrubPlaybackCapture({
			at: new Date(NOW).toISOString(),
			provider: 'bunny',
			reason: 'manifest_4xx',
			request: { method: 'GET', url: `https://vz-1.b-cdn.net/bcdn_token=SIG&expires=${FUTURE}&token_path=%2Fv1%2F/v1/playlist.m3u8`, refererOrigin: 'https://videos.alummahnow.net/en/video/v1?secret=1', userAgent: 'Mozilla/5.0 Chrome/131', cookie: 'a=b', authorization: 'Bearer x' },
			response: { status: 403, statusText: 'Forbidden', headers: { server: 'BunnyCDN', 'set-cookie': 'x' }, body: 'x'.repeat(5000), timingMs: 120.4 },
		}, NOW)!;
		assert.equal(c.request.refererOrigin, 'https://videos.alummahnow.net');
		assert.equal(c.response.body!.length, 2048);
		assert.equal(c.response.timingMs, 120);
		assert.deepEqual(c.response.headers, { server: 'BunnyCDN' });
		const text = JSON.stringify(c);
		for (const hidden of ['SIG&', 'Bearer', 'a=b', 'secret', 'set-cookie']) assert.ok(!text.includes(hidden), hidden);
	});
	it('a hidden status (CORS or network) stays null and says so; no provider is no capture', () => {
		const c = scrubPlaybackCapture({ provider: 'bunny', reason: 'cors', request: { url: 'https://x.example/a.m3u8' }, response: { status: 0 } }, NOW)!;
		assert.equal(c.response.status, null);
		assert.equal(c.response.opaque, true);
		assert.equal(scrubPlaybackCapture({ reason: 'x' }, NOW), null);
	});
});

describe('playbackClientOf', () => {
	it('crawlers, headless browsers and verified bots are bots; signed-in callers and browsers are viewers', () => {
		assert.equal(playbackClientOf({ userAgent: 'Mozilla/5.0 (compatible; Googlebot/2.1)' }).client, 'bot');
		assert.equal(playbackClientOf({ userAgent: 'Mozilla/5.0 HeadlessChrome/131.0' }).client, 'bot');
		assert.equal(playbackClientOf({ userAgent: 'Mozilla/5.0 Chrome/131', verifiedBot: true }).client, 'bot');
		assert.equal(playbackClientOf({ userAgent: 'Mozilla/5.0 HeadlessChrome/131.0', signedIn: true }).client, 'viewer');
		assert.equal(playbackClientOf({ userAgent: 'Mozilla/5.0 (Macintosh) Chrome/131.0 Safari/537.36' }).client, 'viewer');
		assert.equal(playbackClientOf({ userAgent: '' }).client, 'unknown');
		const ios = playbackClientOf({ userAgent: 'AlUmmahNow/1 CFNetwork', clientHeader: 'ios/2026.12.1 (iOS 18.2)' });
		assert.deepEqual([ios.client, ios.surface, ios.app, ios.appVersion], ['viewer', 'ios', 'ios', '2026.12.1']);
	});
	it('splits failures by who saw them and by status', () => {
		const s = splitPlaybackFailures([{ client: 'viewer', status: 403 }, { client: 'bot', status: 403, n: 5 }, { client: 'bot', status: null }, { client: 'x', status: 404 }]);
		assert.deepEqual(s, { viewer: { total: 1, byStatus: { '403': 1 } }, bot: { total: 6, byStatus: { '403': 5, none: 1 } }, unknown: { total: 1, byStatus: { '404': 1 } } });
	});
});
