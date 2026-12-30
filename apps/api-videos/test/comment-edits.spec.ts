/**
 * Ways a text could reach the public past the channel's approval: an edit of an approved comment, and a
 * platform hold lifted from a comment that still waited. Real endpoints over in-memory R2 and SQLite D1.
 */
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { applyModerationHold, forgetFeatureSwitches, liftModerationHold, MessageType, placeModerationHold } from '@al-ummah/shared-types';
import { withSearchSync } from '../src/lib/search/sync';
import { clearPlatformLimitsCache, saveCommentApproval } from '../src/lib/platform/limits';
import { applyPendingEdit, editComment } from '../src/lib/commentEdits';
import { holdComment } from '../src/lib/admin/commentModeration';
import { CommentApprove } from '../src/endpoints/video/commentApprove';
import { CommentCreate } from '../src/endpoints/video/commentCreate';
import { CommentHold } from '../src/endpoints/video/commentModeration';
import { CommentList } from '../src/endpoints/video/commentList';
import { CommentUpdate } from '../src/endpoints/video/commentUpdate';
import { VideoFetch } from '../src/endpoints/video/videoFetch';
import { ChannelCommentsBulk, ChannelCommentsList, ChannelCommentsSummary } from '../src/endpoints/channel/channelComments';
import { CreatePostComment } from '../src/endpoints/community/post-comment-create';
import { DeletePostComment } from '../src/endpoints/community/post-comment-delete';
import { UpdatePostComment } from '../src/endpoints/community/post-comment-update';
import { ListPostComments } from '../src/endpoints/community/post-comments-list';
import { ApprovePostComment, HoldPostComment } from '../src/endpoints/community/post-comment-moderation';
import { MemoryBucket, MemoryQueue, buildApp, videoFixture } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';
import { createSqliteD1 } from './sqlite-d1';

const CH = 'ch';
const OWNER = 'owner';
const POSTS = `/api/community/channels/${CH}/posts/p1/comments`;
const VIDEO = '/api/videos/v1/comments';
const DATE = '2026-11-01T00:00:00.000Z';
const realFetch = globalThis.fetch;
type Kind = 'video' | 'post';
const KINDS: Kind[] = ['video', 'post'];

function routes(r: any) {
	r.get('/api/videos/:id', VideoFetch);
	r.get('/api/videos/:id/comments', CommentList);
	r.post('/api/videos/:id/comments', CommentCreate);
	r.put('/api/videos/:id/comments/:cid', CommentUpdate);
	r.post('/api/videos/:id/comments/:cid/approve', CommentApprove);
	r.post('/api/videos/:id/comments/:cid/hold', CommentHold);
	r.get('/api/channels/:id/comments', ChannelCommentsList);
	r.get('/api/channels/:id/comments/summary', ChannelCommentsSummary);
	r.post('/api/channels/:id/comments/bulk', ChannelCommentsBulk);
	const base = '/api/community/channels/:channelId/posts/:postId/comments';
	r.get(base, ListPostComments);
	r.post(base, CreatePostComment);
	r.put(`${base}/:commentId`, UpdatePostComment);
	r.delete(`${base}/:commentId`, DeletePostComment);
	r.post(`${base}/:commentId/approve`, ApprovePostComment);
	r.post(`${base}/:commentId/hold`, HoldPostComment);
}

let sent: any[] = [];
beforeEach(() => {
	clearPlatformLimitsCache();
	forgetFeatureSwitches();
	sent = [];
	globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
		if (String(url).endsWith('/broadcast')) sent.push(JSON.parse(String(init?.body)).message);
		return new Response('{}', { status: 200 });
	}) as typeof fetch;
});
afterEach(() => {
	globalThis.fetch = realFetch;
	clearPlatformLimitsCache();
});

