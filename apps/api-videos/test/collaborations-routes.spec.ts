/**
 * Channel collaborations through the mounted app (src/index.ts): sign-in, the feature switch, the active
 * channel's check and the handlers, as a request meets them (AUN-958).
 */
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import { API_ERROR_CATALOGUE, DEFAULT_MAX_COLLABORATORS, syncLiveMetadata, syncOwnership, type SearchDb } from '@al-ummah/shared-types';
import worker from '../src/index';
import { __resetClientForTests } from '../src/lib/openauth-client';
import { clearRevocationCache } from '../src/lib/token-revocation';
import { transformChannelToView } from '../src/lib/transformations';
import { writeBan } from '../src/lib/admin/bans';
import { sendCollaborationNotices } from '../src/lib/collaborationNotices';
import { MemoryBucket, MemoryQueue, videoFixture } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';
import { createSqliteD1 } from './sqlite-d1';

const ISSUER = 'https://auth.test.example';
const DAY = 86_400_000;
let sign: (userId: string) => Promise<string>;
let realFetch: typeof fetch;

before(async () => {
	const { publicKey, privateKey } = await generateKeyPair('ES256');
	const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'ES256', use: 'sig' };
	sign = (userId) =>
		new SignJWT({ mode: 'access', type: 'user', properties: { id: userId, email: `${userId}@test.example` } })
			.setProtectedHeader({ alg: 'ES256', kid: 'k1' }).setIssuer(ISSUER).setAudience('client-1').setSubject(`user:${userId}`).setIssuedAt().setExpirationTime('15m').sign(privateKey);
	realFetch = globalThis.fetch;
	globalThis.fetch = (async (input: RequestInfo | URL) => {
		const { pathname } = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
		if (pathname === '/.well-known/oauth-authorization-server') return Response.json({ issuer: ISSUER, jwks_uri: `${ISSUER}/.well-known/jwks.json` });
		if (pathname === '/.well-known/jwks.json') return Response.json({ keys: [jwk] });
		return new Response('not found', { status: 404 });
	}) as typeof fetch;
});
after(() => {
	globalThis.fetch = realFetch;
});
beforeEach(() => {
	__resetClientForTests();
	clearRevocationCache();
});

const channel = (id: string, userId: string, extra: Record<string, unknown> = {}) => ({ id, userId, name: `Name ${id}`, handle: id, dateCreated: '2026-01-01T00:00:00Z', dateModified: '2026-01-01T00:00:00Z', subscriptions: [], members: [], ...extra });
const TEAM = [{ userId: 'editor', role: 'editor' }, { userId: 'mod', role: 'moderator' }, { userId: 'boss', role: 'admin' }];

async function setup(options: { on?: boolean } = {}) {
	const sql = new SqliteD1();
	const db = sql as unknown as SearchDb;
	if (options.on !== false) sql.db.prepare("INSERT INTO feature_switches (key, enabled, version, updated_by, updated_at) VALUES ('collaborations', 1, 1, 'admin', 'now')").run();
	const channels = new MemoryBucket({
		a: channel('a', 'owner', { members: TEAM }),
		b: channel('b', 'bee', { members: [{ userId: 'bee-admin', role: 'admin' }, { userId: 'bee-editor', role: 'editor' }] }),
		c: channel('c', 'cee'),
		d: channel('d', 'dee'),
		mine: channel('mine', 'owner'),
	});
	const videos = new MemoryBucket();
	const notifications = createSqliteD1();
	const env = { SEARCH_DB: sql, NOTIFICATIONS_DB: notifications, channels, videos, profiles: new MemoryBucket(), global_settings: new MemoryBucket(), queue: new MemoryQueue(), Issuer: ISSUER, ClientId: 'client-1', ENVIRONMENT: 'qa', INTERNAL_API_KEY: 'k'.repeat(40), CORS_ORIGINS: '' } as Record<string, unknown>;
	let version = 1;
	const video = async (id: string, extra: Record<string, unknown> = {}, indexed = true) => {
		const record = videoFixture({ id, channelId: 'a', userId: 'owner', title: `Video ${id}`, ...extra });
		await videos.put(id, JSON.stringify(record));
		if (indexed) await syncOwnership(db, 'video', id, record, Date.now(), version++);
	};
	await video('v1');
	const pending: Promise<unknown>[] = [];
	const call = async (userId: string | null, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
		const res = await worker.fetch(
			new Request(`https://videos.test${path}`, { method, ...(body !== undefined ? { body: JSON.stringify(body) } : {}), headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(userId ? { Authorization: `Bearer ${await sign(userId)}` } : {}), ...headers } }),
			env as never,
			{ waitUntil: (p: Promise<unknown>) => void pending.push(p), passThroughOnException() {} } as never,
		);
		const text = await res.text();
		await Promise.allSettled(pending.splice(0));
		return { status: res.status, body: JSON.parse(text) as any, text };
	};
	const read = async (id = 'v1', user = 'owner', kind = 'videos') => (await call(user, 'GET', `/api/${kind}/${id}/collaborators`)).body.data;
	const save = async (list: Array<string | { channelId: string; analytics?: boolean }>, options: { id?: string; user?: string; revision?: string; kind?: string; headers?: Record<string, string> } = {}) => {
		const { id = 'v1', user = 'owner', kind = 'videos' } = options;
		return call(user, 'PUT', `/api/${kind}/${id}/collaborators`, { revision: options.revision ?? (await read(id, 'owner', kind)).revision, collaborators: list.map((c) => (typeof c === 'string' ? { channelId: c } : c)) }, options.headers);
	};
	const rows = (where = '1') => sql.db.prepare(`SELECT id, channel_id, state, position, analytics FROM collaborations WHERE ${where} ORDER BY position, invited_at`).all() as Array<Record<string, any>>;
	return { sql, notifications, db, env, channels, videos, video, call, read, save, rows };
}
const states = (data: any) => data.collaborators.map((c: any) => `${c.channel.id}:${c.state}`);
const code = (res: { status: number; body: any }) => [res.status, res.body.code];

