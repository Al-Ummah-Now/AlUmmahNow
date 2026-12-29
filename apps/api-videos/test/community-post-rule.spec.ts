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
import { CreateCommunityPost } from '../src/endpoints/community/create-post';
import { CardImage } from '../src/endpoints/community/cards';
import { SavedPostAdd, SavedPostsList } from '../src/endpoints/library/liked';
import { ReportCreate } from '../src/endpoints/moderation/reportCreate';
import postsInternal from '../src/routers/posts-internal.router';
import { listPosts } from '../src/lib/admin/service';
import { canOpenPost, isPostPublic } from '../src/lib/community-posts';
import { subscribe, unsubscribe } from '../src/lib/subscription-store';
import { loadSocialContent } from '../src/lib/social/content';
import { MemoryBucket, MemoryQueue, buildApp } from './helpers';
import { createSqliteD1 } from './sqlite-d1';

const NOW = '2026-01-01T00:00:00.000Z';
const CH = 'ch';
const ID = '7b0c2f0e-7c0c-4a51-9f0e-0a1b2c3d4e5f';
const KEY = `posts/${CH}/${ID}.json`;
const ROOT = `/channels/${CH}/posts/${ID}`;
const COMMENT = `${ROOT}/comments/c1`;

/** The author wrote the post and has since left the channel; the owner and the editor manage its posts; the moderators only its comments.
 * The subscriber and one moderator subscribe to the channel; the former subscriber did until a moment ago.
 */
const READERS = {
	'signed out': null, 'another viewer': 'other', 'the author': 'author', 'a former subscriber': 'former', 'a subscriber': 'sub',
	'a comment moderator': 'mod', 'a subscribed comment moderator': 'submod', 'the channel owner': 'owner', 'an editor': 'editor',
} as const;
type Reader = keyof typeof READERS;
const MANAGERS: Reader[] = ['the channel owner', 'an editor'];
/** Those who open a post for subscribers without managing it: comment moderators need no subscription. */
const MODERATORS: Reader[] = ['a comment moderator', 'a subscribed comment moderator'];
const SUBSCRIBERS: Reader[] = ['a subscriber', ...MODERATORS];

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
/** Published, for some readers only */
const AUDIENCES: Array<[state: string, post: Record<string, unknown>, open: Reader[]]> = [
	['for subscribers', { visibility: 'subscribers' }, [...SUBSCRIBERS, ...MANAGERS]],
	['stored for members', { visibility: 'members' }, MANAGERS],
	['an audience we do not know', { visibility: 'friends' }, MANAGERS],
	['hidden, for subscribers', { visibility: 'subscribers', isHidden: true }, []],
	['scheduled, for subscribers', { visibility: 'subscribers', ...WAITING.scheduled }, MANAGERS],
];

/** The subscriptions, and how many times an answer looked them up. */
async function subscriptions() {
	const db = createSqliteD1();
	for (const userId of ['sub', 'submod', 'former']) await subscribe(db, { id: CH }, { userId, channelId: `${userId}-channel` });
	// Another channel's subscriber is not this one's
	await subscribe(db, { id: 'elsewhere' }, { userId: 'other' });
	await unsubscribe(db, { id: CH }, { userId: 'former', channelId: 'former-channel' });
	const lookups = { count: 0 };
	return {
		lookups,
		db: new Proxy(db, {
			get(target, key) {
				if (key === 'prepare') return (sql: string) => { if (/FROM channel_subscriptions/.test(sql)) lookups.count++; return target.prepare(sql); };
				const value = Reflect.get(target, key);
				return typeof value === 'function' ? value.bind(target) : value;
			},
		}),
	};
}
type Subscriptions = Awaited<ReturnType<typeof subscriptions>>;

function env(post: Record<string, unknown> | null, viewer: string | null, channel: Record<string, unknown> = {}, subs?: Subscriptions) {
	const comment = { id: 'c1', postId: ID, channelId: viewer ?? 'x', userId: viewer ?? 'x', content: 'A comment', userDisplayName: 'N', likes: 0, repliesCount: 0, createdAt: NOW };
	return {
		community_posts: new MemoryBucket({
			...(post ? { [KEY]: { ...PUBLISHED, ...post } } : {}),
			[`posts/${CH}/index.json`]: { postIds: [ID], lastUpdated: NOW },
			[`post-locations/${ID}`]: { channelId: CH },
			[`comments/${ID}/top-level/c1.json`]: comment,
			[`comments/${ID}/top-level/index.json`]: { postId: ID, commentIds: ['c1'] },
		}),
		channels: new MemoryBucket({
			[CH]: { id: CH, userId: 'owner', name: 'Channel', members: [{ userId: 'editor', role: 'editor' }, { userId: 'mod', role: 'moderator' }, { userId: 'submod', role: 'moderator' }], ...channel },
		}),
		profiles: new MemoryBucket(),
		reports: new MemoryBucket(),
		queue: new MemoryQueue(),
		NOTIFICATIONS_DB: subs?.db ?? createSqliteD1(),
		SEARCH_DB: undefined,
	};
}

