/**
 * Story 1.3 AC 2, 3: GDPR export, erasure/anonymisation and consent audit
 * trail. Retention: privacy-retention.spec.ts.
 */
import { describe, it, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryBucket, MemoryQueue, buildApp, commentFixture, videoFixture } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';
import { PrivacyConsentGet, PrivacyConsentPut, PrivacyErase, PrivacyExport, appendConsentRecord, CONSENT_HISTORY_LIMIT } from '../src/endpoints/privacy/privacy';
import { ReportCreate } from '../src/endpoints/moderation/reportCreate';
import { collectUserData, eraseUserData, DELETED_USER_ID, EXPORT_LIST_FIELDS } from '../src/lib/privacy/user-data';
import { backupKey, backupPointerKey } from '../src/lib/admin/legacy-restore';
import { createSqliteD1 } from './sqlite-d1';
import { OperationBudget } from '../src/lib/privacy/scan';
import { MessageType } from '@al-ummah/shared-types';

const ME = 'user-me';
const OTHER = 'user-other';

function seed() {
	return {
		profiles: new MemoryBucket({
			[ME]: { id: ME, email: 'me@test.local', firstName: 'Me', subscribedTo: ['ch-other'], watchHistory: [{ videoId: 'v-other', watchTime: 5 }] },
			[OTHER]: { id: OTHER, email: 'other@test.local' },
		}),
		channels: new MemoryBucket({
			'ch-me': { id: 'ch-me', userId: ME, name: 'My channel', subscriptions: [{ id: 's0', userId: OTHER, channelId: 'ch-other', entityId: 'ch-me' }] },
			'ch-other': {
				id: 'ch-other',
				userId: OTHER,
				name: 'Other channel',
				subscriptions: [
					{ id: 's1', userId: ME, channelId: 'ch-me', entityId: 'ch-other' },
					{ id: 's2', userId: 'user-third', channelId: 'ch-third', entityId: 'ch-other' },
				],
			},
		}),
		channel_sections: new MemoryBucket({ 'ch-me/sec1': { id: 'sec1' }, 'ch-other/sec2': { id: 'sec2' } }),
		channel_tabs: new MemoryBucket({ 'channel-tabs/ch-me': { tabs: [] }, 'channel-tabs/ch-other': { tabs: [] } }),
		videos: new MemoryBucket({
			'v-mine': videoFixture({ id: 'v-mine', userId: ME, channelId: 'ch-me', comments: [commentFixture('c-on-mine', { userId: OTHER, videoId: 'v-mine' })] }),
			'v-other': videoFixture({
				id: 'v-other',
				userId: OTHER,
				channelId: 'ch-other',
				likes: [{ id: 'l1', userId: ME, channelId: 'ch-me', entityId: 'v-other' }, { id: 'l2', userId: OTHER, channelId: 'ch-other', entityId: 'v-other' }],
				comments: [
					commentFixture('c-mine', {
						userId: ME,
						channelId: 'ch-me',
						videoId: 'v-other',
						text: 'my comment',
						replies: [commentFixture('r-other', { userId: OTHER, text: 'reply' })],
					}),
					commentFixture('c-other', { userId: OTHER, likes: [{ id: 'cl1', userId: ME, channelId: 'ch-me' }] }),
				],
			}),
			'index:recent-videos': { items: [] },
		}),
		watch_history: new MemoryBucket({
			[`${ME}:v-other`]: { id: `${ME}:v-other`, userId: ME, videoId: 'v-other', progress: 10 },
			[`${OTHER}:v-mine`]: { id: `${OTHER}:v-mine`, userId: OTHER, videoId: 'v-mine', progress: 3 },
		}),
		community_posts: new MemoryBucket({
			'posts/ch-me/p-mine.json': { id: 'p-mine', channelId: 'ch-me', userId: ME, content: 'my post', editReview: { status: 'checking', reviewId: 'r1', since: '2026-12-01T00:00:00.000Z' } },
			'post-edits/ch-me/p-mine/r1.json': { reviewId: 'r1', at: 'x', pictures: [], edit: { content: 'my edit' } },
			'posts/ch-me/index.json': { posts: ['p-mine'] },
			'posts/ch-other/p-other.json': { id: 'p-other', channelId: 'ch-other', userId: OTHER, content: 'their post' },
			'comments/p-mine/top-level/pc-x.json': { id: 'pc-x', postId: 'p-mine', userId: OTHER, content: 'on my post' },
			'comments/p-other/top-level/pc-mine.json': { id: 'pc-mine', postId: 'p-other', userId: ME, channelId: 'ch-me', content: 'my post comment', userDisplayName: 'Me', userAvatarUrl: 'https://x' },
			'comments/p-other/top-level/index.json': { ids: ['pc-mine'] },
			[`likes/p-other/${ME}.json`]: { userId: ME, postId: 'p-other' },
			[`likes/p-other/${OTHER}.json`]: { userId: OTHER, postId: 'p-other' },
			[`votes/p-other/${ME}.json`]: { userId: ME, postId: 'p-other', optionIds: ['o1'] },
			[`comment-likes/p-other/pc-x/${ME}.json`]: { userId: ME },
		}),
		playlists: new MemoryBucket({ 'pl-mine': { id: 'pl-mine', userId: ME, name: 'Mine' }, 'pl-other': { id: 'pl-other', userId: OTHER } }),
		'upload-defaults': new MemoryBucket({ [`${ME}/t1`]: { id: 't1', userId: ME }, [`${OTHER}/t2`]: { id: 't2', userId: OTHER } }),
		reports: new MemoryBucket({
			[`report:v-other:r1:${ME}`]: { id: 'r1', reporterId: ME, entityId: 'v-other', reason: 'spam' },
			[`report:v-mine:r2:${OTHER}`]: { id: 'r2', reporterId: OTHER, entityId: 'v-mine', reason: 'spam' },
		}),
		subtitles: new MemoryBucket({ 'v-mine/original/en.vtt': { x: 1 }, 'v-other/original/en.vtt': { x: 1 } }),
		ADMIN_BACKUPS: new MemoryBucket({
			[backupKey('job-1', ME, 'v1')]: { id: ME, email: 'me@test.local', firstName: 'Me' },
			[backupPointerKey(ME, 'job-1', 'v1')]: '',
			[backupKey('job-1', OTHER, 'v1')]: { id: OTHER, email: 'other@test.local' },
			[backupPointerKey(OTHER, 'job-1', 'v1')]: '',
		}),
		queue: new MemoryQueue(),
		ADMIN_JOBS_QUEUE: new MemoryQueue(),
		INTERNAL_API_KEY: 'k'.repeat(40),
	};
}

