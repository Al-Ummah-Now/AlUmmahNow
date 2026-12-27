/**
 * One rule for who can open a community post (lib/community-posts.ts canOpenPost), on every endpoint
 * that takes a post. A refused reader gets, byte for byte, the answer for a post that does not exist,
 * and nothing is written.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { GetCommunityPost } from '../src/endpoints/community/get-post';
import { ListCommunityPosts } from '../src/endpoints/community/list-posts';
import { LocateCommunityPost } from '../src/endpoints/community/locate-post';
import { GetPollResults } from '../src/endpoints/community/get-poll-results';
import { VoteOnPoll } from '../src/endpoints/community/vote-poll';
import { LikeCommunityPost } from '../src/endpoints/community/like-post';
import { UnlikeCommunityPost } from '../src/endpoints/community/unlike-post';
import { UpdateCommunityPost } from '../src/endpoints/community/update-post';
import { ListPostComments } from '../src/endpoints/community/post-comments-list';
import { ListPostCommentReplies } from '../src/endpoints/community/post-comment-replies-list';
import { CreatePostComment } from '../src/endpoints/community/post-comment-create';
import { UpdatePostComment } from '../src/endpoints/community/post-comment-update';
import { DeletePostComment } from '../src/endpoints/community/post-comment-delete';
import { LikePostComment } from '../src/endpoints/community/post-comment-like';
import { UnlikePostComment } from '../src/endpoints/community/post-comment-unlike';
import { PinPostComment, UnpinPostComment } from '../src/endpoints/community/post-comment-pin';
import { HeartPostComment, UnheartPostComment } from '../src/endpoints/community/post-comment-heart';
import { ApprovePostComment, HoldPostComment, RestorePostComment } from '../src/endpoints/community/post-comment-moderation';
import { CardImage } from '../src/endpoints/community/cards';
import { SavedPostAdd, SavedPostsList } from '../src/endpoints/library/liked';
import { ReportCreate } from '../src/endpoints/moderation/reportCreate';
import postsInternal from '../src/routers/posts-internal.router';
import { listPosts } from '../src/lib/admin/service';
import { MemoryBucket, MemoryQueue, buildApp } from './helpers';
import { createSqliteD1 } from './sqlite-d1';

const NOW = '2026-01-01T00:00:00.000Z';
const CH = 'ch';
const ID = '7b0c2f0e-7c0c-4a51-9f0e-0a1b2c3d4e5f';
const KEY = `posts/${CH}/${ID}.json`;
const ROOT = `/channels/${CH}/posts/${ID}`;
const COMMENT = `${ROOT}/comments/c1`;

/** The author wrote the post and has since left the channel; the owner and the editor manage its posts; the moderator only its comments. */
const READERS = { 'signed out': null, 'another viewer': 'other', 'the author': 'author', 'a comment moderator': 'mod', 'the channel owner': 'owner', 'an editor': 'editor' } as const;
type Reader = keyof typeof READERS;
const MANAGERS: Reader[] = ['the channel owner', 'an editor'];

const PUBLISHED = {
	id: ID, channelId: CH, userId: 'owner', authorId: 'author', type: 'poll', content: 'Words of the post', status: 'published', visibility: 'public',
	commentsEnabled: true, likes: 0, comments: 1, views: 0, createdAt: NOW, updatedAt: NOW,
	poll: { question: 'Which day?', multipleChoice: false, showResults: true, totalVotes: 0, options: [{ id: 'a', text: 'Friday', votes: 0 }, { id: 'b', text: 'Sunday', votes: 0 }] },
};
/** Open to nobody */
const CLOSED: Record<string, Record<string, unknown>> = {
	hidden: { isHidden: true },
	'marked deleted': { isDeleted: true },
	deleted: { status: 'deleted' },
	'hidden and scheduled': { isHidden: true, status: 'scheduled', scheduledAt: '2099-01-01T00:00:00.000Z' },
};
/** Open to those who manage the channel's posts */
const WAITING: Record<string, Record<string, unknown>> = {
	scheduled: { status: 'scheduled', scheduledAt: '2099-01-01T00:00:00.000Z' },
	draft: { status: 'draft' },
	'held by review': { review: { status: 'in_review' } },
	'rejected by review': { review: { status: 'rejected' } },
};

