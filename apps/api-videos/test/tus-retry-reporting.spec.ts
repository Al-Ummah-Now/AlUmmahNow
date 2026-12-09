/**
 * #868: TUS proxy designed-retry responses (503 + Retry-After) must not be reported
 * as production Errors-page errors on a single transient occurrence, while logging
 * the underlying cause at warn level and escalating to an error report on repeated
 * failures or outages. Real failures still report immediately.
 */
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { resetServerReporterState, withErrorReporting } from '@al-ummah/shared-types';
import { resetFetchTrail } from '@al-ummah/shared-types/error-trail';
import { createTusRouter, clearTusSessionCache } from '../src/endpoints/video/tus/tusProxy';
import {
	clearTusRetryTracker,
	recordTusTransientRetry,
	resetTusTransientRetries,
	TUS_GLOBAL_RETRY_ESCALATE_THRESHOLD,
	TUS_RETRY_WINDOW_MS,
	TUS_UPLOAD_RETRY_ESCALATE_THRESHOLD,
} from '../src/endpoints/video/tus/retryTracker';
import { loggingMiddleware } from '../src/middleware/logging';
import { logger } from '../src/lib/logger';
import { MemoryBucket, videoFixture } from './helpers';

const INGEST_URL = 'https://errors.example.test/internal/errors';
const BUNNY_UPLOAD_URL = 'https://video.bunnycdn.com/tusupload/bunny-u1';
const SIZE = 2 * 1024;
const CHUNK = 512;

function createApp(userId = 'alice') {
	const app = new Hono();
	app.use('*', loggingMiddleware);
	app.use('*', async (c, next) => {
		c.set('auth' as never, { userId } as never);
		await next();
	});
	app.route('/api/videos/tus', createTusRouter());
	return app;
}

function makeEnv(overrides: Record<string, unknown> = {}) {
	const kvData = new Map<string, string>([
		['tus:session:s1', JSON.stringify({ videoId: 'vid', userId: 'alice', fileSize: SIZE })],
		['tus:upload:u1', JSON.stringify({
			videoId: 'vid',
			userId: 'alice',
			bunnyUploadUrl: BUNNY_UPLOAD_URL,
			fileSize: SIZE,
			uploadOffset: 0,
			createdAt: new Date().toISOString(),
			expiresAt: new Date(Date.now() + 3600_000).toISOString(),
		})],
	]);
	const videos = new MemoryBucket({
		vid: videoFixture({ id: 'vid', userId: 'alice', uploadStatus: 'uploading', fileSize: SIZE, media: { bunny: { id: 'vid' } } }),
	});
	const kv = {
		data: kvData,
		get: async (k: string) => kvData.get(k) ?? null,
		put: async (k: string, v: string) => { kvData.set(k, v); },
		delete: async (k: string) => { kvData.delete(k); },
	};
	return {
		TUS_SESSIONS: kv,
		videos,
		queue: { send: async () => {} },
		'bunny-stream-key': 'test-bunny-key',
		bunny_stream_library_id: '12345',
		ERRORS_INGEST_URL: INGEST_URL,
		INTERNAL_API_KEY: 'test-internal-key',
		...overrides,
	};
}

