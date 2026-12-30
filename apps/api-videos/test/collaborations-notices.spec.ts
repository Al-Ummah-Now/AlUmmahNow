/** Who hears of a collaboration, when, once; retries and the admin's Retry; and the changes to a video its collaborators are told of (AUN-958). */
import { deleteVideo, setVideoPublished } from '../src/lib/admin/service';
import { moderateLive } from '../src/lib/admin/liveModeration';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { COLLABORATIONS_TABLE, endCollaborationByTeamStatement, removeCollaborationStatement, tellCollaboratorsStatement, type SearchDb } from '@al-ummah/shared-types';
import { createCollaborationsInternalRouter } from '../src/endpoints/collaboration/collaborationsInternal';
import { MAX_NOTICE_ATTEMPTS, sendCollaborationNotices, tellCollaborators } from '../src/lib/collaborationNotices';
import { anonymizeKeptChanges, exportKeptChanges, forgetOldChanges } from '../src/lib/collaborationChanges';
import { exportCollaborations } from '../src/lib/collaborationsLifecycle';
import { applyJobEvent } from '../src/lib/media/r2-delivery';
import { writeBan } from '../src/lib/admin/bans';
import { MemoryBucket, videoFixture } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';

const NOW = Date.now();
/** What reached the admin Errors page: reports are posted in the background */
const posted: any[] = [];
const realFetch = globalThis.fetch;
before(() => {
	globalThis.fetch = (async (url: string, init: RequestInit) => {
		if (String(url) === 'https://errors.test/ingest') posted.push(JSON.parse(String(init.body)));
		return new Response('{}');
	}) as typeof fetch;
});
after(() => void (globalThis.fetch = realFetch));
const reported = async () => {
	await new Promise((resolve) => setTimeout(resolve, 20));
	return posted.splice(0).flatMap((batch) => batch.events ?? []).map((event: any) => event.action).filter((action: any) => action?.itemType === 'collaboration');
};
const channel = (id: string, userId: string, members: unknown[] = []) => ({ id, userId, name: `Name ${id}`, nameLocalized: { ar: `اسم ${id}` }, members });

const keptIn = (bucket: MemoryBucket) => [...bucket.store].map(([key, value]) => ({ key, ...JSON.parse(value) }));

function setup(options: { on?: boolean } = {}) {
	const sql = new SqliteD1();
	const db = sql as unknown as SearchDb;
	sql.db.prepare("INSERT INTO feature_switches (key, enabled, version, updated_by, updated_at) VALUES ('collaborations', ?, 1, 'admin', 'now')").run(options.on === false ? 0 : 1);
	const queue = { sent: [] as any[], fails: 0, async send(message: any) { if (this.fails > 0) { this.fails--; throw new Error('queue down'); } this.sent.push(message.payload); } };
	const env = {
		SEARCH_DB: sql,
		channels: new MemoryBucket({
			a: channel('a', 'owner', [{ userId: 'boss', role: 'admin' }, { userId: 'editor', role: 'editor' }]),
			b: channel('b', 'bee', [{ userId: 'bee-admin', role: 'admin' }, { userId: 'bee-editor', role: 'editor' }]),
		}),
		videos: new MemoryBucket({ v1: videoFixture({ id: 'v1', channelId: 'a', userId: 'owner', title: 'Patience', titleLocalized: { ar: 'الصبر' } }) }),
		queue,
		global_settings: new MemoryBucket(),
		ERRORS_INGEST_URL: 'https://errors.test/ingest',
		INTERNAL_API_KEY: 'k'.repeat(40),
	};
	const add = (id: string, state = 'waiting', extra: { kind?: string; item?: string; by?: string; at?: number } = {}) => {
		sql.db
			.prepare(`INSERT INTO ${COLLABORATIONS_TABLE} (id, item_kind, item_id, owner_channel_id, channel_id, state, invited_by, invited_at, expires_at) VALUES (?, ?, ?, 'a', 'b', 'waiting', ?, ?, 9e15)`)
			.run(id, extra.kind ?? 'video', extra.item ?? 'v1', extra.by ?? 'owner', extra.at ?? NOW);
		if (state !== 'waiting') {
			sql.db.prepare('UPDATE collaboration_events SET notified_at = 1').run();
			sql.db.prepare(`UPDATE ${COLLABORATIONS_TABLE} SET state = ?, answered_by = 'bee', answered_at = ?, ended_by = 'bee', ended_at = ? WHERE id = ?`).run(state, extra.at ?? NOW, extra.at ?? NOW, id);
		}
	};
	const quiet = () => void sql.db.prepare('UPDATE collaboration_events SET notified_at = 1').run();
	const told = () => queue.sent.splice(0).map((p) => `${p.recipientUserId} ${p.notificationKey} ${p.actionUrl}`).sort();
	const kept = () => [...keptIn(env.global_settings)];
	const unsent = () => (sql.db.prepare('SELECT COUNT(*) AS n FROM collaboration_events WHERE notified_at IS NULL').get() as { n: number }).n;
	return { sql, db, env: env as any, queue, add, told, unsent, quiet, kept };
}
const retry = (env: unknown, body: unknown) =>
	createCollaborationsInternalRouter().request('/notices/retry', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, env as never);