describe('the switch and the sign-in', () => {
	it('off: every route answers feature_off; signed out: 401', async () => {
		const off = await setup({ on: false });
		const on = await setup();
		for (const [method, path] of [
			['GET', '/api/videos/v1/collaborators'], ['PUT', '/api/videos/v1/collaborators'], ['GET', '/api/live-streams/s/collaborators'], ['PUT', '/api/live-streams/s/collaborators'], ['GET', '/api/channels/b/collaborations'],
			['GET', '/api/channels/b/collaboration-settings'], ['PUT', '/api/channels/b/collaboration-settings'], ['GET', '/api/collaborations/x'], ['POST', '/api/collaborations/x/accept'], ['POST', '/api/collaborations/x/decline'], ['POST', '/api/collaborations/x/withdraw'],
		]) {
			const body = method === 'GET' ? undefined : {};
			assert.deepEqual(code(await off.call('owner', method, path, body)), [404, 'feature_off'], `${method} ${path}`);
			assert.equal((await on.call(null, method, path, method === 'PUT' && path.endsWith('collaborators') ? { revision: '', collaborators: [] } : body)).status, 401, `${method} ${path}`);
		}
	});
});

describe('the owner side’s Save', () => {
	it('invites, keeps the order, changes analytics, removes, and says where the link goes', async () => {
		const t = await setup();
		const first = await t.save([{ channelId: 'b', analytics: true }, 'c']);
		assert.equal(first.status, 200, first.text);
		assert.deepEqual(states(first.body.data), ['b:waiting', 'c:waiting']);
		const [b] = first.body.data.collaborators;
		assert.match(b.link, new RegExp(`^https://.+/studio/collaborations/${b.id}$`));
		assert.deepEqual([b.analytics, b.channel.name, first.body.data.limit, first.body.data.refused], [true, 'Name b', DEFAULT_MAX_COLLABORATORS, []]);
		const swapped = await t.save(['c', { channelId: 'b', analytics: false }, 'd']);
		assert.deepEqual(states(swapped.body.data), ['c:waiting', 'b:waiting', 'd:waiting']);
		assert.equal(swapped.body.data.collaborators[1].analytics, false);
		assert.equal(swapped.body.data.collaborators[1].id, b.id, 'the same invitation');
		const fewer = await t.save(['c']);
		assert.deepEqual(states(fewer.body.data), ['c:waiting']);
		assert.deepEqual(t.rows("state = 'cancelled'").map((r) => r.channel_id).sort(), ['b', 'd']);
	});

	it('owner, admins and editors save; a moderator may not; nobody else learns the video is there', async () => {
		const t = await setup();
		for (const user of ['owner', 'boss', 'editor']) assert.equal((await t.save(['b'], { user })).status, 200, user);
		assert.deepEqual(code(await t.save(['b'], { user: 'mod' })), [403, 'forbidden']);
		assert.deepEqual(code(await t.save(['b'], { user: 'bee' })), [404, 'not_found']);
		assert.deepEqual(code(await t.call('bee', 'GET', '/api/videos/v1/collaborators')), [404, 'not_found']);
		assert.deepEqual(code(await t.call('owner', 'GET', '/api/videos/none/collaborators')), [404, 'not_found']);
		// While acting as the channel
		assert.equal((await t.save(['b', 'c'], { user: 'editor', headers: { channelId: 'a' } })).status, 200);
	});

	it('a list saved from an old copy is refused with the current one, and nothing is saved', async () => {
		const t = await setup();
		const { revision } = await t.read();
		assert.equal((await t.save(['b'], { revision })).status, 200);
		const late = await t.save(['c'], { revision });
		assert.deepEqual(code(late), [409, 'changed_elsewhere']);
		assert.deepEqual(states(late.body.data), ['b:waiting']);
		assert.deepEqual(t.rows().map((r) => r.channel_id), ['b']);
	});

	it('two editors saving at the same moment: one list, never a mix', async () => {
		const t = await setup();
		const { revision } = await t.read();
		const done = await Promise.all([t.save(['b'], { revision }), t.save(['c'], { revision, user: 'editor' })]);
		assert.deepEqual(done.map((r) => r.status).sort(), [200, 409]);
		assert.equal(t.rows().length, 1);
	});

	it('refuses the owner channel, a channel twice and too many, before anything is written', async () => {
		const t = await setup();
		assert.deepEqual(code(await t.save(['b', 'a'])), [400, 'own_channel']);
		assert.deepEqual(code(await t.save(['b', 'b'])), [400, 'duplicate_channel']);
		const many = Array.from({ length: DEFAULT_MAX_COLLABORATORS + 1 }, (_, i) => `x${i}`);
		assert.deepEqual(code(await t.save(many)), [409, 'collaborator_limit']);
		assert.equal(t.rows().length, 0);
	});

	it('someone who owns both channels is credited at once, an editor who owns the other is not (R8)', async () => {
		const t = await setup();
		assert.deepEqual(states((await t.save(['mine'])).body.data), ['mine:accepted']);
		await t.channels.put('eds', JSON.stringify(channel('eds', 'editor')));
		assert.deepEqual(states((await t.save(['mine', 'eds'], { user: 'editor' })).body.data), ['mine:accepted', 'eds:waiting']);
	});

	it('an invitation that ran out yesterday, not swept, can be sent again: one waiting row, one expired event', async () => {
		const t = await setup();
		await t.save(['b']);
		const [{ id }] = t.rows();
		t.sql.db.prepare('UPDATE collaborations SET invited_at = invited_at - ?1, expires_at = expires_at - ?1').run(15 * DAY);
		assert.deepEqual(states(await t.read()), ['b:expired']);
		const again = await t.save(['b']);
		assert.deepEqual([again.status, states(again.body.data), again.body.data.refused], [200, ['b:waiting'], []]);
		assert.deepEqual(t.rows().map((r) => r.state).sort(), ['expired', 'waiting']);
		assert.deepEqual((t.sql.db.prepare("SELECT collaboration_id FROM collaboration_events WHERE event = 'expired'").all() as any[]).map((e) => e.collaboration_id), [id]);
	});

	it('a video still processing right after upload has its index row, and one whose row was lost gets it back', async () => {
		const t = await setup();
		await t.video('new', { uploadStatus: 'uploading', isPublic: false });
		assert.deepEqual(states((await t.save(['b'], { id: 'new' })).body.data), ['b:waiting']);
		await t.video('lost', { uploadStatus: 'processing' }, false);
		assert.deepEqual(states((await t.save(['b'], { id: 'lost' })).body.data), ['b:waiting']);
		assert.equal((t.sql.db.prepare("SELECT channel_id FROM content_ownership WHERE id = 'lost'").get() as any).channel_id, 'a');
	});

	it('when the index row can’t be written the save says so and nothing is half saved', async () => {
		const t = await setup();
		await t.video('stuck', {}, false);
		t.sql.db.exec("CREATE TRIGGER stuck BEFORE INSERT ON content_ownership WHEN NEW.id = 'stuck' BEGIN SELECT RAISE(FAIL, 'busy'); END");
		assert.deepEqual(code(await t.save(['b'], { id: 'stuck' })), [503, 'service_unavailable']);
		assert.equal(t.rows().length, 0);
	});

	it('at most 30 invitations an hour by one person, counted apart from team invitations', async () => {
		const t = await setup();
		for (let i = 0; i < 40; i++) t.sql.db.prepare("INSERT INTO channel_invites (id, channel_id, role, invitee_user_id, invited_by, status, created_at, expires_at) VALUES (?, 'a', 'editor', ?, 'owner', 'pending', ?, '2099')").run(`t${i}`, `p${i}`, new Date().toISOString());
		assert.equal((await t.save(['b'])).status, 200);
		const add = t.sql.db.prepare("INSERT INTO collaborations (id, item_kind, item_id, owner_channel_id, channel_id, state, invited_by, invited_at, expires_at) VALUES (?, 'video', 'z', 'a', ?, 'cancelled', 'owner', ?, 0)");
		for (let i = 0; i < 28; i++) add.run(`o${i}`, `x${i}`, Date.now());
		assert.deepEqual(code(await t.save(['b', 'c', 'd'])), [429, 'rate_limited']);
		assert.equal((await t.save(['b', 'c'])).status, 200);
	});

	it('a live stream once it ended with a recording', async () => {
		const t = await setup();
		const stream = (extra: Record<string, unknown>) => ({ id: 's1', channelId: 'a', userId: 'owner', title: 'Lesson', status: 'ended', actualStartTime: '2026-12-01T00:00:00Z', actualEndTime: '2026-12-01T01:00:00Z', vodUrl: 'https://x/v.m3u8', ...extra });
		const put = async (extra: Record<string, unknown>, version: number) => {
			await t.videos.put('livestream:s1', JSON.stringify(stream(extra)));
			await syncLiveMetadata(t.db, 's1', stream(extra), version);
		};
		await put({ status: 'live', vodUrl: null, actualEndTime: null }, 1);
		assert.deepEqual(code(await t.save(['b'], { id: 's1', kind: 'live-streams' })), [409, 'live_not_ended']);
		await put({}, 2);
		assert.deepEqual(states((await t.save(['b'], { id: 's1', kind: 'live-streams' })).body.data), ['b:waiting']);
		const [item] = (await t.call('bee', 'GET', '/api/channels/b/collaborations')).body.data.items;
		assert.deepEqual([item.item.kind, item.item.title], ['stream', 'Lesson']);
		// On air again: the invitation waits as it was, and can be accepted after
		const [before] = t.rows();
		const accept = () => t.call('bee', 'POST', `/api/collaborations/${before.id}/accept`);
		await put({ status: 'live', actualEndTime: null }, 3);
		assert.deepEqual(code(await accept()), [409, 'accept_after_live']);
		assert.deepEqual(t.rows(), [before]);
		await put({ vodUrl: null }, 4);
		assert.deepEqual(code(await accept()), [409, 'accept_after_live'], 'ended, the recording not ready');
		await put({}, 5);
		assert.equal((await accept()).body.data.state, 'accepted');
		await put({ status: 'live', actualEndTime: null }, 6);
		assert.equal(t.rows()[0].state, 'accepted', 'a credit stays');
	});
});