function env(post: Record<string, unknown> | null, viewer: string | null, channel: Record<string, unknown> = {}) {
	const comment = { id: 'c1', postId: ID, channelId: viewer ?? 'x', userId: viewer ?? 'x', content: 'A comment', userDisplayName: 'N', likes: 0, repliesCount: 0, createdAt: NOW };
	const db = createSqliteD1();
	return {
		community_posts: new MemoryBucket({
			...(post ? { [KEY]: { ...PUBLISHED, ...post } } : {}),
			[`posts/${CH}/index.json`]: { postIds: [ID], lastUpdated: NOW },
			[`post-locations/${ID}`]: { channelId: CH },
			[`comments/${ID}/top-level/c1.json`]: comment,
			[`comments/${ID}/top-level/index.json`]: { postId: ID, commentIds: ['c1'] },
		}),
		channels: new MemoryBucket({
			[CH]: { id: CH, userId: 'owner', name: 'Channel', members: [{ userId: 'editor', role: 'editor' }, { userId: 'mod', role: 'moderator' }], ...channel },
		}),
		profiles: new MemoryBucket(),
		reports: new MemoryBucket(),
		queue: new MemoryQueue(),
		NOTIFICATIONS_DB: db,
		SEARCH_DB: undefined,
	};
}

function app(viewer: string | null) {
	return buildApp((r) => {
		r.get('/channels/:channelId/posts', ListCommunityPosts);
		r.get('/channels/:channelId/posts/:postId', GetCommunityPost);
		r.put('/channels/:channelId/posts/:postId', UpdateCommunityPost);
		r.get('/posts/:postId', LocateCommunityPost);
		r.get('/channels/:channelId/posts/:postId/results', GetPollResults);
		r.post('/channels/:channelId/posts/:postId/vote', VoteOnPoll);
		r.post('/channels/:channelId/posts/:postId/like', LikeCommunityPost);
		r.delete('/channels/:channelId/posts/:postId/like', UnlikeCommunityPost);
		r.get('/channels/:channelId/posts/:postId/comments', ListPostComments);
		r.post('/channels/:channelId/posts/:postId/comments', CreatePostComment);
		r.put('/channels/:channelId/posts/:postId/comments/:commentId', UpdatePostComment);
		r.delete('/channels/:channelId/posts/:postId/comments/:commentId', DeletePostComment);
		r.post('/channels/:channelId/posts/:postId/comments/:commentId/like', LikePostComment);
		r.delete('/channels/:channelId/posts/:postId/comments/:commentId/like', UnlikePostComment);
		r.get('/channels/:channelId/posts/:postId/comments/:commentId/replies', ListPostCommentReplies);
		r.post('/channels/:channelId/posts/:postId/comments/:commentId/pin', PinPostComment);
		r.delete('/channels/:channelId/posts/:postId/comments/:commentId/pin', UnpinPostComment);
		r.post('/channels/:channelId/posts/:postId/comments/:commentId/heart', HeartPostComment);
		r.delete('/channels/:channelId/posts/:postId/comments/:commentId/heart', UnheartPostComment);
		r.post('/channels/:channelId/posts/:postId/comments/:commentId/approve', ApprovePostComment);
		r.post('/channels/:channelId/posts/:postId/comments/:commentId/hold', HoldPostComment);
		r.post('/channels/:channelId/posts/:postId/comments/:commentId/restore', RestorePostComment);
		r.get('/channels/:channelId/cards/:cardId/image', CardImage);
		r.get('/library/saved-posts', SavedPostsList);
		r.post('/library/saved-posts', SavedPostAdd);
		r.post('/reports', ReportCreate);
	}, viewer ? { userId: viewer } : null);
}

async function call(e: ReturnType<typeof env>, viewer: string | null, method: string, path: string, body?: unknown) {
	// Editing a post is done as its channel
	const as = method === 'PUT' && path === ROOT ? { channelId: CH } : {};
	const res = await app(viewer).request(path, { method, headers: { 'Content-Type': 'application/json', ...as }, ...(body ? { body: JSON.stringify(body) } : {}) }, e as never);
	return { status: res.status, cache: res.headers.get('cache-control'), text: await res.text() };
}