const VIDEO = { itemKind: 'video', itemId: 'v1' } as const;

describe('who hears of it (R34)', () => {
	it('an invitation: the invited channel’s owner and admins, with every name and title in each language', async () => {
		const t = setup();
		t.add('c1');
		assert.deepEqual(await sendCollaborationNotices(t.env, VIDEO), { sent: 2, failed: 0 });
		const [first] = t.queue.sent;
		assert.deepEqual(first.params, { ownerChannel: 'Name a', ownerChannel_ar: 'اسم a', channel: 'Name b', channel_ar: 'اسم b', videoTitle: 'Patience', videoTitle_ar: 'الصبر' });
		assert.deepEqual([first.entityId, first.actorUserId, first.createdAt], ['v1', undefined, NOW], 'nothing names who acted');
		assert.equal(new Set(t.queue.sent.map((p) => p.dedupeKey)).size, 1, 'one key for one event');
		assert.deepEqual(t.told(), ['bee collaborationInvited /studio/collaborations/c1', 'bee-admin collaborationInvited /studio/collaborations/c1']);
		// Once
		assert.deepEqual(await sendCollaborationNotices(t.env, VIDEO), { sent: 0, failed: 0 });
	});

	for (const [state, key] of [['accepted', 'collaborationAccepted'], ['declined', 'collaborationDeclined'], ['withdrawn', 'collaborationWithdrawn']]) {
		it(`${state}: the video’s channel, with its video`, async () => {
			const t = setup();
			t.add('c1', state);
			await sendCollaborationNotices(t.env, { collaborationId: 'c1' });
			assert.deepEqual(t.told(), [`boss ${key} /studio/video/v1/edit`, `owner ${key} /studio/video/v1/edit`]);
		});
	}

	it('removed by the owner side: the credited channel; by the team with a reason: both; by a move, or never answered: nobody', async () => {
		const t = setup();
		const end = async (reason: string | null, actor: string, from = 'accepted') => {
			t.sql.db.exec(`DELETE FROM ${COLLABORATIONS_TABLE}; DELETE FROM collaboration_events`);
			t.add('c1', from);
			t.sql.db.prepare('UPDATE collaboration_events SET notified_at = 1').run();
			await removeCollaborationStatement(t.db, 'c1', actor, NOW, reason).run();
			await sendCollaborationNotices(t.env, VIDEO);
			assert.equal(t.unsent(), 0);
			const reasons = t.queue.sent.map((p) => p.params.reason);
			return [t.told().map((line) => line.split(' ').slice(0, 2).join(' ')), reasons[0]];
		};
		assert.deepEqual(await end(null, 'boss'), [['bee collaborationRemoved', 'bee-admin collaborationRemoved'], undefined]);
		assert.deepEqual(await end('Asked by email', 'staff'), [['bee collaborationRemovedByTeam', 'bee-admin collaborationRemovedByTeam', 'boss collaborationRemovedByTeam', 'owner collaborationRemovedByTeam'], 'Asked by email']);
		assert.deepEqual(await end('video_moved', 'staff'), [[], undefined]);
		assert.deepEqual(await end(null, 'boss', 'waiting'), [[], undefined]);
	});

	it('the invited channel reads no title of a video held or rejected by review; the video’s own channel does', async () => {
		for (const status of ['in_review', 'rejected']) {
			const t = setup();
			await t.env.videos.put('v1', JSON.stringify(videoFixture({ id: 'v1', channelId: 'a', userId: 'owner', title: 'Patience', titleLocalized: { ar: 'الصبر' }, review: { status, reviewId: 'r' } } as never)));
			t.add('c1');
			await sendCollaborationNotices(t.env, VIDEO);
			assert.equal(t.queue.sent.length, 2);
			assert.deepEqual([t.queue.sent[0].params.videoTitle, t.queue.sent[0].params.videoTitle_ar], ['Title not shown', 'العنوان غير معروض']);
			assert.doesNotMatch(JSON.stringify(t.queue.sent.splice(0)), /Patience|الصبر/);
			t.sql.db.prepare("UPDATE collaborations SET state = 'accepted', answered_by = 'bee', answered_at = ?").run(NOW);
			await sendCollaborationNotices(t.env, VIDEO);
			assert.deepEqual(t.queue.sent.map((p) => p.params.videoTitle), ['Patience', 'Patience']);
		}
	});

	it('nobody banned or closing their account is told', async () => {
		const t = setup();
		t.env.channels = new MemoryBucket({ a: channel('a', 'owner'), b: channel('b', 'bee', [{ userId: 'banned-2', role: 'admin' }]) });
		await writeBan(t.db as never, { userId: 'banned-2', reason: null, bannedBy: 'x', bannedAt: 'now' });
		t.add('c1');
		await sendCollaborationNotices(t.env, VIDEO);
		assert.deepEqual(t.told(), ['bee collaborationInvited /studio/collaborations/c1']);
	});

	it('a recording links to it, and the person who acted hears nothing', async () => {
		const t = setup();
		t.env.live_streams = new MemoryBucket();
		t.add('c1', 'accepted');
		t.sql.db.prepare("UPDATE collaboration_events SET actor_id = 'owner' WHERE event = 'accepted'").run();
		await sendCollaborationNotices(t.env, VIDEO);
		assert.deepEqual(t.told(), ['boss collaborationAccepted /studio/video/v1/edit']);
	});

	it('says nothing that is no longer so: answered, deleted, or a week old', async () => {
		const t = setup();
		t.add('answered');
		t.sql.db.prepare(`UPDATE ${COLLABORATIONS_TABLE} SET state = 'cancelled', ended_at = 1`).run();
		t.add('gone', 'waiting', { item: 'deleted' });
		t.add('old', 'waiting', { at: NOW - 8 * 86_400_000 });
		for (const id of ['answered', 'gone', 'old']) await sendCollaborationNotices(t.env, { collaborationId: id });
		assert.deepEqual([t.told(), t.unsent()], [[], 0]);
	});
});