type Env = ReturnType<typeof seed>;

function privacyRoutes(r: any) {
	r.get('/api/privacy/export', PrivacyExport);
	r.delete('/api/privacy/data', PrivacyErase);
	r.get('/api/privacy/consent', PrivacyConsentGet);
	r.put('/api/privacy/consent', PrivacyConsentPut);
}

describe('collectUserData (export)', () => {
	let env: Env;
	beforeEach(() => {
		env = seed();
	});

	it('has every report the person filed, from the dialog or /report, once and as they filed it, with what became of it (#1940)', async () => {
		const queue = new MemoryQueue();
		const reports = new MemoryBucket({});
		const file = (userId: string, body: Record<string, unknown>) =>
			buildApp((r: any) => r.post('/api/reports', ReportCreate), { userId }).request('/api/reports', { method: 'POST', headers: { 'Content-Type': 'application/json', channelId: 'ch' }, body: JSON.stringify(body) }, { ...env, reports, queue });
		// Both places send a signed-in person's report here; one may be raised to child safety
		assert.equal((await file(ME, { entityType: 'video', entityId: 'v-other', reason: 'spam', description: 'my words' })).status, 200);
		assert.equal((await file(ME, { entityType: 'video', entityId: 'v-other', reason: 'child_safety' })).status, 200);
		assert.equal((await file(ME, { entityType: 'channel', entityId: 'ch-other', reason: 'other' })).status, 200);
		assert.equal((await file('someone-else', { entityType: 'video', entityId: 'v-other', reason: 'spam' })).status, 200);
		const sent: Array<{ url: string; key: string | null; body: { reporterId: string; ids: string[] } }> = [];
		const stored = (entityId: string, reason: string) => JSON.parse([...reports.store.entries()].find(([k, v]) => k.startsWith(`report:${entityId}:`) && k.endsWith(`:${ME}`) && JSON.parse(v).reason === reason)![1]).id as string;
		const answer = () => ({
			outcomes: [
				{ id: stored('v-other', 'spam'), outcome: 'dismissed', decidedAt: '2026-11-24T10:00:00.000Z', moderatorId: 'mod', notes: 'n' },
				{ id: stored('v-other', 'child_safety'), outcome: 'action_taken', decidedAt: '2026-11-25T10:00:00.000Z' },
			],
		});
		const exported = async (respond: () => Response) => {
			const fetched = mock.method(globalThis, 'fetch', async (url: RequestInfo | URL, init?: RequestInit) => {
				sent.push({ url: String(url), key: new Headers(init?.headers).get('X-API-Key'), body: JSON.parse(String(init?.body)) });
				return respond();
			});
			try {
				return (await collectUserData({ ...env, reports, ADMIN_API_URL: 'https://admin.example.org/', INTERNAL_API_KEY: 'key' } as never, ME, new OperationBudget(10_000))).reportsFiled;
			} finally {
				fetched.mock.restore();
			}
		};
		const reportsFiled = await exported(() => Response.json({ success: true, result: answer() }));
		assert.deepEqual(sent.map((r) => [r.url, r.key, r.body.reporterId, r.body.ids.length]), [['https://admin.example.org/internal/report-outcomes', 'key', ME, 3]]);
		assert.deepEqual(reportsFiled.map((r) => [r.entityId, r.reason, r.outcome, r.decidedAt]).sort(), [
			['ch-other', 'other', 'open', null],
			['v-other', 'child_safety', 'action_taken', '2026-11-25T10:00:00.000Z'],
			['v-other', 'spam', 'dismissed', '2026-11-24T10:00:00.000Z'],
		]);
		// Admin-api down, refusing or not configured: the reports are there, and the file says the outcome is not
		for (const respond of [() => new Response('', { status: 503 }), () => new Response('not json'), () => { throw new Error('down'); }]) {
			assert.deepEqual((await exported(respond)).map((r) => [r.outcome, r.decidedAt]), [['unavailable', null], ['unavailable', null], ['unavailable', null]]);
		}
		assert.equal((await collectUserData({ ...env, reports } as never, ME, new OperationBudget(10_000))).reportsFiled[0].outcome, 'unavailable');
		assert.deepEqual(reportsFiled.map((r) => [r.entityId, r.reason, r.description ?? null]).sort(), [['ch-other', 'other', null], ['v-other', 'child_safety', null], ['v-other', 'spam', 'my words']]);
		assert.equal(new Set(reportsFiled.map((r) => r.id)).size, 3);
		const own = ['id', 'entityType', 'entityId', 'reason', 'description', 'reporterId', 'reporterChannelId', 'dateCreated', 'outcome', 'decidedAt'];
		for (const r of reportsFiled) assert.deepEqual(Object.keys(r).filter((k) => !own.includes(k)), []);
	});

	it('gathers everything stored about the user across buckets', async () => {
		const data = await collectUserData(env, ME, new OperationBudget(10_000));
		assert.equal(data.complete, true);
		assert.equal(data.profile?.email, 'me@test.local');
		assert.deepEqual(data.legacyWatchHistory, [{ videoId: 'v-other', watchTime: 5 }]);
		assert.deepEqual(data.channels.map((c) => c.id), ['ch-me']);
		assert.equal(data.channels[0].subscribersCount, 1);
		assert.equal(data.channelSections.length, 1);
		assert.equal(data.channelTabs.length, 1);
		assert.deepEqual(data.videos.map((v) => v.id), ['v-mine']);
		assert.equal(data.videos[0].commentsCount, 1);
		assert.equal(data.videos[0].comments, undefined, 'other people\'s comments are not exported');
		assert.deepEqual(data.videoComments.map((c) => c.id), ['c-mine']);
		assert.deepEqual(data.videoReactions.map((r) => r.id), ['l1']);
		assert.deepEqual(data.commentReactions.map((r) => r.id), ['cl1']);
		assert.deepEqual(
			data.subscriptions.map((s) => s.subscribedToChannelId ?? s.channelId).sort(),
			['ch-other', 'ch-other'],
		);
		assert.deepEqual(data.watchHistory.map((w) => w.videoId), ['v-other']);
		assert.deepEqual(data.communityPosts.map((p) => [p.id, p.content, p.waitingEdit?.content, p.editReview]), [['p-mine', 'my post', 'my edit', undefined]]);
		assert.deepEqual(data.communityComments.map((c) => c.id), ['pc-mine']);
		assert.equal(data.communityLikes.length, 1);
		assert.equal(data.pollVotes.length, 1);
		assert.equal(data.communityCommentLikes.length, 1);
		assert.deepEqual(data.playlists.map((p) => p.id), ['pl-mine']);
		assert.deepEqual(data.uploadDefaults.map((t) => t.id), ['t1']);
		assert.deepEqual(data.reportsFiled.map((r) => r.id), ['r1']);
		assert.ok(data.notes.length > 0);
	});

	it('exports notificationState including quietHours when NOTIFICATIONS_DB is bound', async () => {
		const ndb = createSqliteD1();
		ndb.raw
			.prepare(
				`INSERT INTO notification_quiet_hours (user_id, enabled, timezone, start_minute, end_minute, prayer_quiet_enabled, prayer_windows_json, updated_at)
				 VALUES (?, 1, 'Asia/Riyadh', 1320, 360, 1, '[{"startMinute":310,"endMinute":335}]', 100)`,
			)
			.run(ME);
		const data = await collectUserData({ ...env, NOTIFICATIONS_DB: ndb as unknown as D1Database }, ME, new OperationBudget(10_000));
		assert.equal(data.notificationState.length, 1);
		assert.deepEqual(data.notificationState[0]?.quietHours, {
			enabled: true,
			timezone: 'Asia/Riyadh',
			startMinute: 1320,
			endMinute: 360,
			prayerQuietEnabled: true,
			prayerWindows: [{ startMinute: 310, endMinute: 335 }],
			prayerWindowsUpdatedAt: null,
		});
	});

	it('keeps an id only where it is the person\'s own, on every record and at any depth', async () => {
		const other = 'person-not-yours';
		const account = `usr_${'0123456789abcdef'.repeat(2)}`;
		const channel = (await (await env.channels.get('ch-me'))!.json()) as any;
		await env.channels.put('ch-me', JSON.stringify({
			...channel, verifiedBy: other, verifiedByUserId: other, lastModifiedBy: other, design: { accent: '#1f8a70', version: 2, publishedBy: other }, designReset: { at: 'x', by: other },
			suspension: { by: other, reason: 'Checked' }, members: [{ userId: 'user-helper', role: 'editor', addedBy: ME }], laterField: { [account]: 'x', list: [account, 'kept'], note: account },
		}));
		const video = (await (await env.videos.get('v-mine'))!.json()) as any;
		await env.videos.put('v-mine', JSON.stringify({
			...video, uploadedBy: ME, formatSetBy: { by: 'admin', userId: other, at: 'x' }, mediaOverride: { provider: 'r2', by: other }, ageRestrictedBy: 'staff', subtitles: [{ language: 'en', uploadedBy: other }, { language: 'ar', uploadedBy: ME }],
		}));
		const playlist = (await (await env.playlists.get('pl-mine'))!.json()) as any;
		await env.playlists.put('pl-mine', JSON.stringify({ ...playlist, consent: { grantedBy: other, at: 'x' }, createdBy: other, sortBy: 'newest' }));

		const data = await collectUserData(env, ME, new OperationBudget(10_000));
		const text = JSON.stringify(data);
		assert.ok(!text.includes(other), text.slice(Math.max(0, text.indexOf(other) - 200), text.indexOf(other) + 40));
		assert.ok(!text.includes(account));
		const [mine] = data.channels;
		assert.deepEqual([mine.userId, mine.design, mine.designReset, mine.suspension, mine.laterField], [ME, { accent: '#1f8a70', version: 2 }, { at: 'x' }, { reason: 'Checked' }, { list: ['kept'] }]);
		assert.deepEqual(mine.members, [{ userId: 'user-helper', role: 'editor', addedBy: ME }], 'the team of their own channel');
		const [lesson] = data.videos;
		assert.deepEqual([lesson.uploadedBy, lesson.formatSetBy, lesson.mediaOverride, lesson.ageRestrictedBy, lesson.subtitles], [ME, { by: 'admin', at: 'x' }, { provider: 'r2' }, 'staff', [{ language: 'en' }, { language: 'ar', uploadedBy: ME }]]);
		assert.deepEqual([data.playlists[0].consent, data.playlists[0].createdBy, data.playlists[0].sortBy], [{ at: 'x' }, undefined, 'newest']);
	});

	it('never includes another user\'s private data', async () => {
		const data = await collectUserData(env, ME, new OperationBudget(10_000));
		const serialized = JSON.stringify(data);
		assert.ok(!serialized.includes('other@test.local'));
		assert.ok(!serialized.includes(`${OTHER}:v-mine`));
	});

	it('reports complete=false when the operation budget runs out', async () => {
		const data = await collectUserData(env, ME, new OperationBudget(3));
		assert.equal(data.complete, false);
		assert.ok(data.resumeToken);
	});

	it('resumed partial exports merge to the full export', async () => {
		const full = await collectUserData(env, ME, new OperationBudget(10_000));
		const merged: Record<string, any[]> = Object.fromEntries(EXPORT_LIST_FIELDS.map((f) => [f, []]));
		let resumeToken: string | undefined;
		let passes = 0;
		let profile = null;
		do {
			const part = await collectUserData(env, ME, new OperationBudget(8), { resumeToken, pageSize: 2 });
			for (const field of EXPORT_LIST_FIELDS) merged[field].push(...part[field]);
			profile = profile ?? part.profile;
			resumeToken = part.resumeToken;
			passes++;
			if (part.complete) break;
		} while (passes < 100);
		assert.ok(passes > 1);
		assert.deepEqual(profile, full.profile);
		for (const field of EXPORT_LIST_FIELDS) {
			const ids = (list: any[]) => list.map((x) => JSON.stringify(x)).sort();
			// Interrupted pages are rolled back and redone, so there are no duplicates.
			assert.deepEqual(ids(merged[field]), ids(full[field]), field);
		}
	});
});

