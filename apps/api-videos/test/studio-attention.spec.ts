/**
 * Studio Videos "Needs attention" (owner 2026-12-15): which videos, why, how many, from the index
 * (migration 0164: attention columns, the partial index and the triggers that keep caption and
 * duplicate problems in step), never a scan.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ATTENTION_EXT_SQL, OWNERSHIP_ADMIN_COLS_VERSION, STUDIO_STUCK_AFTER_MS, attentionReasons, ownershipCompleteKey, syncOwnership, videoAttentionBits, videoProcessingSince, ATTENTION_BITS } from '@al-ummah/shared-types';
import { ChannelContentList, ChannelContentSummary } from '../src/endpoints/channel/channelContent';
import { MemoryBucket, buildApp, videoFixture } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';

const OWNER = { userId: 'owner' };
const HOUR = 3_600_000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const READY = { uploadStatus: 'ready', thumbnailUrl: 'https://img.example/t.jpg' };

function routes(r: any) {
	r.get('/api/channels/:id/content/summary', ChannelContentSummary);
	r.get('/api/channels/:id/content', ChannelContentList);
}

async function setup(videos: Array<Record<string, unknown>>) {
	const db = new SqliteD1();
	const stored: Record<string, unknown> = {};
	for (const v of videos) {
		const video = videoFixture({ channelId: 'c1', userId: 'owner', ...v });
		stored[video.id as string] = video;
		await syncOwnership(db as never, 'video', video.id as string, video);
	}
	await db.prepare('INSERT INTO search_meta (key, value, updated_at) VALUES (?, ?, ?)').bind(ownershipCompleteKey('video'), '1', 1).run();
	return {
		db,
		env: {
			SEARCH_DB: db,
			videos: new MemoryBucket(stored),
			channels: new MemoryBucket({ c1: { id: 'c1', userId: 'owner', name: 'C' } }),
		},
	};
}

const list = async (env: unknown, query = '') => (await (await buildApp(routes, OWNER).request(`/api/channels/c1/content${query}`, {}, env as never)).json()) as any;
const counts = async (env: unknown) => ((await (await buildApp(routes, OWNER).request('/api/channels/c1/content/summary', {}, env as never)).json()) as any).result.counts;
const reasons = (body: any) => Object.fromEntries(body.result.items.map((v: any) => [v.id, v.attention]));

let job = 0;
function captionJob(db: SqliteD1, videoId: string, status: string, createdAt: string, language = 'ar') {
	job += 1;
	return db.prepare(
		`INSERT INTO caption_jobs (id, idempotency_key, video_id, channel_id, subject_id, requested_by, kind, language, provider, model, status, created_at, updated_at)
		 VALUES (?, ?, ?, 'c1', 'owner', 'owner', 'transcribe', ?, 'p', 'm', ?, ?, ?)`,
	).bind(`job${job}`, `key${job}`, videoId, language, status, createdAt, createdAt).run();
}

async function duplicateGroup(db: SqliteD1, id: string, members: string[]) {
	await db.prepare(`INSERT INTO duplicate_groups (id, scope_key, channel_id, group_key, confidence, member_count) VALUES (?, 'studio:c1', 'c1', ?, 'exact', 0)`).bind(id, id).run();
	for (const member of members) await db.prepare(`INSERT INTO duplicate_group_members (group_id, video_id, channel_id, evidence_revision) VALUES (?, ?, 'c1', 'r')`).bind(id, member).run();
	await db.prepare('UPDATE duplicate_groups SET member_count = ? WHERE id = ?').bind(members.length, id).run();
}

describe('videoAttentionBits: problems the video object shows', () => {
	const bits = (v: Record<string, unknown>) => videoAttentionBits({ title: 'Surah Al-Mulk recitation', ...READY, ...v } as never);
	it('a healthy video has none', () => assert.equal(bits({}), 0));
	it('failed, not approved and removed by moderation', () => {
		assert.equal(bits({ uploadStatus: 'failed' }) & ATTENTION_BITS.failed, ATTENTION_BITS.failed);
		assert.equal(bits({ review: { status: 'rejected' } }), ATTENTION_BITS.not_approved);
		assert.equal(bits({ isHidden: true }), ATTENTION_BITS.not_approved);
		// A CSAM takedown is never a reason the creator is shown
		assert.equal(bits({ isHidden: true, csamTakedown: { at: 'x' } }), 0);
	});
	it('a placeholder or missing title', () => {
		assert.equal(bits({ title: 'IMG_2041' }), ATTENTION_BITS.placeholder_title);
		assert.equal(bits({ title: '', titleLocalized: {} }), ATTENTION_BITS.placeholder_title);
		assert.equal(bits({ title: 'IMG_2041', titleLocalized: { ar: 'تلاوة سورة الملك' } }), 0);
	});
	it('a missing thumbnail only once the video could have one, and a flagged mismatch', () => {
		assert.equal(bits({ thumbnailUrl: undefined }), ATTENTION_BITS.missing_thumbnail);
		assert.equal(bits({ thumbnailUrl: undefined, thumbnailPending: true }), 0);
		assert.equal(bits({ thumbnailUrl: undefined, uploadStatus: 'processing' }), 0);
		assert.equal(bits({ thumbnailCheck: { outcome: 'flagged' } }), ATTENTION_BITS.thumbnail_mismatch);
		assert.equal(bits({ thumbnailCheck: { outcome: 'replaced' } }), 0);
	});
	it('a failed copy while the video still plays', () => {
		assert.equal(bits({ r2: { status: 'failed' } }), ATTENTION_BITS.delivery);
		assert.equal(bits({ media: { providers: { bunny: { status: 'failed' } } } }), ATTENTION_BITS.delivery);
		// A failed video says failed, not delivery
		assert.equal(bits({ uploadStatus: 'failed', r2: { status: 'failed' } }), ATTENTION_BITS.failed);
	});
	it('stuck: processing longer than the window, from the current attempt', () => {
		const now = Date.parse('2026-12-15T12:00:00Z');
		const since = videoProcessingSince({ uploadStatus: 'processing', dateCreated: '2026-12-15T09:00:00Z' } as never);
		assert.equal(since, Date.parse('2026-12-15T09:00:00Z'));
		assert.deepEqual(attentionReasons({ attention: 0, processingSince: since }, now), ['stuck']);
		assert.deepEqual(attentionReasons({ attention: 0, processingSince: now - STUDIO_STUCK_AFTER_MS + 60_000 }, now), []);
		// An R2 retry restarts the clock
		assert.equal(videoProcessingSince({ uploadStatus: 'failed', r2: { status: 'queued', queuedAt: '2026-12-15T11:30:00Z' }, dateCreated: '2026-12-01T00:00:00Z' } as never), Date.parse('2026-12-15T11:30:00Z'));
		assert.equal(videoProcessingSince({ ...READY } as never), null);
	});
	it('lists reasons in the order a row shows them', () => {
		assert.deepEqual(attentionReasons({ attention: ATTENTION_BITS.missing_thumbnail | ATTENTION_BITS.failed, attentionExt: ATTENTION_BITS.duplicate }, 0), ['failed', 'missing_thumbnail', 'duplicate']);
	});
});

describe('GET /api/channels/:id/content?status=needs_attention', () => {
	const SAMPLE = [
		{ id: 'ok', title: 'Tafsir of Surah Yasin', ...READY, dateCreated: ago(5 * HOUR) },
		{ id: 'failed', title: 'Broken upload', uploadStatus: 'failed', dateCreated: ago(6 * HOUR) },
		{ id: 'rejected', title: 'Held back', ...READY, review: { status: 'rejected' }, dateCreated: ago(7 * HOUR) },
		{ id: 'placeholder', title: 'VID 20261201', ...READY, dateCreated: ago(8 * HOUR) },
		{ id: 'nothumb', title: 'No picture', uploadStatus: 'ready', dateCreated: ago(9 * HOUR) },
		{ id: 'mismatch', title: 'Wrong shape', ...READY, thumbnailCheck: { outcome: 'flagged' }, dateCreated: ago(10 * HOUR) },
		{ id: 'delivery', title: 'Copy failed', ...READY, r2: { status: 'failed' }, dateCreated: ago(11 * HOUR) },
		{ id: 'stuck', title: 'Still encoding', uploadStatus: 'processing', dateCreated: ago(3 * HOUR) },
		{ id: 'fresh', title: 'Encoding now', uploadStatus: 'processing', dateCreated: ago(10 * 60_000) },
		{ id: 'captions', title: 'Captions failed', ...READY, dateCreated: ago(12 * HOUR) },
		{ id: 'dupA', title: 'Same talk', ...READY, dateCreated: ago(13 * HOUR) },
		{ id: 'dupB', title: 'Same talk again', ...READY, dateCreated: ago(14 * HOUR) },
		{ id: 'deleted', title: 'IMG_1', uploadStatus: 'failed', isDeleted: true, dateCreated: ago(HOUR) },
	];

	it('lists every video with a problem, newest first, each with why, and counts them', async () => {
		const { db, env } = await setup(SAMPLE);
		await captionJob(db, 'captions', 'failed', ago(HOUR));
		await duplicateGroup(db, 'g1', ['dupA', 'dupB']);
		const body = await list(env, '?status=needs_attention');
		assert.deepEqual(body.result.items.map((v: any) => v.id), ['stuck', 'failed', 'rejected', 'placeholder', 'nothumb', 'mismatch', 'delivery', 'captions', 'dupA', 'dupB']);
		assert.deepEqual(reasons(body), {
			stuck: ['stuck'], failed: ['failed'], rejected: ['not_approved'], placeholder: ['placeholder_title'], nothumb: ['missing_thumbnail'],
			mismatch: ['thumbnail_mismatch'], delivery: ['delivery'], captions: ['caption_failed'], dupA: ['duplicate'], dupB: ['duplicate'],
		});
		const all = await counts(env);
		assert.equal(all.needs_attention, 10);
		// The per-status counts are unchanged by the new view
		assert.equal(all.failed, 1);
		assert.equal(all.processing, 2);
		// Every other list carries the reasons too (a healthy row: none)
		const published = reasons(await list(env));
		assert.deepEqual(published.ok, []);
		assert.deepEqual(published.mismatch, ['thumbnail_mismatch']);
	});

	it('keeps the other filters and the sort', async () => {
		const { env } = await setup(SAMPLE);
		// No duplicate group here: two titles alike are not a problem by themselves
		assert.deepEqual((await list(env, '?status=needs_attention&q=same')).result.items, []);
		assert.deepEqual((await list(env, '?status=needs_attention&q=picture')).result.items.map((v: any) => v.id), ['nothumb']);
		assert.deepEqual((await list(env, '?status=needs_attention&sort=title')).result.items.map((v: any) => v.id),
			['failed', 'delivery', 'rejected', 'nothumb', 'stuck', 'placeholder', 'mismatch']);
	});

	it('a new caption attempt, then a ready one, clear a failed one (trigger on caption_jobs)', async () => {
		const { db, env } = await setup(SAMPLE.filter((v) => v.id === 'captions'));
		await captionJob(db, 'captions', 'failed', ago(2 * HOUR));
		assert.equal((await counts(env)).needs_attention, 1);
		// Another language failing is its own problem; the same language tried again is not
		await captionJob(db, 'captions', 'queued', ago(HOUR));
		assert.equal((await counts(env)).needs_attention, 0);
		await db.prepare(`UPDATE caption_jobs SET status = 'failed' WHERE id = ?`).bind(`job${job}`).run();
		assert.equal((await counts(env)).needs_attention, 1);
		await db.prepare(`UPDATE caption_jobs SET status = 'ready' WHERE id = ?`).bind(`job${job}`).run();
		assert.equal((await counts(env)).needs_attention, 0);
	});

	it('a dismissed pair and a removed member clear a duplicate (triggers on the duplicate tables)', async () => {
		const { db, env } = await setup(SAMPLE.filter((v) => v.id.startsWith('dup')).concat([{ id: 'dupC', title: 'Third copy', ...READY, dateCreated: ago(15 * HOUR) }]));
		await duplicateGroup(db, 'g1', ['dupA', 'dupB', 'dupC']);
		assert.equal((await counts(env)).needs_attention, 3);
		await db.prepare(`INSERT INTO duplicate_pair_decisions (left_id, right_id, scope_key, dismissed_at) VALUES ('dupA', 'dupB', 'studio:c1', 'x'), ('dupA', 'dupC', 'studio:c1', 'x')`).run();
		assert.deepEqual((await list(env, '?status=needs_attention')).result.items.map((v: any) => v.id), ['dupB', 'dupC']);
		await db.prepare(`DELETE FROM duplicate_group_members WHERE group_id = 'g1' AND video_id = 'dupC'`).run();
		await db.prepare(`UPDATE duplicate_groups SET member_count = 2 WHERE id = 'g1'`).run();
		assert.equal((await counts(env)).needs_attention, 0);
	});

	it('reads the index through its own indexes, not a scan of the table', async () => {
		const { db } = await setup(SAMPLE);
		const plan = (sql: string) => (db as any).db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all('c1', 'c1', 0).map((r: any) => r.detail).join(' | ');
		const detail = plan(`SELECT id FROM content_ownership INDEXED BY idx_content_ownership_attention WHERE kind = 'video' AND channel_id = ? AND is_deleted = 0 AND (attention <> 0 OR attention_ext <> 0)
			UNION SELECT id FROM content_ownership WHERE kind = 'video' AND channel_id = ? AND is_deleted = 0 AND studio_status = 'processing' AND processing_since < ?`);
		assert.match(detail, /idx_content_ownership_attention/);
		assert.match(detail, /idx_content_ownership_channel_status/);
		assert.doesNotMatch(detail, /SCAN content_ownership(?! USING)/);
	});
});

describe('All: every video, whatever its status (owner 2026-12-15)', () => {
	const VIDEOS = [
		{ id: 'pub', title: 'Published one', ...READY, dateCreated: ago(HOUR) },
		{ id: 'draft', title: 'A draft', ...READY, isDraft: true, isPublic: false, dateCreated: ago(2 * HOUR) },
		{ id: 'failed', title: 'Broken upload', uploadStatus: 'failed', dateCreated: ago(3 * HOUR) },
		{ id: 'gone', title: 'Deleted one', ...READY, isDeleted: true, dateCreated: ago(4 * HOUR) },
	];

	it('status=all lists every video that is not deleted, each with its own status, and counts them', async () => {
		const { env } = await setup(VIDEOS);
		const body = await list(env, '?status=all');
		assert.deepEqual(body.result.items.map((v: any) => [v.id, v.studioStatus]), [['pub', 'published'], ['draft', 'drafts'], ['failed', 'failed']]);
		assert.equal((await counts(env)).all, 3);
		// The filters still narrow it
		assert.deepEqual((await list(env, '?status=all&visibility=private')).result.items.map((v: any) => v.id), ['draft']);
	});

	it('an omitted status is still Published, for clients that predate All', async () => {
		const { env } = await setup(VIDEOS);
		assert.deepEqual((await list(env)).result.items.map((v: any) => v.id), ['pub']);
		assert.deepEqual((await list(env, '?status=drafts')).result.items.map((v: any) => v.id), ['draft']);
	});
});

describe('Has duplicates filter (owner 2026-12-15)', () => {
	const VIDEOS = [
		{ id: 'pubA', title: 'Same talk', ...READY, dateCreated: ago(HOUR) },
		{ id: 'pubB', title: 'Same talk again', ...READY, dateCreated: ago(2 * HOUR) },
		{ id: 'draft', title: 'Same talk, draft', ...READY, isDraft: true, isPublic: false, dateCreated: ago(3 * HOUR) },
		{ id: 'alone', title: 'Something else', ...READY, dateCreated: ago(4 * HOUR) },
	];

	it('narrows any status to videos with an open duplicate group, counts them, and names each row\'s group', async () => {
		const { db, env } = await setup(VIDEOS);
		await duplicateGroup(db, 'g1', ['pubA', 'pubB', 'draft']);
		const published = await list(env, '?duplicates=true');
		assert.deepEqual(published.result.items.map((v: any) => v.id), ['pubA', 'pubB']);
		// Each row links to its group's compare view
		assert.deepEqual(published.result.items.map((v: any) => v.duplicateGroupId), ['g1', 'g1']);
		assert.deepEqual((await list(env, '?status=drafts&duplicates=true')).result.items.map((v: any) => v.id), ['draft']);
		// Combines with the other filters
		assert.deepEqual((await list(env, '?duplicates=true&q=again')).result.items.map((v: any) => v.id), ['pubB']);
		// The count is the channel's, whatever the status
		assert.equal((await counts(env)).duplicates, 3);
		// A row outside any group has no group id
		assert.equal((await list(env)).result.items.find((v: any) => v.id === 'alone').duplicateGroupId, undefined);
	});

	it('a dismissed pair leaves the filter once nothing is open (triggers keep it current)', async () => {
		const { db, env } = await setup(VIDEOS.slice(0, 2));
		await duplicateGroup(db, 'g1', ['pubA', 'pubB']);
		assert.equal((await counts(env)).duplicates, 2);
		await db.prepare(`INSERT INTO duplicate_pair_decisions (left_id, right_id, scope_key, dismissed_at) VALUES ('pubB', 'pubA', 'studio:c1', 'x')`).run();
		assert.equal((await counts(env)).duplicates, 0);
		assert.deepEqual((await list(env, '?duplicates=true')).result.items, []);
	});

	it('counts through the partial index, not a scan', async () => {
		const { db } = await setup(VIDEOS);
		const detail = (db as any).db.prepare(`EXPLAIN QUERY PLAN SELECT COUNT(*) FROM content_ownership INDEXED BY idx_content_ownership_attention
			WHERE kind = 'video' AND channel_id = ? AND is_deleted = 0 AND (attention <> 0 OR attention_ext <> 0) AND (attention_ext & 128) <> 0`).all('c1').map((r: any) => r.detail).join(' | ');
		assert.match(detail, /idx_content_ownership_attention/);
		assert.doesNotMatch(detail, /SCAN content_ownership(?! USING)/);
	});
});

describe('Uploaded filter', () => {
	it('keeps videos from the last N days', async () => {
		const { env } = await setup([
			{ id: 'week', title: 'This week', ...READY, dateCreated: ago(2 * 24 * HOUR) },
			{ id: 'quarter', title: 'This quarter', ...READY, dateCreated: ago(60 * 24 * HOUR) },
			{ id: 'old', title: 'Long ago', ...READY, dateCreated: ago(400 * 24 * HOUR) },
		]);
		assert.deepEqual((await list(env, '?uploaded=7d')).result.items.map((v: any) => v.id), ['week']);
		assert.deepEqual((await list(env, '?uploaded=90d')).result.items.map((v: any) => v.id), ['week', 'quarter']);
		assert.deepEqual((await list(env, '?uploaded=all')).result.items.map((v: any) => v.id), ['week', 'quarter', 'old']);
	});
});

describe('Rows from before the attention columns', () => {
	it('are healed per channel when Studio lists it, and keep version 0 rows for the admin rebuild', async () => {
		const { db, env } = await setup([{ id: 'nothumb', title: 'No picture', uploadStatus: 'ready' }, { id: 'v0', title: 'IMG_1', uploadStatus: 'ready' }]);
		await db.prepare(`UPDATE content_ownership SET attention = 0, admin_cols = 1 WHERE id = 'nothumb'`).run();
		await db.prepare(`UPDATE content_ownership SET attention = 0, admin_cols = 0 WHERE id = 'v0'`).run();
		assert.equal((await list(env, '?status=needs_attention')).result.items.map((v: any) => v.id).join(), 'nothumb');
		const rows = (db as any).db.prepare(`SELECT id, admin_cols FROM content_ownership ORDER BY id`).all();
		assert.deepEqual(rows.map((r: any) => [r.id, r.admin_cols]), [['nothumb', OWNERSHIP_ADMIN_COLS_VERSION], ['v0', 0]]);
	});

	it('the migration carries the shared attention_ext SQL word for word', () => {
		const migration = readFileSync(join(__dirname, '..', 'migrations', 'search', '0164_studio_attention.sql'), 'utf8');
		const oneLine = (text: string) => text.split(/\s+/).join(' ').trim();
		assert.ok(oneLine(migration).includes(oneLine(ATTENTION_EXT_SQL)), 'attention_ext SQL drifted from shared-types ATTENTION_EXT_SQL');
	});
});