describe('who can be invited (R25, R26)', () => {
	const cases: Record<string, (t: Awaited<ReturnType<typeof setup>>) => Promise<unknown> | unknown> = {
		'nobody may invite it': (t) => t.channels.put('b', JSON.stringify(channel('b', 'bee', { collaborationSettings: { showInTabs: true, whoCanInvite: 'nobody' } }))),
		'only channels it subscribes to': (t) => t.channels.put('b', JSON.stringify(channel('b', 'bee', { collaborationSettings: { showInTabs: true, whoCanInvite: 'subscribed' } }))),
		'it refused this channel': (t) => t.sql.db.exec("INSERT INTO collaboration_refusals VALUES ('b', 'a', 'bee', 1)"),
		'its owner blocked the channel': (t) => t.sql.db.exec("INSERT INTO viewer_blocks (user_id, kind, target_id, created_at) VALUES ('bee', 'channel', 'a', 'x')"),
		'its owner blocked the person': (t) => t.sql.db.exec("INSERT INTO viewer_blocks (user_id, kind, target_id, created_at) VALUES ('bee', 'user', 'owner', 'x')"),
		'the inviting owner blocked it': (t) => t.sql.db.exec("INSERT INTO viewer_blocks (user_id, kind, target_id, created_at) VALUES ('owner', 'channel', 'b', 'x')"),
		'its channel blocked the person': (t) => t.sql.db.exec("INSERT INTO channel_blocks (channel_id, user_id, blocked_by, created_at) VALUES ('b', 'owner', 'bee', 'x')"),
		'it is suspended': (t) => t.channels.put('b', JSON.stringify(channel('b', 'bee', { isSuspended: true, isHidden: true }))),
		'it is deleted': (t) => t.channels.put('b', JSON.stringify(channel('b', 'bee', { isDeleted: true }))),
		'it is private': (t) => t.channels.put('b', JSON.stringify(channel('b', 'bee', { isPrivate: true }))),
		'it does not exist': (t) => t.channels.delete('b'),
		'the inviting channel is suspended': (t) => t.channels.put('a', JSON.stringify(channel('a', 'owner', { isSuspended: true, isHidden: true }))),
	};
	for (const [name, prepare] of Object.entries(cases)) {
		it(`${name}: the same words every time`, async () => {
			const t = await setup();
			await prepare(t);
			const res = await t.save(['b']);
			assert.equal(res.status, 200, res.text);
			assert.deepEqual(res.body.data.refused, [{ channelId: 'b', code: 'cannot_invite' }]);
			assert.equal(t.rows().length, 0);
		});
	}

	it('one refused channel does not undo the rest; a subscriber’s choice lets that channel in', async () => {
		const t = await setup();
		await t.channels.put('b', JSON.stringify(channel('b', 'bee', { collaborationSettings: { showInTabs: true, whoCanInvite: 'nobody' } })));
		await t.channels.put('c', JSON.stringify(channel('c', 'cee', { collaborationSettings: { showInTabs: true, whoCanInvite: 'subscribed' } })));
		t.notifications.raw.exec("INSERT INTO channel_subscription_imports (channel_id, legacy_count, imported_at) VALUES ('a', 0, 1); INSERT INTO channel_subscriptions (channel_id, subscriber_channel_id, user_id, id, created_at) VALUES ('a', 'cee', 'cee', 's1', 1)");
		const res = await t.save(['b', 'c']);
		assert.deepEqual([states(res.body.data), res.body.data.refused.length], [['c:waiting'], 1]);
	});

	it('not a third time after two declines', async () => {
		const t = await setup();
		for (let i = 0; i < 2; i++) {
			await t.save(['b']);
			const [{ id }] = t.rows("state = 'waiting'");
			assert.equal((await t.call('bee', 'POST', `/api/collaborations/${id}/decline`)).body.data.state, 'declined');
		}
		assert.deepEqual((await t.save(['b'])).body.data.refused, [{ channelId: 'b', code: 'cannot_invite' }]);
	});
});