describe('eraseUserData (erasure)', () => {
	let env: Env;
	beforeEach(() => {
		env = seed();
	});

	it('deletes owned data, anonymises shared content and leaves other users untouched', async () => {
		const deletedMedia: string[] = [];
		const summary = await eraseUserData(env, ME, new OperationBudget(10_000), {
			onVideoDeleted: async (id) => void deletedMedia.push(id),
		});
		assert.equal(summary.complete, true);

		// Deleted
		assert.equal(env.profiles.read(ME), null);
		assert.equal(env.channels.read('ch-me'), null);
		assert.equal(env.channel_sections.read('ch-me/sec1'), null);
		assert.equal(env.channel_tabs.read('channel-tabs/ch-me'), null);
		assert.equal(env.videos.read('v-mine'), null);
		assert.ok(env.subtitles.read('v-mine/original/en.vtt'), 'with the rest of its media, the hook\'s');
		assert.deepEqual(deletedMedia, ['v-mine']);
		assert.equal(env.watch_history.read(`${ME}:v-other`), null);
		assert.equal(env.playlists.read('pl-mine'), null);
		assert.equal(env['upload-defaults'].read(`${ME}/t1`), null);
		assert.equal(env.community_posts.read('posts/ch-me/p-mine.json'), null);
		assert.equal(env.community_posts.read('post-edits/ch-me/p-mine/r1.json'), null, 'the edit that waited');
		assert.equal(env.community_posts.read('posts/ch-me/index.json'), null);
		assert.equal(env.community_posts.read('comments/p-mine/top-level/pc-x.json'), null);
		assert.equal(env.community_posts.read(`likes/p-other/${ME}.json`), null);
		assert.equal(env.community_posts.read(`votes/p-other/${ME}.json`), null);
		assert.equal(env.community_posts.read(`comment-likes/p-other/pc-x/${ME}.json`), null);
		assert.equal(env.ADMIN_BACKUPS.read(backupKey('job-1', ME, 'v1')), null);
		assert.equal(env.ADMIN_BACKUPS.store.has(backupPointerKey(ME, 'job-1', 'v1')), false);

		// Subscriptions and reactions removed from other people's objects
		const otherChannel = env.channels.read('ch-other');
		assert.deepEqual(otherChannel.subscriptions.map((s: any) => s.id), ['s2']);
		const otherVideo = env.videos.read('v-other');
		assert.deepEqual(otherVideo.likes.map((l: any) => l.id), ['l2']);
		assert.deepEqual(otherVideo.comments[1].likes, []);

		// Anonymised, thread kept
		const myComment = otherVideo.comments[0];
		assert.equal(myComment.userId, DELETED_USER_ID);
		assert.equal(myComment.text, '');
		assert.equal(myComment.isDeleted, true);
		assert.equal(myComment.replies[0].text, 'reply', 'replies from others survive');
		const myPostComment = env.community_posts.read('comments/p-other/top-level/pc-mine.json');
		assert.equal(myPostComment.userId, DELETED_USER_ID);
		assert.equal(myPostComment.content, '');
		assert.equal(myPostComment.userDisplayName, '');
		assert.equal(myPostComment.userAvatarUrl, undefined);
		assert.equal(env.reports.read(`report:v-other:r1:${ME}`), null);
		assert.equal(env.reports.read(`report:v-other:r1:${DELETED_USER_ID}`).reporterId, DELETED_USER_ID);

		// Other users untouched
		assert.ok(env.profiles.read(OTHER));
		assert.ok(env.channels.read('ch-other'));
		assert.ok(env.watch_history.read(`${OTHER}:v-mine`));
		assert.ok(env.playlists.read('pl-other'));
		assert.ok(env['upload-defaults'].read(`${OTHER}/t2`));
		assert.ok(env.community_posts.read(`likes/p-other/${OTHER}.json`));
		assert.ok(env.community_posts.read('posts/ch-other/p-other.json'));
		assert.ok(env.reports.read(`report:v-mine:r2:${OTHER}`));
		assert.ok(env.subtitles.read('v-other/original/en.vtt'));
		assert.ok(env.ADMIN_BACKUPS.read(backupKey('job-1', OTHER, 'v1')));
		assert.equal(env.ADMIN_BACKUPS.store.has(backupPointerKey(OTHER, 'job-1', 'v1')), true);
		assert.ok(env.videos.read('index:recent-videos'));

		// Nothing identifying the user is left
		const everything = Object.values(env)
			.filter((b): b is MemoryBucket => b instanceof MemoryBucket)
			.flatMap((b) => [...b.store.keys(), ...b.store.values()])
			.join('\n');
		assert.ok(!everything.includes(ME), 'no trace of the erased user id');
		assert.ok(!everything.includes('me@test.local'));
	});

	it('is resumable: repeated bounded passes converge to a complete erasure', async () => {
		let passes = 0;
		let summary;
		let resumeToken: string | undefined;
		do {
			summary = await eraseUserData(env, ME, new OperationBudget(12), {}, { resumeToken, pageSize: 2 });
			resumeToken = summary.resumeToken;
			passes++;
		} while (!summary.complete && passes < 100);
		assert.equal(summary.complete, true);
		assert.ok(passes > 1, 'needed several passes');
		assert.equal(summary.resumeToken, undefined);
		assert.equal(env.profiles.read(ME), null);
		assert.equal(env.channels.read('ch-me'), null);
		assert.equal(env.community_posts.read('posts/ch-me/p-mine.json'), null);
		assert.equal(env.community_posts.read('post-edits/ch-me/p-mine/r1.json'), null, 'the edit that waited');
		assert.equal(env.videos.read('v-other').comments[0].userId, DELETED_USER_ID);
		const everything = Object.values(env)
			.filter((b): b is MemoryBucket => b instanceof MemoryBucket)
			.flatMap((b) => [...b.store.keys(), ...b.store.values()])
			.join('\n');
		assert.ok(!everything.includes(ME), 'resumed passes leave no trace either');
	});

	it('ignores malformed resume tokens (starts over)', async () => {
		const summary = await eraseUserData(env, ME, new OperationBudget(10_000), {}, { resumeToken: 'not-a-token' });
		assert.equal(summary.complete, true);
		assert.equal(env.profiles.read(ME), null);
	});

	it('is idempotent', async () => {
		await eraseUserData(env, ME, new OperationBudget(10_000));
		const again = await eraseUserData(env, ME, new OperationBudget(10_000));
		assert.equal(again.complete, true);
		assert.equal(again.deleted.profile ?? 0, 0);
	});
});

