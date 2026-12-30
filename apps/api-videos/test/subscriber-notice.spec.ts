/** A channel's owner hears of a new subscriber once per person in 30 days, live and stored alike; counts stay right. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { MessageType } from '../src/lib/queue';
import { SubscriptionCreate } from '../src/endpoints/channel/SubscriptionCreate';
import { SubscriptionDelete } from '../src/endpoints/channel/SubscriptionDelete';
import { MemoryBucket, MemoryQueue, buildApp } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';
import { createSqliteD1 } from './sqlite-d1';

const DAY = 86_400_000;
const channel = (id: string, userId: string) => ({ id, userId, name: id, dateCreated: '2026-01-01T00:00:00.000Z', dateModified: '2026-01-01T00:00:00.000Z', playlists: [], videos: [], subscriptions: [] });

function setup(t: any) {
	t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 5, 12) });
	const live: string[] = [];
	const sql = new SqliteD1();
	t.after(() => sql.db.close());
	const env = {
		SEARCH_DB: sql,
		NOTIFICATIONS_DB: createSqliteD1(),
		channels: new MemoryBucket({ noor: channel('noor', 'owner'), huda: channel('huda', 'owner'), mine: channel('mine', 'ada') }),
		profiles: new MemoryBucket({ ada: { id: 'ada' }, ben: { id: 'ben' } }),
		queue: new MemoryQueue(),
		WEBSOCKET_URL: 'https://realtime.test',
		COMMS: { fetch: async (_url: unknown, init: any) => { live.push(String(init?.body)); return new Response('{"success":true}'); } },
		INTERNAL_API_KEY: 'test',
	} as any;
	const ask = async (method: 'POST' | 'DELETE', user: string, id: string, as?: string) => {
		const work: Promise<unknown>[] = [];
		const app = buildApp((r) => { r.post('/c/:id/s', SubscriptionCreate); r.delete('/c/:id/s', SubscriptionDelete); }, { userId: user });
		const res = await app.request(`/c/${id}/s`, { method, headers: as ? { channelId: as } : {} }, env, { waitUntil: (p: Promise<unknown>) => work.push(p), passThroughOnException() {} } as never);
		await Promise.all(work);
		assert.ok(res.ok, `${method} ${res.status}`);
		return ((await res.json()) as any).result?.subscriberCount as number;
	};
	const stored = () => env.queue.messages.filter((m: any) => m.type === MessageType.NotificationCreate && m.payload.notificationKey === 'newSubscriber').length;
	const shown = () => live.filter((b) => b.includes('newSubscriber')).length;
	return { env, ask, stored, shown };
}

describe('new-subscriber notice', () => {
	it('comes once, however often someone leaves and returns; every return is counted', async (t) => {
		const { ask, stored, shown } = setup(t);
		for (let n = 0; n < 4; n++) {
			assert.equal(await ask('POST', 'ada', 'noor'), 1);
			await ask('DELETE', 'ada', 'noor');
			t.mock.timers.tick(DAY);
		}
		assert.deepEqual([stored(), shown()], [1, 1]);
		assert.equal(await ask('POST', 'ada', 'noor'), 1);
		assert.equal(await ask('POST', 'ada', 'noor', 'mine'), 2, 'as one of their channels: counted, the same person');
		assert.deepEqual([stored(), shown()], [1, 1]);
		assert.equal(await ask('POST', 'ben', 'noor'), 3);
		await ask('POST', 'ada', 'huda');
		assert.deepEqual([stored(), shown()], [3, 3], 'another person and another channel are news');
	});

	it('comes again after 30 days', async (t) => {
		const { ask, stored, shown } = setup(t);
		await ask('POST', 'ada', 'noor');
		await ask('DELETE', 'ada', 'noor');
		t.mock.timers.tick(30 * DAY - 1000);
		await ask('POST', 'ada', 'noor');
		await ask('DELETE', 'ada', 'noor');
		assert.deepEqual([stored(), shown()], [1, 1]);
		t.mock.timers.tick(1000);
		await ask('POST', 'ada', 'noor');
		assert.deepEqual([stored(), shown()], [2, 2]);
	});

	it('still comes when the lookup fails', async (t) => {
		const { env, ask, stored } = setup(t);
		env.SEARCH_DB = { prepare() { throw new Error('down'); } };
		await ask('POST', 'ada', 'noor');
		assert.equal(stored(), 1);
	});
});
