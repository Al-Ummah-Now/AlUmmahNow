/**
 * Site-wide comment approval (shared-types platform-limits.ts COMMENT_APPROVAL_KEY): while on, every new
 * comment and reply on every channel's videos and posts waits for that channel, without a word written to a
 * video's own setting. Real endpoints over in-memory R2 and SQLite D1, R2 writes through the search sync.
 */
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { COMMENT_APPROVAL_KEY, effectiveCommentSetting, forgetFeatureSwitches, MessageType, PLATFORM_LIMITS_CACHE_MS, writeFeatureSwitch } from '@al-ummah/shared-types';
import { withSearchSync } from '../src/lib/search/sync';
import { clearPlatformLimitsCache, commentApprovalRequired, readCommentApprovalView, saveCommentApproval } from '../src/lib/platform/limits';
import { createPlatformLimitsInternalRouter } from '../src/endpoints/platform/platformLimitsInternal';
import { CommentApprove } from '../src/endpoints/video/commentApprove';
import { CommentCreate } from '../src/endpoints/video/commentCreate';
import { CommentList } from '../src/endpoints/video/commentList';
import { CommentRepliesList } from '../src/endpoints/video/commentRepliesList';
import { VideoFetch } from '../src/endpoints/video/videoFetch';
import { VideoUpdate } from '../src/endpoints/video/videoUpdate';
import { PlaylistFetch } from '../src/endpoints/playlist/playlistFetch';
import { ChannelContentList } from '../src/endpoints/channel/channelContent';
import { ChannelCommentsBulk, ChannelCommentsList } from '../src/endpoints/channel/channelComments';
import { CreatePostComment } from '../src/endpoints/community/post-comment-create';
import { DeletePostComment } from '../src/endpoints/community/post-comment-delete';
import { UpdatePostComment } from '../src/endpoints/community/post-comment-update';
import { ListPostComments } from '../src/endpoints/community/post-comments-list';
import { ListPostCommentReplies } from '../src/endpoints/community/post-comment-replies-list';
import { ApprovePostComment, HoldPostComment, RestorePostComment } from '../src/endpoints/community/post-comment-moderation';
import { getVideosByIds, populateSection } from '../src/lib/channelSectionPopulator';
import { purgePostComment } from '../src/lib/channelComments/jobs';
import { MemoryBucket, MemoryQueue, buildApp, videoFixture } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';
import { createSqliteD1 } from './sqlite-d1';

const CH = 'ch';
const OWNER = 'owner';
const POSTS = `/api/community/channels/${CH}/posts/p1/comments`;
const VIDEO = '/api/videos/v1/comments';
const realFetch = globalThis.fetch;
const DATE = '2026-11-01T00:00:00.000Z';
const member = (userId: string, role: string) => ({ userId, role, addedBy: OWNER, addedAt: DATE });

function routes(r: any) {
	r.get('/api/videos/:id', VideoFetch);
	r.put('/api/videos/:id', VideoUpdate);
	r.get('/api/videos/:id/comments', CommentList);
	r.get('/api/videos/:id/comments/:cid/replies', CommentRepliesList);
	r.post('/api/videos/:id/comments', CommentCreate);
	r.post('/api/videos/:id/comments/:cid/approve', CommentApprove);
	r.get('/api/playlists/:id', PlaylistFetch);
	r.get('/api/channels/:id/content', ChannelContentList);
	r.get('/api/channels/:id/comments', ChannelCommentsList);
	r.post('/api/channels/:id/comments/bulk', ChannelCommentsBulk);
	const base = '/api/community/channels/:channelId/posts/:postId/comments';
	r.get(base, ListPostComments);
	r.post(base, CreatePostComment);
	r.put(`${base}/:commentId`, UpdatePostComment);
	r.delete(`${base}/:commentId`, DeletePostComment);
	r.get(`${base}/:commentId/replies`, ListPostCommentReplies);
	r.post(`${base}/:commentId/approve`, ApprovePostComment);
	r.post(`${base}/:commentId/hold`, HoldPostComment);
	r.post(`${base}/:commentId/restore`, RestorePostComment);
}