describe('the sweep', () => {
	it('sends what a request left, not what one is still sending, and closes silent ends without reading them', async () => {
		const t = setup();
		t.add('left', 'waiting', { at: NOW - 120_000 });
		t.add('young', 'waiting', { item: 'v2' });
		t.add('silent', 'waiting', { item: 'v3', at: NOW - 120_000 });
		t.sql.db.prepare(`UPDATE ${COLLABORATIONS_TABLE} SET state = 'expired', ended_at = 1 WHERE id = 'silent'`).run();
		await sendCollaborationNotices(t.env, 'due');
		assert.equal(t.told().length, 2);
		assert.deepEqual(t.sql.db.prepare('SELECT collaboration_id FROM collaboration_events WHERE notified_at IS NULL').all().map((r: any) => r.collaboration_id), ['young']);
	});

	it('sends the end of an invitation the team cancelled, not of one the owner side cancelled', async () => {
		const t = setup();
		t.add('team', 'waiting');
		t.add('own', 'waiting', { item: 'v2' });
		t.quiet();
		await endCollaborationByTeamStatement(t.db, 'team', 'staff', NOW - 120_000, null).run();
		await removeCollaborationStatement(t.db, 'own', 'owner', NOW - 120_000).run();
		await sendCollaborationNotices(t.env, 'due');
		assert.deepEqual([...new Set(t.told().map((line) => line.split(' ')[1]))], ['collaborationCancelledByTeam']);
		assert.equal(t.unsent(), 0);
	});

	it('waits while the feature is off, and loses nothing', async () => {
		const t = setup({ on: false });
		t.add('c1', 'waiting', { at: NOW - 120_000 });
		assert.deepEqual(await sendCollaborationNotices(t.env, 'due'), { sent: 0, failed: 0 });
		assert.equal(t.unsent(), 1);
	});

	it('tries again, then puts it on the Errors page once; its Retry sends it', async () => {
		const t = setup();
		t.add('c1', 'waiting', { at: NOW - 120_000 });
		t.queue.fails = MAX_NOTICE_ATTEMPTS;
		for (let i = 0; i < MAX_NOTICE_ATTEMPTS + 2; i++) await sendCollaborationNotices(t.env, 'due');
		assert.deepEqual([t.told(), t.unsent()], [[], 1], 'the sweep stops after the last try');
		const actions = await reported();
		assert.equal(actions.length, 1);
		assert.equal(actions[0].retry.path, '/internal/collaborations/notices/retry');
		t.queue.fails = 1;
		assert.equal((await retry(t.env, actions[0].retry.body)).status, 503);
		assert.equal((await retry(t.env, actions[0].retry.body)).status, 200);
		assert.equal(t.told().length, 2);
		assert.equal((await retry(t.env, {})).status, 400);
	});

	for (const [name, broken] of [['channel', 'channels'], ['video', 'videos']]) {
		it(`a ${name} that can't be read is a failure to try again, never a notice nobody needed`, async () => {
			const t = setup();
			t.add('c1', 'waiting', { at: NOW - 120_000 });
			const bucket = t.env[broken];
			t.env[broken] = { get: async () => { throw new Error('R2 down'); } };
			for (let i = 0; i < MAX_NOTICE_ATTEMPTS; i++) assert.deepEqual(await sendCollaborationNotices(t.env, 'due'), { sent: 0, failed: 1 });
			assert.equal(t.unsent(), 1);
			const [action] = await reported();
			t.env[broken] = bucket;
			assert.equal((await retry(t.env, action.retry.body)).status, 200);
			assert.equal(t.told().length, 2);
		});
	}

	it('an invitation that ran out is not sent, by the sweep or by Send again', async () => {
		const t = setup();
		t.add('c1', 'waiting', { at: NOW - 15 * 86_400_000 });
		t.add('c2', 'waiting', { at: NOW - 120_000, item: 'v2' });
		await t.env.videos.put('v2', JSON.stringify(videoFixture({ id: 'v2', channelId: 'a', userId: 'owner' })));
		// Still 'waiting' in the table: the daily job has not run
		t.sql.db.prepare(`UPDATE ${COLLABORATIONS_TABLE} SET expires_at = ?`).run(NOW - 1000);
		const { id } = t.sql.db.prepare("SELECT id FROM collaboration_events WHERE collaboration_id = 'c1'").get() as { id: string };
		assert.equal((await retry(t.env, { eventId: id })).status, 200);
		await sendCollaborationNotices(t.env, 'due');
		assert.deepEqual([t.told(), t.unsent()], [[], 0]);
	});

	it('Send again sends it however old it is by then', async () => {
		const t = setup();
		t.add('c1', 'waiting', { at: NOW - 8 * 86_400_000 });
		const { id } = t.sql.db.prepare('SELECT id FROM collaboration_events').get() as { id: string };
		assert.equal((await retry(t.env, { eventId: id })).status, 200);
		assert.equal(t.told().length, 2);
	});
});