describe('privacy endpoints', () => {
	it('require authentication', async () => {
		const app = buildApp(privacyRoutes, null);
		const env = seed();
		for (const [method, path] of [['GET', '/api/privacy/export'], ['DELETE', '/api/privacy/data'], ['PUT', '/api/privacy/consent']]) {
			const res = await app.request(path, { method }, env);
			assert.equal(res.status, 401, `${method} ${path}`);
		}
	});

	it('GET /api/privacy/export returns a JSON attachment for the caller only', async () => {
		const app = buildApp(privacyRoutes, { userId: ME });
		const res = await app.request('/api/privacy/export', {}, seed());
		assert.equal(res.status, 200);
		assert.match(res.headers.get('content-disposition') ?? '', /attachment; filename="al-ummah-now-data-/);
		assert.equal(res.headers.get('cache-control'), 'no-store');
		const body = await res.json();
		assert.equal(body.userId, ME);
		assert.deepEqual(body.playlists.map((p: any) => p.id), ['pl-mine']);
	});

	it('DELETE /api/privacy/data requires explicit confirmation', async () => {
		const app = buildApp(privacyRoutes, { userId: ME });
		const env = seed();
		const res = await app.request('/api/privacy/data', { method: 'DELETE', body: JSON.stringify({}), headers: { 'content-type': 'application/json' } }, env);
		assert.equal(res.status, 400);
		assert.equal((await res.json()).code, 'confirmation_required');
		assert.ok(env.profiles.read(ME));
	});

	it('DELETE /api/privacy/data erases and queues follow-up messages', async () => {
		const app = buildApp(privacyRoutes, { userId: ME });
		const env = { ...seed(), SEARCH_DB: new SqliteD1() };
		const seedWorkflow = env.SEARCH_DB.db.prepare(`INSERT INTO workflow_requests
			(id, action_type, domain, rule, target_kind, target_id, payload, diff, base_version, reason, proposed_by,
			 proposed_at, expires_at, status, approvals_needed, updated_at)
			VALUES (?, 'features.set', 'platform', '{}', 'feature', 'test', '{}', '{}', '0', 'private reason', ?,
			        '2026-01-01', '2026-01-02', 'applied', 0, '2026-01-02')`);
		seedWorkflow.run('mine', ME);
		seedWorkflow.run('theirs', 'other-admin');
		const step = env.SEARCH_DB.db.prepare(`INSERT INTO workflow_steps (request_id, seq, actor, kind, note, step_up, origin, at)
			VALUES (?, ?, ?, 'comment', ?, 1, '{}', '2026-01-02')`);
		step.run('mine', 1, ME, 'private note');
		step.run('mine', 2, 'other-admin', 'another note');
		step.run('theirs', 1, ME, 'my note on another request');
		step.run('theirs', 2, ME, null);
		const res = await app.request(
			'/api/privacy/data',
			{ method: 'DELETE', body: JSON.stringify({ confirm: 'DELETE' }), headers: { 'content-type': 'application/json' } },
			env,
		);
		assert.equal(res.status, 200);
		const body = await res.json();
		assert.equal(body.complete, true);
		assert.equal(env.profiles.read(ME), null);
		const requests = env.SEARCH_DB.db.prepare('SELECT id, reason, proposed_by, version FROM workflow_requests ORDER BY id').all();
		assert.deepEqual(requests.map(Object.values), [
			['mine', 'Removed', ME, 1],
			['theirs', 'private reason', 'other-admin', 1],
		]);
		const steps = env.SEARCH_DB.db.prepare('SELECT request_id, seq, actor, kind, note, step_up, origin, at FROM workflow_steps ORDER BY request_id, seq').all();
		assert.deepEqual(steps.map(Object.values), [
			['mine', 1, ME, 'comment', 'Removed', 1, '{}', '2026-01-02'],
			['mine', 2, 'other-admin', 'comment', 'another note', 1, '{}', '2026-01-02'],
			['theirs', 1, ME, 'comment', 'Removed', 1, '{}', '2026-01-02'],
			['theirs', 2, ME, 'comment', null, 1, '{}', '2026-01-02'],
		]);
		const types = env.queue.messages.map((m: any) => m.type);
		assert.ok(types.includes(MessageType.UserDataErased));
		assert.ok(types.includes(MessageType.VideoDelete));
	});

	it('records consent decisions as an audit trail on the profile', async () => {
		const app = buildApp(privacyRoutes, { userId: ME });
		const env = seed();
		const decision = { version: 1, analytics: false, experiments: false, performance: true, decidedAt: '2026-11-06T10:00:00.000Z', source: 'banner' };
		const put = await app.request('/api/privacy/consent', { method: 'PUT', body: JSON.stringify(decision), headers: { 'content-type': 'application/json' } }, env);
		assert.equal(put.status, 200);
		assert.equal((await put.json()).stored, true);
		const get = await app.request('/api/privacy/consent', {}, env);
		const { consent } = await get.json();
		assert.equal(consent.current.performance, true);
		assert.equal(consent.history.length, 1);
		assert.ok(consent.current.recordedAt);

		const bad = await app.request('/api/privacy/consent', { method: 'PUT', body: JSON.stringify({ analytics: 'yes' }), headers: { 'content-type': 'application/json' } }, env);
		assert.equal(bad.status, 400);
		assert.equal((await bad.json()).code, 'invalid_consent');
	});

	it('caps the consent history', () => {
		let profile: Record<string, any> = { id: ME };
		for (let i = 0; i < CONSENT_HISTORY_LIMIT + 10; i++) {
			profile = appendConsentRecord(profile, { version: 1, analytics: i % 2 === 0, experiments: false, performance: false, decidedAt: new Date(i).toISOString(), recordedAt: '' });
		}
		assert.equal(profile.privacyConsent.history.length, CONSENT_HISTORY_LIMIT);
		assert.equal(profile.id, ME);
	});
});
