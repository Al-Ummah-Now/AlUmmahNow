import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { writeConfig } from '../src/config';
import { main } from '../src/main';
import { accountFor, openStore } from '../src/store/index';
import { fakeIo, json, jwt } from './helpers';

const SCOPE = 'videos:read videos:write channels:read channels:write analytics:read';
const channel = (id: string, name: string) => ({ id, name });
const LIST = {
	revision: 'r1',
	limit: 10,
	collaborators: [
		{ id: 'c1', channel: channel('chx', 'Noor'), state: 'accepted', analytics: true, invitedAt: '2026-12-01T00:00:00Z' },
		{ id: 'c2', channel: channel('chy', 'Huda'), state: 'waiting', analytics: false, invitedAt: '2026-12-01T00:00:00Z' },
	],
};
const ROW = { id: 'c9', state: 'waiting', channel: channel('ch1', 'First'), ownerChannel: channel('chx', 'Noor'), item: { kind: 'video', id: 'v9', title: 'An evening' }, analytics: true, canAnswer: true, invitedAt: '2026-12-01T00:00:00Z' };

async function setup(refused: string[] = []) {
	const calls: Array<{ method: string; url: string; body: unknown }> = [];
	const io = fakeIo({
		fetch: async (req: Request) => {
			const u = new URL(req.url);
			calls.push({ method: req.method, url: u.pathname.replace('/api/v1', '') + u.search, body: req.body ? JSON.parse(await req.clone().text()) : null });
			if (u.pathname === '/api/v1/channels/access') return json({ success: true, data: [{ id: 'ch1', userId: 'u1', name: 'First', handle: 'first', isMain: true, role: 'owner', capabilities: [] }] });
			if (u.pathname === '/api/v1/channels/by-handle/new') return json({ id: 'chn', name: 'New' });
			if (u.pathname.endsWith('/collaborators')) return json({ success: true, data: req.method === 'PUT' ? { ...LIST, refused: refused.map((channelId) => ({ channelId, code: 'cannot_invite' })) } : LIST });
			if (u.pathname === '/api/v1/channels/ch1/collaborations') return json({ success: true, data: { items: [ROW, { ...ROW, id: 'c8', item: undefined }], cursor: '5:c8', waiting: 2 } });
			return json({ success: true, data: ROW });
		},
	});
	const api = { access_token: jwt({ properties: { id: 'u1', email: 'a@example.com' }, scope: SCOPE }), refresh_token: 'r', expires_at: Date.now() + 3_600_000, scope: SCOPE, user: { id: 'u1', email: 'a@example.com' } };
	await (await openStore(io)).set(accountFor('default', 'api'), JSON.stringify({ v: 1, env: 'qa', resource: 'https://videos.api.qa.alummahnow.net', ...api }));
	await writeConfig(io, { version: 1, profiles: { default: { env: 'qa' } } });
	return { io, calls, run: (...argv: string[]) => main(argv, () => io), sent: (method: string) => calls.filter((c) => c.method === method) };
}