describe('a change to the video (R10)', () => {
	it('tells every channel credited on it, not one still invited, each time it happens', async () => {
		const t = setup();
		t.add('c1', 'accepted');
		t.sql.db.prepare('UPDATE collaboration_events SET notified_at = 1').run();
		for (let i = 0; i < 2; i++) {
			await tellCollaborators(t.env, 'video', 'v1', 'audience_changed', 'owner');
			assert.deepEqual(t.told(), ['bee collaborationAudienceChanged /studio/collaborations/c1', 'bee-admin collaborationAudienceChanged /studio/collaborations/c1']);
		}
		t.sql.db.prepare(`UPDATE ${COLLABORATIONS_TABLE} SET state = 'waiting'`).run();
		assert.equal(((await tellCollaboratorsStatement(t.db, 'video', 'v1', 'file_replaced', { id: 'x', actorId: null, at: NOW }).run()) as any).meta.changes, 0);
	});

	it('tried again, one change stays one notice, with the time it happened', async () => {
		const t = setup();
		t.add('c1', 'accepted');
		t.quiet();
		await tellCollaborators({ ...t.env, SEARCH_DB: { prepare() { throw new Error('D1 down'); } } }, 'video', 'v1', 'audience_changed', 'owner');
		const [action] = await reported();
		assert.deepEqual(Object.keys(action.retry.body), ['changeId'], 'the Errors page has its id alone, not who made it');
		const [{ at }] = t.kept();
		const keys = new Set<string>();
		for (let i = 0; i < 2; i++) {
			// The answer to the first try was lost: the same notice is not a second one
			assert.equal((await retry(t.env, action.retry.body)).status, 200);
			for (const p of t.queue.sent.splice(0)) {
				keys.add(p.dedupeKey);
				assert.equal(p.createdAt, at);
			}
			t.sql.db.prepare('UPDATE collaboration_events SET notified_at = NULL WHERE notified_at > 1').run();
		}
		assert.equal(keys.size, 1);
		assert.equal((t.sql.db.prepare("SELECT COUNT(*) AS n FROM collaboration_events WHERE event = 'audience_changed'").get() as { n: number }).n, 1);
	});

	it('while the feature is off nothing is written, and Send again says so', async () => {
		const t = setup();
		t.add('c1', 'accepted');
		t.quiet();
		const events = () => (t.sql.db.prepare('SELECT COUNT(*) AS n FROM collaboration_events').get() as { n: number }).n;
		const before = events();
		const { id } = t.sql.db.prepare('SELECT id FROM collaboration_events').get() as { id: string };
		const off = { ...t.env, FEATURES_FORCE_OFF: 'collaborations' };
		await tellCollaborators(off, 'video', 'v1', 'audience_changed', 'owner');
		for (const body of [{ eventId: id }, { changeId: 'x' }]) {
			const res = await retry(off, body);
			assert.deepEqual([res.status, ((await res.json()) as any).code], [404, 'feature_off']);
		}
		assert.deepEqual([events(), t.told()], [before, []]);
	});

	const failing = (t: ReturnType<typeof setup>) => ({ ...t.env, SEARCH_DB: { prepare() { throw new Error('D1 down'); } } });

	it('its Retry tells who was credited when it happened, not who joined or came back since', async () => {
		const t = setup();
		const hour = 3_600_000;
		t.sql.db.exec("DROP INDEX idx_collaborations_open");
		for (const [id, at] of [['there', NOW - hour], ['left', NOW - hour], ['back', NOW + hour], ['new', NOW + hour]] as const) t.add(id, 'accepted', { at });
		t.sql.db.exec("UPDATE collaborations SET state = 'withdrawn' WHERE id = 'left'");
		t.quiet();
		await tellCollaborators(failing(t), 'video', 'v1', 'file_replaced', null);
		const [action] = await reported();
		assert.equal((await retry(t.env, action.retry.body)).status, 200);
		assert.deepEqual([...new Set(t.told().map((line) => line.split('/').at(-1)))], ['there']);
	});

	it('its Retry does not tell the person who made it, and their history has it', async () => {
		const t = setup();
		t.add('c1', 'accepted');
		t.quiet();
		// On the team of the credited channel too
		await tellCollaborators(failing(t), 'video', 'v1', 'audience_changed', 'bee-admin');
		const [action] = await reported();
		assert.equal(JSON.stringify(action).includes('bee-admin'), false);
		assert.deepEqual((await exportKeptChanges(t.env, 'bee-admin')).map((r) => [r.action, r.itemId]), [['audience_changed', 'v1']]);
		assert.deepEqual(await exportKeptChanges(t.env, 'bee'), []);
		assert.equal((await retry(t.env, action.retry.body)).status, 200);
		assert.deepEqual(t.told(), ['bee collaborationAudienceChanged /studio/collaborations/c1']);
		assert.deepEqual((await exportCollaborations(t.db, 'bee-admin', null)).rows.map((r) => r.action), ['audience_changed']);
		assert.deepEqual(t.kept(), [], 'kept until its notes are written');
	});

	it('a kept change forgets the person on erasure and can still be told; an old one goes', async () => {
		const t = setup();
		t.add('c1', 'accepted');
		t.quiet();
		await tellCollaborators(failing(t), 'video', 'v1', 'audience_changed', 'bee-admin');
		const [action] = await reported();
		assert.equal(await anonymizeKeptChanges(t.env, 'bee-admin'), 1);
		assert.equal(JSON.stringify(t.kept()).includes('bee-admin'), false);
		assert.equal((await retry(t.env, action.retry.body)).status, 200);
		assert.equal(t.told().length, 2);
		await tellCollaborators(failing(t), 'video', 'v1', 'audience_changed', 'bee-admin');
		const [later] = await reported();
		assert.equal(await forgetOldChanges(t.env, Date.now() + 29 * 86_400_000), 0);
		assert.equal(await forgetOldChanges(t.env, Date.now() + 31 * 86_400_000), 1);
		assert.equal((await retry(t.env, later.retry.body)).status, 404, 'never "sent" when nothing was');
	});

	it('the person who replaced the file is not told of it, and the record forgets them', async () => {
		const t = setup();
		t.env.channels = new MemoryBucket({ a: channel('a', 'owner'), b: channel('b', 'bee', [{ userId: 'both', role: 'admin' }]) });
		t.add('c1', 'accepted');
		t.quiet();
		await t.env.videos.put('v1', JSON.stringify(videoFixture({ id: 'v1', channelId: 'a', userId: 'owner', uploadStatus: 'ready', r2: { status: 'transcoding', jobId: 'job', rev: 'rev', replacedBy: 'both' }, studioMedia: { pending: { jobId: 'job', choice: 'export' } } } as never)));
		await applyJobEvent({ videos: t.env.videos, channels: t.env.channels, SEARCH_DB: t.sql, queue: t.queue } as never, undefined, { videoId: 'v1', jobId: 'job', at: new Date().toISOString(), type: 'ready', attempt: 1, result: { rungs: [], durationSeconds: 10 } } as never);
		assert.deepEqual(t.told().filter((line) => line.includes('collaboration')), ['bee collaborationFileReplaced /studio/collaborations/c1']);
		assert.equal((await (await t.env.videos.get('v1')).json()).r2.replacedBy, undefined);
	});

	it('a replaced file is told when it goes live, not on a plain re-encode', async () => {
		const t = setup();
		t.add('c1', 'accepted');
		t.sql.db.prepare('UPDATE collaboration_events SET notified_at = 1').run();
		const ready = async (pending: boolean) => {
			const record = videoFixture({ id: 'v1', channelId: 'a', userId: 'owner', title: 'Patience', uploadStatus: 'ready', r2: { status: 'transcoding', jobId: 'job', rev: 'rev' }, ...(pending ? { studioMedia: { pending: { jobId: 'job', choice: 'export' } } } : {}) } as never);
			await t.env.videos.put('v1', JSON.stringify(record));
			assert.equal((await applyJobEvent({ videos: t.env.videos, channels: t.env.channels, SEARCH_DB: t.sql, queue: t.queue } as never, undefined, { videoId: 'v1', jobId: 'job', at: new Date().toISOString(), type: 'ready', attempt: 1, result: { rungs: [], durationSeconds: 10 } } as never)).applied, true);
			return t.told().filter((line) => line.includes('collaboration'));
		};
		assert.deepEqual(await ready(false), []);
		assert.deepEqual(await ready(true), ['bee collaborationFileReplaced /studio/collaborations/c1', 'bee-admin collaborationFileReplaced /studio/collaborations/c1']);
	});

	it('one that could not be written is on the Errors page, and its Retry writes and sends it', async () => {
		const t = setup();
		t.add('c1', 'accepted');
		t.sql.db.prepare('UPDATE collaboration_events SET notified_at = 1').run();
		await tellCollaborators({ ...t.env, SEARCH_DB: { prepare() { throw new Error('D1 down'); } } }, 'video', 'v1', 'file_replaced', 'owner');
		const [action] = await reported();
		const res = await createCollaborationsInternalRouter().request('/notices/retry', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(action.retry.body) }, t.env);
		assert.equal(res.status, 200);
		assert.equal(t.told().length, 2);
	});
});

