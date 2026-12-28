/** POST /internal/admin/comment-moderation: a reported comment is hidden, and only it. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import adminRouter from '../src/routers/admin.router';
import { moderatePostComment, moderateVideoComment } from '../src/lib/channelComments/moderation';
import { MemoryBucket, videoFixture } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';

function setup() {
	const env = {
		SEARCH_DB: new SqliteD1(),
		videos: new MemoryBucket({ v_1: videoFixture({ id: 'v_1', userId: 'usr_owner', channelId: 'ch_1', comments: [{ id: 'c_1', userId: 'usr_a', text: 'one', replies: [{ id: 'r_1', userId: 'usr_b', text: 'two' }] }, { id: 'c_2', userId: 'usr_c', text: 'three', status: 'held' }] } as never) }),
		community_posts: new MemoryBucket({
			'post-locations/p_1': { channelId: 'ch_1' },
			'posts/ch_1/p_1.json': { id: 'p_1', userId: 'usr_owner', channelId: 'ch_1', status: 'published', comments: 1 },
			'comments/p_1/top-level/pc_1.json': { id: 'pc_1', postId: 'p_1', userId: 'usr_a', content: 'four' },
		}),
	};
	const app = new Hono();
	app.route('/internal/admin', adminRouter as never);
	const hold = async (body: unknown) => {
		const res = await app.request('/internal/admin/comment-moderation', { method: 'POST', headers: { 'content-type': 'application/json', 'X-Admin-Actor': 'usr_mod' }, body: JSON.stringify(body) }, env as never);
		return { status: res.status, result: ((await res.json()) as any).result };
	};
	return { env, hold };
}

describe('hiding a reported comment', () => {
	it('on a video: held by moderation, nothing else on the video changes, and the channel cannot release it', async () => {
		const { env, hold } = setup();
		assert.deepEqual(await hold({ on: 'video', parentId: 'v_1', commentId: 'c_1' }), { status: 200, result: { found: true, changed: true } });
		const [first, second] = env.videos.read('v_1').comments;
		assert.deepEqual([first.status, first.heldBy, first.moderation.userId], ['held', 'moderation', 'usr_mod']);
		assert.equal(first.replies[0].status, undefined);
		assert.equal(second.heldBy, undefined);
		assert.ok(!env.videos.read('v_1').isHidden);
		assert.deepEqual(await hold({ on: 'video', parentId: 'v_1', commentId: 'c_1' }), { status: 200, result: { found: true, changed: false } });
		assert.deepEqual(await moderateVideoComment({ env: env as never }, 'v_1', 'c_1', 'approve', 'usr_owner'), { ok: false, error: 'held_by_moderation' });
	});

	it('a reply, and a comment its channel already held (the hold becomes the platform\'s)', async () => {
		const { env, hold } = setup();
		await hold({ on: 'video', parentId: 'v_1', commentId: 'r_1' });
		assert.equal(env.videos.read('v_1').comments[0].replies[0].heldBy, 'moderation');
		assert.equal(env.videos.read('v_1').comments[0].status, undefined);
		assert.deepEqual((await hold({ on: 'video', parentId: 'v_1', commentId: 'c_2' })).result, { found: true, changed: true });
		assert.equal(env.videos.read('v_1').comments[1].heldBy, 'moderation');
	});

	it('on a post: held, off the post\'s count once, and the channel cannot release it', async () => {
		const { env, hold } = setup();
		assert.deepEqual((await hold({ on: 'post', parentId: 'p_1', commentId: 'pc_1' })).result, { found: true, changed: true });
		const stored = env.community_posts.read('comments/p_1/top-level/pc_1.json');
		assert.deepEqual([stored.status, stored.heldBy], ['held', 'moderation']);
		assert.equal(env.community_posts.read('posts/ch_1/p_1.json').comments, 0);
		assert.deepEqual((await hold({ on: 'post', parentId: 'p_1', commentId: 'pc_1' })).result, { found: true, changed: false });
		assert.equal(env.community_posts.read('posts/ch_1/p_1.json').comments, 0);
		assert.deepEqual(await moderatePostComment({ env: env as never }, 'ch_1', 'p_1', 'pc_1', 'approve', 'usr_owner'), { ok: false, error: 'held_by_moderation' });
	});

	it('a channel\'s own hold is unchanged: it can still release it', async () => {
		const { env } = setup();
		await moderateVideoComment({ env: env as never }, 'v_1', 'c_1', 'hold', 'usr_owner');
		assert.equal(env.videos.read('v_1').comments[0].heldBy, undefined);
		assert.deepEqual(await moderateVideoComment({ env: env as never }, 'v_1', 'c_1', 'approve', 'usr_owner'), { ok: true, changed: true });
	});

	it('not there: found false; bad ids refused', async () => {
		const { hold } = setup();
		for (const body of [{ on: 'video', parentId: 'v_1', commentId: 'nope' }, { on: 'video', parentId: 'v_9', commentId: 'c_1' }, { on: 'post', parentId: 'p_9', commentId: 'pc_1' }, { on: 'post', parentId: 'p_1', commentId: 'c_1' }]) assert.deepEqual((await hold(body)).result, { found: false, changed: false });
		assert.equal((await hold({ on: 'video', parentId: '../x', commentId: 'c_1' })).status, 400);
		assert.equal((await hold({ on: 'channel', parentId: 'ch_1', commentId: 'c_1' })).status, 400);
	});
});

describe('showing a comment again that a moderator hid', () => {
	const shown = { status: 200, result: { found: true, changed: true, waiting: false } };

	it('on a post: public and counted again, once', async () => {
		const { env, hold } = setup();
		const body = { on: 'post', parentId: 'p_1', commentId: 'pc_1' };
		await hold(body);
		assert.equal(env.community_posts.read('posts/ch_1/p_1.json').comments, 0);
		assert.deepEqual(await hold({ ...body, hidden: false }), shown);
		const stored = env.community_posts.read('comments/p_1/top-level/pc_1.json');
		assert.deepEqual([stored.status, stored.heldBy, stored.moderation.action, stored.moderation.userId], [undefined, undefined, 'restore', 'usr_mod']);
		assert.equal(env.community_posts.read('posts/ch_1/p_1.json').comments, 1);
		assert.deepEqual((await hold({ ...body, hidden: false })).result, { found: true, changed: false, waiting: false });
		assert.equal(env.community_posts.read('posts/ch_1/p_1.json').comments, 1);
	});

	it('on a post: a reply, found by its id', async () => {
		const { env, hold } = setup();
		await env.community_posts.put('comments/p_1/replies/pc_1/pr_1.json', JSON.stringify({ id: 'pr_1', postId: 'p_1', parentCommentId: 'pc_1', userId: 'usr_b', content: 'five' }));
		await env.community_posts.put('comments/p_1/reply-parents/pr_1.json', JSON.stringify({ parentCommentId: 'pc_1' }));
		const body = { on: 'post', parentId: 'p_1', commentId: 'pr_1' };
		await hold(body);
		assert.equal(env.community_posts.read('comments/p_1/replies/pc_1/pr_1.json').heldBy, 'moderation');
		assert.deepEqual(await hold({ ...body, hidden: false }), shown);
		assert.equal(env.community_posts.read('comments/p_1/replies/pc_1/pr_1.json').status, undefined);
	});

	it('one that waited for its channel waits again, uncounted, and the channel can approve it', async () => {
		const { env, hold } = setup();
		await env.community_posts.put('comments/p_1/top-level/pc_2.json', JSON.stringify({ id: 'pc_2', postId: 'p_1', userId: 'usr_a', content: 'six', status: 'held' }));
		const body = { on: 'post', parentId: 'p_1', commentId: 'pc_2' };
		await hold(body);
		assert.deepEqual((await hold({ ...body, hidden: false })).result, { found: true, changed: true, waiting: true });
		const stored = env.community_posts.read('comments/p_1/top-level/pc_2.json');
		assert.deepEqual([stored.status, stored.heldBy], ['held', undefined]);
		assert.equal(env.community_posts.read('posts/ch_1/p_1.json').comments, 1);
		assert.deepEqual(await moderatePostComment({ env: env as never }, 'ch_1', 'p_1', 'pc_2', 'approve', 'usr_owner'), { ok: true, changed: true });
	});

	it('one hidden before its first approval, in a record that does not say so, still waits for its channel', async () => {
		const { env, hold } = setup();
		await env.community_posts.put('comments/p_1/top-level/pc_4.json', JSON.stringify({ id: 'pc_4', postId: 'p_1', userId: 'usr_a', content: 'eight', status: 'held', heldBy: 'moderation', waiting: { authorName: 'A' } }));
		assert.deepEqual((await hold({ on: 'post', parentId: 'p_1', commentId: 'pc_4', hidden: false })).result, { found: true, changed: true, waiting: true });
		assert.deepEqual([env.community_posts.read('comments/p_1/top-level/pc_4.json').status, env.community_posts.read('posts/ch_1/p_1.json').comments], ['held', 1]);
	});

	it('on a video: public again; one its channel held waits again', async () => {
		const { env, hold } = setup();
		for (const commentId of ['c_1', 'r_1', 'c_2']) await hold({ on: 'video', parentId: 'v_1', commentId });
		assert.deepEqual(await hold({ on: 'video', parentId: 'v_1', commentId: 'c_1', hidden: false }), shown);
		assert.deepEqual(await hold({ on: 'video', parentId: 'v_1', commentId: 'r_1', hidden: false }), shown);
		assert.deepEqual((await hold({ on: 'video', parentId: 'v_1', commentId: 'c_2', hidden: false })).result, { found: true, changed: true, waiting: true });
		const [first, second] = env.videos.read('v_1').comments;
		assert.deepEqual([first.status, first.replies[0].status, second.status, second.heldBy], [undefined, undefined, 'held', undefined]);
	});

	it("leaves the channel's own hold and removal, and what is deleted, as they are", async () => {
		const { env, hold } = setup();
		assert.deepEqual((await hold({ on: 'video', parentId: 'v_1', commentId: 'c_2', hidden: false })).result, { found: true, changed: false, waiting: true });
		assert.equal(env.videos.read('v_1').comments[1].status, 'held');
		await moderatePostComment({ env: env as never }, 'ch_1', 'p_1', 'pc_1', 'remove', 'usr_owner');
		assert.equal((await hold({ on: 'post', parentId: 'p_1', commentId: 'pc_1', hidden: false })).result.changed, false);
		assert.equal(env.community_posts.read('comments/p_1/top-level/pc_1.json').removedBy, 'channel');
		await env.community_posts.put('comments/p_1/top-level/pc_3.json', JSON.stringify({ id: 'pc_3', postId: 'p_1', userId: 'usr_a', content: 'seven', status: 'held', heldBy: 'moderation', deletedAt: '2026-12-01T00:00:00Z' }));
		assert.deepEqual((await hold({ on: 'post', parentId: 'p_1', commentId: 'pc_3', hidden: false })).result, { found: false, changed: false });
		assert.equal(env.community_posts.read('comments/p_1/top-level/pc_3.json').heldBy, 'moderation');
	});

	it('the channel cannot lift the hold with its own restore', async () => {
		const { env, hold } = setup();
		await hold({ on: 'post', parentId: 'p_1', commentId: 'pc_1' });
		assert.deepEqual(await moderatePostComment({ env: env as never }, 'ch_1', 'p_1', 'pc_1', 'restore', 'usr_owner'), { ok: false, error: 'not_removed' });
	});
});
