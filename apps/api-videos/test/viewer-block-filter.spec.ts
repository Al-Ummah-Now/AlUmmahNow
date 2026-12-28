/**
 * Viewer blocks applied by the API (lib/viewer-block-filter.ts, wiki AUN-VIEWER-BLOCKS): a signed-in viewer's
 * lists leave out what blocked channels published and what blocked people wrote, before the answer leaves the
 * API, so no client (server rendering included) ever gets them; signed out, the same for the list the web's
 * server sends as X-Viewer-Blocks. Blocking a channel also ends the viewer's
 * subscriptions to it; Undo subscribes them again.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { encodeViewerBlocks, VIEWER_BLOCKS_HEADER } from '@al-ummah/shared-types';
import { guestBlockSet, isBlockedItem, isFilteredRoute, stripBlocked, viewerBlockFilter } from '../src/lib/viewer-block-filter';
import { addViewerBlock } from '../src/lib/viewerBlocks';
import { ViewerBlockAdd, ViewerBlockRemove, ViewerBlocksMerge } from '../src/endpoints/viewer-blocks/viewerBlocks';
import { SubscriptionCreate } from '../src/endpoints/channel/SubscriptionCreate';
import { SubscriptionStatus } from '../src/endpoints/channel/SubscriptionStatus';
import { memberSubscribers } from '../src/lib/subscription-store';
import { MessageType } from '../src/lib/queue';
import { SqliteD1 } from './search-sqlite-d1';
import { createSqliteD1 } from './sqlite-d1';
import { MemoryBucket, MemoryQueue, buildApp } from './helpers';

const blocks = { channels: new Set(['ch-bad']), users: new Set(['usr-bad']) };

describe('viewer block filter: what counts as blocked', () => {
	it('matches what a blocked channel published, blocked channels themselves and what a blocked person wrote', () => {
		assert.equal(isBlockedItem({ id: 'v1', channelId: 'ch-bad' }, blocks), true, 'a video');
		assert.equal(isBlockedItem({ id: 'v1', channel: 'ch-bad' }, blocks), true, 'a video with the legacy channel field');
		assert.equal(isBlockedItem({ id: 'cm', author: { channelId: 'ch-bad', displayName: 'x' } }, blocks), true, 'a comment posted as the channel');
		assert.equal(isBlockedItem({ id: 'ch-bad', type: 'channel', name: 'x' }, blocks), true, 'a search result of type channel');
		assert.equal(isBlockedItem({ id: 'ch-bad', handle: 'x', subscriberCount: 3 }, blocks), true, "Explore's new channels");
		assert.equal(isBlockedItem({ id: 'm1', userId: 'usr-bad', text: 'hi' }, blocks), true, 'a chat message');
		assert.equal(isBlockedItem({ id: 'v2', channelId: 'ch-ok', userId: 'usr-ok' }, blocks), false);
		assert.equal(isBlockedItem({ id: 'ch-bad', channelId: 'ch-ok' }, blocks), false, 'an id that happens to match is not a channel record');
	});

	it('leaves blocked items out of nested lists, nulls a blocked single item and keeps the rest as is', () => {
		const body = {
			success: true,
			rails: [{ id: 'new', videos: [{ id: 'a', channelId: 'ch-bad' }, { id: 'b', channelId: 'ch-ok' }] }],
			data: { id: 'hero', channelId: 'ch-bad' },
			comments: [{ id: 'c1', userId: 'usr-bad', replies: [] }, { id: 'c2', userId: 'u', replies: [{ id: 'r', author: { channelId: 'ch-bad' } }] }],
			total: 4,
		};
		const { value, removed } = stripBlocked(body, blocks) as { value: any; removed: number };
		assert.equal(removed, 4);
		assert.deepEqual(value.rails[0].videos.map((v: any) => v.id), ['b']);
		assert.equal(value.data, null);
		assert.deepEqual(value.comments.map((c: any) => c.id), ['c2']);
		assert.deepEqual(value.comments[0].replies, []);
		assert.equal(value.total, 4);
	});

	it('covers the public lists, with or without the /api/v1 alias, and nothing else', () => {
		for (const path of ['/api/discovery/home', '/api/discovery/featured', '/api/recommendations', '/api/shorts', '/api/trending', '/api/explore', '/api/search', '/api/search/suggestions', '/api/videos', '/api/v1/videos', '/api/videos/sections/popular', '/api/videos/v1/comments', '/api/videos/v1/comments/c1/replies', '/api/community/channels/ch/posts', '/api/community/channels/ch/posts/p/comments', '/api/live-streams', '/api/live-streams/s1/chat', '/api/profile/subscriptions/feed', '/api/channels/ch/videos', '/api/channels/ch/shorts', '/api/channels/ch/live', '/api/channels/ch/sections/populated']) {
			assert.equal(isFilteredRoute(path), true, path);
		}
		for (const path of ['/api/videos/v1', '/api/channels/ch', '/api/blocked-channels', '/api/channels/ch/content', '/api/studio/x', '/api/library/watch-later', '/api/watch-history']) {
			assert.equal(isFilteredRoute(path), false, path);
		}
	});
});

function filteredApp(userId: string | null, answer: unknown, cacheControl = 'public, max-age=60') {
	const app = new Hono();
	app.use('/api/*', async (c, next) => {
		if (userId) c.set('userId' as never, userId as never);
		await next();
	});
	app.use('/api/*', viewerBlockFilter);
	app.get('/api/search', (c) => {
		c.header('Cache-Control', cacheControl);
		return c.json(answer as never);
	});
	app.get('/api/videos/:id', (c) => c.json(answer as never));
	return app;
}

describe('viewer block filter: the middleware', () => {
	const answer = { results: [{ id: 'v1', channelId: 'ch-bad', title: 'Blocked' }, { id: 'v2', channelId: 'ch-ok', title: 'Kept' }] };

	it("leaves a signed-in viewer's blocked channels out of a list, private and not cached", async () => {
		const db = new SqliteD1();
		await addViewerBlock(db as never, 'u1', 'channel', 'ch-bad');
		const res = await filteredApp('u1', answer).request('/api/search?q=x', {}, { SEARCH_DB: db } as never);
		const body = (await res.json()) as any;
		assert.deepEqual(body.results.map((r: any) => r.id), ['v2']);
		assert.equal(res.headers.get('cache-control'), 'private, no-store');
		assert.match(res.headers.get('vary') ?? '', /Authorization/);
	});

	it('changes nothing for guests, for viewers without blocks and outside the lists', async () => {
		const db = new SqliteD1();
		await addViewerBlock(db as never, 'u1', 'channel', 'ch-bad');
		const guest = await filteredApp(null, answer).request('/api/search?q=x', {}, { SEARCH_DB: db } as never);
		assert.equal(((await guest.json()) as any).results.length, 2);
		assert.equal(guest.headers.get('cache-control'), 'public, max-age=60', 'a guest answer stays cacheable');
		const other = await filteredApp('u2', answer).request('/api/search?q=x', {}, { SEARCH_DB: db } as never);
		assert.equal(((await other.json()) as any).results.length, 2);
		const single = await filteredApp('u1', { id: 'v1', channelId: 'ch-bad' }).request('/api/videos/v1', {}, { SEARCH_DB: db } as never);
		assert.equal(((await single.json()) as any).id, 'v1', 'a video opened directly is not a list');
	});

	it("leaves a signed-out device's list (X-Viewer-Blocks, from the web's server) out, private and not cached", async () => {
		const header = encodeViewerBlocks([{ kind: 'channel', id: 'ch-bad' }]);
		const res = await filteredApp(null, answer).request('/api/search?q=x', { headers: { [VIEWER_BLOCKS_HEADER]: header } }, {} as never);
		assert.deepEqual(((await res.json()) as any).results.map((r: any) => r.id), ['v2']);
		assert.equal(res.headers.get('cache-control'), 'private, no-store');
		assert.match(res.headers.get('vary') ?? '', /X-Viewer-Blocks/);
		assert.equal(guestBlockSet('not a list!'), null, 'nonsense is ignored');
		assert.equal(guestBlockSet(undefined), null);
	});
});

describe("viewer block filter: a channel's Home tab", () => {
	const video = (id: string, channelId: string) => ({ id, channelId, title: id });
	const section = (id: string, type: string, populatedContent: unknown, extra: object = {}) => ({ id, type, channelId: 'ch', title: id, isEmpty: false, populatedContent, ...extra });
	const sections = (extra: object = {}) => [
		section('mixed', 'featured_videos', { videos: [video('v1', 'ch-bad'), video('v2', 'ch-ok')] }, extra),
		section('emptied', 'liked_videos', { videos: [video('v3', 'ch-bad')] }, extra),
		section('channels', 'featured_channels', { channels: [{ id: 'ch-bad', name: 'x', handle: 'x', subscribersCount: 1 }] }, extra),
		section('playlist', 'single_playlist', { playlist: { id: 'p', channelId: 'ch' }, videos: [video('v4', 'ch-bad')] }, extra),
		section('own', 'recent_uploads', { videos: [video('v5', 'ch')] }, extra),
	];
	const read = async (user: string | null, list: unknown[], headers: Record<string, string> = {}) => {
		const db = new SqliteD1();
		await addViewerBlock(db as never, 'u1', 'channel', 'ch-bad');
		const app = new Hono();
		app.use('/api/*', async (c, next) => {
			if (user) c.set('userId' as never, user as never);
			await next();
		});
		app.use('/api/*', viewerBlockFilter);
		app.get('/api/channels/:id/sections/populated', (c) => c.json({ success: true, result: { sections: list, pagination: { cursor: '', hasMore: false, total: list.length } } } as never));
		return ((await (await app.request('/api/channels/ch/sections/populated', { headers }, { SEARCH_DB: db } as never)).json()) as any).result;
	};
	const shown = (result: any) => result.sections.map((s: any) => [s.id, (s.populatedContent.videos ?? s.populatedContent.channels).map((v: any) => v.id)]);

	it('holds nothing of a blocked channel, and no section that this leaves empty', async () => {
		const header = { [VIEWER_BLOCKS_HEADER]: encodeViewerBlocks([{ kind: 'channel', id: 'ch-bad' }]) };
		for (const result of [await read('u1', sections()), await read(null, sections(), header)]) {
			assert.deepEqual(shown(result), [['mixed', ['v2']], ['own', ['v5']]]);
			assert.equal(result.pagination.total, 2);
		}
		assert.equal((await read('u2', sections())).sections.length, 5, 'a viewer without blocks gets every section');
	});

	it('is an empty list, not a list of empty sections, when every section was of blocked channels', async () => {
		assert.deepEqual(await read('u1', sections().slice(1, 4)), { sections: [], pagination: { cursor: '', hasMore: false, total: 0 } });
	});

	it('stays whole for who edits the layout: visitors do see those sections', async () => {
		assert.deepEqual((await read('u1', sections({ canEdit: true }))).sections, sections({ canEdit: true }));
	});
});

describe('blocking a channel ends subscriptions to it', () => {
	const channel = (id: string, userId: string) => ({ id, userId, name: `Channel ${id}`, isMain: true, dateCreated: '2026-01-01T00:00:00.000Z', dateModified: '2026-01-01T00:00:00.000Z', playlists: [], videos: [], subscribers: [], subscriptions: [], likes: [] });
	function env() {
		return {
			SEARCH_DB: new SqliteD1() as unknown as D1Database,
			NOTIFICATIONS_DB: createSqliteD1(),
			queue: new MemoryQueue(),
			videos: new MemoryBucket(),
			channel_tabs: new MemoryBucket(),
			channels: new MemoryBucket({ 'ch-bad': channel('ch-bad', 'owner-bad'), 'u1-ch': channel('u1-ch', 'u1'), 'u2-ch': channel('u2-ch', 'u2') }),
			profiles: new MemoryBucket({ u1: { id: 'u1' }, u2: { id: 'u2' } }),
		};
	}
	const routes = (r: any) => {
		r.post('/api/channels/:id/subscriptions', SubscriptionCreate);
		r.get('/api/channels/:id/subscriptions/status', SubscriptionStatus);
		r.post('/api/blocked-channels', ViewerBlockAdd);
		r.post('/api/blocked-channels/merge', ViewerBlocksMerge);
		r.delete('/api/blocked-channels/:kind/:id', ViewerBlockRemove);
	};
	const send = async (e: unknown, userId: string, method: string, path: string, body?: unknown, channelId?: string) => {
		const res = await buildApp(routes, { userId }).request(path, { method, headers: { 'content-type': 'application/json', ...(channelId ? { channelId } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) }, e as never);
		return { status: res.status, body: (await res.json()) as any };
	};
	const subscribedAs = async (e: any, userId: string) => (await memberSubscribers(e.NOTIFICATIONS_DB, { id: 'ch-bad', subscriptions: [] } as never, userId)).map((s) => s.channelId ?? 'me').sort();

	it('unsubscribes every identity of the viewer, and Undo subscribes them again', async () => {
		const e = env();
		assert.ok([200, 201].includes((await send(e, 'u1', 'POST', '/api/channels/ch-bad/subscriptions')).status));
		assert.ok([200, 201].includes((await send(e, 'u1', 'POST', '/api/channels/ch-bad/subscriptions', undefined, 'u1-ch')).status));
		assert.deepEqual(await subscribedAs(e, 'u1'), ['me', 'u1-ch']);

		const blocked = await send(e, 'u1', 'POST', '/api/blocked-channels', { id: 'ch-bad' });
		assert.equal(blocked.status, 200);
		assert.deepEqual([...blocked.body.unsubscribed].sort(), ['me', 'u1-ch']);
		assert.deepEqual(await subscribedAs(e, 'u1'), [], 'no subscription stays');
		assert.equal(e.queue.messages.filter((m: any) => m.type === MessageType.Unsubscribe).length, 2);

		// Undo: unblock and subscribe again as the same identities; someone else's channel is never used
		const undone = await send(e, 'u1', 'DELETE', `/api/blocked-channels/channel/ch-bad?resubscribe=${encodeURIComponent('me,u1-ch,u2-ch')}`);
		assert.equal(undone.body.removed, true);
		assert.deepEqual([...undone.body.resubscribed].sort(), ['me', 'u1-ch']);
		assert.deepEqual(await subscribedAs(e, 'u1'), ['me', 'u1-ch']);
	});

	it('a block on a channel the viewer was not subscribed to unsubscribes nothing; a merged block unsubscribes too', async () => {
		const e = env();
		assert.deepEqual((await send(e, 'u2', 'POST', '/api/blocked-channels', { id: 'ch-bad' })).body.unsubscribed, []);
		await send(e, 'u1', 'POST', '/api/channels/ch-bad/subscriptions');
		const merged = await send(e, 'u1', 'POST', '/api/blocked-channels/merge', { items: [{ kind: 'channel', id: 'ch-bad' }] });
		assert.equal(merged.body.added, 1);
		assert.deepEqual(await subscribedAs(e, 'u1'), []);
	});
});