describe('retryTracker (#868)', () => {
	beforeEach(() => clearTusRetryTracker());

	it('suppresses below threshold, escalates once at threshold, and resets after escalation', () => {
		const t0 = 10_000;
		for (let i = 1; i < TUS_UPLOAD_RETRY_ESCALATE_THRESHOLD; i++) {
			const d = recordTusTransientRetry('u1.vid', t0 + i * 1000);
			assert.equal(d.escalate, false);
			assert.equal(d.count, i);
		}
		const escalated = recordTusTransientRetry('u1.vid', t0 + TUS_UPLOAD_RETRY_ESCALATE_THRESHOLD * 1000);
		assert.equal(escalated.escalate, true);
		assert.equal(escalated.reason, 'upload_retries');
		assert.equal(escalated.count, TUS_UPLOAD_RETRY_ESCALATE_THRESHOLD);

		// Next retry starts a fresh streak rather than flooding
		const after = recordTusTransientRetry('u1.vid', t0 + (TUS_UPLOAD_RETRY_ESCALATE_THRESHOLD + 1) * 1000);
		assert.equal(after.escalate, false);
		assert.equal(after.count, 1);
	});

	it('expires retries outside the 2-minute window and resets on progress', () => {
		const t0 = 10_000;
		for (let i = 0; i < TUS_UPLOAD_RETRY_ESCALATE_THRESHOLD - 1; i++) {
			assert.equal(recordTusTransientRetry('u1.vid', t0 + i * 1000).escalate, false);
		}
		// Past the window -> previous attempts expired
		const later = recordTusTransientRetry('u1.vid', t0 + TUS_RETRY_WINDOW_MS + 10_000);
		assert.equal(later.escalate, false);
		assert.equal(later.count, 1);

		// Progress resets consecutive count
		resetTusTransientRetries('u1.vid');
		assert.equal(recordTusTransientRetry('u1.vid', t0 + TUS_RETRY_WINDOW_MS + 11_000).count, 1);
	});

	it('escalates once per window when global rate across distinct uploads crosses the outage threshold', () => {
		const t0 = 50_000;
		let escalations = 0;
		for (let i = 1; i <= TUS_GLOBAL_RETRY_ESCALATE_THRESHOLD + 5; i++) {
			const d = recordTusTransientRetry(`upload-${i}.vid`, t0 + i * 100);
			if (d.escalate) {
				escalations++;
				assert.equal(d.reason, 'global_rate');
				assert.equal(i, TUS_GLOBAL_RETRY_ESCALATE_THRESHOLD);
			}
		}
		assert.equal(escalations, 1);
	});
});