describe('the invited channel', () => {
	async function invited() {
		const t = await setup();
		await t.video('v1', { isPublic: false });
		await t.save(['b']);
		return { ...t, id: t.rows()[0].id as string };
	}

	it('the link opens for its team and says nothing to anyone else', async () => {
		const { call, id } = await invited();
		for (const [user, canAnswer] of [['bee', true], ['bee-admin', true], ['bee-editor', false]] as const) {
			const res = await call(user, 'GET', `/api/collaborations/${id}`);
			assert.deepEqual([res.status, res.body.data.canAnswer, res.body.data.state, res.body.data.item.title, res.body.data.item.visibility, res.body.data.ownerChannel.name], [200, canAnswer, 'waiting', 'Video v1', 'private', 'Name a'], user);
		}
		for (const user of ['cee', 'owner', 'editor']) assert.deepEqual(code(await call(user, 'GET', `/api/collaborations/${id}`)), [404, 'not_found'], user);
		assert.deepEqual(code(await call('cee', 'POST', `/api/collaborations/${id}/accept`)), [404, 'not_found']);
		assert.deepEqual(code(await call('bee-editor', 'POST', `/api/collaborations/${id}/accept`)), [403, 'forbidden']);
	});

	it('nothing of a video held or rejected by review, waiting or accepted', async () => {
		for (const answer of [null, 'accept']) {
			const t = await invited();
			if (answer) await t.call('bee', 'POST', `/api/collaborations/${t.id}/${answer}`);
			for (const status of ['checking', 'in_review', 'rejected', 'appealed', 'approved']) {
				await t.video('v1', { review: { status, reviewId: 'r' } });
				const one = (await t.call('bee', 'GET', `/api/collaborations/${t.id}`)).body.data;
				const list = await t.call('bee', 'GET', `/api/channels/b/collaborations?view=${answer ? 'joined' : 'invitations'}`);
				const shown = status === 'approved';
				assert.deepEqual([one.item?.id, list.body.data.items.length, list.text.includes('Video v1')], [shown ? 'v1' : undefined, 1, shown], `${answer} ${status}`);
			}
		}
	});

	it('nothing of the video while the invited channel is suspended or hidden, and no reads for a banned person or a closing account', async () => {
		for (const state of [{ isSuspended: true }, { isHidden: true }]) {
			const t = await invited();
			await t.channels.put('b', JSON.stringify(channel('b', 'bee', state)));
			assert.equal((await t.call('bee', 'GET', `/api/collaborations/${t.id}`)).body.data.item, undefined, JSON.stringify(state));
		}
		const t = await invited();
		// Own ids: the lookups are remembered between tests
		await t.channels.put('b', JSON.stringify(channel('b', 'bee', { members: [{ userId: 'banned-1', role: 'admin' }] })));
		await writeBan(t.db as never, { userId: 'banned-1', reason: null, bannedBy: 'x', bannedAt: 'now' });
		for (const path of [`/api/collaborations/${t.id}`, `/api/v1/collaborations/${t.id}`, '/api/channels/b/collaborations?view=invitations', '/api/v1/channels/b/collaborations?view=invitations']) assert.equal((await t.call('banned-1', 'GET', path)).status, 403, path);
	});

	it('accepts once, moves to the joined videos, and leaves', async () => {
		const { call, id, read } = await invited();
		const list = async (view: string) => (await call('bee-editor', 'GET', `/api/channels/b/collaborations?view=${view}`)).body.data;
		assert.deepEqual([(await list('invitations')).items.length, (await list('invitations')).waiting], [1, 1]);
		const answers = await Promise.all([call('bee', 'POST', `/api/collaborations/${id}/accept`), call('bee-admin', 'POST', `/api/collaborations/${id}/accept`)]);
		assert.deepEqual(answers.map((a) => a.status).sort(), [200, 409]);
		assert.equal(answers.find((a) => a.status === 409)!.body.code, 'invitation_closed');
		assert.deepEqual([(await list('invitations')).items.length, (await list('joined')).items[0].id, (await list('joined')).waiting], [0, id, 0]);
		assert.deepEqual(states(await read()), ['b:accepted']);
		const left = await call('bee', 'POST', `/api/collaborations/${id}/withdraw`);
		assert.deepEqual([left.body.data.state, 'item' in left.body.data], ['withdrawn', false], 'a closed one no longer shows the video');
		assert.deepEqual(states(await read()), ['b:withdrawn']);
		assert.deepEqual(code(await call('bee', 'POST', `/api/collaborations/${id}/withdraw`)), [409, 'invitation_closed']);
	});

	it('cannot accept what was removed, ran out, or whose video is in the trash or moved', async () => {
		for (const close of [
			(t: any) => t.save([]),
			(t: any) => t.sql.db.exec('UPDATE collaborations SET expires_at = 5'),
			(t: any) => t.video('v1', { isDeleted: true, isHidden: true }),
			(t: any) => t.video('v1', { channelId: 'c' }),
		]) {
			const t = await invited();
			await close(t);
			assert.deepEqual(code(await t.call('bee', 'POST', `/api/collaborations/${t.id}/accept`)), [409, 'invitation_closed'], String(close));
		}
	});

	it('can only be accepted while it could still be sent: both channels open, and nobody blocked the other', async () => {
		for (const close of [
			(t: any) => t.channels.put('a', JSON.stringify(channel('a', 'owner', { isSuspended: true, isHidden: true }))),
			(t: any) => t.channels.put('a', JSON.stringify(channel('a', 'owner', { isPrivate: true }))),
			(t: any) => t.channels.put('b', JSON.stringify(channel('b', 'bee', { isPrivate: true }))),
			(t: any) => t.sql.db.exec("INSERT INTO viewer_blocks (user_id, kind, target_id, created_at) VALUES ('owner', 'channel', 'b', 'x')"),
			(t: any) => t.sql.db.exec("INSERT INTO channel_blocks (channel_id, user_id, blocked_by, created_at) VALUES ('a', 'bee', 'owner', 'x')"),
		]) {
			const t = await invited();
			await close(t);
			assert.deepEqual(code(await t.call('bee', 'POST', `/api/collaborations/${t.id}/accept`)), [409, 'invitation_closed'], String(close));
			assert.equal(t.rows()[0].state, 'waiting');
		}
	});

	it('a video that review holds or rejected takes no credit yet: the invitation waits as it was, and can be declined', async () => {
		for (const status of ['in_review', 'rejected']) {
			const t = await invited();
			const review = (state: string | null) => t.video('v1', state ? { review: { status: state } } : {});
			await review(status);
			const [before] = t.rows();
			// Not indexed either: nothing is written before the answer
			t.sql.db.exec("DELETE FROM content_ownership WHERE id = 'v1'");
			assert.deepEqual(code(await t.call('bee', 'POST', `/api/collaborations/${t.id}/accept`)), [409, 'item_not_ready'], status);
			assert.deepEqual([t.rows(), t.sql.count('content_ownership')], [[before], 0]);
			const { state, expiresAt, item } = (await t.call('bee', 'GET', `/api/collaborations/${t.id}`)).body.data;
			assert.deepEqual([state, !!expiresAt, item], ['waiting', true, undefined]);
			if (status === 'rejected') assert.equal((await t.call('bee', 'POST', `/api/collaborations/${t.id}/decline`)).body.data.state, 'declined');
			else {
				await review(null);
				assert.equal((await t.call('bee', 'POST', `/api/collaborations/${t.id}/accept`)).body.data.state, 'accepted', 'cleared');
			}
		}
	});

	it('one person with both channels is not held up by a block', async () => {
		const t = await invited();
		await t.channels.put('b', JSON.stringify(channel('b', 'owner')));
		t.sql.db.exec("INSERT INTO viewer_blocks (user_id, kind, target_id, created_at) VALUES ('owner', 'channel', 'b', 'x')");
		assert.equal((await t.call('owner', 'POST', `/api/collaborations/${t.id}/accept`)).status, 200);
	});

	it('a choice made since about who may invite does not close an invitation already sent', async () => {
		const t = await invited();
		await t.call('bee', 'PUT', '/api/channels/b/collaboration-settings', { whoCanInvite: 'nobody', refuseChannels: ['a'] });
		assert.equal((await t.call('bee', 'POST', `/api/collaborations/${t.id}/accept`)).status, 200);
	});

	it('nothing is sent or answered while either channel is being given to another person; leaving is always possible', async () => {
		for (const moving of ['a', 'b']) {
			const t = await invited();
			const job = (status: string) => t.sql.db.prepare("INSERT OR REPLACE INTO admin_jobs (id, kind, target_kind, target_id, status, actor_id, params, created_at, updated_at) VALUES ('move', 'channel.transfer', 'channel', ?, ?, 'admin', '{}', '2026-12-28T00:00:00Z', '2026-12-28T00:00:00Z')").run(moving, status);
			t.sql.db.prepare("INSERT INTO channel_transfer_locks VALUES (?, 'move', '2026-12-28T00:00:00Z')").run(moving);
			for (const status of ['queued', 'running', 'failed']) {
				job(status);
				for (const answer of ['accept', 'decline']) assert.deepEqual(code(await t.call('bee', 'POST', `/api/collaborations/${t.id}/${answer}`, answer === 'decline' ? { refuseChannel: true } : undefined)), [409, 'channel_moving'], `${moving} ${status} ${answer}`);
			}
			const save = await t.save(moving === 'a' ? ['b', 'c'] : ['c']);
			if (moving === 'a') assert.deepEqual(code(save), [409, 'channel_moving']);
			else {
				assert.deepEqual(states(save.body.data), ['c:waiting'], 'taking it off the list is still possible');
				assert.deepEqual((await t.save(['c', 'b'])).body.data.refused, [{ channelId: 'b', code: 'cannot_invite' }]);
			}
			assert.equal(t.sql.count('collaboration_refusals'), 0);
			// Over, its lock not released: it holds nothing
			job('succeeded');
			assert.equal((await t.save(['b'])).status, 200);
			const [{ id }] = t.rows("channel_id = 'b' AND state = 'waiting'");
			assert.equal((await t.call('bee', 'POST', `/api/collaborations/${id}/accept`)).status, 200);
			job('running');
			assert.equal((await t.call('bee', 'POST', `/api/collaborations/${id}/withdraw`)).status, 200);
		}
	});

	it('a move of the inviting channel, before or during a save, saves none of it', async () => {
		const lock = (t: any) => t.sql.db.exec("INSERT INTO channel_transfer_locks VALUES ('a', '', '" + new Date().toISOString() + "')");
		const saves: Record<string, string[]> = { 'removes and invites': ['c', 'd'], 'removes only': ['c'], 'reorders only': ['c', 'b'] };
		for (const [name, list] of Object.entries(saves)) for (const during of [false, true]) {
			const t = await setup();
			await t.save(['b', 'c']);
			const before = t.rows();
			const { revision } = await t.read();
			if (during) {
				// Begins after every check, just before the write
				const batch = t.sql.batch.bind(t.sql);
				t.sql.batch = (async (statements: any) => (t.sql.count('channel_transfer_locks') || lock(t), batch(statements))) as never;
			} else lock(t);
			assert.deepEqual(code(await t.save(list, { revision })), [409, 'channel_moving'], `${name}, ${during ? 'during' : 'before'}`);
			assert.deepEqual(t.rows(), before);
		}
	});

	it('a video that went to another channel during a save keeps its collaborators as they were', async () => {
		const t = await setup();
		await t.save(['mine']);
		const before = t.rows();
		assert.equal(before[0].state, 'accepted');
		const { revision } = await t.read();
		const batch = t.sql.batch.bind(t.sql);
		t.sql.batch = (async (statements: any) => {
			t.sql.batch = batch;
			await t.video('v1', { channelId: 'd', userId: 'dee' });
			return batch(statements);
		}) as never;
		assert.deepEqual(code(await t.save([], { revision })), [404, 'not_found']);
		assert.deepEqual(t.rows(), before);
	});

	it('a storage failure is not a video that is gone: nothing is answered or closed by it', async () => {
		const t = await invited();
		const get = t.videos.get.bind(t.videos);
		t.videos.get = (async () => { throw new Error('storage away'); }) as never;
		for (const path of [`/api/collaborations/${t.id}/accept`, '/api/videos/v1/collaborators']) {
			const res = await t.call(path.includes('videos') ? 'owner' : 'bee', path.includes('videos') ? 'GET' : 'POST', path);
			assert.ok(res.status >= 500, `${path}: ${res.status} ${res.text}`);
		}
		t.videos.get = get;
		assert.equal((await t.call('bee', 'POST', `/api/collaborations/${t.id}/accept`)).status, 200);
	});

	it('a withdrawal shows the day it happened, not the day it was accepted', async () => {
		const t = await invited();
		await t.call('bee', 'POST', `/api/collaborations/${t.id}/accept`);
		t.sql.db.exec('UPDATE collaborations SET answered_at = 1000');
		await t.call('bee', 'POST', `/api/collaborations/${t.id}/withdraw`);
		assert.ok(Date.parse((await t.read()).collaborators[0].endedAt) > 1000);
	});

	it('declines and takes no more invitations from that channel; the owner sees only that it declined', async () => {
		const t = await invited();
		assert.equal((await t.call('bee', 'POST', `/api/collaborations/${t.id}/decline`, { refuseChannel: true })).status, 200);
		assert.deepEqual(states(await t.read()), ['b:declined']);
		assert.deepEqual((await t.call('bee', 'GET', '/api/channels/b/collaboration-settings')).body.data.refusedChannels.map((c: any) => c.id), ['a']);
		await t.video('v2');
		assert.deepEqual((await t.save(['b'], { id: 'v2' })).body.data.refused, [{ channelId: 'b', code: 'cannot_invite' }]);
		// A second decline of a closed invitation refuses nobody
		await t.call('bee', 'PUT', '/api/channels/b/collaboration-settings', { allowChannels: ['a'] });
		assert.equal((await t.call('bee', 'POST', `/api/collaborations/${t.id}/decline`, { refuseChannel: true })).status, 409);
		assert.equal(t.sql.count('collaboration_refusals'), 0);
	});

	it('pages its joined videos without repeats', async () => {
		const t = await setup();
		for (let i = 0; i < 45; i++) {
			await t.video(`p${i}`);
			t.sql.db.prepare("INSERT INTO collaborations (id, item_kind, item_id, owner_channel_id, channel_id, state, invited_by, invited_at, expires_at) VALUES (?, 'video', ?, 'a', 'b', 'accepted', 'owner', ?, 0)").run(`row-${String(i).padStart(2, '0')}`, `p${i}`, 1000 + Math.floor(i / 4));
		}
		const seen: string[] = [];
		let cursor: string | null = null;
		do {
			const { data } = (await t.call('bee', 'GET', `/api/channels/b/collaborations?view=joined${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`)).body;
			seen.push(...data.items.map((i: any) => i.id));
			cursor = data.cursor;
		} while (cursor);
		assert.deepEqual([seen.length, new Set(seen).size, seen[0]], [45, 45, 'row-44']);
	});
});