function app(viewer: string | null) {
	return buildApp((r) => {
		r.get('/channels/:channelId/posts', ListCommunityPosts);
		r.post('/channels/:channelId/posts', CreateCommunityPost);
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
	'comment moderators': ['a comment moderator', 'a subscribed comment moderator', 'the channel owner'],
	'post managers': MANAGERS,
};

for (const [name, access, method, path, body] of ENDPOINTS) {
	describe(`${name}: ${method} ${path.replace(ID, ':postId')}`, () => {
		const refused = async (reader: Reader, state: string, post: Record<string, unknown>, channel: Record<string, unknown> = {}, subs?: Subscriptions) => {
			const viewer = READERS[reader];
			const e = env(post, viewer, channel, subs);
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

		it('a post for some readers only is not found for the rest, on one subscription lookup at most', async () => {
			for (const [state, post, open] of AUDIENCES) {
				for (const reader of ALLOWED[access]) {
					const subs = await subscriptions();
					subs.lookups.count = 0;
					if (open.includes(reader)) {
						const viewer = READERS[reader];
						const got = await call(env(post, viewer, {}, subs), viewer, method, path, body);
						assert.ok(got.status < 300 || (name === 'restore a comment' && got.status === 409) || (post.status && got.status !== 404), `${state}, ${reader}: ${got.status} ${got.text}`);
					} else await refused(reader, state, post, {}, subs);
					// Asked only of a signed-in reader with no role that opens it, about a post that turns on it
					const asked = state === 'for subscribers' && READERS[reader] !== null && ![...MANAGERS, ...MODERATORS].includes(reader);
					assert.equal(subs.lookups.count, asked ? 1 : 0, `${state}, ${reader}: lookups`);
				}
			}
		});

		it('a public post never asks about subscriptions', async () => {
			for (const reader of ALLOWED[access]) {
				const subs = await subscriptions();
				subs.lookups.count = 0;
				await call(env({}, READERS[reader], {}, subs), READERS[reader], method, path, body);
				assert.equal(subs.lookups.count, 0, reader);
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

describe('reads of many posts, for subscribers', () => {
	const at = (channelId: string, id: string) => `posts/${channelId}/${id}.json`;
	const listed = (text: string) => (JSON.parse(text) as { posts: { id: string }[] }).posts.map((p) => p.id);

	it("a page of the channel's posts leaves out those its reader may not open, on one lookup", async () => {
		for (const [reader, viewer] of Object.entries(READERS)) {
			const subs = await subscriptions();
			const e = env({}, viewer, {}, subs);
			for (const [id, visibility] of [['s1', 'subscribers'], ['s2', 'subscribers'], ['m1', 'members']]) e.community_posts.store.set(at(CH, id), JSON.stringify({ ...PUBLISHED, id, visibility }));
			e.community_posts.store.set(`posts/${CH}/index.json`, JSON.stringify({ postIds: [ID, 's1', 's2', 'm1'], lastUpdated: NOW }));
			subs.lookups.count = 0;
			const got = await call(e, viewer, 'GET', `/channels/${CH}/posts`);
			const manager = MANAGERS.includes(reader as Reader);
			const expected = manager ? [ID, 's1', 's2', 'm1'] : SUBSCRIBERS.includes(reader as Reader) ? [ID, 's1', 's2'] : [ID];
			assert.deepEqual(listed(got.text).sort(), expected.sort(), reader);
			assert.equal(subs.lookups.count, viewer && !manager && !MODERATORS.includes(reader as Reader) ? 1 : 0, reader);
			if (viewer) assert.equal(got.cache, 'private, no-store');
		}
	});

	it('saved posts of several channels take one lookup, and a subscription that ended closes its posts', async () => {
		const subs = await subscriptions();
		const e = env({ visibility: 'subscribers' }, 'sub', {}, subs);
		await subscribe(subs.db, { id: 'ch2' }, { userId: 'sub' });
		e.channels.store.set('ch2', JSON.stringify({ id: 'ch2', userId: 'owner2' }));
		e.community_posts.store.set(at('ch2', 'p2'), JSON.stringify({ ...PUBLISHED, id: 'p2', channelId: 'ch2', visibility: 'subscribers' }));
		for (const [postId, channelId] of [[ID, CH], ['p2', 'ch2']]) assert.equal((await call(e, 'sub', 'POST', '/library/saved-posts', { postId, channelId })).status, 200);
		const saved = async () => {
			subs.lookups.count = 0;
			const { result } = JSON.parse((await call(e, 'sub', 'GET', '/library/saved-posts')).text) as { result: { items: { id: string }[] } };
			assert.equal(subs.lookups.count, 1);
			return result.items.map((p) => p.id).sort();
		};
		assert.deepEqual(await saved(), [ID, 'p2'].sort());
		await unsubscribe(subs.db, { id: 'ch2' }, { userId: 'sub' });
		assert.deepEqual(await saved(), [ID]);
	});

	it('without the subscriptions database a post for subscribers opens to those who manage it only', async () => {
		for (const reader of ['a subscriber', 'the channel owner'] as const) {
			const got = await call({ ...env({ visibility: 'subscribers' }, READERS[reader]), NOTIFICATIONS_DB: undefined } as never, READERS[reader], 'GET', ROOT);
			assert.equal(got.status, reader === 'a subscriber' ? 404 : 200, reader);
		}
	});
});

describe('the audience of a post', () => {
	const create = (body: Record<string, unknown>) => call(env(null, 'owner'), 'owner', 'POST', `/channels/${CH}/posts`, { type: 'text', content: 'Hello', ...body });
	const refusal = { error: 'Posts for members are not available. Choose public or subscribers', code: 'visibility_unavailable', field: 'visibility' };
	const stored = (e: ReturnType<typeof env>) => JSON.parse(String(e.community_posts.store.get(KEY))) as { visibility?: string; content: string };

	it('members is refused on a new post, and nothing is stored', async () => {
		const e = env(null, 'owner');
		const before = JSON.stringify([...e.community_posts.store]);
		const got = await call(e, 'owner', 'POST', `/channels/${CH}/posts`, { type: 'text', content: 'Hello', visibility: 'members' });
		assert.equal(got.status, 400);
		assert.deepEqual(JSON.parse(got.text), refusal);
		assert.equal(JSON.stringify([...e.community_posts.store]), before);
		assert.equal((await create({ visibility: 'friends' })).status, 400);
	});

	it('public, subscribers and no choice are stored', async () => {
		for (const [visibility, expected] of [['public', 'public'], ['subscribers', 'subscribers'], [undefined, 'public']]) {
			const got = await create({ visibility });
			assert.equal(got.status, 200, got.text);
			assert.equal((JSON.parse(got.text) as { post: { visibility: string } }).post.visibility, expected);
		}
	});

	it('a post cannot be changed to members', async () => {
		for (const visibility of ['public', 'subscribers']) {
			const e = env({ visibility }, 'owner');
			const got = await call(e, 'owner', 'PUT', ROOT, { visibility: 'members', content: 'Changed' });
			assert.equal(got.status, 400);
			assert.deepEqual(JSON.parse(got.text), refusal);
			assert.deepEqual([stored(e).visibility, stored(e).content], [visibility, PUBLISHED.content]);
		}
	});

	it('a stored members post can still be edited and given an audience, with votes in its poll too', async () => {
		const poll = { ...PUBLISHED.poll, totalVotes: 3 };
		for (const [body, visibility] of [
			[{ commentsEnabled: false }, 'members'],
			[{ commentsEnabled: false, visibility: 'members' }, 'members'],
			// Studio sends the text it was given back with the new audience
			[{ content: PUBLISHED.content, visibility: 'subscribers' }, 'subscribers'],
			[{ content: PUBLISHED.content, visibility: 'public' }, 'public'],
		] as const) {
			const e = env({ visibility: 'members', poll }, 'owner');
			const got = await call(e, 'owner', 'PUT', ROOT, body);
			assert.equal(got.status, 200, got.text);
			assert.equal(stored(e).visibility, visibility);
		}
		const changed = await call(env({ poll }, 'owner'), 'owner', 'PUT', ROOT, { content: 'Another question' });
		assert.equal(changed.status, 400);
	});

	it('a post with no stored audience is public', () => {
		for (const visibility of [undefined, null, '', 'public']) assert.equal(isPostPublic({ status: 'published', visibility } as never), true, String(visibility));
		assert.equal(canOpenPost({ status: 'published', visibility: 'subscribers' } as never, { manager: false, channelDeleted: false }), false);
	});
});

describe("where a post lives (short links, the post's own page)", () => {
	const PATH = `/posts/${ID}`;
	const located = { id: ID, channelId: CH };
	const every = Object.entries(READERS) as Array<[Reader, string | null]>;

	it('a public post: one shared answer for everyone, with no lookup', async () => {
		for (const [reader, viewer] of every) {
			const subs = await subscriptions();
			subs.lookups.count = 0;
			const got = await call(env({}, viewer, {}, subs), viewer, 'GET', PATH);
			assert.deepEqual([got.status, got.cache, JSON.parse(got.text)], [200, 'public, max-age=60', located], reader);
			assert.equal(subs.lookups.count, 0);
		}
	});

	it('any other post: its channel for who may open it, not cached; for the rest the answer of a missing post', async () => {
		const states: Array<[string, Record<string, unknown>, Reader[]]> = [
			...AUDIENCES,
			...Object.entries(CLOSED).map(([state, post]) => [state, post, []] as [string, Record<string, unknown>, Reader[]]),
			...Object.entries(WAITING).map(([state, post]) => [state, post, MANAGERS] as [string, Record<string, unknown>, Reader[]]),
			['scheduled for a time that has passed', { status: 'scheduled', scheduledAt: NOW }, MANAGERS],
		];
		for (const [state, post, open] of states) {
			for (const [reader, viewer] of every) {
				const subs = await subscriptions();
				subs.lookups.count = 0;
				const got = await call(env(post, viewer, {}, subs), viewer, 'GET', PATH);
				if (open.includes(reader)) assert.deepEqual([got.status, got.cache, JSON.parse(got.text)], [200, 'private, no-store', located], `${state}, ${reader}`);
				else assert.deepEqual(got, await call(env(null, viewer), viewer, 'GET', PATH), `${state}, ${reader}`);
				assert.ok(subs.lookups.count <= 1, `${state}, ${reader}: lookups`);
			}
		}
	});

	it('a cache in front of the API never holds a post for subscribers, whoever asked first', async (t) => {
		// The Cache API as a Worker sees it, and an edge that keeps every answer that says it may be shared, by URL
		const stored: string[] = [];
		const previous = Object.getOwnPropertyDescriptor(globalThis, 'caches');
		Object.defineProperty(globalThis, 'caches', { configurable: true, value: { default: { match: async () => undefined, delete: async () => false, put: async (key: Request | string) => { stored.push(typeof key === 'string' ? key : key.url); } } } });
		t.after(() => { if (previous) Object.defineProperty(globalThis, 'caches', previous); else delete (globalThis as { caches?: unknown }).caches; });
		const edge = new Map<string, Awaited<ReturnType<typeof call>>>();
		const throughEdge = async (post: Record<string, unknown>, viewer: string | null, path: string) => {
			const hit = edge.get(path);
			if (hit) return hit;
			const got = await call(env(post, viewer, {}, await subscriptions()), viewer, 'GET', path);
			if (got.status === 200 && !/private|no-store/.test(got.cache ?? '')) edge.set(path, got);
			return got;
		};
		const post = { visibility: 'subscribers' };
		for (const path of [PATH, ROOT]) {
			for (const reader of ['a subscriber', 'a comment moderator', 'the channel owner'] as const) assert.equal((await throughEdge(post, READERS[reader], path)).status, 200, `${reader} ${path}`);
			for (const reader of ['signed out', 'another viewer', 'a former subscriber'] as const) assert.equal((await throughEdge(post, READERS[reader], path)).status, 404, `${reader} ${path}`);
		}
		const list = `/channels/${CH}/posts`;
		assert.match((await throughEdge(post, 'sub', list)).text, /Words of the post/);
		assert.doesNotMatch((await throughEdge(post, null, list)).text, /Words of the post/);
		assert.deepEqual([...edge.values()].filter((kept) => kept.text.includes(ID)), []);
		assert.deepEqual(stored, [], 'nothing put in the Cache API');
		// The same edge does keep a public post's place
		await throughEdge({}, 'sub', PATH);
		assert.equal(edge.has(PATH), true);
	});
});

describe('shared answers: the same for every reader', () => {
	const states = { ...CLOSED, ...WAITING, ...Object.fromEntries(AUDIENCES.map(([state, post]) => [state, post])) };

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

	it('a post announced on social networks', async () => {
		const announced = async (post: Record<string, unknown>) => loadSocialContent(env(post, null) as never, CH, 'post', ID, { playable: false });
		assert.ok(await announced({}));
		// Its link preview: the picture's share card on the site
		const picture = 'https://images.alummahnow.net/community-posts/ch/a.jpg';
		assert.match((await announced({ images: [{ url: picture }] }))!.shareCardUrl!.en, new RegExp(`/og/i/${Buffer.from(picture).toString('base64url')}\\.jpg$`));
		for (const [state, post] of Object.entries(states)) if (!/^(scheduled|hidden and)/.test(state)) assert.equal(await announced(post), null, state);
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
