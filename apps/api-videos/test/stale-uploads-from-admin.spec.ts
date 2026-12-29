/** Admin's Stale uploads buttons, from admin-api's router into this app's own: what one sends, the other must take. */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import staleUploadsRouter from '../../admin-api/src/routers/staleUploads.router';
import { sqliteD1 } from '../../admin-api/test/d1-sqlite';
import { createUploadsInternalRouter } from '../src/endpoints/video/uploadsInternal';
import { handleReaperBatch, itemKey, type ReaperItem } from '../src/lib/uploads/reaper';
import { MemoryBucket } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';

const ID = '00000000-0000-4000-8000-000000000001';
const OTHER = '00000000-0000-4000-8000-000000000002';

function setup() {
	const settings = new MemoryBucket();
	const at = '2026-11-01T00:00:00.000Z';
	for (const videoId of [ID, OTHER]) settings.store.set(itemKey(videoId), JSON.stringify({ videoId, target: 'abandoned', status: 'would_delete', checks: 2, firstSeenAt: at, updatedAt: at }));
	const sent: any[] = [];
	const videosEnv = { global_settings: settings, videos: new MemoryBucket(), SEARCH_DB: new SqliteD1(), PROCESSING_CHECK_QUEUE: { send: async (m: unknown) => void sent.push(m) }, ENVIRONMENT: 'qa', BUNNY_TEST_LIBRARY: 'true', 'bunny-stream-key': 'key', bunny_stream_library_id: '1', bunny_hostname: 'x.b-cdn.net', BUNNY_NAME_PREFIX: '' } as any;
	const videos = new Hono().route('/internal/uploads', createUploadsInternalRouter() as never);
	const env = { REPORTS_DB: sqliteD1(), INTERNAL_API_KEY: 'k', VIDEOS: { fetch: async (url: string, init?: RequestInit) => videos.request(url, init, videosEnv) } };
	const admin = new Hono();
	admin.use('*', async (c, next) => {
		c.set('auth' as never, { userId: 'usr_admin', email: 'admin@example.com', roles: ['Admin'] } as never);
		await next();
	});
	admin.route('/stale', staleUploadsRouter as never);
	const post = async (path: string, json: unknown = {}) => {
		const res = await admin.request(`/stale/${path}`, { method: 'POST', body: JSON.stringify(json), headers: { 'content-type': 'application/json' } }, env as never);
		return { status: res.status, body: (await res.json()) as any };
	};
	const item = (id: string) => JSON.parse(settings.store.get(itemKey(id))!) as ReaperItem;
	const ids = async (status: string) => ((await (await admin.request(`/stale?status=${status}`, {}, env as never)).json()) as any).result.items.map((i: any) => i.videoId);
	return { post, item, ids, sent, settings, videosEnv };
}

describe('Stale uploads, from the admin button to the stored result', () => {
	// Bunny has no video
	const realFetch = globalThis.fetch;
	before(() => {
		globalThis.fetch = (async (url: string) => (/\/videos\?/.test(String(url)) ? Response.json({ items: [], totalItems: 0 }) : new Response('{}', { status: 404 }))) as never;
	});
	after(() => {
		globalThis.fetch = realFetch;
	});

	it('Retry starts a check the queue takes, Keep keeps, and only the chosen upload changes', async () => {
		const t = setup();
		assert.equal((await t.post('retry', { ids: [ID] })).status, 200);
		assert.deepEqual([t.item(ID).status, await t.ids('checking'), await t.ids('would_delete')], ['checking', [ID], [OTHER]]);

		let acked = 0;
		const [body] = t.sent.splice(0);
		await handleReaperBatch({ queue: 'q', messages: [{ id: 'm1', timestamp: new Date(), attempts: 1, body, ack: () => void acked++, retry: () => assert.fail('the check was refused') }] } as never, t.videosEnv);
		assert.equal(acked, 1);
		assert.deepEqual([t.item(ID).status, t.item(ID).why?.code], ['skipped', 'record_gone'], 'the check ran');

		assert.equal((await t.post('keep', { ids: [ID] })).status, 200);
		assert.deepEqual([t.item(ID).status, t.item(ID).keptBy, await t.ids('kept'), await t.ids('would_delete')], ['kept', 'usr_admin', [ID], [OTHER]]);
	});

	it('Delete now, Scan now, the mode switch and the test-library purge are taken too', async () => {
		const t = setup();
		for (const [path, json] of [['delete', { ids: [ID] }], ['scan', {}], ['mode', { mode: 'dry-run' }], ['test-library-purge', { action: 'stop' }]] as const) {
			const r = await t.post(path, json);
			assert.equal(r.status, 200, `${path}: ${JSON.stringify(r.body)}`);
		}
		assert.equal(t.sent.length, 1);
		assert.ok(![...t.settings.store.values()].some((v) => v.includes('admin@example.com')));
	});
});