describe('notices follow the request (AUN-958)', () => {
	it('Save tells the invited channel, the answer tells the video’s; the category is listed while the feature is on', async () => {
		const t = await setup();
		const keys = () => (t.env.queue as MemoryQueue).messages.map((m: any) => `${m.payload?.recipientUserId} ${m.payload?.notificationKey}`).filter((k) => k.includes('collaboration')).sort();
		await t.save(['b']);
		assert.deepEqual(keys(), ['bee collaborationInvited', 'bee-admin collaborationInvited']);
		const [{ id }] = t.rows();
		await t.call('bee', 'POST', `/api/collaborations/${id}/accept`);
		assert.deepEqual(keys().slice(2), ['boss collaborationAccepted', 'owner collaborationAccepted']);
		const listed = async (x: typeof t) => (await x.call('owner', 'GET', '/api/notifications/settings')).body.result.categories.includes('collaborations');
		assert.deepEqual([await listed(t), await listed(await setup({ on: false }))], [true, false]);
	});

	it('a late notice of a removal has the title from that moment, not one the video got since', async () => {
		const t = await setup();
		const queue = t.env.queue as MemoryQueue;
		const later = () => sendCollaborationNotices(t.env as never, 'due', undefined, Date.now() + 3 * 3_600_000);
		await t.save(['b']);
		await t.call('bee', 'POST', `/api/collaborations/${t.rows()[0].id}/accept`);
		const send = queue.send.bind(queue);
		queue.send = (async () => { throw new Error('queue down'); }) as never;
		await t.save([]);
		await t.video('v1', { isPublic: false, title: 'Renamed since' });
		queue.send = send as never;
		queue.messages.length = 0;
		await later();
		const told = queue.messages.map((m: any) => m.payload).filter((p) => p?.notificationKey === 'collaborationRemoved');
		assert.deepEqual(told.map((p) => [p.recipientUserId, p.params.videoTitle]).sort(), [['bee', 'Video v1'], ['bee-admin', 'Video v1']]);
		assert.doesNotMatch(JSON.stringify(told), /Renamed since/);
		assert.equal(t.sql.db.prepare('SELECT COUNT(*) AS n FROM collaboration_events WHERE title IS NOT NULL').get()!.n, 0, 'kept no longer than it is needed');
	});
});

