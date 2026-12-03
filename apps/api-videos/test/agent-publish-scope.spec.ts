/**
 * AUN-AGENTS §4.3: making an existing video public needs videos:publish. The route scope of
 * PUT /api/videos/:id and the bulk edit is videos:write, so the endpoints check the extra scope
 * themselves when an agent asks for `public`.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { VideoUpdate } from '../src/endpoints/video/videoUpdate';
import { VideoBulkUpdate } from '../src/endpoints/video/videoBulkUpdate';
import { asksForPublic, isListedPublic } from '../src/lib/agents/gate';
import { MemoryBucket, MemoryQueue, buildApp, videoFixture } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';

const agent = (scopes: string[] | 'all') => ({ clientId: 'aun-cli', scope: 'videos:write', scopes, via: 'token', access: { via: 'tier' } });

function stores() {
	const videos = new MemoryBucket({
		priv: videoFixture({ id: 'priv', userId: 'owner', isPublic: false, uploadStatus: 'ready' }),
		draft: videoFixture({ id: 'draft', userId: 'owner', isPublic: false, isDraft: true, uploadStatus: 'ready' }),
		open: videoFixture({ id: 'open', userId: 'owner', isPublic: true, uploadStatus: 'ready' }),
	});
	const env = { SEARCH_DB: new SqliteD1(), MODERATION_QUEUE: new MemoryQueue(), queue: new MemoryQueue(), videos } as never;
	return { videos, env };
}

function put(auth: Parameters<typeof buildApp>[1], env: never, id: string, body: unknown) {
	const app = buildApp((r: any) => r.put('/api/videos/:id', VideoUpdate), auth);
	return app.request(`/api/videos/${id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, env);
}

function bulk(auth: Parameters<typeof buildApp>[1], env: never, body: unknown) {
	const app = buildApp((r: any) => r.post('/api/videos/bulk-update', VideoBulkUpdate), auth);
	return app.request('/api/videos/bulk-update', { method: 'POST', headers: { 'Content-Type': 'application/json', channelId: 'owner-ch' }, body: JSON.stringify(body) }, env);
}

describe('visibility helpers', () => {
	it('public means listed for everyone, not unlisted, private or a draft', () => {
		assert.equal(isListedPublic({ isPublic: true }), true);
		assert.equal(isListedPublic({}), true);
		assert.equal(isListedPublic({ isPublic: false }), false);
		assert.equal(isListedPublic({ isPublic: false, isUnlisted: true }), false);
		assert.equal(isListedPublic({ isPublic: true, isDraft: true }), false);
	});

	it('visibility wins; otherwise isPublic without isUnlisted asks for public', () => {
		assert.equal(asksForPublic({ visibility: 'public' }), true);
		assert.equal(asksForPublic({ visibility: 'unlisted', isPublic: true }), false);
		assert.equal(asksForPublic({ isPublic: true }), true);
		assert.equal(asksForPublic({ isPublic: true, isUnlisted: true }), false);
		assert.equal(asksForPublic({ isPublic: false }), false);
		assert.equal(asksForPublic({ title: 'x' } as never), false);
	});
});

describe('PUT /api/videos/:id by an agent', () => {
	it('refuses to make a private video or a draft public without videos:publish', async () => {
		const { videos, env } = stores();
		for (const [id, body] of [['priv', { isPublic: true }], ['draft', { visibility: 'public' }]] as const) {
			const res = await put({ userId: 'owner', agent: agent(['videos:read', 'videos:write']) }, env, id, body);
			assert.equal(res.status, 403, id);
			assert.match(res.headers.get('WWW-Authenticate') ?? '', /insufficient_scope.*videos:publish/);
			assert.equal(((await res.json()) as { code: string }).code, 'insufficient_scope');
		}
		assert.equal(videos.read('priv').isPublic, false);
		assert.equal(videos.read('draft').isDraft, true);
	});

	it('lets other edits through: unlisted, a title, and edits to an already public video', async () => {
		const { videos, env } = stores();
		const writer = { userId: 'owner', agent: agent(['videos:write']) };
		assert.equal((await put(writer, env, 'priv', { visibility: 'unlisted' })).status, 200);
		assert.equal(videos.read('priv').isUnlisted, true);
		assert.equal((await put(writer, env, 'open', { title: 'New title', isPublic: true })).status, 200);
		assert.equal(videos.read('open').title, 'New title');
	});

	it('publishes with videos:publish, for Studio’s own sign-in, and for a person', async () => {
		for (const auth of [{ userId: 'owner', agent: agent(['videos:write', 'videos:publish']) }, { userId: 'owner', agent: agent('all') }, { userId: 'owner' }]) {
			const { videos, env } = stores();
			const res = await put(auth, env, 'priv', { visibility: 'public' });
			assert.equal(res.status, 200, JSON.stringify(auth));
			assert.equal(videos.read('priv').isPublic, true);
		}
	});
});

describe('POST /api/videos/bulk-update by an agent', () => {
	it('refuses the whole request when it would make any video public without videos:publish', async () => {
		const { videos, env } = stores();
		const res = await bulk({ userId: 'owner', agent: agent(['videos:write']) }, env, { videoIds: ['open', 'priv'], changes: { isPublic: true } });
		assert.equal(res.status, 403);
		assert.equal(((await res.json()) as { code: string }).code, 'insufficient_scope');
		assert.equal(videos.read('priv').isPublic, false);
	});

	it('lets through what makes nothing newly public, and publishes with the scope', async () => {
		const { videos, env } = stores();
		const writer = { userId: 'owner', agent: agent(['videos:write']) };
		assert.equal((await bulk(writer, env, { videoIds: ['open'], changes: { isPublic: true, addTags: ['x'] } })).status, 200);
		assert.equal((await bulk(writer, env, { videoIds: ['priv'], changes: { visibility: 'unlisted' } })).status, 200);
		const publisher = { userId: 'owner', agent: agent(['videos:write', 'videos:publish']) };
		assert.equal((await bulk(publisher, env, { videoIds: ['priv'], changes: { visibility: 'public' } })).status, 200);
		assert.equal(videos.read('priv').isPublic, true);
	});
});
