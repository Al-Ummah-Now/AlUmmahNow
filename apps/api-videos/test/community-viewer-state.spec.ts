/**
 * What the viewer did with a post (`viewerHasLiked`, `viewerPollVote`) goes out with the single post
 * as it does with the list, to that viewer only: never to someone else, a cache or the stored post.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { GetCommunityPost } from '../src/endpoints/community/get-post';
import { ListCommunityPosts } from '../src/endpoints/community/list-posts';
import { MemoryBucket, buildApp } from './helpers';
import { createSqliteD1 } from './sqlite-d1';

const CH = 'ch';
const FAN = 'fan';
const OTHER = 'other';
const POLL = `posts/${CH}/poll.json`;

const base = {
	channelId: CH, userId: 'owner', status: 'published', visibility: 'public', commentsEnabled: true,
	likes: 1, comments: 0, views: 0, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
};
const poll = {
	...base, id: 'poll', type: 'poll',
	poll: { question: 'Which day?', options: [{ id: 'a', text: 'Friday', votes: 1 }, { id: 'b', text: 'Sunday', votes: 0 }], multipleChoice: false, totalVotes: 1 },
};

function env(stored: Record<string, unknown> = poll) {
	return {
		community_posts: new MemoryBucket({
			[POLL]: stored,
			[`posts/${CH}/text.json`]: { ...base, id: 'text', type: 'text', content: 'Hello' },
			[`posts/${CH}/index.json`]: { postIds: ['poll', 'text'], lastUpdated: '2026-01-01T00:00:00.000Z' },
			[`likes/poll/${FAN}.json`]: { userId: FAN },
			[`votes/poll/${FAN}.json`]: { postId: 'poll', userId: FAN, optionIds: ['a'] },
		}),
		channels: new MemoryBucket({ [CH]: { id: CH, userId: 'owner', name: 'Channel' } }),
		NOTIFICATIONS_DB: createSqliteD1(),
	};
}

async function read(e: ReturnType<typeof env>, userId: string | null, path = '/poll') {
	const app = buildApp((r) => {
		r.get('/api/channels/:channelId/posts', ListCommunityPosts);
		r.get('/api/channels/:channelId/posts/:postId', GetCommunityPost);
	}, userId ? { userId } : null);
	const res = await app.request(`/api/channels/${CH}/posts${path}`, {}, e as never);
	assert.equal(res.status, 200);
	return { cache: res.headers.get('cache-control'), body: (await res.json()) as any };
}

describe('a post as its viewer left it', () => {
	it('the single post says the viewer liked it and what they voted', async () => {
		const { body, cache } = await read(env(), FAN);
		assert.equal(body.viewerHasLiked, true);
		assert.deepEqual(body.viewerPollVote, ['a']);
		assert.equal(cache, 'private, no-store');
	});

	it('another viewer gets their own state, not the first one\'s', async () => {
		const e = env();
		await read(e, FAN);
		const { body, cache } = await read(e, OTHER);
		assert.equal(body.viewerHasLiked, false);
		assert.equal('viewerPollVote' in body, false);
		assert.equal(cache, 'private, no-store');
	});

	it('signed out there is no viewer state, even when the stored post holds some', async () => {
		const e = env({ ...poll, viewerHasLiked: true, viewerPollVote: ['b'] });
		await read(e, FAN);
		for (const post of [(await read(e, null)).body, (await read(e, null, '')).body.posts.find((p: any) => p.id === 'poll')]) {
			assert.equal('viewerHasLiked' in post, false);
			assert.equal('viewerPollVote' in post, false);
		}
		assert.equal('viewerPollVote' in (await read(e, OTHER)).body, false);
	});

	it('a post that is not a poll carries the like only', async () => {
		const { body } = await read(env(), FAN, '/text');
		assert.equal(body.viewerHasLiked, false);
		assert.equal('viewerPollVote' in body, false);
	});

	it('the list and the single post agree, and neither writes the stored post', async () => {
		const e = env();
		const before = e.community_posts.store.get(POLL);
		const list = await read(e, FAN, '');
		const single = (await read(e, FAN)).body;
		const listed = list.body.posts.find((p: any) => p.id === 'poll');
		assert.deepEqual([listed.viewerHasLiked, listed.viewerPollVote], [true, ['a']]);
		assert.deepEqual([single.viewerHasLiked, single.viewerPollVote], [listed.viewerHasLiked, listed.viewerPollVote]);
		assert.equal(list.cache, 'private, no-store');
		assert.equal(e.community_posts.store.get(POLL), before);
		assert.equal(e.community_posts.etag(POLL), 'v0');
	});
});