describe('a channel’s settings', () => {
	it('defaults, saves what is given, owner and admins only, and stays out of the public channel', async () => {
		const t = await setup();
		const path = '/api/channels/b/collaboration-settings';
		assert.deepEqual((await t.call('bee', 'GET', path)).body.data, { showInTabs: true, whoCanInvite: 'anyone', refusedChannels: [], refusedCursor: null });
		assert.deepEqual((await t.call('bee-admin', 'PUT', path, { showInTabs: false })).body.data, { showInTabs: false, whoCanInvite: 'anyone', refusedChannels: [], refusedCursor: null });
		const saved = (await t.call('bee', 'PUT', path, { whoCanInvite: 'subscribed', refuseChannels: ['c', 'c', 'b'] })).body.data;
		assert.deepEqual([saved.showInTabs, saved.whoCanInvite, saved.refusedChannels.map((c: any) => c.id)], [false, 'subscribed', ['c']]);
		assert.deepEqual(code(await t.call('bee-editor', 'PUT', path, { showInTabs: true })), [403, 'forbidden']);
		assert.deepEqual(code(await t.call('cee', 'GET', path)), [404, 'not_found']);
		assert.equal((await t.call('bee', 'PUT', path, { whoCanInvite: 'friends' })).status, 400);
		const stored = JSON.parse(await (await t.channels.get('b'))!.text());
		assert.equal('collaborationSettings' in transformChannelToView(stored), false);
	});

	it('keeps every refused channel, however many: read in pages, added and removed one by one', async () => {
		const t = await setup();
		const path = '/api/channels/b/collaboration-settings';
		const add = t.sql.db.prepare('INSERT INTO collaboration_refusals VALUES (?, ?, ?, ?)');
		for (let i = 0; i < 620; i++) add.run('b', `r${i}`, 'bee', 1000 + Math.floor(i / 3));
		add.run('c', 'a', 'cee', 1);
		const plan = t.sql.db.prepare('EXPLAIN QUERY PLAN SELECT refused_channel_id FROM collaboration_refusals WHERE channel_id = ?1 AND created_at <= ?2 AND (created_at < ?2 OR refused_channel_id < ?3) ORDER BY created_at DESC, refused_channel_id DESC LIMIT 51').all('b', 1, 'x') as any[];
		assert.match(plan.map((p) => p.detail).join(' | '), /^SEARCH collaboration_refusals USING (COVERING )?INDEX idx_collaboration_refusals_list \(channel_id=\? AND created_at<\?\)$/);
		const seen: string[] = [];
		let cursor: string | null = null;
		do {
			const { data } = (await t.call('bee', 'GET', `${path}${cursor ? `?refusedCursor=${encodeURIComponent(cursor)}` : ''}`)).body;
			seen.push(...data.refusedChannels.map((c: any) => c.id));
			cursor = data.refusedCursor;
		} while (cursor);
		assert.deepEqual([seen.length, new Set(seen).size, seen[0]], [620, 620, 'r619']);
		const saved = (await t.call('bee', 'PUT', path, { refuseChannels: ['c'], allowChannels: ['r0'] })).body.data;
		assert.equal(saved.refusedChannels[0].id, 'c');
		assert.equal(t.sql.count('collaboration_refusals'), 621, 'one added, one removed, none forgotten');
		assert.deepEqual(code(await t.call('bee', 'PUT', path, { showInTabs: false, refuseChannels: ['nothing-there'] })), [404, 'not_found']);
		assert.equal((await t.call('bee', 'GET', path)).body.data.showInTabs, true, 'and nothing else was saved');
	});
});

it('every code has its words in both languages', () => {
	for (const c of ['own_channel', 'duplicate_channel', 'collaborator_limit', 'changed_elsewhere', 'live_not_ended', 'invitation_closed', 'accept_after_live', 'item_not_ready', 'channel_moving', 'cannot_invite']) {
		assert.ok(API_ERROR_CATALOGUE[c]?.en && API_ERROR_CATALOGUE[c]?.ar, c);
	}
});
