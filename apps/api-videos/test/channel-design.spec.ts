/**
 * Channel design API (wiki AUN-CHANNEL-DESIGN §3, §4, §14): Studio's draft (etag), publish as an
 * admin job (idempotent, versioned, clamped colours), Undo/Restore, the public read, the entitlement
 * (owner's tier; 403 channel_design_not_in_tier) and the channel capability.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { channelDesignKeys, type PublishedChannelDesign } from '@al-ummah/shared-types';
import { assignTier, saveTier } from '../src/lib/creatorTiers';
import { removeChannelPostsAndSections } from '../src/lib/channelDeletion';
import {
	ChannelDesignDraftSave, ChannelDesignFetch, ChannelDesignJobFetch, ChannelDesignPublish, ChannelDesignRestore, ChannelDesignStudioFetch,
} from '../src/endpoints/channel/channelDesign';
import { MemoryBucket, MemoryQueue, JobsQueue, buildApp, drainJobs } from './helpers';
import { designPanel, resetDesign } from '../src/lib/channel-design/admin';
import { SqliteD1 } from './search-sqlite-d1';
import { Hono } from 'hono';
import { fromHono } from 'chanfana';
import { ChannelByHandleFetch } from '../src/endpoints/channel/channelHandle';
import { ChannelFetch } from '../src/endpoints/channel/channelFetch';
import { handleKey } from '../src/lib/channelHandles';
import { channelIdMiddleware } from '../src/middleware/auth';

const register = (r: any) => {
	r.get('/api/channels/:id/design', ChannelDesignFetch);
	r.get('/api/channels/:id/design/draft', ChannelDesignStudioFetch);
	r.put('/api/channels/:id/design/draft', ChannelDesignDraftSave);
	r.post('/api/channels/:id/design/publish', ChannelDesignPublish);
	r.post('/api/channels/:id/design/restore', ChannelDesignRestore);
	r.get('/api/channels/:id/design/jobs/:jobId', ChannelDesignJobFetch);
};
const as = (userId: string | null) => buildApp(register, userId ? { userId } : null);

/** Mirrors index.ts: the auth context, then channelIdMiddleware on /api/* (Studio sends the `channelId` header). */
function asMember(userId: string) {
	const app = new Hono();
	app.use('*', async (c, next) => {
		c.set('auth' as never, { userId, email: `${userId}@test.local`, payload: {} } as never);
		c.set('userId' as never, userId as never);
		await next();
	});
	app.use('/api/*', channelIdMiddleware);
	register(fromHono(app));
	return app;
}
const withChannel = (init: RequestInit) => ({ ...init, headers: { ...(init.headers as Record<string, string>), channelId: 'ch1' } });

async function setup(ownerTier = 'unlimited') {
	const db = new SqliteD1() as unknown as D1Database;
	if (ownerTier === 'small') await saveTier(db, 'small', { name: 'Small', perHour: 5, perDay: 10, maxConcurrent: 2, maxChannels: 1 }, 'admin-1', { create: true });
	await assignTier(db, 'owner', ownerTier, 'admin-1');
	const env = {
		SEARCH_DB: db,
		ADMIN_JOBS_QUEUE: new JobsQueue(),
		channels: new MemoryBucket({
			ch1: {
				id: 'ch1', userId: 'owner', name: 'Noor', handle: 'noor', dateCreated: '2026-01-01T00:00:00.000Z', dateModified: '2026-01-01T00:00:00.000Z',
				members: [{ userId: 'admin-member', role: 'admin' }, { userId: 'editor-member', role: 'editor' }],
			},
		}),
		channel_sections: new MemoryBucket({ 'ch1/sec-videos': { id: 'sec-videos', channelId: 'ch1', type: 'videos' } }),
		channel_tabs: new MemoryBucket({ [handleKey('noor')]: { handle: 'noor', channelId: 'ch1', userId: 'owner', dateClaimed: '2026-01-01T00:00:00.000Z' } }),
	};
	return env;
}

