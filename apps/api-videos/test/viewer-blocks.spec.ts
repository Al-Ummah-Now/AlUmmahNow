/**
 * Viewer blocks (wiki AUN-VIEWER-BLOCKS): a viewer blocks channels and people for themselves, on every
 * device of the account. Per viewer and silent, never one's own channel or account, a bounded list, a
 * signed-out device's list merged at sign-in, indexed reads only, GDPR export and erasure.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_DETAILS_ITEMS, ViewerBlockAdd, ViewerBlockRemove, ViewerBlocksDetails, ViewerBlocksList, ViewerBlocksMerge } from '../src/endpoints/viewer-blocks/viewerBlocks';
import { MAX_VIEWER_BLOCKS, addViewerBlock } from '../src/lib/viewerBlocks';
import { collectUserData, eraseUserData } from '../src/lib/privacy/user-data';
import { OperationBudget } from '../src/lib/privacy/scan';
import { SqliteD1 } from './search-sqlite-d1';
import { MemoryBucket, buildApp } from './helpers';

const ROUTES = (router: any) => {
	router.get('/api/blocked-channels', ViewerBlocksList);
	router.post('/api/blocked-channels', ViewerBlockAdd);
	router.post('/api/blocked-channels/merge', ViewerBlocksMerge);
	router.post('/api/blocked-channels/details', ViewerBlocksDetails);
	router.delete('/api/blocked-channels/:kind/:id', ViewerBlockRemove);
};

function env() {
	return {
		SEARCH_DB: new SqliteD1() as unknown as D1Database,
		channels: new MemoryBucket({
			'ch-a': { id: 'ch-a', name: 'Channel A', userId: 'owner-a', avatarUrl: 'https://images.example.test/a.jpg' },
			'ch-b': { id: 'ch-b', name: 'Channel B', nameLocalized: { ar: 'القناة ب' }, userId: 'owner-b' },
			'ch-mine': { id: 'ch-mine', name: 'Mine', userId: 'u1' },
			'ch-team': { id: 'ch-team', name: 'Team', userId: 'owner-t', members: [{ userId: 'u1', role: 'moderator' }] },
		}),
		profiles: new MemoryBucket({
			u1: { id: 'u1', displayName: 'Viewer One' },
			u2: { id: 'u2', displayName: 'Viewer Two' },
			chatty: { id: 'chatty', displayName: 'Chat Person' },
		}),
	};
}

async function call(e: unknown, userId: string | null, method: string, path: string, body?: unknown) {
	const res = await buildApp(ROUTES, userId ? { userId } : null).request(path, {
		method,
		headers: { 'content-type': 'application/json' },
		...(body !== undefined ? { body: JSON.stringify(body) } : {}),
	}, e as never);
	return { status: res.status, body: (await res.json()) as any, headers: res.headers };
}

describe('viewer blocks', () => {
	it('blocks a channel and a person for one viewer only, newest first, and unblocks', async () => {
		const e = env();
		const first = await call(e, 'u1', 'POST', '/api/blocked-channels', { id: 'ch-a' });
		assert.equal(first.status, 200);
		assert.equal(first.body.added, true);
		const again = await call(e, 'u1', 'POST', '/api/blocked-channels', { kind: 'channel', id: 'ch-a' });
		assert.equal(again.body.added, false, 'blocking again changes nothing');
		await new Promise((r) => setTimeout(r, 2));
		assert.equal((await call(e, 'u1', 'POST', '/api/blocked-channels', { kind: 'user', id: 'chatty' })).status, 200);

		const list = await call(e, 'u1', 'GET', '/api/blocked-channels');
		assert.equal(list.headers.get('cache-control'), 'private, no-store');
		assert.deepEqual(list.body.items.map((i: any) => [i.kind, i.id]), [['user', 'chatty'], ['channel', 'ch-a']]);
		assert.equal(list.body.max, MAX_VIEWER_BLOCKS);
		assert.equal(list.body.items[0].displayName, undefined, 'names only with details=true');

		// Nobody else's list changes
		assert.deepEqual((await call(e, 'u2', 'GET', '/api/blocked-channels')).body.items, []);

		const removed = await call(e, 'u1', 'DELETE', '/api/blocked-channels/channel/ch-a');
		assert.equal(removed.body.removed, true);
		assert.equal((await call(e, 'u1', 'DELETE', '/api/blocked-channels/channel/ch-a')).body.removed, false);
		assert.deepEqual((await call(e, 'u1', 'GET', '/api/blocked-channels')).body.items.map((i: any) => i.id), ['chatty']);
	});

	it('lists names and avatars for the settings page', async () => {
		const e = env();
		await call(e, 'u1', 'POST', '/api/blocked-channels', { id: 'ch-a' });
		await call(e, 'u1', 'POST', '/api/blocked-channels', { kind: 'user', id: 'chatty' });
		const list = await call(e, 'u1', 'GET', '/api/blocked-channels?details=true');
		const byId = Object.fromEntries(list.body.items.map((i: any) => [i.id, i]));
		assert.equal(byId['ch-a'].displayName, 'Channel A');
		assert.equal(byId['ch-a'].avatarUrl, 'https://images.example.test/a.jpg');
		assert.equal(byId.chatty.displayName, 'Chat Person');
	});

	it('gives a signed-out device the names of its list, localized, with no sign-in', async () => {
		const e = env();
		const res = await call(e, null, 'POST', '/api/blocked-channels/details', { items: [{ kind: 'channel', id: 'ch-b' }, { kind: 'user', id: 'chatty' }, { kind: 'channel', id: 'ch-a' }] });
		assert.equal(res.status, 200);
		assert.equal(res.headers.get('cache-control'), 'private, no-store');
		assert.deepEqual(res.body.items.map((i: any) => [i.kind, i.id, i.displayName]), [['channel', 'ch-b', 'Channel B'], ['user', 'chatty', 'Chat Person'], ['channel', 'ch-a', 'Channel A']]);
		assert.equal(res.body.items[0].displayNameLocalized?.ar, 'القناة ب');
		assert.equal(res.body.items[2].avatarUrl, 'https://images.example.test/a.jpg');
		// Bounded and validated
		const tooMany = Array.from({ length: MAX_DETAILS_ITEMS + 1 }, (_, i) => ({ kind: 'channel', id: `c${i}` }));
		assert.equal((await call(e, null, 'POST', '/api/blocked-channels/details', { items: tooMany })).status, 400);
		assert.equal((await call(e, null, 'POST', '/api/blocked-channels/details', { items: [{ kind: 'channel', id: '../x' }] })).status, 400);
	});

	it("refuses the viewer's own channel, a channel they help run, themselves, and unknown targets", async () => {
		const e = env();
		assert.equal((await call(e, 'u1', 'POST', '/api/blocked-channels', { id: 'ch-mine' })).body.code, 'own_channel');
		assert.equal((await call(e, 'u1', 'POST', '/api/blocked-channels', { id: 'ch-team' })).body.code, 'own_channel');
		const self = await call(e, 'u1', 'POST', '/api/blocked-channels', { kind: 'user', id: 'u1' });
		assert.equal(self.status, 400);
		assert.equal(self.body.code, 'self');
		assert.equal((await call(e, 'u1', 'POST', '/api/blocked-channels', { id: 'nope' })).status, 404);
		assert.equal((await call(e, 'u1', 'POST', '/api/blocked-channels', { kind: 'user', id: 'nobody' })).status, 404);
		assert.equal((await call(e, 'u1', 'POST', '/api/blocked-channels', { id: '../x' })).status, 400);
		assert.equal((await call(e, 'u1', 'POST', '/api/blocked-channels', { kind: 'video', id: 'ch-a' })).status, 400);
	});

	it('needs a signed-in viewer', async () => {
		const e = env();
		assert.equal((await call(e, null, 'GET', '/api/blocked-channels')).status, 401);
		assert.equal((await call(e, null, 'POST', '/api/blocked-channels', { id: 'ch-a' })).status, 401);
	});

	it('keeps at most MAX_VIEWER_BLOCKS', async () => {
		const e = env();
		for (let i = 0; i < MAX_VIEWER_BLOCKS; i++) await addViewerBlock(e.SEARCH_DB as never, 'u1', 'channel', `filler-${i}`);
		const full = await call(e, 'u1', 'POST', '/api/blocked-channels', { id: 'ch-a' });
		assert.equal(full.status, 409);
		assert.equal(full.body.code, 'limit_reached');
	});

	it("merges a signed-out device's list, skipping what can't be blocked, keeping its order", async () => {
		const e = env();
		await call(e, 'u1', 'POST', '/api/blocked-channels', { id: 'ch-b' });
		const merged = await call(e, 'u1', 'POST', '/api/blocked-channels/merge', {
			items: [
				{ kind: 'channel', id: 'ch-a' },
				{ kind: 'user', id: 'chatty' },
				{ kind: 'channel', id: 'ch-b' },
				{ kind: 'channel', id: 'ch-mine' },
				{ kind: 'channel', id: 'gone' },
				{ kind: 'user', id: 'u1' },
				{ kind: 'channel', id: 'ch-a' },
			],
		});
		assert.equal(merged.status, 200);
		assert.equal(merged.body.added, 2);
		assert.equal(merged.body.skipped, 5);
		const ids = merged.body.items.map((i: any) => i.id);
		assert.deepEqual(new Set(ids), new Set(['ch-a', 'chatty', 'ch-b']));
		assert.ok(ids.indexOf('ch-a') < ids.indexOf('chatty'), 'the device order is kept');
	});

	it('reads the list through its index only', async () => {
		const db = new SqliteD1() as unknown as D1Database;
		const plans = [
			['SELECT kind, target_id, created_at FROM viewer_blocks WHERE user_id = ? ORDER BY created_at DESC, target_id LIMIT ?', ['u1', 10]],
			['SELECT COUNT(*) AS n FROM viewer_blocks WHERE user_id = ?', ['u1']],
			["DELETE FROM viewer_blocks WHERE kind = 'user' AND target_id = ?", ['u1']],
		] as const;
		for (const [sql, params] of plans) {
			const { results } = await db.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...params).all<{ detail: string }>();
			const detail = (results ?? []).map((r) => r.detail).join(' | ');
			assert.match(detail, /USING (COVERING |PRIMARY KEY|INDEX)/, sql);
			assert.doesNotMatch(detail, /SCAN viewer_blocks(?! USING)/, sql);
		}
	});

	it('are in the GDPR export and erased with the account, also where others blocked the person', async () => {
		const e = env();
		await call(e, 'u1', 'POST', '/api/blocked-channels', { id: 'ch-a' });
		await call(e, 'u2', 'POST', '/api/blocked-channels', { kind: 'user', id: 'u1' });
		await call(e, 'u2', 'POST', '/api/blocked-channels', { id: 'ch-b' });

		const stores = { channel_sections: new MemoryBucket(), channel_tabs: new MemoryBucket(), watch_history: new MemoryBucket(), community_posts: new MemoryBucket(), playlists: new MemoryBucket(), 'upload-defaults': new MemoryBucket(), reports: new MemoryBucket(), subtitles: new MemoryBucket(), videos: new MemoryBucket() };
		const full = { ...stores, ...e, profiles: new MemoryBucket(), channels: new MemoryBucket() };
		const exported = await collectUserData(full as never, 'u1', new OperationBudget(1000));
		assert.deepEqual(exported.viewerBlocks.map((b: any) => [b.kind, b.id]), [['channel', 'ch-a']]);

		await eraseUserData(full as never, 'u1', new OperationBudget(10_000));
		const left = await e.SEARCH_DB.prepare('SELECT user_id, kind, target_id FROM viewer_blocks').all<{ user_id: string; kind: string; target_id: string }>();
		assert.deepEqual((left.results ?? []).map((r) => [r.user_id, r.kind, r.target_id]), [['u2', 'channel', 'ch-b']]);
	});
});