/** Everything sent to the realtime server by the test in hand. */
let sent: any[] = [];
beforeEach(() => {
	clearPlatformLimitsCache();
	forgetFeatureSwitches();
	sent = [];
	globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
		if (String(url).endsWith('/broadcast')) sent.push(JSON.parse(String(init?.body)));
		return new Response('{}', { status: 200 });
	}) as typeof fetch;
});
afterEach(() => {
	globalThis.fetch = realFetch;
	clearPlatformLimitsCache();
});

async function setup(on: boolean, video: Record<string, unknown> = {}) {
	const pending: Promise<unknown>[] = [];
	const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p) };
	const db = new SqliteD1();
	const raw = {
		SEARCH_DB: db,
		NOTIFICATIONS_DB: createSqliteD1(),
		global_settings: new MemoryBucket(),
		videos: new MemoryBucket(),
		channels: new MemoryBucket({
			[CH]: { id: CH, userId: OWNER, name: 'Channel', members: [member('ali', 'admin'), member('sara', 'editor'), member('mod', 'moderator')] },
			'u1-ch': { id: 'u1-ch', userId: 'u1', name: 'User One', nameLocalized: { ar: 'الأول' } },
		}),
		profiles: new MemoryBucket(Object.fromEntries(['u1', 'u2', 'mod', OWNER].map((id) => [id, { id, displayName: `Name ${id}` }]))),
		community_posts: new MemoryBucket({
			[`posts/${CH}/p1.json`]: { id: 'p1', channelId: CH, userId: OWNER, type: 'text', content: 'Post', status: 'published', visibility: 'public', commentsEnabled: true, likes: 0, comments: 0, views: 0, createdAt: DATE, updatedAt: DATE },
		}),
		playlists: new MemoryBucket({ pl: { id: 'pl', userId: OWNER, channelId: CH, title: 'List', isPublic: true, videos: ['v1'], dateCreated: DATE, dateModified: DATE } }),
		queue: new MemoryQueue(),
		WEBSOCKET_URL: 'https://ws.test',
		INTERNAL_API_KEY: 'k',
	};
	const env = withSearchSync(raw as never, ctx) as unknown as typeof raw;
	const flush = async () => {
		while (pending.length) await Promise.all(pending.splice(0));
		// Background work without an execution context (buildApp) settles on its own
		for (let i = 0; i < 4; i++) await new Promise((done) => setImmediate(done));
	};
	await env.videos.put('v1', JSON.stringify(videoFixture({ id: 'v1', userId: OWNER, channelId: CH, title: 'Tafsir', comments: [], ...video })));
	await flush();
	const turn = async (required: boolean) => void (await saveCommentApproval(raw as never, required, 'admin'));
	if (on) await turn(true);
	const call = async (userId: string | null, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
		const res = await buildApp(routes, userId ? { userId } : null).request(
			path,
			{ method, headers: { 'Content-Type': 'application/json', ...headers }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) },
			env as never,
		);
		await flush();
		return { status: res.status, body: (await res.json()) as any };
	};
	const say = async (userId: string, on: 'video' | 'post', text: string, parentCommentId?: string, headers: Record<string, string> = {}) => {
		const extra = parentCommentId ? { parentCommentId } : {};
		const res = on === 'video' ? await call(userId, 'POST', VIDEO, { text, ...extra }, headers) : await call(userId, 'POST', POSTS, { content: text, ...extra }, headers);
		assert.ok(res.status < 300, JSON.stringify(res.body));
		return on === 'video' ? res.body.result.comment : res.body.comment;
	};
	const listed = async (userId: string | null, on: 'video' | 'post') => {
		const res = await call(userId, 'GET', on === 'video' ? VIDEO : POSTS);
		return (on === 'video' ? res.body.result.comments : res.body.comments) as any[];
	};
	const events = (type: string) => raw.queue.messages.filter((m: any) => m.type === type) as any[];
	const notices = (key: string) => events(MessageType.NotificationCreate).filter((m) => m.payload.notificationKey === key).map((m) => m.payload);
	const post = () => raw.community_posts.read(`posts/${CH}/p1.json`);
	const top = (id: string) => raw.community_posts.read(`comments/p1/top-level/${id}.json`);
	const video1 = () => raw.videos.read('v1');
	return { raw, env, call, say, listed, events, notices, post, top, video: video1, turn, approve: (id: string, who = OWNER) => call(who, 'POST', `${POSTS}/${id}/approve`) };
}