type Access = 'anyone' | 'signed in' | 'comment moderators' | 'post managers';
const ENDPOINTS: Array<[name: string, access: Access, method: string, path: string, body?: unknown]> = [
	['read the post', 'anyone', 'GET', ROOT],
	['poll results', 'anyone', 'GET', `${ROOT}/results`],
	['comments', 'anyone', 'GET', `${ROOT}/comments`],
	['replies', 'anyone', 'GET', `${COMMENT}/replies`],
	['vote', 'signed in', 'POST', `${ROOT}/vote`, { optionIds: ['a'] }],
	['like', 'signed in', 'POST', `${ROOT}/like`],
	['unlike', 'signed in', 'DELETE', `${ROOT}/like`],
	['comment', 'signed in', 'POST', `${ROOT}/comments`, { content: 'Hello' }],
	['reply', 'signed in', 'POST', `${ROOT}/comments`, { content: 'Hello', parentCommentId: 'c1' }],
	['edit own comment', 'signed in', 'PUT', COMMENT, { content: 'Changed' }],
	['delete own comment', 'signed in', 'DELETE', COMMENT],
	['like a comment', 'signed in', 'POST', `${COMMENT}/like`],
	['unlike a comment', 'signed in', 'DELETE', `${COMMENT}/like`],
	['save', 'signed in', 'POST', '/library/saved-posts', { postId: ID, channelId: CH }],
	['pin a comment', 'comment moderators', 'POST', `${COMMENT}/pin`],
	['unpin a comment', 'comment moderators', 'DELETE', `${COMMENT}/pin`],
	['heart a comment', 'comment moderators', 'POST', `${COMMENT}/heart`],
	['unheart a comment', 'comment moderators', 'DELETE', `${COMMENT}/heart`],
	['approve a comment', 'comment moderators', 'POST', `${COMMENT}/approve`],
	['hold a comment', 'comment moderators', 'POST', `${COMMENT}/hold`],
	['restore a comment', 'comment moderators', 'POST', `${COMMENT}/restore`],
	['edit the post', 'post managers', 'PUT', ROOT, { content: 'Changed' }],
];
/** The readers an endpoint works for on a published post. */
const ALLOWED: Record<Access, Reader[]> = {
	anyone: Object.keys(READERS) as Reader[],
	'signed in': (Object.keys(READERS) as Reader[]).filter((r) => r !== 'signed out'),
	'comment moderators': ['a comment moderator', 'the channel owner'],
	'post managers': MANAGERS,
};

for (const [name, access, method, path, body] of ENDPOINTS) {
	describe(`${name}: ${method} ${path.replace(ID, ':postId')}`, () => {
		const refused = async (reader: Reader, state: string, post: Record<string, unknown>, channel: Record<string, unknown> = {}) => {
			const viewer = READERS[reader];
			const e = env(post, viewer, channel);
			const before = JSON.stringify([...e.community_posts.store]);
			const got = await call(e, viewer, method, path, body);
			assert.equal(got.status, 404, `${state}, ${reader}: ${got.text}`);
			assert.deepEqual(got, await call(env(null, viewer, channel), viewer, method, path, body), `${state}, ${reader}: answers as a missing post`);
			assert.equal(JSON.stringify([...e.community_posts.store]), before, `${state}, ${reader}: nothing written`);
			assert.equal(e.queue.messages.length, 0);
		};

		it('a published post works for its readers', async () => {
			for (const reader of ALLOWED[access]) {
				const viewer = READERS[reader];
				const got = await call(env({}, viewer), viewer, method, path, body);
				// Nothing was removed, so there is nothing to restore
				if (name === 'restore a comment') assert.equal(got.status, 409);
				else assert.ok(got.status < 300, `${reader}: ${got.status} ${got.text}`);
			}
		});

		it('a post nobody may open is not found for everyone', async () => {
			for (const [state, post] of Object.entries(CLOSED)) for (const reader of ALLOWED[access]) await refused(reader, state, post);
			for (const reader of ALLOWED[access]) await refused(reader, 'deleted channel', {}, { isDeleted: true });
		});

		it('a post not out yet is not found but for those who manage the posts', async () => {
			for (const [state, post] of Object.entries(WAITING)) {
				for (const reader of ALLOWED[access]) {
					if (!MANAGERS.includes(reader)) await refused(reader, state, post);
					else {
						const got = await call(env(post, READERS[reader]), READERS[reader], method, path, body);
						assert.notEqual(got.status, 404, `${state}, ${reader}: ${got.text}`);
					}
				}
			}
		});
	});
}