async function setup(video: Record<string, unknown> = {}) {
	const pending: Promise<unknown>[] = [];
	const raw = {
		SEARCH_DB: new SqliteD1(),
		NOTIFICATIONS_DB: createSqliteD1(),
		global_settings: new MemoryBucket(),
		videos: new MemoryBucket(),
		channels: new MemoryBucket({ [CH]: { id: CH, userId: OWNER, name: 'Channel', nameLocalized: { ar: 'القناة' }, members: [{ userId: 'mod', role: 'moderator', addedBy: OWNER, addedAt: DATE }] } }),
		profiles: new MemoryBucket(Object.fromEntries(['u1', 'u2', 'mod', OWNER].map((id) => [id, { id, displayName: `Name ${id}` }]))),
		community_posts: new MemoryBucket(),
		queue: new MemoryQueue(),
		MODERATION_QUEUE: new MemoryQueue(),
		WEBSOCKET_URL: 'https://ws.test',
		INTERNAL_API_KEY: 'k',
	};
	const env = withSearchSync(raw as never, { waitUntil: (p: Promise<unknown>) => void pending.push(p) }) as unknown as typeof raw;
	const flush = async () => {
		while (pending.length) await Promise.all(pending.splice(0));
		for (let i = 0; i < 4; i++) await new Promise((done) => setImmediate(done));
	};
	await env.videos.put('v1', JSON.stringify(videoFixture({ id: 'v1', userId: OWNER, channelId: CH, title: 'Tafsir', comments: [], commentSettings: 'on', ...video })));
	await env.community_posts.put(`posts/${CH}/p1.json`, JSON.stringify({ id: 'p1', channelId: CH, userId: OWNER, type: 'text', content: 'Post', status: 'published', visibility: 'public', commentsEnabled: true, likes: 0, comments: 0, views: 0, createdAt: DATE, updatedAt: DATE }));
	await flush();
	const call = async (userId: string | null, method: string, path: string, body?: unknown) => {
		const res = await buildApp(routes, userId ? { userId } : null).request(
			path,
			{ method, headers: { 'Content-Type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) },
			env as never,
		);
		await flush();
		return { status: res.status, body: (await res.json()) as any };
	};
	const urlOf = (on: Kind) => (on === 'video' ? VIDEO : POSTS);
	const answer = (on: Kind, res: { status: number; body: any }) => {
		assert.ok(res.status < 300, JSON.stringify(res.body));
		const { text, content, ...rest } = on === 'video' ? res.body.result.comment : res.body.comment;
		return { ...rest, text: text ?? content };
	};
	const say = async (who: string, on: Kind, text: string, parentCommentId?: string) =>
		answer(on, await call(who, 'POST', urlOf(on), { text, content: text, ...(parentCommentId ? { parentCommentId } : {}) }));
	const edit = async (who: string, on: Kind, id: string, text: string) => answer(on, await call(who, 'PUT', `${urlOf(on)}/${id}`, { text, content: text }));
	const seen = async (who: string | null, on: Kind) => {
		const { body } = await call(who, 'GET', urlOf(on));
		return ((on === 'video' ? body.result.comments : body.comments) as any[]).map(({ text, content, ...rest }) => ({ ...rest, text: text ?? content }));
	};
	const bulk = async (action: string, items: { on: Kind; id: string; textVersion?: string }[], who = OWNER) =>
		(await call(who, 'POST', `/api/channels/${CH}/comments/bulk`, { action, items: items.map(({ on, id, textVersion }) => ({ kind: on, targetId: on === 'video' ? 'v1' : 'p1', commentId: id, ...(textVersion ? { textVersion } : {}) })) })).body.results as any[];
	const act = async (action: string, on: Kind, id: string, who = OWNER, textVersion?: string) => (await bulk(action, [{ on, id, ...(textVersion ? { textVersion } : {}) }], who))[0];
	const tab = async (name: string, query = '') => (await call(OWNER, 'GET', `/api/channels/${CH}/comments?tab=${name}${query}`)).body as { items: any[]; total: number };
	const stored = (on: Kind, id: string) => (on === 'video' ? raw.videos.read('v1').comments.find((c: any) => c.id === id) : raw.community_posts.read(`comments/p1/top-level/${id}.json`));
	const events = (type: string) => raw.queue.messages.filter((m: any) => m.type === type) as any[];
	return {
		raw, env, call, say, edit, seen, act, bulk, tab, stored, events, flush,
		turn: (on: boolean) => saveCommentApproval(raw as never, on, 'admin'),
		publicCount: async (on: Kind) => (on === 'video' ? (await call(null, 'GET', '/api/videos/v1')).body.commentsCount : raw.community_posts.read(`posts/${CH}/p1.json`).comments),
		editsTold: (on: Kind) => events(on === 'video' ? MessageType.CommentEdit : MessageType.PostCommentUpdated).length,
		scans: () => raw.MODERATION_QUEUE.messages.filter((m: any) => m.payload.event === 'edit').map((m: any) => m.payload.text),
		updates: () => sent.filter((m) => m.type === 'comment_updated'),
		notices: () => events(MessageType.NotificationCreate),
	};
}

for (const on of KINDS) {
	describe(`changing an approved ${on} comment while comments wait`, () => {
		it('the approved text stays public until the channel approves the new one, counted and told once', async () => {
			const s = await setup();
			const { id } = await s.say('u1', on, 'Approved');
			await s.turn(true);
			const notices = s.notices().length;
			const mine = await s.edit('u1', on, id, 'New words');
			assert.deepEqual([mine.text, mine.isEditHeld], ['New words', true]);
			for (const key of ['pendingEdit', 'status', 'heldBy']) assert.ok(!(key in mine), key);

			for (const who of [null, 'u2', OWNER]) {
				const [comment] = await s.seen(who, on);
				assert.deepEqual([comment.text, comment.isEdited, 'isEditHeld' in comment], ['Approved', false, false], String(who));
				assert.ok(!JSON.stringify(comment).includes('New words'));
			}
			const [own] = await s.seen('u1', on);
			assert.deepEqual([own.text, own.isEditHeld, !!own.isHeld], ['New words', true, false]);
			assert.ok(!JSON.stringify((await s.call(null, 'GET', '/api/videos/v1')).body).includes('New words'));
			assert.deepEqual([await s.publicCount(on), s.editsTold(on), s.scans(), s.updates()], [1, 0, [], []]);

			assert.equal((await s.act('approve', on, id)).ok, true);
			await s.act('approve', on, id);
			await s.call(OWNER, 'POST', `${on === 'video' ? VIDEO : POSTS}/${id}/approve`);
			const [shown] = await s.seen(null, on);
			assert.deepEqual([shown.text, shown.isEdited], ['New words', true]);
			assert.ok(!('isEditHeld' in (await s.seen('u1', on))[0]));
			assert.equal(s.stored(on, id).pendingEdit, undefined);
			assert.deepEqual([await s.publicCount(on), s.editsTold(on), s.scans()], [1, 1, ['New words']]);
			assert.deepEqual(s.notices().slice(notices).map((m) => m.payload.notificationKey), ['commentEditHeld'], 'only the channel is told, that it waits');
			if (on === 'video') assert.deepEqual(s.updates().map((m) => m.data?.comment?.text ?? m.comment?.text), ['New words']);
			assert.equal(sent.filter((m) => m.type === 'comment_added').length, on === 'video' ? 1 : 0);
		});

		it('an unchanged text does nothing; going back to the approved text drops the waiting one', async () => {
			const s = await setup();
			const { id } = await s.say('u1', on, 'Approved');
			await s.turn(true);
			const before = JSON.stringify(s.stored(on, id));
			await s.edit('u1', on, id, 'Approved');
			assert.equal(JSON.stringify(s.stored(on, id)), before);
			await s.edit('u1', on, id, 'New words');
			const waiting = JSON.stringify(s.stored(on, id));
			await s.edit('u1', on, id, 'New words');
			assert.equal(JSON.stringify(s.stored(on, id)), waiting);
			assert.equal((await s.tab('held')).total, 1);
			const back = await s.edit('u1', on, id, 'Approved');
			assert.ok(!('isEditHeld' in back) && !('editTold' in back));
			const { editTold, ...left } = s.stored(on, id);
			assert.deepEqual([editTold, JSON.stringify(left)], [true, before]);
			assert.equal((await s.tab('held')).total, 0);
			assert.deepEqual([s.editsTold(on), s.scans()], [0, []]);
		});

		it('Studio lists it as held with both texts, and can keep the current one', async () => {
			const s = await setup();
			const { id } = await s.say('u1', on, 'Approved');
			await s.turn(true);
			await s.edit('u1', on, id, 'See https://example.com/a');
			const held = await s.tab('held');
			assert.equal(held.total, 1);
			assert.deepEqual([held.items[0].id, held.items[0].status, held.items[0].text, held.items[0].publicText], [id, 'held', 'See https://example.com/a', 'Approved']);
			assert.equal((await s.tab('held', '&hasLink=1')).items.length, 1);
			assert.equal((await s.tab('held', '&q=example')).items.length, 1);
			const inbox = await s.tab('inbox');
			assert.deepEqual([inbox.items[0].text, inbox.items[0].status, 'publicText' in inbox.items[0]], ['Approved', 'published', false]);
			assert.equal((await s.tab('inbox', '&hasLink=1')).total, 0);
			const { body } = await s.call(OWNER, 'GET', `/api/channels/${CH}/comments/summary`);
			assert.deepEqual([body.inbox, body.held], [1, 1]);

			assert.equal((await s.act('discard_edit', on, id, 'mod')).ok, true);
			assert.equal((await s.tab('held')).total, 0);
			assert.equal((await s.seen('u1', on))[0].text, 'Approved');
			assert.deepEqual([await s.publicCount(on), s.editsTold(on)], [1, 0]);
		});

		it('the owner is exempt, a moderator of the channel is not', async () => {
			const s = await setup();
			const own = await s.say(OWNER, on, 'Mine');
			const mods = await s.say('mod', on, 'Theirs');
			await s.turn(true);
			assert.ok(!('isEditHeld' in (await s.edit(OWNER, on, own.id, 'Mine, changed'))));
			assert.equal((await s.edit('mod', on, mods.id, 'Theirs, changed')).isEditHeld, true);
			assert.deepEqual((await s.seen(null, on)).map((c) => c.text).sort(), ['Mine, changed', 'Theirs']);
		});

		it('with approval off an edit is public at once, and replaces one that waited', async () => {
			const s = await setup();
			const { id } = await s.say('u1', on, 'Approved');
			await s.turn(true);
			await s.edit('u1', on, id, 'Waits');
			await s.turn(false);
			assert.equal((await s.seen(null, on))[0].text, 'Approved', 'turning it off publishes nothing');
			await s.edit('u1', on, id, 'Direct');
			assert.equal((await s.seen(null, on))[0].text, 'Direct');
			assert.equal(s.stored(on, id).pendingEdit, undefined);
			assert.equal(s.editsTold(on), 1);
		});

		it('a comment that waits as a whole takes the new text and still waits', async () => {
			const s = await setup();
			await s.turn(true);
			const { id } = await s.say('u1', on, 'First');
			await s.edit('u1', on, id, 'Second');
			assert.equal((await s.seen(null, on)).length, 0);
			assert.equal(s.stored(on, id).pendingEdit, undefined);
			await s.act('approve', on, id);
			assert.equal((await s.seen(null, on))[0].text, 'Second');
			assert.equal(await s.publicCount(on), 1);
		});

		it('held by the channel, the whole comment waits with its new text', async () => {
			const s = await setup();
			const { id } = await s.say('u1', on, 'Approved');
			await s.turn(true);
			await s.edit('u1', on, id, 'New words');
			await s.act('hold', on, id);
			assert.deepEqual([(await s.seen(null, on)).length, await s.publicCount(on)], [0, 0]);
			assert.equal((await s.tab('held')).items[0].publicText, undefined);
			await s.act('approve', on, id);
			assert.deepEqual([(await s.seen(null, on))[0].text, await s.publicCount(on)], ['New words', 1]);
		});

		it('removed and restored by the channel, the new text still waits', async () => {
			const s = await setup();
			const { id } = await s.say('u1', on, 'Approved');
			await s.turn(true);
			await s.edit('u1', on, id, 'New words');
			await s.act('remove', on, id);
			assert.equal((await s.tab('held')).total, 0);
			assert.equal((await s.tab('removed')).items[0].text, 'Approved');
			await s.act('restore', on, id);
			assert.equal((await s.seen(null, on))[0].text, 'Approved');
			assert.equal((await s.tab('held')).total, 1);
		});
	});

	describe(`a ${on} comment platform moderation held while it waited`, () => {
		const lift = async (s: Awaited<ReturnType<typeof setup>>, id: string) => {
			if (on === 'video') {
				const video = s.raw.videos.read('v1');
				assert.equal(applyModerationHold(video.comments, id, false), true);
				await s.env.videos.put('v1', JSON.stringify(video));
			} else {
				const comment = s.stored('post', id);
				assert.equal(liftModerationHold(comment), true);
				await s.raw.community_posts.put(`comments/p1/top-level/${id}.json`, JSON.stringify(comment));
			}
			await s.flush();
		};
		const hold = (s: Awaited<ReturnType<typeof setup>>, id: string) => holdComment(s.env as never, { on, parentId: on === 'video' ? 'v1' : 'p1', commentId: id, actorId: 'admin' });

		it('waits for the channel again when it is restored', async () => {
			const s = await setup();
			await s.turn(true);
			const { id } = await s.say('u1', on, 'Waits');
			assert.deepEqual(await hold(s, id), { found: true, changed: true });
			assert.equal((await s.act('approve', on, id)).error, 'held_by_moderation');
			assert.equal((await hold(s, id)).changed, false);
			await lift(s, id);
			assert.deepEqual([(await s.seen(null, on)).length, await s.publicCount(on)], [0, 0]);
			assert.deepEqual([s.stored(on, id).status, s.stored(on, id).heldBy, s.stored(on, id).heldFrom], ['held', undefined, undefined]);
			assert.equal((await s.seen('u1', on))[0].isHeld, true);
			assert.equal((await s.act('approve', on, id)).ok, true);
			assert.deepEqual([(await s.seen(null, on)).length, await s.publicCount(on)], [1, 1]);
		});

		it('one that was public is public again, its new text still waiting', async () => {
			const s = await setup();
			const { id } = await s.say('u1', on, 'Approved');
			assert.equal((await hold(s, id)).changed, true);
			await s.turn(true);
			await s.edit('u1', on, id, 'New words');
			assert.equal((await s.tab('held')).items[0].text, 'Approved');
			await lift(s, id);
			assert.equal((await s.seen(null, on))[0].text, 'Approved');
			assert.equal(s.stored(on, id).pendingEdit.text, 'New words');
		});
	});
}

describe('a video that holds its own comments', () => {
	it('holds edits too, with the site-wide switch off', async () => {
		const s = await setup();
		const { id } = await s.say('u1', 'video', 'Approved');
		const video = s.raw.videos.read('v1');
		await s.env.videos.put('v1', JSON.stringify({ ...video, commentSettings: 'held' }));
		assert.equal((await s.edit('u1', 'video', id, 'New words')).isEditHeld, true);
		assert.equal((await s.seen(null, 'video'))[0].text, 'Approved');
	});

	it('an approved reply is edited the same way', async () => {
		const s = await setup();
		const { id: parent } = await s.say('u2', 'video', 'Question');
		const reply = await s.say('u1', 'video', 'Answer', parent);
		await s.turn(true);
		await s.edit('u1', 'video', reply.id, 'Changed');
		assert.equal(s.stored('video', parent).replies[0].text, 'Answer');
		assert.equal((await s.tab('held')).items[0].parentId, parent);
		await s.act('approve', 'video', reply.id);
		assert.equal(s.stored('video', parent).replies[0].text, 'Changed');
	});
});

describe('a hold and what it was before', () => {
	it('a channel block stays a channel block, the channel\'s own hold stays its own', () => {
		const blocked = { status: 'held', heldBy: 'channel_block' } as { status?: string; heldBy?: string; heldFrom?: string };
		assert.equal(placeModerationHold(blocked), true);
		assert.equal(liftModerationHold(blocked), true);
		assert.deepEqual(blocked, { status: 'held', heldBy: 'channel_block' });
		assert.equal(liftModerationHold(blocked), false);
		const open = {} as typeof blocked;
		placeModerationHold(open);
		liftModerationHold(open);
		assert.deepEqual(open, {});
	});

	it('an edit under a platform hold follows what the hold covers', () => {
		const wasPublic: any = { text: 'a', status: 'held', heldBy: 'moderation' };
		assert.equal(editComment(wasPublic, 'text', 'b', true, DATE), 'waiting');
		assert.equal(wasPublic.text, 'a');
		assert.equal(applyPendingEdit(wasPublic, 'text'), true);
		assert.equal(applyPendingEdit(wasPublic, 'text'), false);
		assert.deepEqual([wasPublic.text, wasPublic.isEdited], ['b', true]);
		const waited: any = { text: 'a', status: 'held', heldBy: 'moderation', heldFrom: 'channel' };
		assert.equal(editComment(waited, 'text', 'b', true, DATE), 'published');
	});
});

describe('the text of a post comment is what was typed', () => {
	const TYPED = [
		'Fish & bread', 'Fish &amp; bread', '&lt;b&gt;', '&quot;a&quot; &#39;b&#39; &copy; &nbsp;', '1 < 2 > 0, a<b and c>d', 'I <3 this', '"Salam" \'alaykum\'',
		'<b>Salam</b>', '<script>alert(1)</script>', '<img src=x onerror=alert(1)>', 'https://example.com/?a=1&copy=2&b=3', 'السلام عليكم & رحمة <الله>',
	];

	it('for a new one and an edited one, everywhere it is read', async () => {
		const s = await setup();
		for (const text of TYPED) {
			s.raw.SEARCH_DB.db.exec('DELETE FROM upload_rate_windows'); // more than one person may post in a minute
			const { id, ...created } = await s.say('u1', 'post', text);
			assert.equal(created.text, text);
			const other = await s.say('u1', 'post', 'Plain');
			assert.equal((await s.edit('u1', 'post', other.id, text)).text, text);
			for (const who of [null, 'u1', OWNER]) {
				const seen = await s.seen(who, 'post');
				assert.deepEqual([id, other.id].map((one) => seen.find((c) => c.id === one).text), [text, text]);
			}
			assert.deepEqual((await s.tab('inbox')).items.slice(0, 2).map((c) => c.text), [text, text]);
			for (const one of [id, other.id]) assert.ok(!/[<>]/.test(s.stored('post', one).content), 'what is stored has no markup, whoever reads it');
			assert.ok(s.raw.MODERATION_QUEUE.messages.some((m: any) => m.payload.event === 'create' && m.payload.text === text), 'the scan reads it as typed');
		}
	});

	it('also while it waits, with both texts in Studio', async () => {
		const s = await setup();
		const { id } = await s.say('u1', 'post', 'A & B <ok>');
		await s.turn(true);
		assert.equal((await s.edit('u1', 'post', id, 'C &amp; <i>D</i>')).text, 'C &amp; <i>D</i>');
		const [item] = (await s.tab('held')).items;
		assert.deepEqual([item.text, item.publicText], ['C &amp; <i>D</i>', 'A & B <ok>']);
		assert.equal((await s.tab('held', `&q=${encodeURIComponent('&amp; <i>')}`)).items.length, 1);
	});

	it('one stored before is shown right when it is read, and is unchanged when it is sent back', async () => {
		const s = await setup();
		for (const [stored, shown] of [['Fish &amp; bread', 'Fish & bread'], ['1 &lt; 2 &gt; 0', '1 < 2 > 0'], ['"a" \'b\'', '"a" \'b\''], ['Fish & bread', 'Fish & bread'], ['<b>Salam</b> <a href="https://e.com/?a=1&amp;b=2">x</a>', '<b>Salam</b> <a href="https://e.com/?a=1&b=2">x</a>']]) {
			const { id } = await s.say('u1', 'post', 'Plain');
			const key = `comments/p1/top-level/${id}.json`;
			await s.raw.community_posts.put(key, JSON.stringify({ ...s.raw.community_posts.read(key), content: stored }));
			assert.equal((await s.seen(null, 'post')).find((c) => c.id === id).text, shown);
			await s.edit('u1', 'post', id, shown);
			assert.deepEqual([s.stored('post', id).content, s.stored('post', id).isEdited], [stored, false]);
		}
	});

	it('an empty one is refused', async () => {
		const s = await setup();
		assert.equal((await s.call('u1', 'POST', POSTS, { content: '   ' })).status, 400);
	});
});

for (const on of KINDS) {
	describe(`approving what was read, a ${on} comment`, () => {
		const url = on === 'video' ? VIDEO : POSTS;

		for (const kind of ['a waiting comment', 'a waiting edit'] as const) {
			const waiting = async () => {
				const s = await setup();
				if (kind === 'a waiting comment') await s.turn(true);
				const { id } = await s.say('u1', on, 'First');
				await s.turn(true);
				if (kind === 'a waiting edit') await s.edit('u1', on, id, 'Read by the channel');
				const [row] = (await s.tab('held')).items;
				assert.ok(row.textVersion);
				return { s, id, row, before: kind === 'a waiting edit' ? ['First'] : [] };
			};

			it(`${kind}: a text changed since is not published, the answer has the new one`, async () => {
				const { s, id, row, before } = await waiting();
				await s.edit('u1', on, id, 'Swapped & new');
				const refused = await s.act('approve', on, id, OWNER, row.textVersion);
				assert.deepEqual([refused.ok, refused.error, refused.current.text, refused.current.publicText], [false, 'text_changed', 'Swapped & new', before[0]]);
				assert.deepEqual((await s.seen(null, on)).map((c) => c.text), before);
				const [again] = (await s.tab('held')).items;
				assert.deepEqual([again.text, again.textVersion], ['Swapped & new', refused.current.textVersion]);
				const single = await s.call(OWNER, 'POST', `${url}/${id}/approve?textVersion=${row.textVersion}`);
				assert.deepEqual([single.status, single.body.error, single.body.current.text], [409, 'text_changed', 'Swapped & new']);
				assert.deepEqual((await s.seen(null, on)).map((c) => c.text), before);
				assert.equal((await s.act('approve', on, id, OWNER, refused.current.textVersion)).ok, true);
				assert.deepEqual((await s.seen(null, on)).map((c) => c.text), ['Swapped & new']);
			});

			it(`${kind}: the text that was read is published, by either route; a swap back is the same text`, async () => {
				const { s, id, row } = await waiting();
				await s.edit('u1', on, id, 'Swapped');
				await s.edit('u1', on, id, row.text);
				assert.equal((await s.call(OWNER, 'POST', `${url}/${id}/approve?textVersion=${row.textVersion}`)).status, 200);
				assert.deepEqual((await s.seen(null, on)).map((c) => c.text), [row.text]);
				assert.equal((await s.act('approve', on, id, OWNER, row.textVersion)).ok, true, 'approved already: nothing to refuse');
			});

			it(`${kind}: an app that sends no version approves the text of now, as before`, async () => {
				const { s, id } = await waiting();
				await s.edit('u1', on, id, 'Swapped');
				assert.equal((await s.act('approve', on, id)).ok, true);
				assert.deepEqual((await s.seen(null, on)).map((c) => c.text), ['Swapped']);
			});
		}

		it('of several at once only the changed one is refused', async () => {
			const s = await setup();
			await s.turn(true);
			const ids = [(await s.say('u1', on, 'One')).id, (await s.say('u2', on, 'Two')).id];
			const rows = (await s.tab('held')).items;
			await s.edit('u2', on, ids[1], 'Two, swapped');
			const results = await s.bulk('approve', ids.map((id) => ({ on, id, textVersion: rows.find((r) => r.id === id).textVersion })));
			assert.deepEqual(results.map((r) => [r.ok, r.error]), [[true, undefined], [false, 'text_changed']]);
			assert.deepEqual((await s.seen(null, on)).map((c) => c.text), ['One']);
		});

		it('keeping the current text drops only the text that was read', async () => {
			const s = await setup();
			const { id } = await s.say('u1', on, 'Approved');
			await s.turn(true);
			await s.edit('u1', on, id, 'New');
			const [row] = (await s.tab('held')).items;
			await s.edit('u1', on, id, 'Newer');
			assert.equal((await s.act('discard_edit', on, id, OWNER, row.textVersion)).error, 'text_changed');
			assert.equal(s.stored(on, id).pendingEdit.text, 'Newer');
		});

		it('the version is for those who approve, never for the writer or a visitor', async () => {
			const s = await setup();
			await s.turn(true);
			await s.say('u1', on, 'Waits');
			for (const who of ['u1', null, 'u2']) assert.ok(!JSON.stringify(await s.seen(who, on)).includes('textVersion'), String(who));
			if (on === 'video') assert.equal((await s.seen(OWNER, on))[0].textVersion, (await s.tab('held')).items[0].textVersion, 'the watch page approves too');
			assert.ok(!('textVersion' in ((await s.tab('inbox')).items[0] ?? {})));
		});
	});

	describe(`the channel is told a ${on} comment's new text waits`, () => {
		const told = (s: Awaited<ReturnType<typeof setup>>) => s.notices().map((m) => m.payload).filter((n) => n.notificationKey === 'commentEditHeld');

		it('once until it decides, however often the writer edits or takes it back', async () => {
			const s = await setup();
			const { id } = await s.say('u1', on, 'Approved');
			await s.turn(true);
			for (const text of ['One', 'Two', 'Approved', 'Three', 'Approved', 'Four']) await s.edit('u1', on, id, text);
			assert.equal(told(s).length, 1);
			assert.equal(sent.filter((m) => m.type === 'notification' && m.data.notificationKey === 'commentEditHeld').length, 1);
			const [notice] = told(s);
			assert.deepEqual([notice.recipientUserId, notice.actionUrl, notice.entityId, notice.params.channel, notice.params.channel_ar], [OWNER, `/studio/${CH}/comments?tab=held`, id, 'Channel', 'القناة']);
			await s.act('approve', on, id);
			await s.edit('u1', on, id, 'Five');
			assert.equal(told(s).length, 2);
			await s.act('discard_edit', on, id);
			await s.edit('u1', on, id, 'Six');
			assert.equal(told(s).length, 3);
			assert.equal(new Set(told(s).map((n) => n.dedupeKey)).size, 3);
		});

		it('not for a comment that waits as a whole, a blocked person\'s, or with approval off', async () => {
			const s = await setup();
			const { id } = await s.say('u1', on, 'Public');
			const other = await s.say('u2', on, 'Public too');
			await s.edit('u1', on, id, 'Changed');
			await s.turn(true);
			const whole = await s.say('u1', on, 'Waits');
			await s.edit('u1', on, whole.id, 'Waits, changed');
			s.raw.SEARCH_DB.db.prepare('INSERT INTO channel_blocks (channel_id, user_id, blocked_by, created_at) VALUES (?, ?, ?, ?)').run(CH, 'u2', OWNER, DATE);
			await s.edit('u2', on, other.id, 'Changed too');
			assert.equal(told(s).length, 0);
		});
	});

	describe(`the writer's open page, a ${on} comment`, () => {
		const reviews = () => sent.filter((m) => m.type === 'comment_reviewed');

		it('gets the current text back when the channel keeps it, and nobody else hears of it', async () => {
			const s = await setup();
			const { id } = await s.say('u1', on, 'A & B');
			await s.turn(true);
			await s.edit('u1', on, id, 'Dropped');
			sent = [];
			await s.act('discard_edit', on, id);
			await s.act('discard_edit', on, id);
			assert.equal(reviews().length, 1);
			const [{ channel, data }] = reviews();
			assert.deepEqual([channel, data.kind, data.targetId, data.commentId, data.comment.text], ['user:u1', on, on === 'video' ? 'v1' : 'p1', id, 'A & B']);
			assert.ok(!JSON.stringify(sent).includes('Dropped'));
			assert.equal(sent.filter((m) => m.type === 'comment_updated').length, 0);
		});
	});
}

describe('the writer of a post comment', () => {
	it('is told live when it is approved, as a video comment\'s writer is', async () => {
		const s = await setup();
		await s.turn(true);
		const { id } = await s.say('u1', 'post', 'Waits');
		sent = [];
		await s.act('approve', 'post', id);
		assert.deepEqual(sent.filter((m) => m.type === 'comment_reviewed').map((m) => [m.channel, m.data.commentId, m.data.comment.text]), [['user:u1', id, 'Waits']]);
	});
});

describe('the channel is told a video comment waits', () => {
	it('in place of the new comment notice, by a link to Studio\'s Held tab', async () => {
		const s = await setup();
		await s.say('u1', 'video', 'Public');
		await s.turn(true);
		const { id } = await s.say('u1', 'video', 'Waits');
		assert.deepEqual(s.notices().map((m) => m.payload.notificationKey), ['newComment', 'videoCommentHeld']);
		const notice = s.notices()[1].payload;
		assert.deepEqual([notice.recipientUserId, notice.actionUrl, notice.entityId, notice.dedupeKey, notice.params.videoTitle], [OWNER, `/studio/${CH}/comments?tab=held`, id, `video-comment-held:${id}`, 'Tafsir']);
		await s.act('approve', 'video', id);
		assert.equal(s.notices().length, 2, 'not told again when it is approved');
	});
});

describe('the channel is told a post comment waits', () => {
	it('once, by a link to Studio\'s Held tab; not for the owner\'s own, a blocked person\'s, or a public one', async () => {
		const s = await setup();
		await s.say('u1', 'post', 'Public');
		assert.equal(s.notices().length, 0);
		await s.turn(true);
		await s.say(OWNER, 'post', 'Mine');
		const { id } = await s.say('u1', 'post', 'Waits');
		const [notice, ...more] = s.notices().map((m) => m.payload);
		assert.equal(more.length, 0);
		assert.deepEqual(
			[notice.recipientUserId, notice.notificationKey, notice.actionUrl, notice.entityId, notice.dedupeKey, notice.params.channel, notice.params.channel_ar],
			[OWNER, 'postCommentHeld', `/studio/${CH}/comments?tab=held`, id, `post-comment-held:${id}`, 'Channel', 'القناة'],
		);
		await s.act('approve', 'post', id);
		s.raw.SEARCH_DB.db.prepare('INSERT INTO channel_blocks (channel_id, user_id, blocked_by, created_at) VALUES (?, ?, ?, ?)').run(CH, 'u2', OWNER, DATE);
		await s.say('u2', 'post', 'Blocked');
		assert.equal(s.notices().length, 1);
	});
});

describe('the count on the watch page', () => {
	it('is what everyone sees, also for the writer of a waiting comment and the channel', async () => {
		const s = await setup();
		await s.say('u2', 'video', 'Public');
		await s.turn(true);
		await s.say('u1', 'video', 'Waits');
		const counts = async (who: string | null) => { const { result } = (await s.call(who, 'GET', VIDEO)).body; return [result.publicTotal, result.total]; };
		assert.deepEqual([await counts(null), await counts('u1'), await counts(OWNER)], [[1, 1], [1, 2], [1, 2]]);
	});

	it('an approval from Studio reaches open pages with the comment and its author', async () => {
		const s = await setup();
		await s.turn(true);
		const { id } = await s.say('u1', 'video', 'Waits');
		await s.act('approve', 'video', id);
		const added = sent.filter((m) => m.type === 'comment_added');
		assert.equal(added.length, 1);
		const data = added[0].data ?? added[0];
		assert.deepEqual([data.comment.id, data.comment.author.displayName, data.comment.isHeld], [id, 'Name u1', false]);
	});
});

describe('deleting a comment', () => {
	it('takes a waiting text with it', async () => {
		const s = await setup();
		const { id } = await s.say('u1', 'post', 'Approved');
		await s.say('u2', 'post', 'Answer', id);
		await s.turn(true);
		await s.edit('u1', 'post', id, 'New words');
		await s.call('u1', 'DELETE', `${POSTS}/${id}`);
		assert.equal(s.stored('post', id).pendingEdit, undefined);
		assert.equal((await s.seen('u1', 'post'))[0].text, '[deleted]');
	});
});
