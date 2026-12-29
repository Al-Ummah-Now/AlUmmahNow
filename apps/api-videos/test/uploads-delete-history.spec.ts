/** The copy of a video's record in the reaper's delete history goes with the account (lib/uploads/delete-history.ts). */
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ownershipCompleteKey } from '@al-ummah/shared-types';
import { OperationBudget } from '../src/lib/privacy/scan';
import { eraseUserData } from '../src/lib/privacy/user-data';
import { eraseRunUserData } from '../src/lib/privacy/run-user-erase';
import { COPY_OWNERS_PREFIX, HISTORY_WALK_KEY, LOOK_AGAIN_PREFIX, eraseFromDeleteHistory, noteCopyOwners, noteErasedOwners, tidyDeleteHistory } from '../src/lib/uploads/delete-history';
import { CONFIRM_DELAY_SECONDS, REAPER_AUDIT_PREFIX, itemKey, runReaperCheck, startReaperLoop, writeReaperConfig } from '../src/lib/uploads/reaper';
import { AuthDb } from './auth-db';
import { MemoryBucket, videoFixture } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';

const NOW = new Date('2026-11-10T12:00:00.000Z');
const ago = (days: number) => new Date(NOW.getTime() - days * 24 * 3600_000).toISOString();
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const rowKey = (n: number) => `${REAPER_AUDIT_PREFIX}${String(n).padStart(6, '0')}-${id(n)}.json`;
const realFetch = globalThis.fetch;
afterEach(() => {
	globalThis.fetch = realFetch;
});

/** alice and bob have accounts; anyone else is gone. */
function setup() {
	const db = new SqliteD1();
	for (const kind of ['video', 'channel'] as const) db.db.prepare('INSERT INTO search_meta (key, value, updated_at) VALUES (?, ?, 1)').run(ownershipCompleteKey(kind), '1');
	const settings = new MemoryBucket();
	const env = {
		global_settings: settings,
		videos: new MemoryBucket(),
		channels: new MemoryBucket(),
		profiles: new MemoryBucket({ alice: { id: 'alice' }, bob: { id: 'bob' } }),
		SEARCH_DB: db,
		AUTH_DB: new AuthDb().add('alice', 'alice@test.local').add('bob', 'bob@test.local').add('quiet', 'quiet@test.local'),
	} as any;
	/** A row as every version stored it; `noted` as this one does */
	const row = async (n: number, record: Record<string, unknown>, noted = false) => {
		const copy = { id: id(n), title: `Video ${n}`, channelId: 'ch1', ...record };
		if (noted) await noteCopyOwners(env, rowKey(n), copy);
		await settings.put(rowKey(n), JSON.stringify({ at: ago(1), videoId: id(n), target: 'abandoned', action: 'delete', actor: 'reaper', reason: 'r', state: 'done', bunnyDeleted: true, backup: { bunny: { title: `Video ${n}` }, record: copy } }));
	};
	const read = (n: number) => JSON.parse(settings.store.get(rowKey(n))!);
	const keys = (prefix: string) => [...settings.store.keys()].filter((k) => k.startsWith(prefix));
	const openCase = (kind: string, target: string) =>
		db.db.prepare("INSERT INTO admin_jobs (id, kind, status, target_kind, target_id, actor_id, created_at, updated_at) VALUES ('case1', 'csam.contain', 'running', ?, ?, 'admin', '2026-11-01', '2026-11-01')").run(kind, target);
	const closeCase = () => db.db.prepare("UPDATE admin_jobs SET status = 'succeeded' WHERE id = 'case1'").run();
	const erase = async (user: string) => {
		await env.profiles.delete(user);
		env.AUTH_DB.raw.prepare('DELETE FROM users WHERE id = ?').run(user);
		return eraseFromDeleteHistory(env, user, new OperationBudget(10_000));
	};
	return { env, db, settings, row, read, keys, openCase, closeCase, erase };
}
const EMPTY = { bunny: null, record: null };

