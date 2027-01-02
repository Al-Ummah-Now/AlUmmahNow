/**
 * POST /internal/admin/lookup (lib/admin/lookup.ts): one call names a page of
 * reported items (title, channel, owner) and users (name, ban state).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import adminRouter from '../src/routers/admin.router';
import { cleanLookup } from '../src/lib/admin/lookup';
import { MemoryBucket } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';

function seed() {
	const db = new SqliteD1();
	const own = db.db.prepare('INSERT INTO content_ownership (kind, id, owner_id, channel_id, admin_title, handle, is_hidden, is_deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
	own.run('channel', 'ch_1', 'usr_owner', 'ch_1', 'Good Channel', 'good', 0, 0);
	own.run('video', 'v_1', 'usr_owner', 'ch_1', 'A video', null, 1, 0);
	own.run('profile', 'usr_owner', null, null, 'Owner Name', 'owner', 0, 0);
	own.run('profile', 'usr_rep', null, null, 'Reporter Name', 'rep', 0, 0);
	db.db.prepare("UPDATE content_ownership SET email = 'rep@example.com' WHERE kind = 'profile' AND id = 'usr_rep'").run();
	db.db.prepare('INSERT INTO admin_comments (video_id, comment_id, user_id, channel_id, text) VALUES (?, ?, ?, ?, ?)').run('v_1', 'c_1', 'usr_commenter', null, '  a   rude comment ');
	db.db.prepare('INSERT INTO videos_bans (user_id, reason, banned_by, banned_at) VALUES (?, ?, ?, ?)').run('usr_owner', 'x', 'admin', '2026-01-01T00:00:00Z');
	db.db.prepare("INSERT INTO channel_comments (comment_id, channel_id, target_kind, target_id, author_user_id, status, created_at, updated_at) VALUES ('pc_1', 'ch_1', 'post', 'post_1', 'usr_commenter', 'published', '', '')").run();
	db.db.prepare("INSERT INTO channel_comments (comment_id, channel_id, target_kind, target_id, author_user_id, status, created_at, updated_at) VALUES ('c_2', 'ch_1', 'video', 'v_1', 'usr_rep', 'held', '', '')").run();
	db.db.prepare('INSERT INTO admin_comments (video_id, comment_id, user_id, channel_id, text, status) VALUES (?, ?, ?, ?, ?, ?)').run('v_1', 'c_2', 'usr_rep', null, 'held comment', 'held');
	const community_posts = new MemoryBucket({
		'post-locations/post_1': { channelId: 'ch_1' },
		'posts/ch_1/post_1.json': { id: 'post_1', userId: 'usr_owner', channelId: 'ch_1', content: 'A  post', status: 'published' },
		'comments/post_1/top-level/pc_1.json': { id: 'pc_1', postId: 'post_1', userId: 'usr_commenter', content: 'a post comment' },
	});
	const profiles = new MemoryBucket({
		usr_commenter: { displayName: 'Commenter', firstName: 'Other', email: 'commenter@example.com' },
		usr_legacy: { displayName: '  ', firstName: '  Noor', lastName: 'Ali  ' },
		usr_email: { userName: '@legacy', email: 'member@example.com' },
	});
	const playlists = new MemoryBucket({ p_1: { id: 'p_1', title: 'List', userId: 'usr_rep', channelId: 'ch_1' } });
	const app = new Hono();
	app.route('/internal/admin', adminRouter as never);
	const env = { SEARCH_DB: db, profiles, playlists, community_posts };
	const call = (json: unknown, more: object = {}) =>
		app.request('/internal/admin/lookup', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(json) }, { ...env, ...more } as never);
	return Object.assign(call, { db });
}

describe('admin lookup', () => {
	it('reads a comment by a key or an index, never the whole table', async () => {
		const call = seed();
		const seen: string[] = [];
		const prepare = call.db.prepare.bind(call.db);
		(call.db as any).prepare = (sql: string) => (seen.push(sql), prepare(sql));
		// c_1 is on no channel (looked for by id alone), c_2 is, c_9 is nowhere
		await call({ items: ['c_1', 'c_2', 'c_9'].map((id) => ({ type: 'comment', id })), users: [] });
		const reads = seen.filter((sql) => /admin_comments/.test(sql));
		assert.equal(reads.length, 2);
		for (const sql of reads) {
			const plan = call.db.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all('[]').map((r: any) => String(r.detail));
			assert.ok(plan.some((d) => /^SEARCH c USING/.test(d)) && !plan.some((d) => /^SCAN c\b/.test(d)), plan.join(' | '));
		}
		assert.ok(reads.some((sql) => call.db.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all('[]').some((r: any) => /idx_admin_comments_comment/.test(r.detail))));
	});

	it('names an ad of ours in its own language, with its sponsor and campaign, without a call per ad', async () => {
		const call = seed();
		const at = '2027-01-01T00:00:00.000Z';
		call.db.db.exec(`
			INSERT INTO ad_sponsors (id, name_en, name_ar, website, kind, created_by, created_at, updated_at) VALUES ('ads_1', 'Renamed', 'اسم جديد', 'https://dalw.example', 'sponsor', 'u', '${at}', '${at}');
			INSERT INTO ad_campaigns (id, sponsor_id, name, status, revision, approved_revision, starts_at, ends_at, created_by, created_at, updated_at) VALUES ('adk_1', 'ads_1', 'Ours', 'approved', 1, 1, '${at}', '2099-01-01', 'u', '${at}', '${at}');
			INSERT INTO ad_campaign_revisions (campaign_id, revision, sponsor_id, sponsor_name_en, sponsor_name_ar, sponsor_kind, sponsor_website, link_url, image_key, surfaces, platforms, languages, starts_at, ends_at, weight, created_by, created_at)
				VALUES ('adk_1', 1, 'ads_1', 'Dalw', 'دلو', 'sponsor', 'https://dalw.example', 'https://dalw.example', '/x', '[]', '[]', '[]', '${at}', '2099-01-01', 1, 'u', '${at}');
			INSERT INTO ad_creatives (id, campaign_id, revision, language, headline, alt, created_at) VALUES ('adc_en', 'adk_1', 1, 'en', 'Clean water', 'a', '${at}'), ('adc_ar', 'adk_1', 1, 'ar', 'ماء نظيف', 'a', '${at}')`);
		const read = async () => ((await (await call({ items: ['adc_en', 'adc_ar', 'adc_none'].map((id) => ({ type: 'ad', id })), users: [] })).json()) as any).result.items;
		assert.deepEqual((await read()).map((i: any) => [i.found, i.title, i.parentId, i.ownerId, i.isHidden]), [[true, 'Clean water (Dalw)', 'adk_1', null, false], [true, 'ماء نظيف (دلو)', 'adk_1', null, false], [false, null, null, null, null]]);
		call.db.db.exec("UPDATE ad_campaigns SET status = 'stopped', stopped_at = 'x', stop_reason = 'x'");
		assert.equal((await read())[0].isHidden, true);
	});

	it('names items, their channels and owners, and users with their ban state', async () => {
		const call = seed();
		const res = await call({
			items: [
				{ type: 'video', id: 'v_1' },
				{ type: 'comment', id: 'c_1' },
				{ type: 'playlist', id: 'p_1' },
				{ type: 'channel', id: 'ch_1' },
				{ type: 'video', id: 'gone' },
				{ type: 'post', id: 'post_1' },
				{ type: 'comment', id: 'pc_1' },
				{ type: 'comment', id: 'c_2' },
				{ type: 'post', id: 'post_9' },
			],
			users: ['usr_rep', 'usr_unknown'],
		});
		assert.equal(res.status, 200);
		const { result } = (await res.json()) as { result: { items: any[]; users: any[] } };
		const [video, comment, playlist, channel, gone, post, postComment, held, noPost] = result.items;
		assert.deepEqual(
			{ title: video.title, channelName: video.channelName, ownerId: video.ownerId, isHidden: video.isHidden, found: video.found },
			{ title: 'A video', channelName: 'Good Channel', ownerId: 'usr_owner', isHidden: true, found: true },
		);
		assert.deepEqual(
			{ title: comment.title, parentId: comment.parentId, channelId: comment.channelId, channelName: comment.channelName, ownerId: comment.ownerId },
			{ title: 'a rude comment', parentId: 'v_1', channelId: 'ch_1', channelName: 'Good Channel', ownerId: 'usr_commenter' },
		);
		assert.equal(playlist.title, 'List');
		assert.equal(playlist.channelName, 'Good Channel');
		assert.equal(channel.ownerId, 'usr_owner');
		assert.equal(gone.found, false);
		const of = (i: any) => ({ found: i.found, title: i.title, parentId: i.parentId, parentType: i.parentType, channelName: i.channelName, ownerId: i.ownerId, isHidden: i.isHidden });
		assert.deepEqual(of(post), { found: true, title: 'A post', parentId: null, parentType: undefined, channelName: 'Good Channel', ownerId: 'usr_owner', isHidden: false });
		assert.deepEqual(of(postComment), { found: true, title: 'a post comment', parentId: 'post_1', parentType: 'post', channelName: 'Good Channel', ownerId: 'usr_commenter', isHidden: false });
		assert.deepEqual(of(held), { found: true, title: 'held comment', parentId: 'v_1', parentType: 'video', channelName: 'Good Channel', ownerId: 'usr_rep', isHidden: true });
		assert.equal(noPost.found, false);
		const users = Object.fromEntries(result.users.map((u) => [u.id, u]));
		assert.equal(users.usr_owner.displayName, 'Owner Name');
		assert.equal(users.usr_owner.isBanned, true);
		assert.equal(users.usr_rep.displayName, 'Reporter Name');
		assert.equal(users.usr_rep.isBanned, false);
		assert.equal(users.usr_commenter.displayName, 'Commenter', 'read from R2 when the index lacks the profile');
		assert.equal(users.usr_rep.email, 'rep@example.com', 'the email for admin pages (#745)');
		assert.equal(users.usr_commenter.email, 'commenter@example.com');
		assert.equal(users.usr_unknown.found, false);
		assert.equal(users.usr_unknown.email, null);
	});

	it('returns resolved profile names and keeps the email available as a separate fallback', async () => {
		const res = await seed()({ items: [], users: ['usr_legacy', 'usr_email'] });
		assert.equal(res.status, 200);
		const { result } = (await res.json()) as { result: { users: { displayName: string | null; email: string | null }[] } };
		assert.equal(result.users[0].displayName, 'Noor Ali');
		assert.equal(result.users[1].displayName, null);
		assert.equal(result.users[1].email, 'member@example.com');
	});

	it('names the English and Arabic titles and names only when asked, from the records', async () => {
		const call = seed();
		const videos = new MemoryBucket({ v_1: { id: 'v_1', titleLocalized: { en: 'A video', ar: 'مرئي', fr: 'x' } } });
		const channels = new MemoryBucket({ ch_1: { id: 'ch_1', nameLocalized: { ar: 'قناة الخير', en: ' ' } } });
		const profiles = new MemoryBucket({ usr_rep: { displayName: 'Reporter Name', displayNameLocalized: { ar: 'مبلّغ' } } });
		const ask = { items: [{ type: 'video', id: 'v_1' }, { type: 'channel', id: 'ch_1' }, { type: 'post', id: 'post_1' }, { type: 'video', id: 'gone' }], users: ['usr_rep', 'usr_owner'] };
		const { result } = (await (await call({ ...ask, localized: true }, { videos, channels, profiles })).json()) as { result: { items: any[]; users: any[] } };
		assert.deepEqual(result.items.map((i) => [i.titleLocalized, i.channelNameLocalized]), [
			[{ en: 'A video', ar: 'مرئي' }, { ar: 'قناة الخير' }],
			[{ ar: 'قناة الخير' }, { ar: 'قناة الخير' }],
			[undefined, { ar: 'قناة الخير' }],
			[undefined, undefined],
		]);
		const users = Object.fromEntries(result.users.map((u) => [u.id, u]));
		assert.equal(users.usr_rep.displayNameLocalized.ar, 'مبلّغ');
		assert.equal(users.usr_owner.displayName, 'Owner Name', 'a profile without a record keeps its indexed name');
		assert.equal('displayNameLocalized' in users.usr_owner, false);
		const plain = (await (await call(ask)).json()) as { result: { items: any[]; users: any[] } };
		assert.ok([...plain.result.items, ...plain.result.users].every((x) => !('titleLocalized' in x) && !('displayNameLocalized' in x)));
	});

	it('drops malformed and duplicate entries', () => {
		const clean = cleanLookup({ items: [{ type: 'video', id: 'a' }, { type: 'video', id: 'a' }, { id: 'b' } as never, null as never], users: ['u', 'u', 3 as never] });
		assert.deepEqual(clean, { items: [{ type: 'video', id: 'a' }], users: ['u'] });
	});
});