describe('the strictest setting wins', () => {
	it('on becomes held, held stays held, off stays off', () => {
		for (const [own, result] of [['on', 'held'], ['held', 'held'], ['off', 'off']]) assert.equal(effectiveCommentSetting(own, true), result);
		for (const own of ['on', 'held', 'off']) assert.equal(effectiveCommentSetting(own, false), own);
	});

	it('on a video, for comments and replies', async () => {
		for (const [own, on, status] of [['on', false, undefined], ['on', true, 'held'], ['held', false, 'held'], ['held', true, 'held']] as const) {
			const s = await setup(on, { commentSettings: own, comments: [] });
			const first = await s.say('u1', 'video', 'Salam');
			assert.equal(first.isHeld, status === 'held', `${own}, switch ${on}`);
			assert.equal(s.video().comments[0].status, status);
			assert.equal(s.video().comments[0].heldBy, undefined, 'the channel may approve it');
			await s.say('u1', 'video', 'And a reply', first.id);
			assert.equal(s.video().comments[0].replies[0].status, status);
			const seen = await s.listed('u2', 'video');
			assert.equal(seen.length, status ? 0 : 1);
		}
		for (const video of [{ commentSettings: 'off' }, { madeForKids: true, commentSettings: 'on' }]) {
			const s = await setup(true, video);
			if (video.madeForKids) await writeFeatureSwitch(s.raw as never, { key: 'ageRules', enabled: true, expectedVersion: 0, actorId: 'usr_a', currentStored: false });
			forgetFeatureSwitches();
			const refused = await s.call('u1', 'POST', VIDEO, { text: 'Salam' });
			assert.equal(refused.status, 403);
			assert.equal(refused.body.error, 'comments_disabled');
			assert.equal((await s.call('u1', 'GET', VIDEO)).body.result.commentSettings, 'off');
		}
	});

	it('the owner alone is exempt, on videos and on posts; a moderator of the channel waits', async () => {
		const s = await setup(true, { commentSettings: 'on' });
		for (const on of ['video', 'post'] as const) {
			assert.ok(!(await s.say(OWNER, on, 'Mine')).isHeld, `owner on a ${on}`);
			for (const who of ['ali', 'sara', 'mod', 'u1']) assert.equal((await s.say(who, on, 'Hello')).isHeld, true, `${who} on a ${on}`);
			assert.equal((await s.listed(null, on)).length, 1);
		}
		assert.equal(s.post().comments, 1);
	});
});

