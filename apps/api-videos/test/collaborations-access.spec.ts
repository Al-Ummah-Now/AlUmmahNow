/**
 * What the invited channel may not see or do (AUN-958): the access review's own tests, through the mounted app.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { agentScopeFor } from '@al-ummah/shared-types';
import { writeBan } from '../src/lib/admin/bans';
import { channel, code, setup, useCollaborationsApp } from './collaborations-app';
import { MemoryBucket } from './helpers';

useCollaborationsApp();

const invited = async (video: Record<string, unknown> = { isPublic: false }) => {
	const t = await setup();
	Object.assign(t.env, { subtitles: new MemoryBucket(), LIVE_PUBLIC_HOST: 'live.qa.example', LIVE_INGEST_SECRET: 's' });
	await t.video('v1', video);
	const add = (id: string, kind: string, item: string) =>
		t.sql.db.prepare("INSERT INTO collaborations (id, item_kind, item_id, owner_channel_id, channel_id, state, invited_by, invited_at, expires_at) VALUES (?, ?, ?, 'a', 'b', 'waiting', 'owner', ?, ?)").run(id, kind, item, Date.now(), Date.now() + 1e9);
	add('x', 'video', 'v1');
	return { ...t, add };
};
const preview = (t: Awaited<ReturnType<typeof invited>>, user: string, id = 'x') => t.call(user, 'GET', `/api/collaborations/${id}/preview`);

describe('what the invited channel may not see or do', () => {
	for (const status of ['checking', 'in_review', 'rejected', 'appealed']) {
		it(`a video in review state ${status}`, async () => {
			const t = await invited({ isPublic: true, review: { status, reviewId: 'r' } });
			assert.deepEqual(code(await preview(t, 'bee-editor')), [404, 'not_found']);
			assert.equal((await t.call('bee', 'GET', '/api/collaborations/x')).body.data.item, undefined);
		});
	}

	it('a recording held by review', async () => {
		const t = await invited();
		await t.videos.put('livestream:s1', JSON.stringify({ id: 's1', channelId: 'a', userId: 'owner', title: 'Lesson', status: 'ended', sessionId: 'sess', vodUrl: 'https://live.qa.example/hls/sess/vod.m3u8', review: { status: 'in_review', reviewId: 'r' } }));
		t.add('rec', 'stream', 's1');
		assert.equal((await preview(t, 'bee-editor', 'rec')).status, 404);
	});

	it('a banned member', async () => {
		const t = await invited();
		// An own user id: the ban lookup is remembered between tests
		await t.channels.put('b', JSON.stringify(channel('b', 'bee', { members: [{ userId: 'ban-ed', role: 'editor' }] })));
		await writeBan(t.db as never, { userId: 'ban-ed', reason: null, bannedBy: 'x', bannedAt: 'now' });
		assert.equal((await preview(t, 'ban-ed')).status, 403);
	});

	it('a suspended channel', async () => {
		const t = await invited();
		await t.channels.put('b', JSON.stringify(channel('b', 'bee', { isSuspended: true, isHidden: true })));
		assert.equal((await preview(t, 'bee')).status, 404);
	});

	it('accepting after a block', async () => {
		const t = await invited();
		t.sql.db.exec("INSERT INTO viewer_blocks (user_id, kind, target_id, created_at) VALUES ('owner', 'channel', 'b', 'x')");
		assert.deepEqual(code(await t.call('bee', 'POST', '/api/collaborations/x/accept', {})), [409, 'invitation_closed']);
	});

	it('accepting while the inviting channel is suspended', async () => {
		const t = await invited();
		await t.channels.put('a', JSON.stringify(channel('a', 'owner', { isSuspended: true, isHidden: true })));
		assert.deepEqual(code(await t.call('bee', 'POST', '/api/collaborations/x/accept', {})), [409, 'invitation_closed']);
	});

	it('an agent plays the preview only with the scope of a video', () => {
		assert.equal(agentScopeFor('GET', '/api/collaborations/x/preview'), 'videos:read');
		assert.equal(agentScopeFor('GET', '/api/collaborations/x/preview/captions/en'), 'videos:read');
	});
});
