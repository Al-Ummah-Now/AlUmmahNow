import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ApiClientError, createApiClient, EXTRA_OPERATIONS, fillPath } from '../src/client.ts';
import { OPERATIONS } from '../src/generated/operations.ts';
// @ts-expect-error plain .mjs without types
import { CONTRACT_PATH, OUTPUT_PATH, generate, schemaToTs } from '../scripts/generate.mjs';

interface Seen {
	url: string;
	method: string;
	headers: Headers;
	body: string | null;
}

function fakeFetch(answer: (req: Request) => Response | Promise<Response>) {
	const seen: Seen[] = [];
	const fetch = async (req: Request) => {
		seen.push({ url: req.url, method: req.method, headers: req.headers, body: req.body ? await req.clone().text() : null });
		return answer(req);
	};
	return { fetch, seen };
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
	new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });

test('the generated operations match the contract (run `pnpm --filter @al-ummah/api-client generate`)', () => {
	const doc = JSON.parse(readFileSync(CONTRACT_PATH, 'utf8'));
	assert.equal(readFileSync(OUTPUT_PATH, 'utf8'), generate(doc));
});

test('every agent tool endpoint of groups A and B is in the contract', () => {
	const byRoute = new Set(Object.values(OPERATIONS).map((o) => `${o.method} ${o.path}`));
	for (const route of [
		'GET /api/v1/channels/access',
		'GET /api/v1/channels/{id}',
		'POST /api/v1/videos/upload/initiate',
		'POST /api/v1/videos/upload/pull',
		'POST /api/v1/videos/upload/batch/initiate',
		'GET /api/v1/videos/{id}/upload-status',
		'POST /api/v1/videos/{id}/thumbnail',
		'GET /api/v1/upload-defaults',
	]) {
		assert.ok(byRoute.has(route), `${route} missing from the contract`);
	}
	assert.equal(EXTRA_OPERATIONS.get_MyFeatures.path, '/api/v1/me/features');
});

test('schemaToTs covers the shapes chanfana writes', () => {
	const doc = { components: { schemas: { E: { type: 'string', enum: ['a', 'b'] } } } };
	assert.equal(schemaToTs(doc, { type: ['string', 'null'] }), 'string | null');
	assert.equal(schemaToTs(doc, { $ref: '#/components/schemas/E' }), '"a" | "b"');
	assert.equal(schemaToTs(doc, { type: 'array', items: { anyOf: [{ type: 'number' }, { type: 'boolean' }] } }), '(number | boolean)[]');
	assert.equal(schemaToTs(doc, { type: 'object', additionalProperties: { type: 'string' } }), 'Record<string, string>');
	assert.equal(schemaToTs(doc, { type: 'object', properties: { 'a-b': { type: 'integer' }, c: { const: true } }, required: ['c'] }), '{\n\t"a-b"?: number;\n\tc: true;\n}');
});

test('fills path parameters, query, auth, locale, client, channel and idempotency headers', async () => {
	const { fetch, seen } = fakeFetch(() => json(200, { success: true, data: { id: 'c 1' } }));
	const api = createApiClient({ baseUrl: 'https://videos.api.qa.alummahnow.net', token: async () => 'tok', fetch, locale: 'ar', client: 'aun-mcp/0.1.0' });
	const data = await api.call('get_ChannelFetch', { path: { id: 'c 1' }, query: { lang: 'ar', skip: undefined }, channelId: 'ch_1', idempotencyKey: 'k1' });
	assert.deepEqual(data, { success: true, data: { id: 'c 1' } });
	assert.equal(seen[0].method, 'GET');
	assert.equal(seen[0].url, 'https://videos.api.qa.alummahnow.net/api/v1/channels/c%201?lang=ar');
	assert.equal(seen[0].headers.get('authorization'), 'Bearer tok');
	assert.equal(seen[0].headers.get('x-app-locale'), 'ar');
	assert.equal(seen[0].headers.get('x-aun-client'), 'aun-mcp/0.1.0');
	assert.equal(seen[0].headers.get('channelid'), 'ch_1');
	assert.equal(seen[0].headers.get('idempotency-key'), 'k1');
});