describe('turning it on and off', () => {
	it('changes no video, keeps public comments public, and waiting ones waiting', async () => {
		const s = await setup(false, { commentSettings: 'on' });
		await s.say('u1', 'video', 'Before');
		await s.say('u1', 'post', 'Before');
		const own = () => { const { comments: _c, dateModified: _d, ...rest } = s.video(); return rest; };
		const before = own();
		await s.turn(true);
		await s.say('u1', 'video', 'During');
		await s.say('u1', 'post', 'During');
		assert.deepEqual([(await s.listed(null, 'video')).length, (await s.listed(null, 'post')).length, s.post().comments], [1, 1, 1]);
		await s.turn(false);
		await s.say('u1', 'video', 'After');
		await s.say('u1', 'post', 'After');
		assert.deepEqual((await s.listed(null, 'video')).map((c) => c.text).sort(), ['After', 'Before']);
		assert.deepEqual((await s.listed(null, 'post')).map((c) => c.content).sort(), ['After', 'Before']);
		assert.deepEqual(own(), before);
		assert.equal(s.video().commentSettings, 'on');
	});

	it('viewers get what applies; those who edit the video get and keep its own setting', async () => {
		const s = await setup(true, { commentSettings: 'on' });
		const setting = async (who: string | null, path: string) => (await s.call(who, 'GET', path)).body;
		assert.equal((await setting('u1', VIDEO)).result.commentSettings, 'held');
		assert.equal((await setting(null, '/api/videos/v1')).commentSettings, 'held');
		assert.equal((await setting('u1', '/api/videos/v1')).commentSettings, 'held');
		assert.equal((await setting(null, '/api/playlists/pl?includeVideos=true')).videoItems[0].commentSettings, 'held');
		const section = await populateSection({ id: 's', channelId: CH, type: 'featured_videos', videoIds: ['v1'] } as never, s.raw, s.raw.channels.read(CH));
		assert.equal((section.content.videos as any[])[0].commentSettings, 'held');
		assert.equal((await getVideosByIds(['v1'], s.raw)).length, 1);

		for (const who of [OWNER, 'ali', 'sara']) {
			assert.equal((await setting(who, '/api/videos/v1')).commentSettings, 'on', `${who} opens it`);
			assert.equal((await setting(who, '/api/videos/v1?for=edit')).commentSettings, 'on', `${who} edits it`);
		}
		const content = await setting(OWNER, `/api/channels/${CH}/content`);
		assert.equal((content.result ?? content).items[0].commentSettings, 'on');

		// What the edit screen saves is what it was given
		const { commentSettings } = await setting(OWNER, '/api/videos/v1?for=edit');
		const saved = await s.call(OWNER, 'PUT', '/api/videos/v1', { title: 'Renamed', commentSettings }, { channelId: CH });
		assert.equal(saved.status, 200, JSON.stringify(saved.body));
		assert.equal(s.video().commentSettings, 'on');
		await s.turn(false);
		assert.equal((await setting(null, '/api/videos/v1')).commentSettings, 'on');
		assert.ok(!(await s.say('u1', 'video', 'Salam')).isHeld);
	});
});

describe('a switch that cannot be read', () => {
	const broken = { global_settings: { get: async () => { throw new Error('R2 down'); } } };

	it('holds the comment instead of losing or showing it, and reads again next time', async () => {
		const s = await setup(false, { commentSettings: 'on' });
		clearPlatformLimitsCache();
		const get = s.raw.global_settings.get.bind(s.raw.global_settings);
		s.raw.global_settings.get = (async () => { throw new Error('R2 down'); }) as never;
		for (const on of ['video', 'post'] as const) {
			assert.equal((await s.say('u1', on, 'Kept')).isHeld, true);
			assert.equal((await s.listed(null, on)).length, 0);
			assert.equal((await s.listed('u1', on)).length, 1);
		}
		s.raw.global_settings.get = get as never;
		assert.ok(!(await s.say('u1', 'video', 'Shown')).isHeld);
	});

	it('counts as on when it is not a setting or has no storage; never set is off', async () => {
		assert.equal(await commentApprovalRequired(broken), true);
		assert.equal(await commentApprovalRequired({}), true);
		assert.equal(await commentApprovalRequired({ global_settings: new MemoryBucket({ [COMMENT_APPROVAL_KEY]: { required: 'yes' } }) }), true);
		assert.equal(await commentApprovalRequired({ global_settings: new MemoryBucket() }), false);
	});

	it('is read once in 30 seconds, and the admin page never gets a guess', async () => {
		const bucket = new MemoryBucket();
		const at = Date.now();
		for (let i = 0; i < 5; i++) await commentApprovalRequired({ global_settings: bucket }, at + i);
		assert.equal(bucket.calls, 1);
		await commentApprovalRequired({ global_settings: bucket }, at + PLATFORM_LIMITS_CACHE_MS);
		assert.equal(bucket.calls, 2);

		const app = createPlatformLimitsInternalRouter();
		const put = (body: unknown, env: unknown) => app.request('/comment-approval', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, env as never);
		assert.equal((await app.request('/comment-approval', {}, broken as never)).status, 503);
		assert.equal((await put({ required: 'yes', actorId: 'a' }, { global_settings: bucket })).status, 400);
		assert.equal((await put({ required: true, actorId: 'usr_a' }, { global_settings: bucket })).status, 200);
		const view = await readCommentApprovalView({ global_settings: bucket } as never);
		assert.deepEqual([view.required, view.updatedBy, typeof view.updatedAt], [true, 'usr_a', 'string']);
	});
});