describe('the delete history when an account is erased', () => {
	it('a delete by the reaper keeps the copy while the account exists; erasing the account takes it out and keeps the rest', async () => {
		const t = setup();
		Object.assign(t.env, { PROCESSING_CHECK_QUEUE: { sent: [] as any[], async send(body: unknown) { this.sent.push(body); } }, 'bunny-stream-key': 'key', bunny_stream_library_id: '1', bunny_hostname: 'x.b-cdn.net', BUNNY_NAME_PREFIX: '' });
		globalThis.fetch = (async (_url: string, init?: RequestInit) => (init?.method === 'DELETE' ? Response.json({ success: true }) : init?.method === 'HEAD' ? new Response(null, { headers: { 'upload-offset': '10' } }) : Response.json({ guid: id(1), title: 'Lecture', status: 0, dateUploaded: ago(20) }))) as never;
		await writeReaperConfig(t.env, 'live', 'admin', new Date(ago(30)));
		await t.env.videos.put(id(1), JSON.stringify(videoFixture({ id: id(1), userId: 'alice', channelId: 'ch1', uploadStatus: 'uploading', fileSize: 1000, dateCreated: ago(20), dateModified: ago(20), uploadFingerprint: 'fp', tusUpload: { sessionId: 's', bunnyUploadUrl: `https://video.bunnycdn.com/tusupload/${id(1)}`, fileSize: 1000, createdAt: ago(20) } })));
		await startReaperLoop(t.env, id(1), 'abandoned', { reason: 'test', now: NOW, seed: { warnedAt: ago(4) } });
		for (let i = 0; i < 2; i++) for (const message of t.env.PROCESSING_CHECK_QUEUE.sent.splice(0)) await runReaperCheck(t.env, message, new Date(NOW.getTime() + i * CONFIRM_DELAY_SECONDS * 1000));
		const [key] = t.keys(REAPER_AUDIT_PREFIX);
		const stored = () => JSON.parse(t.settings.store.get(key!)!);
		assert.equal(stored().backup.record.userId, 'alice');
		await tidyDeleteHistory(t.env);
		assert.equal(stored().backup.record.userId, 'alice', 'the hourly run leaves an existing account alone');

		assert.equal(await t.erase('alice'), 1);
		const { backup, copyErasedAt, ...rest } = stored();
		assert.deepEqual(backup, EMPTY);
		assert.ok(copyErasedAt);
		assert.deepEqual([rest.videoId, rest.state, rest.action], [id(1), 'done', 'delete']);
		assert.ok(!t.settings.store.get(key!)!.includes('alice'));
		assert.deepEqual(t.keys(COPY_OWNERS_PREFIX), []);
		assert.equal(await t.erase('alice'), 0, 'again: nothing left');
	});

	for (const [name, run] of [['eraseUserData', eraseUserData], ['eraseRunUserData', eraseRunUserData]] as const) {
		it(`${name} does it`, async () => {
			const t = setup();
			for (const bucket of ['watch_history', 'upload-defaults', 'channel_sections', 'channel_tabs', 'community_posts', 'playlists', 'reports', 'ADMIN_BACKUPS']) t.env[bucket] = new MemoryBucket();
			t.db.db.prepare('INSERT INTO search_meta (key, value, updated_at) VALUES (?, ?, 1)').run(ownershipCompleteKey('profile'), '1');
			await t.row(1, { userId: 'alice' }, true);
			await t.row(2, { userId: 'bob' }, true);
			const result = await run(t.env, 'alice', new OperationBudget(10_000), {});
			assert.equal(result.complete, true);
			assert.deepEqual(t.read(1).backup, EMPTY);
			assert.equal(t.read(2).backup.record.userId, 'bob');
		});
	}

	it('goes on where a small budget stopped it', async () => {
		const t = setup();
		for (let n = 1; n <= 5; n++) await t.row(n, { userId: 'alice' }, true);
		await t.env.profiles.delete('alice');
		let passes = 0;
		for (; passes < 10; passes++) {
			try {
				await eraseFromDeleteHistory(t.env, 'alice', new OperationBudget(20));
				break;
			} catch {
				// Out of budget: the next pass
			}
		}
		assert.ok(passes > 0 && passes < 10, `${passes}`);
		for (let n = 1; n <= 5; n++) assert.deepEqual(t.read(n).backup, EMPTY);
	});

	it('someone who uploaded for another account is taken out of its copy; a channel that moved keeps its copy', async () => {
		const t = setup();
		await t.row(1, { userId: 'bob', uploadedBy: 'alice', createdBy: 'alice' }, true);
		await t.env.channels.put('ch1', JSON.stringify({ id: 'ch1', userId: 'bob' }));
		await t.row(2, { userId: 'alice', uploadedBy: 'alice' }, true);
		await t.erase('alice');
		assert.deepEqual([1, 2].map((n) => { const r = t.read(n).backup.record; return [r.userId, r.uploadedBy, r.title]; }), [['bob', 'deleted-user', 'Video 1'], ['bob', 'deleted-user', 'Video 2']]);
		await t.env.channels.delete('ch1');
		await t.erase('bob');
		assert.deepEqual([t.read(1).backup, t.read(2).backup], [EMPTY, EMPTY], 'its new owner is found too');
	});

	for (const [kind, target] of [['video', id(1)], ['user', 'alice'], ['channel', 'ch1']] as const) {
		it(`an open case about the ${kind} keeps the copy, and the hourly run takes it out afterwards`, async () => {
			const t = setup();
			await t.row(1, { userId: 'alice' }, true);
			t.openCase(kind, target);
			assert.equal(await t.erase('alice'), 0);
			assert.equal((await tidyDeleteHistory(t.env)).held > 0, true);
			assert.equal(t.read(1).backup.record.userId, 'alice');
			t.closeCase();
			await tidyDeleteHistory(t.env);
			assert.deepEqual(t.read(1).backup, EMPTY);
			assert.deepEqual(t.keys(LOOK_AGAIN_PREFIX), []);
		});
	}

	it('a record kept for a case keeps its copy', async () => {
		const t = setup();
		await t.row(1, { userId: 'alice' }, true);
		await t.env.videos.put(id(1), JSON.stringify({ id: id(1), userId: 'alice', csamTakedown: { at: 'x' } }));
		await t.erase('alice');
		await tidyDeleteHistory(t.env);
		assert.equal(t.read(1).backup.record.userId, 'alice');
	});

	it('a row written after the erasure looked is taken out by the next hourly run; an account without a profile is not', async () => {
		const t = setup();
		t.settings.store.set(HISTORY_WALK_KEY, JSON.stringify({ doneAt: 'x' }));
		await t.erase('alice');
		for (const [n, userId] of [[1, 'alice'], [2, 'quiet']] as const) {
			await t.row(n, { userId }, true);
			await noteErasedOwners(t.env, rowKey(n), { userId });
		}
		await tidyDeleteHistory(t.env);
		assert.deepEqual(t.read(1).backup, EMPTY);
		assert.equal(t.read(2).backup.record.userId, 'quiet');
		assert.deepEqual(t.keys(LOOK_AGAIN_PREFIX), []);
	});
});