const json = (body: unknown) => ({ method: 'PUT', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
const post = (body: unknown) => ({ ...json(body), method: 'POST' });

describe('channel design API', () => {
	it('saves a draft with etags, publishes it as a job, and serves the clamped design', async () => {
		const env = await setup();
		const owner = as('owner');

		const view = await (await owner.request('/api/channels/ch1/design/draft', {}, env)).json() as any;
		assert.equal(view.result.entitled, true);
		assert.equal(view.result.draftEtag, null);
		assert.equal(view.result.draft.themeRef, null);
		assert.ok(view.result.themes.some((t: any) => t.ref === 'nahas@1.0.0' && t.builtIn));

		const draft = { themeRef: 'nahas@1.0.0', modes: 'dark', accent: '#2E7D32', font: 'naskh', layout: [{ kind: 'section', id: 's-1', sectionId: 'sec-videos' }] };
		const saved = await owner.request('/api/channels/ch1/design/draft', json({ draft, etag: null }), env);
		assert.equal(saved.status, 200);
		const { etag } = ((await saved.json()) as any).result;
		// A second "first draft" (another tab) is stale
		assert.equal((await owner.request('/api/channels/ch1/design/draft', json({ draft, etag: null }), env)).status, 409);
		// Publishing a draft other than the one shown is refused
		assert.equal((await owner.request('/api/channels/ch1/design/publish', post({ etag: 'v999', idempotencyKey: 'click-0001' }), env)).status, 409);

		const queued = await owner.request('/api/channels/ch1/design/publish', post({ etag, idempotencyKey: 'click-0001' }), env);
		assert.equal(queued.status, 202);
		const job = ((await queued.json()) as any).result.job;
		// The same click again: the same job, nothing new queued
		const again = ((await (await owner.request('/api/channels/ch1/design/publish', post({ etag, idempotencyKey: 'click-0001' }), env)).json()) as any).result.job;
		assert.equal(again.id, job.id);

		await drainJobs(env as never);
		const done = ((await (await owner.request(`/api/channels/ch1/design/jobs/${job.id}`, {}, env)).json()) as any).result.job;
		assert.equal(done.status, 'succeeded');
		assert.equal(done.version, 1);

		const record = env.channels.read('ch1') as { design: PublishedChannelDesign; dateModified: string };
		assert.equal(record.design.version, 1);
		assert.equal(record.design.accent, '#2e7d32');
		assert.equal(record.design.derivedFor, 'nahas@1.0.0');
		assert.deepEqual(Object.keys(record.design.tokens), ['dark'], 'dark only: no light tokens');
		assert.ok(Object.keys(record.design.vars.dark ?? {}).length > 0);
		assert.ok(record.design.checks.dark!.every((c) => c.ratio >= c.min - 0.01), 'every check passes');
		assert.notEqual(record.dateModified, '2026-01-01T00:00:00.000Z', 'cached views refresh');
		assert.ok(env.channel_sections.read(channelDesignKeys.version('ch1', 1)));

		const pub = await as(null).request('/api/channels/ch1/design', {}, env);
		assert.equal(pub.status, 200);
		const body = (await pub.json()) as any;
		assert.equal(body.result.design.version, 1);
		assert.equal(body.result.summary.themeId, 'nahas');
		assert.equal(body.result.themeCss, null, 'built-ins ship with every app');
	});

	it('restores a past version as the next one (Undo publish)', async () => {
		const env = await setup();
		const owner = as('owner');
		let etag: string | null = null;
		for (const [i, accent] of ['#1565c0', '#c62828'].entries()) {
			etag = ((await (await owner.request('/api/channels/ch1/design/draft', json({ draft: { accent }, etag }), env)).json()) as any).result.etag;
			await owner.request('/api/channels/ch1/design/publish', post({ etag, idempotencyKey: `publish-${i}-key` }), env);
			await drainJobs(env as never);
		}
		assert.equal((env.channels.read('ch1') as any).design.accent, '#c62828');
		const restored = await owner.request('/api/channels/ch1/design/restore', post({ version: 1, idempotencyKey: 'undo-0001' }), env);
		assert.equal(restored.status, 202);
		await drainJobs(env as never);
		const design = (env.channels.read('ch1') as any).design as PublishedChannelDesign;
		assert.equal(design.version, 3);
		assert.equal(design.accent, '#1565c0');
		const view = ((await (await owner.request('/api/channels/ch1/design/draft', {}, env)).json()) as any).result;
		assert.deepEqual(view.history.map((h: any) => h.version), [3, 2, 1]);
		assert.equal((await owner.request('/api/channels/ch1/design/restore', post({ version: 9, idempotencyKey: 'undo-0002' }), env)).status, 404);
	});

	it('an admin reset removes the published design, keeps the draft and history, tells the owner, and outlasts publishes asked for before it', async () => {
		const env = { ...(await setup()), queue: new MemoryQueue() };
		const owner = as('owner');
		let etag = ((await (await owner.request('/api/channels/ch1/design/draft', json({ draft: { accent: '#1565c0' }, etag: null }), env)).json()) as any).result.etag;
		await owner.request('/api/channels/ch1/design/publish', post({ etag, idempotencyKey: 'publish-a-key' }), env);
		await drainJobs(env as never);
		// A second publish is asked for, and not yet run, when the admin resets
		etag = ((await (await owner.request('/api/channels/ch1/design/draft', json({ draft: { accent: '#c62828' }, etag }), env)).json()) as any).result.etag;
		const pending = ((await (await owner.request('/api/channels/ch1/design/publish', post({ etag, idempotencyKey: 'publish-b-key' }), env)).json()) as any).result.job;

		await assert.rejects(resetDesign(env as never, 'ch1', 'admin-1', 'short'), { code: 'invalid_reason' });
		await new Promise((r) => setTimeout(r, 5));
		const { reset } = await resetDesign(env as never, 'ch1', 'admin-1', 'Colours imitate an official body');
		assert.equal(reset?.version, 1);
		assert.equal(reset?.reason, 'Colours imitate an official body');
		await drainJobs(env as never);

		const record = env.channels.read('ch1') as any;
		assert.equal(record.design, undefined, 'the platform default');
		assert.equal(record.designReset.by, 'admin-1');
		const skipped = ((await (await owner.request(`/api/channels/ch1/design/jobs/${pending.id}`, {}, env)).json()) as any).result.job;
		assert.equal(skipped.status, 'succeeded');
		assert.equal(skipped.version, null, 'the earlier publish did not bring it back');
		assert.equal(((await (await as(null).request('/api/channels/ch1/design', {}, env)).json()) as any).result.design, null);

		const panel = await designPanel(env as never, 'ch1');
		assert.equal(panel.published, null);
		assert.deepEqual(panel.history.map((h) => h.version), [1]);
		assert.equal(panel.reset?.reason, 'Colours imitate an official body');
		const studio = ((await (await owner.request('/api/channels/ch1/design/draft', {}, env)).json()) as any).result;
		assert.equal(studio.draft.accent, '#c62828', 'the draft is kept');

		const notice = env.queue.messages.map((m: any) => m.payload).find((p: any) => p?.notificationKey === 'channelDesignResetByTeam');
		assert.deepEqual([notice?.recipientUserId, notice?.params?.reason], ['owner', 'Colours imitate an official body']);
		// Again: nothing to reset, nothing new told
		assert.equal((await resetDesign(env as never, 'ch1', 'admin-1', 'Colours imitate an official body')).reset, null);
		assert.equal(env.queue.messages.filter((m: any) => m.payload?.notificationKey === 'channelDesignResetByTeam').length, 1);
		await assert.rejects(designPanel(env as never, 'nope'), { code: 'channel_not_found' });

		// The owner may publish again after the reset
		await owner.request('/api/channels/ch1/design/publish', post({ etag, idempotencyKey: 'publish-c-key' }), env);
		await drainJobs(env as never);
		assert.equal((env.channels.read('ch1') as any).design.accent, '#c62828');
	});

	it('names the field of an invalid draft', async () => {
		const env = await setup();
		const owner = as('owner');
		const bad = async (draft: unknown) => ((await (await owner.request('/api/channels/ch1/design/draft', json({ draft, etag: null }), env)).json()) as any);
		assert.equal((await bad({ accent: 'red' })).field, 'accent');
		assert.equal((await bad({ themeRef: 'nope@1.0.0' })).detail, 'not_installed');
		assert.equal((await bad({ layout: [{ kind: 'section', id: 's-1', sectionId: 'not-mine' }] })).field, 'layout');
		assert.equal((await bad({ font: 'comic' })).field, 'font');
	});

	it('lets the owner and channel admins design; editors and others may not', async () => {
		const env = await setup();
		assert.equal((await as('admin-member').request('/api/channels/ch1/design/draft', {}, env)).status, 200);
		assert.equal((await as('editor-member').request('/api/channels/ch1/design/draft', {}, env)).status, 403);
		assert.equal((await as('stranger').request('/api/channels/ch1/design/draft', {}, env)).status, 403);
		assert.equal((await as('stranger').request('/api/channels/nope/design/draft', {}, env)).status, 404);
	});

	it('without the entitlement: Studio shows the upgrade state, edits are refused, pages use the platform default', async () => {
		const env = await setup();
		const owner = as('owner');
		const etag = ((await (await owner.request('/api/channels/ch1/design/draft', json({ draft: { accent: '#2e7d32' }, etag: null }), env)).json()) as any).result.etag;
		await owner.request('/api/channels/ch1/design/publish', post({ etag, idempotencyKey: 'publish-key-1' }), env);
		await drainJobs(env as never);
		// The owner moves to a tier without channel design
		await saveTier(env.SEARCH_DB, 'small', { name: 'Small', perHour: 5, perDay: 10, maxConcurrent: 2, maxChannels: 1 }, 'admin-1', { create: true });
		await assignTier(env.SEARCH_DB, 'owner', 'small', 'admin-1');

		const view = ((await (await owner.request('/api/channels/ch1/design/draft', {}, env)).json()) as any).result;
		assert.equal(view.entitled, false);
		assert.ok(['pay', 'request', 'closed'].includes(view.upgrade));
		const refused = await owner.request('/api/channels/ch1/design/draft', json({ draft: { accent: '#000000' }, etag: view.draftEtag }), env);
		assert.equal(refused.status, 403);
		assert.equal(((await refused.json()) as any).error, 'channel_design_not_in_tier');
		const pub = ((await (await as(null).request('/api/channels/ch1/design', {}, env)).json()) as any).result;
		assert.equal(pub.design, null);
		// The stored design stays for when the tier comes back
		assert.equal((env.channels.read('ch1') as any).design.version, 1);
	});

	it('channel deletion removes the draft and the versions', async () => {
		const env = await setup();
		await env.channel_sections.put(channelDesignKeys.draft('ch1'), '{}');
		await env.channel_sections.put(channelDesignKeys.version('ch1', 1), '{}');
		await env.channel_sections.put(channelDesignKeys.draft('ch2'), '{}');
		await removeChannelPostsAndSections({ community_posts: new MemoryBucket() as never, channel_sections: env.channel_sections as never }, 'ch1');
		assert.deepEqual([...env.channel_sections.store.keys()], [channelDesignKeys.draft('ch2')]);
	});

	it('the @handle read carries the design summary while the owner is entitled, like the read by id', async () => {
		const env = await setup();
		const owner = as('owner');
		const etag = ((await (await owner.request('/api/channels/ch1/design/draft', json({ draft: { themeRef: 'nahas@1.0.0', modes: 'dark', accent: '#2e7d32' }, etag: null }), env)).json()) as any).result.etag;
		await owner.request('/api/channels/ch1/design/publish', post({ etag, idempotencyKey: 'publish-handle-1' }), env);
		await drainJobs(env as never);

		const reads = buildApp((r: any) => {
			r.get('/api/channels/by-handle/:handle', ChannelByHandleFetch);
			r.get('/api/channels/:id', ChannelFetch);
		}, { userId: 'viewer' });
		const byHandle = await reads.request('/api/channels/by-handle/noor', {}, env);
		assert.equal(byHandle.status, 200);
		const summary = ((await byHandle.json()) as any).design;
		assert.equal(summary?.version, 1);
		assert.equal(summary.themeId, 'nahas');
		assert.equal(summary.modes, 'dark', 'dark only reaches the @handle page');
		assert.equal(summary.accent, '#2e7d32');
		const byId = (await (await reads.request('/api/channels/ch1', {}, env)).json()) as any;
		assert.deepEqual(summary, byId.design, 'both reads give the same summary');

		// The owner's tier drops channel design: the page renders the platform default
		await saveTier(env.SEARCH_DB, 'small', { name: 'Small', perHour: 5, perDay: 10, maxConcurrent: 2, maxChannels: 1 }, 'admin-1', { create: true });
		await assignTier(env.SEARCH_DB, 'owner', 'small', 'admin-1');
		const dropped = (await (await reads.request('/api/channels/by-handle/noor', {}, env)).json()) as any;
		assert.equal(dropped.id, 'ch1');
		assert.equal(dropped.design, undefined);
	});

	it('a channel admin acting as the channel (channelId header) saves, publishes and restores; an editor is refused', async () => {
		const env = await setup();
		const admin = asMember('admin-member');
		const saved = await admin.request('/api/channels/ch1/design/draft', withChannel(json({ draft: { accent: '#1565c0' }, etag: null })), env);
		assert.equal(saved.status, 200, await saved.clone().text());
		const { etag } = ((await saved.json()) as any).result;
		const published = await admin.request('/api/channels/ch1/design/publish', withChannel(post({ etag, idempotencyKey: 'admin-publish-1' })), env);
		assert.equal(published.status, 202, await published.clone().text());
		await drainJobs(env as never);
		assert.equal((env.channels.read('ch1') as any).design.version, 1);
		const restored = await admin.request('/api/channels/ch1/design/restore', withChannel(post({ version: 1, idempotencyKey: 'admin-restore-1' })), env);
		assert.equal(restored.status, 202, await restored.clone().text());

		const editor = asMember('editor-member');
		for (const [path, init] of [
			['/api/channels/ch1/design/draft', json({ draft: { accent: '#000000' }, etag: null })],
			['/api/channels/ch1/design/publish', post({ etag, idempotencyKey: 'editor-publish-1' })],
			['/api/channels/ch1/design/restore', post({ version: 1, idempotencyKey: 'editor-restore-1' })],
		] as const) {
			const res = await editor.request(path, withChannel(init), env);
			assert.equal(res.status, 403, `${path}: ${await res.clone().text()}`);
		}
	});
});