describe('reads of many posts', () => {
	const shown = async (post: Record<string, unknown>, viewer: string | null, channel?: Record<string, unknown>) =>
		(JSON.parse((await call(env(post, viewer, channel), viewer, 'GET', `/channels/${CH}/posts`)).text) as { posts: unknown[] }).posts.length;

	it("the channel's list holds what its reader may open", async () => {
		for (const [reader, viewer] of Object.entries(READERS)) {
			const manager = MANAGERS.includes(reader as Reader);
			assert.equal(await shown({}, viewer), 1, reader);
			for (const [state, post] of Object.entries(CLOSED)) assert.equal(await shown(post, viewer), 0, `${state}, ${reader}`);
			for (const [state, post] of Object.entries(WAITING)) assert.equal(await shown(post, viewer), manager ? 1 : 0, `${state}, ${reader}`);
			assert.equal(await shown({}, viewer, { isDeleted: true }), 0, reader);
		}
	});

	it('saved posts leave out one that closed since, and say who wrote it to managers only', async () => {
		const saved = async (post: Record<string, unknown>, viewer: string, channel?: Record<string, unknown>) => {
			const e = env({}, viewer, channel && {});
			assert.equal((await call(e, viewer, 'POST', '/library/saved-posts', { postId: ID, channelId: CH })).status, 200);
			e.community_posts.store.set(KEY, JSON.stringify({ ...PUBLISHED, ...post }));
			if (channel) e.channels.store.set(CH, JSON.stringify({ id: CH, userId: 'owner', ...channel }));
			return (JSON.parse((await call(e, viewer, 'GET', '/library/saved-posts')).text) as { result: { items: { authorId?: string }[] } }).result.items;
		};
		for (const reader of ALLOWED['signed in']) {
			const viewer = READERS[reader]!;
			const manager = MANAGERS.includes(reader);
			assert.deepEqual((await saved({}, viewer)).map((p) => p.authorId), [manager ? 'author' : undefined], reader);
			for (const [state, post] of Object.entries(CLOSED)) assert.equal((await saved(post, viewer)).length, 0, `${state}, ${reader}`);
			for (const [state, post] of Object.entries(WAITING)) assert.equal((await saved(post, viewer)).length, manager ? 1 : 0, `${state}, ${reader}`);
			assert.equal((await saved({}, viewer, { isDeleted: true })).length, 0, reader);
		}
	});
});

describe('shared answers: the same for every reader', () => {
	const states = { ...CLOSED, ...WAITING };

	it('where a post lives (short links, the post page)', async () => {
		for (const [reader, viewer] of Object.entries(READERS)) {
			assert.equal((await call(env({}, viewer), viewer, 'GET', `/posts/${ID}`)).status, 200);
			const missing = await call(env(null, viewer), viewer, 'GET', `/posts/${ID}`);
			for (const [state, post] of Object.entries(states)) assert.deepEqual(await call(env(post, viewer), viewer, 'GET', `/posts/${ID}`), missing, `${state}, ${reader}`);
		}
	});

	it("a card post's image", async () => {
		const image = async (post: Record<string, unknown> | null, viewer: string | null) => {
			const e = { ...env(post && { ...post, designedCard: {} }, viewer), MEDIA_PRIVATE: { get: async () => ({ body: 'png' }) } };
			return call(e, viewer, 'GET', `/channels/${CH}/cards/${ID}/image`);
		};
		for (const [reader, viewer] of Object.entries(READERS)) {
			assert.equal((await image({}, viewer)).status, 200);
			for (const [state, post] of Object.entries(states)) assert.deepEqual(await image(post, viewer), await image(null, viewer), `${state}, ${reader}`);
		}
	});

	it('the post for its www page, and its place in the channel digest', async () => {
		const read = async (post: Record<string, unknown> | null) => {
			const res = await postsInternal.request(`/${CH}/${ID}`, {}, env(post, null) as never);
			return { status: res.status, text: await res.text() };
		};
		const live = async (post: Record<string, unknown>) =>
			((await (await postsInternal.request(`/${CH}`, {}, env(post, null) as never)).json()) as { posts: { live: boolean }[] }).posts[0].live;
		assert.equal((await read({})).status, 200);
		assert.equal(await live({}), true);
		for (const [state, post] of Object.entries(states)) {
			assert.deepEqual(await read(post), await read(null), state);
			assert.equal(await live(post), false, state);
		}
	});
});

describe('what stays open to report and review', () => {
	it('a report gets the same answer whatever state the post is in', async () => {
		for (const post of [{}, CLOSED.hidden, WAITING.draft, null]) {
			const got = await call(env(post, 'other'), 'other', 'POST', '/reports', { entityType: 'post', entityId: ID, reason: 'spam' });
			assert.equal(got.status, 200, got.text);
		}
	});

	it('the admin post list still has a hidden, held or scheduled post', async () => {
		for (const post of [CLOSED.hidden, ...Object.values(WAITING)]) {
			const { items } = await listPosts(env(post, null) as never, { channelId: CH });
			assert.deepEqual(items.map((p) => p.text), [PUBLISHED.content]);
		}
	});
});