test('sends JSON bodies as JSON and FormData as is; no token, no Authorization', async () => {
	const { fetch, seen } = fakeFetch(() => json(202, { success: true, result: { videoId: 'v1', status: 'pulling', bytes: 10 } }));
	const api = createApiClient({ baseUrl: 'https://x.test', fetch });
	const res = await api.request('post_UploadPullEndpoint', { body: { url: 'https://cdn.example.com/a.mp4', title: 'A' } });
	assert.equal(res.status, 202);
	assert.equal(res.data.result.videoId, 'v1');
	assert.equal(seen[0].headers.get('content-type'), 'application/json');
	assert.deepEqual(JSON.parse(seen[0].body ?? ''), { url: 'https://cdn.example.com/a.mp4', title: 'A' });
	assert.equal(seen[0].headers.get('authorization'), null);

	const form = new FormData();
	form.set('thumbnail', new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' }), 't.png');
	await api.call('post_VideoThumbnailUpload', { path: { id: 'v1' }, body: form });
	assert.match(seen[1].headers.get('content-type') ?? '', /^multipart\/form-data; boundary=/);
});

test('an error envelope becomes an ApiClientError with its code, message and action', async () => {
	const { fetch } = fakeFetch(() =>
		json(429, { success: false, code: 'agent_quota_daily', message: 'وصلت إلى الحد اليومي', lang: 'ar', action: 'retry', retryAfter: 60 }),
	);
	const api = createApiClient({ baseUrl: 'https://x.test', fetch, locale: 'ar' });
	await assert.rejects(api.call('get_ChannelAccessList'), (error: unknown) => {
		assert.ok(error instanceof ApiClientError);
		assert.equal(error.status, 429);
		assert.equal(error.code, 'agent_quota_daily');
		assert.equal(error.message, 'وصلت إلى الحد اليومي');
		assert.equal(error.action, 'retry');
		assert.equal(error.retryAfter, 60);
		assert.equal(error.operationId, 'get_ChannelAccessList');
		return true;
	});
});

test('an error without a message takes the catalogue text in the caller language; feature_off names the feature', async () => {
	const { fetch } = fakeFetch(() => json(404, { success: false, code: 'feature_off', feature: 'agentAccess' }));
	const api = createApiClient({ baseUrl: 'https://x.test', fetch, locale: 'en' });
	await assert.rejects(api.call('get_MyFeatures'), (error: unknown) => {
		assert.ok(error instanceof ApiClientError);
		assert.equal(error.code, 'feature_off');
		assert.equal(error.feature, 'agentAccess');
		assert.ok(error.message.length > 0);
		return true;
	});
});

test('a transport failure is a retryable network_error; an abort stays an abort', async () => {
	const api = createApiClient({
		baseUrl: 'https://x.test',
		fetch: async () => {
			throw new TypeError('fetch failed');
		},
	});
	await assert.rejects(api.call('get_ChannelAccessList'), (error: unknown) => error instanceof ApiClientError && error.code === 'network_error' && error.status === 0 && error.action === 'retry');

	const aborting = createApiClient({
		baseUrl: 'https://x.test',
		fetch: async () => {
			throw Object.assign(new Error('aborted'), { name: 'AbortError' });
		},
	});
	await assert.rejects(aborting.call('get_ChannelAccessList'), (error: unknown) => (error as Error).name === 'AbortError');
});

test('a missing path parameter throws before any request', () => {
	assert.throws(() => fillPath('/api/v1/videos/{id}/upload-status', {}), /Missing path parameter "id"/);
	assert.equal(fillPath('/api/v1/videos/{id}/upload-status', { id: 'v/1' }), '/api/v1/videos/v%2F1/upload-status');
});

test('a template of nested braces is scanned in linear time', () => {
	const hostile = `{${'{|'.repeat(50_000)}`;
	const started = performance.now();
	assert.equal(fillPath(hostile, {}), hostile);
	assert.ok(performance.now() - started < 200);
});