describe('aun videos collaborators', () => {
	it('lists them in the reader’s language', async () => {
		const { io, run } = await setup();
		assert.equal(await run('videos', 'collaborators', 'list', 'v1', '--lang', 'ar'), 0);
		assert.match(io.stdout.join('\n'), /Huda.*بانتظار الرد/);
	});

	it('invites by handle after the ones there; one that can’t be invited is named, and the exit code says so', async () => {
		const { io, run, sent } = await setup(['chn']);
		assert.equal(await run('videos', 'collaborators', 'invite', 'v1', '@new', '--share-analytics'), 1);
		assert.deepEqual(sent('PUT')[0], { method: 'PUT', url: '/videos/v1/collaborators', body: { revision: 'r1', collaborators: [{ channelId: 'chx', analytics: true }, { channelId: 'chy', analytics: false }, { channelId: 'chn', analytics: true }] } });
		assert.match(io.stdout.join('\n'), /@new can’t be invited/);
	});

	it('removes only when confirmed; a recording has its own route', async () => {
		const { run, sent } = await setup();
		assert.equal(await run('videos', 'collaborators', 'remove', 's1', 'chx', '--kind', 'stream'), 2);
		assert.equal(sent('PUT').length, 0);
		assert.equal(await run('videos', 'collaborators', 'remove', 's1', 'chx', '--kind', 'stream', '--yes'), 0);
		assert.equal(sent('PUT')[0]!.url, '/live-streams/s1/collaborators');
	});

	it('shares analytics, orders, and refuses what makes no sense before it writes', async () => {
		const { run, sent } = await setup();
		assert.equal(await run('videos', 'collaborators', 'analytics', 'v1', 'chy', '--on'), 0);
		assert.equal(await run('videos', 'collaborators', 'order', 'v1', 'chy'), 0);
		assert.deepEqual(sent('PUT').map((c) => (c.body as { collaborators: unknown }).collaborators), [
			[{ channelId: 'chx', analytics: true }, { channelId: 'chy', analytics: true }],
			[{ channelId: 'chy', analytics: false }, { channelId: 'chx', analytics: true }],
		]);
		for (const argv of [['analytics', 'v1', 'chy'], ['analytics', 'v1', 'chy', '--on', '--off'], ['invite', 'v1'], ['remove', 'v1', 'chx', 'chy', '--yes'], ['remove', 'v1', 'unknown', '--yes'], ['order', 'v1', 'chx', '--share-analytics'], ['swap', 'v1']])
			assert.equal(await run('videos', 'collaborators', ...argv), 2, argv.join(' '));
		assert.equal(sent('PUT').length, 2);
	});
});

describe('aun collaborations', () => {
	it('lists invitations, with one whose video isn’t shown, and says how to go on', async () => {
		const { io, run } = await setup();
		assert.equal(await run('collaborations'), 0);
		assert.match(io.stdout.join('\n'), /Noor.*Waiting.*An evening/);
		assert.match(io.stdout.join('\n'), /can’t be shown/);
		assert.match(io.stdout.join('\n'), /--cursor 5:c8/);
	});

	it('accept and withdraw are confirmed; decline goes at once', async () => {
		const { run, sent } = await setup();
		for (const action of ['accept', 'withdraw']) {
			assert.equal(await run('collaborations', action, 'c9'), 2);
			assert.equal(sent('POST').length, 0);
		}
		for (const argv of [['accept', 'c9', '--yes'], ['withdraw', 'c9', '--yes'], ['decline', 'c9', '--refuse-channel']]) assert.equal(await run('collaborations', ...argv), 0);
		assert.deepEqual(sent('POST').map((c) => c.url), ['/collaborations/c9/accept', '/collaborations/c9/withdraw', '/collaborations/c9/decline']);
		assert.deepEqual(sent('POST')[2]!.body, { refuseChannel: true });
	});

	it('reads one, its preview and shared analytics; the settings change only what is named', async () => {
		const { run, sent } = await setup();
		for (const argv of [['get', 'c9'], ['preview', 'c9'], ['analytics', 'c9', '--from', '2026-12-01'], ['settings'], ['settings', '--show-in-tabs', 'no', '--refuse', '@new,chy']]) assert.equal(await run('collaborations', ...argv), 0, argv.join(' '));
		const urls = sent('GET').map((c) => c.url);
		for (const url of ['/collaborations/c9', '/collaborations/c9/preview', '/collaborations/c9/analytics?dateFrom=2026-12-01', '/channels/ch1/collaboration-settings']) assert.ok(urls.includes(url), url);
		assert.deepEqual(sent('PUT').map((c) => c.body), [{ showInTabs: false, refuseChannels: ['chn', 'chy'] }]);
		assert.equal(await run('collaborations', 'settings', '--who-can-invite', 'friends'), 2);
	});
});