describe('TUS proxy designed-retry error reporting (#868)', () => {
	const realFetch = globalThis.fetch;

	beforeEach(() => {
		clearTusSessionCache();
		resetServerReporterState();
		resetFetchTrail();
	});

	afterEach(() => {
		globalThis.fetch = realFetch;
	});

	it('single transient Bunny 503 or network error is logged as a warning with cause and NOT reported as an error', async (t) => {
		const published: Array<Record<string, unknown>> = [];
		const warnings: unknown[][] = [];
		const errors: unknown[][] = [];
		const summaries: unknown[][] = [];

		t.mock.method(logger, 'warn', (...args: unknown[]) => { warnings.push(args); });
		t.mock.method(logger, 'error', (...args: unknown[]) => { errors.push(args); });
		t.mock.method(logger, 'request', (...args: unknown[]) => { summaries.push(args); });

		let mode: 'bunny-503' | 'bunny-network' = 'bunny-503';
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
			if (url === INGEST_URL) {
				published.push(...JSON.parse(init!.body as string).events);
				return new Response(null, { status: 204 });
			}
			if (mode === 'bunny-network') throw new Error('ECONNRESET');
			return new Response('Service Unavailable', { status: 503 });
		}) as typeof fetch;

		const app = createApp();
		const env = makeEnv();
		const handle = withErrorReporting('api-videos', (req, bindings: typeof env) => app.fetch(req, bindings));

		const patch = async (uploadId: string) => {
			const pending: Promise<unknown>[] = [];
			const res = await handle(new Request(`https://videos.example.test/api/videos/tus/${uploadId}`, {
				method: 'PATCH',
				body: new Uint8Array(CHUNK),
				headers: {
					'Content-Type': 'application/offset+octet-stream',
					'Content-Length': String(CHUNK),
					'Upload-Offset': '0',
					'Tus-Resumable': '1.0.0',
				},
			}), env, { waitUntil: (w) => { pending.push(w); } });
			await Promise.all(pending);
			return res;
		};

		// 1. Single Bunny HTTP 503
		const res1 = await patch('u1.vid');
		assert.equal(res1.status, 503);
		assert.equal(res1.headers.get('Retry-After'), '5');
		assert.equal(res1.headers.get('X-Error-Expected'), 'busy');
		assert.equal(res1.headers.has('X-Error-Ref'), false);
		assert.equal(published.length, 0);
		assert.equal(errors.length, 0);
		assert.equal(summaries.length, 0);
		assert.equal(warnings.length, 1);
		assert.equal((warnings[0][1] as Record<string, unknown>).cause, 'bunny_http');
		assert.equal((warnings[0][1] as Record<string, unknown>).status, 503);

		// 2. Single Bunny network error on a second upload
		env.TUS_SESSIONS.data.set('tus:upload:u2', env.TUS_SESSIONS.data.get('tus:upload:u1')!);
		mode = 'bunny-network';
		const res2 = await patch('u2.vid');
		assert.equal(res2.status, 503);
		assert.equal(res2.headers.get('Retry-After'), '5');
		assert.equal(res2.headers.get('X-Error-Expected'), 'busy');
		assert.equal(res2.headers.has('X-Error-Ref'), false);
		assert.equal(published.length, 0);
		assert.equal(errors.length, 0);
		assert.equal(warnings.length, 2);
		assert.equal((warnings[1][1] as Record<string, unknown>).cause, 'bunny_network');
	});

	it('repeated transient failures on the same upload escalate to one error with the cause (even with HEAD probes in between)', async (t) => {
		const published: Array<Record<string, unknown>> = [];
		const errors: unknown[][] = [];
		t.mock.method(logger, 'warn', () => {});
		t.mock.method(logger, 'error', (...args: unknown[]) => { errors.push(args); });
		t.mock.method(logger, 'request', () => {});

		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
			if (url === INGEST_URL) {
				published.push(...JSON.parse(init!.body as string).events);
				return new Response(null, { status: 204 });
			}
			if (init?.method === 'HEAD') {
				return new Response(null, { status: 200, headers: { 'Upload-Offset': '0', 'Upload-Length': String(SIZE) } });
			}
			return new Response('Upstream busy', { status: 503 });
		}) as typeof fetch;

		const app = createApp();
		const env = makeEnv();
		const handle = withErrorReporting('api-videos', (req, bindings: typeof env) => app.fetch(req, bindings));

		for (let i = 1; i <= TUS_UPLOAD_RETRY_ESCALATE_THRESHOLD; i++) {
			const pending: Promise<unknown>[] = [];
			const res = await handle(new Request('https://videos.example.test/api/videos/tus/u1.vid', {
				method: 'PATCH',
				body: new Uint8Array(CHUNK),
				headers: {
					'Content-Type': 'application/offset+octet-stream',
					'Content-Length': String(CHUNK),
					'Upload-Offset': '0',
					'Tus-Resumable': '1.0.0',
				},
			}), env, { waitUntil: (w) => { pending.push(w); } });
			await Promise.all(pending);

			assert.equal(res.status, 503);
			assert.equal(res.headers.get('Retry-After'), '5');
			if (i < TUS_UPLOAD_RETRY_ESCALATE_THRESHOLD) {
				assert.equal(res.headers.get('X-Error-Expected'), 'busy');
				assert.equal(published.length, 0);
				// tus-js-client probes HEAD before retrying PATCH; HEAD must not reset the PATCH streak
				const headRes = await handle(new Request('https://videos.example.test/api/videos/tus/u1.vid', {
					method: 'HEAD',
					headers: { 'Tus-Resumable': '1.0.0' },
				}), env, { waitUntil: () => {} });
				assert.equal(headRes.status, 200);
			} else {
				assert.equal(res.headers.get('X-Error-Expected'), null);
				assert.equal(res.headers.has('X-Error-Ref'), true);
				assert.equal(published.length, 1);
				assert.equal(published[0].status, 503);
				assert.equal(errors.length, 1);
				assert.equal((errors[0][1] as Record<string, unknown>).cause, 'bunny_http');
				assert.equal((errors[0][1] as Record<string, unknown>).status, 503);
			}
		}
	});

	it('real failures (e.g. Bunny POST missing Location) still report immediately on the first occurrence', async (t) => {
		const published: Array<Record<string, unknown>> = [];
		t.mock.method(logger, 'warn', () => {});
		t.mock.method(logger, 'error', () => {});
		t.mock.method(logger, 'request', () => {});

		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
			if (url === INGEST_URL) {
				published.push(...JSON.parse(init!.body as string).events);
				return new Response(null, { status: 204 });
			}
			// Real contract failure: 201 without a Location header
			return new Response(null, { status: 201 });
		}) as typeof fetch;

		const app = createApp();
		const env = makeEnv();
		const handle = withErrorReporting('api-videos', (req, bindings: typeof env) => app.fetch(req, bindings));

		const pending: Promise<unknown>[] = [];
		const res = await handle(new Request('https://videos.example.test/api/videos/tus', {
			method: 'POST',
			headers: {
				'Tus-Resumable': '1.0.0',
				'Upload-Length': String(SIZE),
				'Upload-Metadata': `tusSessionId ${btoa('s1')}`,
			},
		}), env, { waitUntil: (w) => { pending.push(w); } });
		await Promise.all(pending);

		assert.equal(res.status, 503);
		assert.equal(res.headers.get('X-Error-Expected'), null);
		assert.equal(res.headers.has('X-Error-Ref'), true);
		assert.equal(published.length, 1);
		assert.equal(published[0].status, 503);
	});
});