describe('rows stored before, by the hourly run', () => {
	it('goes through all of them in parts, once: erased accounts are taken out, existing ones are kept and can be found', async () => {
		const t = setup();
		const owners = ['gone', 'alice', 'quiet', 'owns'];
		for (let n = 0; n < 24; n++) await t.row(n, { userId: owners[n % 4] });
		t.db.db.prepare("INSERT INTO content_ownership (kind, id, owner_id) VALUES ('channel', 'chO', 'owns')").run();
		for (const [n, userId] of [[50, 'gone'], [51, 'alice']] as const) t.settings.store.set(itemKey(id(n)), JSON.stringify({ videoId: id(n), status: 'deleted', record: { title: 'x', userId } }));
		let runs = 0;
		while (!(await tidyDeleteHistory(t.env, 10)).complete) assert.ok(++runs < 10);
		assert.equal(runs, 2);
		for (let n = 0; n < 24; n++) assert.equal(t.read(n).backup.record?.userId, owners[n % 4] === 'gone' ? undefined : owners[n % 4], String(n));
		assert.deepEqual([50, 51].map((n) => t.settings.store.has(itemKey(id(n)))), [false, true]);
		assert.deepEqual(t.keys(`${COPY_OWNERS_PREFIX}gone/`), []);
		t.settings.calls = 0;
		await tidyDeleteHistory(t.env);
		assert.ok(t.settings.calls <= 2, 'done: nothing is read again');
		await t.erase('alice');
		for (let n = 1; n < 24; n += 4) assert.deepEqual(t.read(n).backup, EMPTY);
	});

	it('takes nothing out while the ownership index is not whole or the accounts cannot be read', async () => {
		const t = setup();
		await t.row(1, { userId: 'gone' });
		t.db.db.prepare('DELETE FROM search_meta WHERE key = ?').run(ownershipCompleteKey('channel'));
		assert.equal((await tidyDeleteHistory(t.env)).complete, false);
		await assert.rejects(tidyDeleteHistory({ ...t.env, AUTH_DB: undefined }), /AUTH_DB/);
		assert.equal(t.read(1).backup.record.userId, 'gone');
	});

	it('a case keeps an old row too, and a row that cannot be read does not stop the rest', async () => {
		const t = setup();
		t.settings.store.set(rowKey(0), 'not json');
		await t.row(1, { userId: 'gone' });
		await t.row(2, { userId: 'gone' });
		t.openCase('video', id(1));
		const run = await tidyDeleteHistory(t.env);
		assert.deepEqual([run.erased, run.held, run.complete], [1, 1, true]);
		t.closeCase();
		await tidyDeleteHistory(t.env);
		assert.deepEqual([t.read(1).backup, t.read(2).backup], [EMPTY, EMPTY]);
	});
});