describe('a channel block', () => {
	it('still holds silently while every comment waits, and is not the channel\'s to approve', async () => {
		const s = await setup(true, { commentSettings: 'on' });
		s.raw.SEARCH_DB.db.prepare('INSERT INTO channel_blocks (channel_id, user_id, blocked_by, created_at) VALUES (?, ?, ?, ?)').run(CH, 'u1', OWNER, DATE);
		assert.equal((await s.say('u1', 'video', 'Hi')).isHeld, false);
		assert.equal(s.video().comments[0].heldBy, 'channel_block');
		const on = await s.say('u1', 'post', 'Hi');
		assert.ok(!('isHeld' in on));
		assert.equal(s.top(on.id).heldBy, 'channel_block');
		assert.equal(s.top(on.id).waiting, undefined);
		assert.equal(s.notices('newComment').length + s.notices('videoCommentHeld').length, 0);
		// Editing it tells its author nothing either
		const edited = (await s.call('u1', 'PUT', `${POSTS}/${on.id}`, { content: 'Hi again' })).body.comment;
		for (const key of ['status', 'heldBy', 'moderation', 'waiting', 'isHeld']) assert.ok(!(key in edited), key);
	});
});

describe('approving on a video', () => {
	it('shows, counts and broadcasts the comment once; the channel is told when it is posted', async () => {
		const s = await setup(true, { commentSettings: 'on' });
		const comment = await s.say('u1', 'video', 'Salam');
		assert.equal(s.notices('videoCommentHeld').length, 1);
		assert.equal(s.notices('videoCommentHeld')[0].recipientUserId, OWNER);
		assert.equal(sent.filter((m) => m.message.type === 'comment_added').length, 0);
		assert.equal((await s.call(null, 'GET', '/api/videos/v1')).body.commentsCount, 0);

		const bulk = () => s.call(OWNER, 'POST', `/api/channels/${CH}/comments/bulk`, { action: 'approve', items: [{ kind: 'video', targetId: 'v1', commentId: comment.id }] });
		assert.ok((await bulk()).status < 300);
		await bulk();
		await s.call(OWNER, 'POST', `${VIDEO}/${comment.id}/approve`);
		assert.equal(sent.filter((m) => m.message.type === 'comment_added').length, 1);
		assert.equal((await s.call(null, 'GET', '/api/videos/v1')).body.commentsCount, 1);
		assert.equal(s.notices('videoCommentHeld').length, 1);
		assert.equal(s.notices('newComment').length, 0);
	});
});

