import { beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { route } from '../src/index';
import { fakeBackends, legacyRequest, makeEnv, ONE_CHANNEL, resetAll, token } from './helpers';

beforeEach(resetAll);

const TOKEN = token({ scope: 'channels:read channels:write videos:read videos:write analytics:read' });
const channel = (id: string, name: string) => ({ id, name, nameLocalized: { ar: `قناة ${name}` } });
const LIST = {
	revision: 'r1',
	limit: 10,
	collaborators: [
		{ id: 'c1', channel: channel('ch_x', 'Noor'), state: 'accepted', analytics: true, invitedAt: '2026-12-01T00:00:00Z' },
		{ id: 'c2', channel: channel('ch_y', 'Huda'), state: 'waiting', analytics: false, invitedAt: '2026-12-01T00:00:00Z' },
		{ id: 'c3', channel: channel('ch_z', 'Salam'), state: 'declined', analytics: false, invitedAt: '2026-12-01T00:00:00Z' },
	],
};
const ROW = { id: 'c9', state: 'waiting', channel: channel('ch_a', 'Mine'), ownerChannel: channel('ch_x', 'Noor'), item: { kind: 'video', id: 'v9', title: 'An evening' }, analytics: true, canAnswer: true, invitedAt: '2026-12-01T00:00:00Z' };

function setup(row: Record<string, unknown> = ROW) {
	const env = makeEnv();
	const b = fakeBackends((req: Request, url: URL) => {
		if (url.pathname === '/api/v1/channels/access') return Response.json(ONE_CHANNEL);
		if (url.pathname === '/api/v1/channels/by-handle/new') return Response.json({ id: 'ch_new', name: 'New' });
		if (url.pathname.endsWith('/collaborators')) return Response.json({ success: true, data: req.method === 'PUT' ? { ...LIST, refused: [] } : LIST });
		if (url.pathname.startsWith('/api/v1/collaborations/')) return Response.json({ success: true, data: row });
		return Response.json({ success: true, data: { ok: true } });
	});
	const call = async (name: string, args: object, lang = 'en') =>
		((await (await route(legacyRequest('tools/call', { name, arguments: args }, { token: TOKEN, headers: { 'X-App-Locale': lang } }), env, b)).json()) as any).result;
	const sent = (method: string) => b.apiCalls.filter((c) => c.method === method);
	return { call, sent, b };
}
const bodyOf = (c: { body?: unknown }) => (typeof c.body === 'string' ? JSON.parse(c.body) : c.body);

describe('aun_manage_collaborators', () => {
	test('an invitation keeps the open rows, looks up a handle and sends the revision it read', async () => {
		const { call, sent } = setup();
		const res = await call('aun_manage_collaborators', { action: 'invite', video_id: 'v1', channels: ['@new', 'ch_z'] });
		assert.equal(res.isError, false, JSON.stringify(res));
		const [put] = sent('PUT');
		assert.match(put.url, /\/videos\/v1\/collaborators$/);
		assert.deepEqual(bodyOf(put), { revision: 'r1', collaborators: [{ channelId: 'ch_x', analytics: true }, { channelId: 'ch_y', analytics: false }, { channelId: 'ch_new', analytics: false }, { channelId: 'ch_z', analytics: false }] });
		assert.deepEqual(res.structuredContent.refused, []);
	});

	test('taking a channel off is confirmed, in words that fit its state and in the reader’s language', async () => {
		const { call, sent } = setup();
		const args = { action: 'remove', stream_id: 's1', channels: ['ch_x'] };
		const first = await call('aun_manage_collaborators', args);
		assert.equal(first.structuredContent.status, 'confirmation_required');
		assert.match(first.content[0].text, /Remove “Noor” from this video\?/);
		assert.equal(sent('PUT').length, 0);
		const done = await call('aun_manage_collaborators', { ...args, confirm_token: first.structuredContent.confirm_token });
		assert.equal(done.isError, false);
		assert.match(sent('PUT')[0].url, /\/live-streams\/s1\/collaborators$/);
		assert.deepEqual(bodyOf(sent('PUT')[0]).collaborators, [{ channelId: 'ch_y', analytics: false }]);
		const waiting = await call('aun_manage_collaborators', { ...args, channels: ['ch_y'] }, 'ar');
		assert.match(waiting.content[0].text, /إلغاء دعوة قناة «قناة Huda»/);
	});

	test('sharing analytics and the order need no confirmation; what makes no sense changes nothing', async () => {
		const { call, sent } = setup();
		await call('aun_manage_collaborators', { action: 'share_analytics', video_id: 'v1', channels: ['ch_y'], analytics: true });
		await call('aun_manage_collaborators', { action: 'order', video_id: 'v1', channels: ['ch_y'] });
		assert.deepEqual(sent('PUT').map((c) => bodyOf(c).collaborators.map((r: any) => r.channelId + r.analytics)), [['ch_xtrue', 'ch_ytrue'], ['ch_yfalse', 'ch_xtrue']]);
		for (const args of [
			{ action: 'remove', video_id: 'v1', channels: ['ch_z'] },
			{ action: 'remove', video_id: 'v1', channels: ['ch_x', 'ch_y'] },
			{ action: 'share_analytics', video_id: 'v1', channels: ['ch_x'] },
			{ action: 'invite', channels: ['ch_n'] },
			{ action: 'invite', video_id: 'v1', stream_id: 's1', channels: ['ch_n'] },
		])
			assert.equal((await call('aun_manage_collaborators', args)).isError, true, JSON.stringify(args));
		assert.equal(sent('PUT').length, 2);
	});
});

describe('aun_answer_collaboration', () => {
	for (const action of ['accept', 'withdraw']) {
		test(`${action} is confirmed`, async () => {
			const { call, sent } = setup();
			const first = await call('aun_answer_collaboration', { action, collaboration_id: 'c9' });
			assert.equal(first.structuredContent.status, 'confirmation_required');
			assert.match(first.content[0].text, /“An evening”/);
			assert.equal(sent('POST').length, 0);
			const done = await call('aun_answer_collaboration', { action, collaboration_id: 'c9', confirm_token: first.structuredContent.confirm_token });
			assert.equal(done.isError, false);
			assert.match(sent('POST')[0].url, new RegExp(`/collaborations/c9/${action}$`));
		});
	}

	test('a video that isn’t shown is named in neutral words', async () => {
		const { call } = setup({ ...ROW, item: undefined });
		const res = await call('aun_answer_collaboration', { action: 'withdraw', collaboration_id: 'c9' }, 'ar');
		assert.match(res.content[0].text, /مرئي لا يمكن عرضه الآن/);
	});

	test('declining goes at once, and can turn the channel away', async () => {
		const { call, sent } = setup();
		assert.equal((await call('aun_answer_collaboration', { action: 'decline', collaboration_id: 'c9', refuse_channel: true })).isError, false);
		assert.deepEqual(bodyOf(sent('POST')[0]), { refuseChannel: true });
		assert.equal((await call('aun_answer_collaboration', { action: 'accept', collaboration_id: 'c9', refuse_channel: true })).isError, true);
	});
});

test('each view reads its own route; the settings change only what is named', async () => {
	const { call, sent, b } = setup();
	const reads: Array<[object, RegExp]> = [
		[{ view: 'video', video_id: 'v1' }, /\/videos\/v1\/collaborators$/],
		[{ view: 'invitations' }, /\/channels\/ch_a\/collaborations\?view=invitations$/],
		[{ view: 'joined', cursor: '5:c1' }, /view=joined&cursor=5%3Ac1$/],
		[{ view: 'one', collaboration_id: 'c9' }, /\/collaborations\/c9$/],
		[{ view: 'preview', collaboration_id: 'c9' }, /\/collaborations\/c9\/preview$/],
		[{ view: 'analytics', collaboration_id: 'c9', date_from: '2026-12-01' }, /\/collaborations\/c9\/analytics\?dateFrom=2026-12-01$/],
		[{ view: 'settings' }, /\/channels\/ch_a\/collaboration-settings$/],
	];
	for (const [args, url] of reads) {
		const res = await call('aun_list_collaborations', args);
		assert.equal(res.isError, false, JSON.stringify([args, res]));
		assert.match(b.apiCalls.at(-1)!.url, url);
	}
	assert.equal((await call('aun_list_collaborations', { view: 'one' })).isError, true);
	assert.equal((await call('aun_update_collaboration_settings', {})).isError, true);
	assert.equal((await call('aun_update_collaboration_settings', { who_can_invite: 'subscribed', refuse_channels: ['@new'] })).isError, false);
	assert.deepEqual(sent('PUT').map(bodyOf), [{ whoCanInvite: 'subscribed', refuseChannels: ['ch_new'] }]);
});
