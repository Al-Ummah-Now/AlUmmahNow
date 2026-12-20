/**
 * One title limit on every route (shared VIDEO_TITLE_MAX): ordinary long titles are taken in both
 * languages, and one over the cap is refused with the same code, never cut.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { VIDEO_TITLE_MAX, VIDEO_TITLE_TOO_LONG, apiErrorMessage } from '@al-ummah/shared-types';
import { InitiateBodySchema, UploadInitiateEndpoint } from '../src/endpoints/video/uploadInitiate';
import { UploadBatchInitiateEndpoint } from '../src/endpoints/video/uploadBatchInitiate';
import { UploadPullEndpoint } from '../src/endpoints/video/uploadPull';
import { VideoUpdateInput, LiveStreamInput } from '../src/lib/model/input';
import { settleTitleReview } from '../src/lib/videoTitle';
import { buildApp } from './helpers';

const bodyOf = (Route: any) => new Route({} as never).schema.request.body.content['application/json'].schema;
const at = (n: number) => 'س'.repeat(n);
/** The title issues a schema raises for a body (other missing fields are not this test's business). */
const titleIssues = (schema: any, body: unknown) =>
	(schema.safeParse(body).error?.issues ?? []).filter((i: any) => i.message === VIDEO_TITLE_TOO_LONG).length;

const ROUTES: Array<[string, () => any, (title: string) => unknown]> = [
	['upload initiate', () => InitiateBodySchema, (title) => ({ title, titleLocalized: { en: title, ar: title } })],
	['batch initiate', () => bodyOf(UploadBatchInitiateEndpoint), (title) => ({ videos: [{ title, titleLocalized: { en: title, ar: title } }], files: [{ title, titleLocalized: { en: title, ar: title } }] })],
	['upload from a link', () => bodyOf(UploadPullEndpoint), (title) => ({ url: 'https://example.com/a.mp4', title, titleLocalized: { en: title, ar: title } })],
	['edit', () => VideoUpdateInput, (title) => ({ title, titleLocalized: { en: title, ar: title } })],
	['live stream', () => LiveStreamInput, (title) => ({ title })],
];

describe('the video title limit', () => {
	for (const [name, schema, body] of ROUTES) {
		it(`${name}: takes ${VIDEO_TITLE_MAX} characters, refuses one more with ${VIDEO_TITLE_TOO_LONG}`, () => {
			assert.equal(titleIssues(schema(), body(at(150))), 0);
			assert.equal(titleIssues(schema(), body(at(VIDEO_TITLE_MAX))), 0);
			assert.ok(titleIssues(schema(), body(at(VIDEO_TITLE_MAX + 1))) > 0);
		});
	}

	it('the refusal carries the code, and the code has a clear message in both languages', async () => {
		const app = buildApp((r: any) => r.post('/api/videos/upload/initiate', UploadInitiateEndpoint), { userId: 'u' });
		const res = await app.request('/api/videos/upload/initiate', {
			method: 'POST',
			headers: { 'content-type': 'application/json', channelId: 'ch' },
			body: JSON.stringify({ title: at(VIDEO_TITLE_MAX + 1), fileSize: 1, mimeType: 'video/mp4' }),
		}, {});
		assert.equal(res.status, 400);
		assert.equal(((await res.json()) as any).code, VIDEO_TITLE_TOO_LONG);
		assert.match(apiErrorMessage(VIDEO_TITLE_TOO_LONG, 400, 'en'), /1,000 characters/);
		assert.match(apiErrorMessage(VIDEO_TITLE_TOO_LONG, 400, 'ar'), /١٠٠٠ حرف\./);
	});

	it('an edit that brings an imported title under the cap closes its review item', async () => {
		const real = globalThis.fetch;
		const sent: string[] = [];
		globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
			sent.push(String(init?.body));
			return new Response('{}', { status: 200 });
		}) as typeof fetch;
		try {
			const env = { ERRORS_INGEST_URL: 'https://errors.test/api/errors/ingest', INTERNAL_API_KEY: 'k' };
			settleTitleReview(env, undefined, 'v1', { title: 'short' }, { title: 'shorter' });
			settleTitleReview(env, undefined, 'v1', { title: at(1200) }, { title: at(1100) });
			await new Promise((resolve) => setTimeout(resolve, 20));
			assert.equal(sent.length, 0);
			settleTitleReview(env, undefined, 'v1', { title: at(1200) }, { title: 'short' });
			await new Promise((resolve) => setTimeout(resolve, 20));
			assert.equal(sent.length, 1);
			assert.ok(sent[0]!.includes('video-title-too-long:v1'));
		} finally {
			globalThis.fetch = real;
		}
	});
});
