/**
 * One title limit on every route (shared VIDEO_TITLE_MAX): ordinary long titles are taken in both
 * languages, and one over the cap is refused with the same code, never cut.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { CHANNEL_LINK_TITLE_MAX, CHANNEL_SECTION_CONSTRAINTS, CHAPTER_TITLE_MAX, POST_LIMITS, POST_TITLE_MAX, SITE_PAGE_TITLE_MAX, VIDEO_TITLE_MAX, VIDEO_TITLE_TOO_LONG, apiErrorMessage, newPostFanout, parsePostFields, postSummary, validateSitePageUpdate } from '@al-ummah/shared-types';
import { InitiateBodySchema, UploadInitiateEndpoint } from '../src/endpoints/video/uploadInitiate';
import { UploadBatchInitiateEndpoint } from '../src/endpoints/video/uploadBatchInitiate';
import { UploadPullEndpoint } from '../src/endpoints/video/uploadPull';
import { VideoChaptersUpdate } from '../src/endpoints/video/chaptersUpdate';
import { ChannelLinkInput, VideoUpdateInput, LiveStreamInput } from '../src/lib/model/input';
import { settleTitleReview } from '../src/lib/videoTitle';
import { CreateCommunityPost } from '../src/endpoints/community/create-post';
import { UpdateCommunityPost } from '../src/endpoints/community/update-post';
import { ChannelSectionCreateInputSchema, ChannelSectionUpdateInputSchema } from '../src/lib/channelSectionSchemas';
import { SitePageBody } from '../src/validation/site-requests';
import { LIVE_ADAPTERS } from '../src/lib/live/providers';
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
	['channel section', () => ChannelSectionCreateInputSchema, (title) => ({ type: 'recent_uploads', title, titleLocalized: { ar: title } })],
	['channel section edit', () => ChannelSectionUpdateInputSchema, (title) => ({ title })],
	['cards post', () => bodyOf(CreateCommunityPost), (title) => ({ type: 'cards', title })],
	['article post', () => bodyOf(CreateCommunityPost), (title) => ({ type: 'article', article: { title, body: 'x' } })],
	['link post edit', () => bodyOf(UpdateCommunityPost), (title) => ({ link: { url: 'https://example.com', title } })],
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

	it('a chapter title has one cap on the API; over it the save is refused with the same code', async () => {
		const app = buildApp((r: any) => r.put('/api/videos/:id/chapters', VideoChaptersUpdate), { userId: 'u' });
		const save = (title: string, titleLocalized?: unknown) => app.request('/api/videos/v1/chapters', {
			method: 'PUT',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ chapters: [{ id: crypto.randomUUID(), startTime: 0, endTime: 60, title, titleLocalized }] }),
		}, { videos: { get: async () => null } } as never);
		assert.equal((await save(at(CHAPTER_TITLE_MAX))).status, 404);
		for (const res of [await save(at(CHAPTER_TITLE_MAX + 1)), await save('ok', { ar: at(CHAPTER_TITLE_MAX + 1) })]) {
			assert.equal(res.status, 400);
			assert.equal(((await res.json()) as any).code, 'title_too_long');
		}
	});

	it('an About link title has one cap, with its own code', () => {
		const link = (title: string) => ChannelLinkInput.safeParse({ title, url: 'https://example.com' });
		assert.equal(link(at(CHANNEL_LINK_TITLE_MAX)).success, true);
		assert.equal(link(at(CHANNEL_LINK_TITLE_MAX + 1)).error?.issues[0]?.message, 'link_title_too_long');
		assert.match(apiErrorMessage('link_title_too_long', 400, 'en'), /60 characters/);
		assert.match(apiErrorMessage('link_title_too_long', 400, 'ar'), /٦٠ حرفًا/);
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

describe('the other title limits', () => {
	it('are the same cap everywhere (post-schema.ts writes the number out: it has no imports)', () => {
		assert.deepEqual([CHANNEL_SECTION_CONSTRAINTS.MAX_TITLE_LENGTH, POST_TITLE_MAX, POST_LIMITS.title, POST_LIMITS.linkTitle, SITE_PAGE_TITLE_MAX], Array(5).fill(VIDEO_TITLE_MAX));
	});

	it('a site page title over the cap has the shared code; one at the cap passes the request check and is valid', () => {
		const page = (title: string) => ({ slug: 'about-us', title: { ar: title } });
		assert.equal(SitePageBody.safeParse(page(at(SITE_PAGE_TITLE_MAX + 1))).success, true);
		assert.equal(validateSitePageUpdate(page(at(SITE_PAGE_TITLE_MAX))), null);
		assert.equal(validateSitePageUpdate(page(at(SITE_PAGE_TITLE_MAX + 1))), VIDEO_TITLE_TOO_LONG);
		assert.equal(validateSitePageUpdate({ title: { fr: 'x' } } as never), 'title_invalid');
	});

	it('a post keeps its whole title in its record and its list summary; only the notification shortens it', () => {
		const title = 'درس '.repeat(200).trim();
		const post = { type: 'article', article: { title, body: 'x' } };
		const parsed = parsePostFields('article', post);
		assert.ok(parsed.ok && parsed.value.article?.title === title);
		assert.equal(postSummary(post).title, title);
		assert.equal(postSummary({ type: 'link', link: { url: 'https://example.com', title } }).title, title);
		const excerpt = newPostFanout({ id: 'p1', channelId: 'c1', ...post } as never, {}).params!.postExcerpt as string;
		assert.ok([...excerpt].length <= 120 && excerpt.endsWith('…'));
	});

	it('only the copy sent to Bunny is shortened, with an ellipsis; a title that fits is sent whole', async () => {
		const real = globalThis.fetch;
		const sent: string[] = [];
		globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
			sent.push(JSON.parse(String(init?.body)).title);
			return Response.json({ guid: 'g1' });
		}) as typeof fetch;
		try {
			const input = { streamId: 's1', title: 'lesson '.repeat(60).trim(), recordVod: true };
			const env = { 'bunny-stream-key': 'k', bunny_stream_library_id: '1', BUNNY_LIVE_INGEST_URL: 'rtmp://bunny.test/live' } as never;
			const before = input.title;
			await LIVE_ADAPTERS.bunny.provision(env, input as never);
			await LIVE_ADAPTERS.bunny.provision(env, { ...input, title: at(200) } as never);
			assert.ok([...sent[0]!].length <= 200 && sent[0]!.endsWith('lesson…'), sent[0]);
			assert.equal(input.title, before);
			assert.equal(sent[1], at(200));
		} finally {
			globalThis.fetch = real;
		}
	});
});