describe('approving on a post', () => {
	it('a waiting comment is its author\'s and the moderators\' alone, with no trace in public', async () => {
		const s = await setup(true);
		const comment = await s.say('u1', 'post', 'Salam', undefined, { channelId: 'u1-ch' });
		assert.equal(comment.isHeld, true);
		for (const key of ['status', 'waiting', 'heldBy']) assert.ok(!(key in comment), key);
		assert.equal((await s.listed('u1', 'post'))[0].isHeld, true);
		for (const who of [null, 'u2', 'mod']) assert.equal((await s.listed(who, 'post')).length, 0);
		assert.equal(s.post().comments, 0);
		assert.equal(s.events(MessageType.PostCommentCreated).length, 0);
		// Nobody else can answer what they can't see; the channel's moderators and its author can
		assert.equal((await s.call('u2', 'POST', POSTS, { content: 'Hm', parentCommentId: comment.id })).status, 404);
		for (const who of ['mod', 'u1']) assert.equal((await s.call(who, 'POST', POSTS, { content: 'Yes', parentCommentId: comment.id })).status, 201);
	});

	it('counts and announces a comment once, whoever approves it at the same time', async () => {
		const s = await setup(true);
		const comment = await s.say('u1', 'post', 'Salam');
		const answers = await Promise.all([s.approve(comment.id), s.approve(comment.id, 'mod'), s.approve(comment.id, 'ali')]);
		assert.deepEqual(answers.map((a) => a.body.changed).sort(), [false, false, true]);
		await s.approve(comment.id);
		assert.equal(s.post().comments, 1);
		assert.equal(s.events(MessageType.PostCommentCreated).length, 1);
		assert.equal((await s.listed(null, 'post')).length, 1);
		assert.ok(!('isHeld' in (await s.listed('u1', 'post'))[0]));
		assert.equal(s.top(comment.id).waiting, undefined);

		// Held again by the channel and approved again: back in the count, nothing announced twice
		await s.call(OWNER, 'POST', `${POSTS}/${comment.id}/hold`);
		assert.equal(s.post().comments, 0);
		await s.approve(comment.id);
		assert.deepEqual([s.post().comments, s.events(MessageType.PostCommentCreated).length], [1, 1]);
	});

	it('a reply joins its thread and tells the person answered when it is approved, once', async () => {
		const s = await setup(false);
		const parent = await s.say('u2', 'post', 'Question');
		await s.turn(true);
		const reply = await s.say('u1', 'post', 'Answer', parent.id, { channelId: 'u1-ch' });
		assert.deepEqual([s.post().comments, s.top(parent.id).repliesCount, s.notices('commentReply').length], [1, 0, 0]);
		// Its author alone finds it in the thread
		assert.equal((await s.listed('u1', 'post'))[0].repliesCount, 1);
		assert.equal((await s.listed('u2', 'post'))[0].repliesCount, 0);
		const thread = async (who: string) => (await s.call(who, 'GET', `${POSTS}/${parent.id}/replies`)).body.comments;
		assert.equal((await thread('u1'))[0].isHeld, true);
		assert.equal((await thread('u2')).length, 0);

		await Promise.all([s.approve(reply.id), s.approve(reply.id, 'mod')]);
		assert.deepEqual([s.post().comments, s.top(parent.id).repliesCount], [2, 1]);
		assert.equal((await s.listed('u1', 'post'))[0].repliesCount, 1);
		const [notice, ...more] = s.notices('commentReply');
		assert.equal(more.length, 0);
		assert.deepEqual([notice.recipientUserId, notice.actionUrl, notice.dedupeKey, notice.params.actorName], ['u2', '/post/p1', `reply:${reply.id}`, 'User One']);
	});

	it('the channel\'s answer to a waiting comment joins the count with it', async () => {
		const s = await setup(true);
		const waiting = await s.say('u1', 'post', 'Question');
		const first = await s.say(OWNER, 'post', 'Answer', waiting.id);
		const second = await s.say(OWNER, 'post', 'And more', waiting.id);
		assert.ok(!first.isHeld);
		assert.equal(s.post().comments, 0, 'nobody else sees the thread');
		await s.call(OWNER, 'DELETE', `${POSTS}/${second.id}`);
		assert.equal(s.post().comments, 0);
		await s.approve(waiting.id);
		assert.equal(s.post().comments, 2, 'the comment and the answer left');
		await s.call(OWNER, 'DELETE', `${POSTS}/${first.id}`);
		assert.equal(s.post().comments, 1);
	});

	it('removing, restoring, deleting and purging a waiting comment leave the counts alone', async () => {
		const s = await setup(false);
		const parent = await s.say('u2', 'post', 'Public');
		await s.turn(true);
		const removed = await s.say('u1', 'post', 'One');
		await s.call('mod', 'DELETE', `${POSTS}/${removed.id}`);
		await s.call('mod', 'POST', `${POSTS}/${removed.id}/restore`);
		assert.equal(s.post().comments, 1);
		assert.equal((await s.listed(null, 'post')).length, 1, 'restored to waiting, not to public');
		await s.approve(removed.id);
		assert.equal(s.post().comments, 2);

		// Deleted by its author with an answer under it: gone, not "[deleted]" to people who never saw it
		const deleted = await s.say('u1', 'post', 'Two');
		await s.say(OWNER, 'post', 'Answer', deleted.id);
		await s.call('u1', 'DELETE', `${POSTS}/${deleted.id}`);
		assert.equal(s.post().comments, 2);
		assert.ok(!(await s.listed(null, 'post')).some((c) => c.id === deleted.id));
		assert.equal((await s.approve(deleted.id)).status, 404);

		const reply = await s.say('u1', 'post', 'Reply', parent.id);
		await purgePostComment(s.raw as never, 'p1', reply.id, parent.id, () => true);
		assert.equal(s.top(parent.id).repliesCount, 0);
	});
});