describe('taken down by the team (R24)', () => {
	const DOWN = ['bee collaborationTakenDown /studio/collaborations/c1', 'bee-admin collaborationTakenDown /studio/collaborations/c1'];

	it('unpublished, then deleted: told once; shown and taken down again: told again', async () => {
		const t = setup();
		t.add('c1', 'accepted');
		t.quiet();
		await setVideoPublished(t.env, 'v1', false, 'staff');
		assert.equal(t.queue.sent.find((p) => p.notificationKey === 'collaborationTakenDown').params.channel, 'Name b');
		const told = () => t.told().filter((line) => line.includes('collaboration'));
		assert.deepEqual(told(), DOWN);
		await setVideoPublished(t.env, 'v1', false, 'staff');
		assert.deepEqual(told(), []);
		await setVideoPublished(t.env, 'v1', true, 'staff');
		assert.deepEqual(told(), []);
		await deleteVideo(t.env, 'v1', 'staff', 'spam');
		assert.deepEqual(told(), DOWN);
	});

	it('deleted while hidden: nothing new', async () => {
		const t = setup();
		t.add('c1', 'accepted');
		t.quiet();
		await setVideoPublished(t.env, 'v1', false, 'staff');
		t.told();
		await deleteVideo(t.env, 'v1', 'staff');
		assert.deepEqual(t.told().filter((line) => line.includes('collaboration')), []);
	});

	// Decided, do not "fix" (AUN-958)
	it('nothing is sent of a video or recording under a case, whatever was waiting to be, and by Retry neither', async () => {
		const t = setup();
		await t.env.videos.put('livestream:s1', JSON.stringify({ id: 's1', userId: 'owner', channelId: 'a', title: 'Halqa', status: 'ended', dateCreated: '2026-11-20T10:00:00.000Z' }));
		t.add('c1', 'accepted');
		t.add('c2', 'accepted', { kind: 'stream', item: 's1' });
		t.quiet();
		for (const [kind, id] of [['video', 'v1'], ['stream', 's1']] as const) await tellCollaboratorsStatement(t.db, kind, id, 'taken_down', { id: `down-${id}`, actorId: 'staff', at: NOW }).run();
		assert.equal(t.unsent(), 2);
		for (const key of ['v1', 'livestream:s1']) await t.env.videos.put(key, JSON.stringify({ ...t.env.videos.read(key), isHidden: true, csamTakedown: { caseId: 'case', at: 'now' } }));
		assert.equal((await retry(t.env, { eventId: 'down-v1_c1' })).status, 200);
		assert.deepEqual(await sendCollaborationNotices(t.env, 'due', undefined, NOW + 120_000), { sent: 0, failed: 0 });
		assert.deepEqual([t.told(), t.unsent()], [[], 0]);
	});

	it('a recording, by a moderator’s decision, once; a warning tells nobody', async () => {
		const t = setup();
		await t.env.videos.put('livestream:s1', JSON.stringify({ id: 's1', userId: 'owner', channelId: 'a', title: 'Halqa', status: 'ended', dateCreated: '2026-11-20T10:00:00.000Z' }));
		t.add('c1', 'accepted', { kind: 'stream', item: 's1' });
		t.quiet();
		const act = async (action: 'warning' | 'removed' | 'deleted') => {
			await moderateLive(t.env, { entityType: 'livestream', entityId: 's1', action, actorId: 'staff' });
			return t.told().filter((line) => line.includes('collaboration'));
		};
		assert.deepEqual(await act('warning'), []);
		assert.deepEqual(await act('removed'), DOWN);
		assert.deepEqual(await act('deleted'), []);
	});
});
