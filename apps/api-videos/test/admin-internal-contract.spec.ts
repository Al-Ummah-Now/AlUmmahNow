/**
 * What admin's buttons send, api-videos must take: admin-api's own routers call this app as it is
 * mounted. Each side's other tests use a stand-in for the other, so a rule tightened on
 * one side alone fails only here.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import appConfigAdmin from '../../admin-api/src/routers/appConfig.router';
import billingAdmin from '../../admin-api/src/routers/billing.router';
import contentAdmin from '../../admin-api/src/routers/content.router';
import csamAdmin from '../../admin-api/src/routers/csam.router';
import discoveryAdmin from '../../admin-api/src/routers/discovery.router';
import downloadRateLimitAdmin from '../../admin-api/src/routers/downloadRateLimit.router';
import helpAdmin from '../../admin-api/src/routers/help.router';
import importAdmin from '../../admin-api/src/routers/adminImport.router';
import mediaAdmin from '../../admin-api/src/routers/media.router';
import notificationSettingsAdmin from '../../admin-api/src/routers/notificationSettings.router';
import platformLimitsAdmin from '../../admin-api/src/routers/platformLimits.router';
import processingAdmin from '../../admin-api/src/routers/processing.router';
import qafAdmin from '../../admin-api/src/routers/qaf.router';
import reportQueueAdmin from '../../admin-api/src/routers/reportQueue.router';
import reviewAdmin from '../../admin-api/src/routers/review.router';
import sitesAdmin from '../../admin-api/src/routers/sites.router';
import socialAdmin from '../../admin-api/src/routers/social.router';
import supportAdmin from '../../admin-api/src/routers/support.router';
import translateAdmin from '../../admin-api/src/routers/translate.router';
import videoCategoriesAdmin from '../../admin-api/src/routers/videoCategories.router';
import youtubeImportAdmin from '../../admin-api/src/routers/youtubeImport.router';
import { SERVICE_RETRIES, runRetry } from '../../admin-api/src/lib/errors-actions';
import { handleImageResend, resendImageResults } from '../../processor/src/review/resend';
import { advanceRevokedSites } from '../../admin-api/src/lib/sites/lifecycle';
import { callVideos } from '../../admin-api/src/lib/content/videosClient';
import { sqliteD1 } from '../../admin-api/test/d1-sqlite';
import { siteSettingsKey, syncOwnership } from '@al-ummah/shared-types';
import { INTERNAL_HOSTS } from '@al-ummah/tenancy/worker';
import worker from '../src/index';
import { MemoryBucket, MemoryQueue } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';
import { createSqliteD1 } from './sqlite-d1';

const VIDEO = '00000000-0000-4000-8000-000000000001';
const JOB = '00000000-0000-4000-8000-0000000000aa';
const NOW = '2026-11-01T00:00:00.000Z';

async function setup() {
	const bucket = (initial: Record<string, unknown> = {}) => new MemoryBucket(initial);
	const channel = { id: 'ch1', name: 'Channel', userId: 'usr_owner' };
	const profile = { id: 'usr_owner', userName: 'owner', displayName: 'Owner', email: 'owner@example.com' };
	const video = { id: VIDEO, title: 'Talk', userId: 'usr_owner', channelId: 'ch1', processingStatus: 'failed', createdAt: NOW, updatedAt: NOW, review: { status: 'in_review', reviewId: 'rev_video', timing: 'pre', since: NOW } };
	const post = { id: 'p1', channelId: 'ch1', userId: 'usr_owner', content: 'Hello', status: 'published', visibility: 'public', createdAt: NOW, review: { status: 'in_review', reviewId: 'rev_post', timing: 'pre', since: NOW } };
	const search = new SqliteD1();
	const shared = {
		global_settings: bucket(), videos: bucket({ [VIDEO]: video }), channels: bucket({ ch1: channel }), profiles: bucket({ usr_owner: profile }), playlists: bucket(), community_posts: bucket({ 'posts/ch1/p1.json': post }),
		SEARCH_DB: search, INTERNAL_API_KEY: 'k', ENVIRONMENT: 'qa',
	};
	await syncOwnership(search as never, 'video', VIDEO, video, 1, 1);
	search.db.prepare("INSERT INTO search_posts (id, channel_id, payload, indexed_at) VALUES ('p1', 'ch1', '{}', 1)").run();
	const sections = bucket();
	const videosEnv = {
		...shared, queue: new MemoryQueue(), ADMIN_JOBS_QUEUE: new MemoryQueue(), JOBS_QUEUE: new MemoryQueue(), PROCESSING_CHECK_QUEUE: new MemoryQueue(), TRANSCODE_QUEUE: new MemoryQueue(), MODERATION_QUEUE: new MemoryQueue(), YT_IMPORT_QUEUE: new MemoryQueue(), ACCOUNT_EVENTS_QUEUE: new MemoryQueue(),
		MEDIA: bucket(), MEDIA_PRIVATE: bucket(), MEDIA_ORIGINALS: bucket(), CSAM_EVIDENCE: bucket(), ADMIN_BACKUPS: bucket(), reports: bucket(), subtitles: bucket(), channel_sections: sections, channel_tabs: bucket(), NOTIFICATIONS_DB: createSqliteD1(), analytics_rollups: bucket(), APP_CONFIG: { get: async () => null, put: async () => undefined }, PROCESSOR: { fetch: async (_url: string, init: RequestInit) => Response.json({ items: JSON.parse(String(init.body)).items.map((i: { id: string }) => ({ id: i.id, text: 'أهلا' })), provider: 'workers-ai', model: 'm', usd: 0 }) }, CORS_ORIGINS: '',
		'bunny-stream-key': 'key', bunny_stream_library_id: '1', bunny_hostname: 'x.b-cdn.net',
	} as never;
	const calls: { method: string; path: string; status: number; answer: string }[] = [];
	const waiting: Promise<unknown>[] = [];
	const ctx = { waitUntil: (p: Promise<unknown>) => void waiting.push(p.catch(() => undefined)), passThroughOnException() {} } as never;
	const adminEnv = {
		...shared, REPORTS_DB: sqliteD1(), queue: new MemoryQueue(), VIDEO_REVIEW_ALLOWED: 'true',
		VIDEOS: {
			fetch: async (input: string, init: RequestInit = {}) => {
				const res = await worker.fetch(new Request(input, init), videosEnv, ctx);
				calls.push({ method: init.method ?? 'GET', path: new URL(input).pathname, status: res.status, answer: (await res.clone().text()).slice(0, 300) });
				return res;
			},
		},
	};
	const admin = new Hono();
	admin.use('*', async (c, next) => {
		c.set('auth' as never, { userId: 'usr_admin', email: 'admin@example.com', roles: ['super_admin'], payload: {} } as never);
		await next();
	});
	for (const [path, router] of Object.entries(ADMIN)) admin.route(`/${path}`, router as never);
	const press = async (method: string, path: string, json?: unknown) => {
		const res = await admin.request(`/${path}`, { method, ...(json === undefined ? {} : { body: JSON.stringify(json), headers: { 'content-type': 'application/json' } }) }, adminEnv as never, ctx);
		const body = (await res.json().catch(() => null)) as any;
		await Promise.all(waiting.splice(0));
		return { status: res.status, body };
	};
	return { press, calls, adminEnv, shared, sections };
}

const ADMIN = {
	'app-config': appConfigAdmin, billing: billingAdmin, content: contentAdmin, csam: csamAdmin, discovery: discoveryAdmin, 'download-rate-limit': downloadRateLimitAdmin, help: helpAdmin, import: importAdmin, media: mediaAdmin, 'notification-settings': notificationSettingsAdmin,
	'platform-limits': platformLimitsAdmin, processing: processingAdmin, qaf: qafAdmin, reports: reportQueueAdmin, review: reviewAdmin, sites: sitesAdmin, social: socialAdmin, support: supportAdmin, translate: translateAdmin, categories: videoCategoriesAdmin, 'youtube-import': youtubeImportAdmin,
};

/** Taken: done, or answered in JSON that what it names is not stored (a path nobody serves answers plain text). */
function taken(call: { method: string; path: string; status: number; answer: string } | undefined) {
	assert.ok(call, 'the call was never made');
	assert.ok(call.status < 300 || (call.status === 404 && call.answer.startsWith('{')), `${call.method} ${call.path}: ${call.status} ${call.answer}`);
}

/** [admin's request, the internal call it must make]: method, path[, body] */
const BUTTONS: [method: string, path: string, body: unknown, internal: string][] = [
	['GET', 'media/jobs?status=failed&limit=50&offset=0', undefined, 'GET /internal/media/jobs'],
	['POST', 'media/retry', { ids: [VIDEO], onlyFailed: true }, 'POST /internal/media/retry'],
	['PUT', 'media/transcode-limit', { min: 1, max: 3 }, 'PUT /internal/media/transcode-limit'],
	['PUT', 'media/long-videos', { enabled: true, maxMachines: 2 }, 'PUT /internal/media/long-videos'],
	['PUT', `media/videos/${VIDEO}/override`, { override: null }, `PUT /internal/media/videos/${VIDEO}/override`],
	['POST', 'media/health/check', {}, 'POST /internal/media/health/check'],
	['POST', 'media/backfill/runs', { scope: { kind: 'all' } }, 'POST /internal/media/backfill/runs'],
	['POST', 'media/backfill/items/retry', { runId: JOB, videoId: VIDEO }, 'POST /internal/media/backfill/items/retry'],
	['POST', `media/troubleshoot/jobs/${VIDEO}/retry-now`, {}, 'POST /internal/media/troubleshoot/actions'],
	['GET', 'processing/videos?status=stuck&limit=25', undefined, 'GET /internal/processing/videos'],
	['POST', 'processing/retry', { ids: [VIDEO] }, 'POST /internal/processing/retry'],
	['POST', 'processing/retry-all', { filter: 'failed' }, 'POST /internal/processing/retry-all'],
	['POST', 'processing/mark-failed', { ids: [VIDEO], reason: 'Broken file' }, 'POST /internal/processing/mark-failed'],
	['POST', 'processing/thumbnails', { dryRun: true }, 'POST /internal/processing/thumbnails'],
	['POST', 'processing/index-rebuilds', { kind: 'video' }, 'POST /internal/processing/index-rebuild'],
	['POST', 'processing/index-repairs/retry', { entity: 'profile', id: 'legacy.user' }, 'POST /internal/processing/index-repairs/retry'],
	['POST', 'discovery/run', {}, 'POST /internal/discovery/rank'],
	['GET', 'discovery/featured/preview', undefined, 'GET /internal/discovery/featured/preview'],
	['POST', 'help/sync', {}, 'POST /internal/help/sync'],
	['PUT', 'notification-settings', { menuOpen: 'read' }, 'PUT /internal/notifications/settings'],
	['PUT', 'download-rate-limit', { perDay: 51, burstPerMinute: 5 }, 'PUT /internal/downloads/rate-limit'],
	['PUT', 'platform-limits/rate-limits', { limits: { COMMENT_LIMITER: 5 } }, 'PUT /internal/platform-limits/rate-limits'],
	['PUT', 'platform-limits/community-uploads', { imageMb: 3, gifMb: 3 }, 'PUT /internal/platform-limits/community-uploads'],
	['PUT', 'platform-limits/collaborators', { max: 3 }, 'PUT /internal/platform-limits/collaborators'],
	['POST', 'categories', { labelEn: 'Gardening', labelAr: 'البستنة' }, 'POST /internal/categories/invalidate'],
	['POST', 'translate/fields', { from: 'en', to: 'ar', texts: ['Welcome'], field: 'title' }, 'POST /internal/translate/admin-fields'],
	['PUT', 'qaf', { key: null }, 'PUT /internal/qaf'],
	['POST', 'app-config/evaluate', { context: { app: 'viewer', platform: 'ios', version: '1.0.0' }, documents: {} }, 'POST /internal/app-config/evaluate'],
	['PUT', 'app-config/downloads-visibility', { value: { 'viewer/ios': true } }, 'PUT /internal/app-config/downloads-visibility'],
	['POST', 'sites/ch1', { slug: 'channel-one', tier: 'white-label' }, 'POST /internal/sites/ch1'],
	['PUT', 'social/settings', { xMonthlyCapUsd: 5 }, 'PUT /internal/social/admin/settings'],
	['GET', 'billing/subscriptions?limit=25', undefined, 'GET /internal/billing/subscriptions'],
	['POST', 'billing/comps', { userId: 'usr_owner', tierId: 'plus', until: null, reason: 'Gift' }, 'POST /internal/billing/comps'],
	['PUT', 'support/countries/EG', { supporters: 'allowed', creators: 'waitlist', reason: 'admin' }, 'PUT /internal/support/countries/EG'],
	['PUT', 'youtube-import/settings', { enabled: false }, 'PUT /internal/youtube-import/settings'],
	['PATCH', 'content/channels/ch1', { name: 'New name' }, 'PATCH /internal/admin/channels/ch1'],
	['DELETE', 'content/posts/ch1/p1', { reason: 'Spam' }, 'DELETE /internal/admin/posts/ch1/p1'],
	['POST', 'content/users/usr_owner/ban', { reason: 'Spam' }, 'POST /internal/admin/users/usr_owner/ban'],
	['GET', 'import/original-dates?channelId=ch1&limit=25', undefined, 'GET /internal/admin/import/original-dates'],
	['POST', 'import/original-dates', { channelId: 'ch1', batchId: null }, 'POST /internal/admin/import/original-dates'],
	['GET', 'content/jobs?status=failed&limit=25', undefined, 'GET /internal/admin/jobs'],
	['POST', 'csam/intake', { text: `https://media.alummahnow.net/pub/${VIDEO}/r1/thumb.jpg` }, 'POST /internal/csam/resolve'],
];

describe("admin's buttons, taken by api-videos' own routers", () => {
	const realFetch = globalThis.fetch;
	before(() => {
		globalThis.fetch = (async () => new Response('{}', { status: 404 })) as never;
	});
	after(() => {
		globalThis.fetch = realFetch;
	});

	for (const [method, path, body, internal] of BUTTONS) {
		it(`${method} ${path}`, async () => {
			const t = await setup();
			const r = await t.press(method, path, body);
			const call = t.calls.find((c) => `${c.method} ${c.path}` === internal);
			assert.ok(call, `never sent: admin answered ${r.status} ${JSON.stringify(r.body)}; calls: ${JSON.stringify(t.calls)}`);
			taken(call);
		});
	}

	/** Errors and Jobs › Retry: the body each reporter stores with its item, for every path Retry may call. */
	const RETRIES: Record<string, Record<string, unknown>> = {
		'/internal/playlist-adds/retry': { videoId: VIDEO, playlistId: 'pl1' },
		'/internal/collaborations/notices/retry': { eventId: 'ev1' },
		'/internal/blur-corrections/notices/retry': { id: JOB },
		'/internal/captions/jobs/retry': { jobId: JOB },
		'/internal/captions/auto': { videoId: VIDEO, step: 'transcribe' },
		'/internal/media/health/check': {},
		'/internal/media/retry': { videoId: VIDEO },
		'/internal/media/mp4/retry': { videoId: VIDEO },
		'/internal/channel-comments/retry': { job: 'rebuild', channelId: 'ch1' },
		'/internal/youtube-import/retry': { kind: 'yt-list', importId: 'imp1', phase: 'videos' },
		'/internal/account-events/retry': { jti: JOB },
		'/internal/media/backfill/items/retry': { runId: JOB, videoId: VIDEO },
		'/internal/media/backfill/removals/retry': { videoId: VIDEO },
		'/internal/social/deliveries/retry': { kind: 'post', deliveryId: 'sd_1' },
		'/internal/social/x-cap/wake': {},
		'/internal/media/troubleshoot/retry-now': { videoId: VIDEO },
		'/internal/media/troubleshoot/jobs/retry': { jobId: JOB },
		'/internal/audio-tracks/retry': { videoId: VIDEO, trackId: 'tabc123' },
		'/internal/billing/jobs/retry': { jobId: JOB, kind: 'billing.refund' },
		'/internal/support/jobs/retry': { jobId: JOB, kind: 'support.month' },
		'/internal/discovery/rank': {},
		'/internal/community/cards/retry': { jobId: JOB },
		'/internal/admin/import/attach/retry': { jobId: JOB },
		'/internal/admin/import/sources/retry': { jobId: JOB },
		'/internal/admin/jobs/retry': { jobId: JOB, kind: 'video.purge' },
		'/internal/help/sync': {},
		'/internal/shorts/runs/retry': { runId: JOB },
		'/internal/shorts/extracts/retry': { extractId: JOB },
	};
	it('Errors › Retry calls each Worker by a host it answers to', () => {
		for (const { host } of Object.values(SERVICE_RETRIES)) assert.ok(INTERNAL_HOSTS.includes(host), host);
	});
	for (const path of SERVICE_RETRIES['api-videos']!.paths) {
		it(`Errors › Retry ${path}`, async () => {
			const t = await setup();
			assert.ok(RETRIES[path], 'add the body its reporter stores to RETRIES');
			await runRetry(t.adminEnv as never, { kind: 'service', service: 'api-videos', path, body: RETRIES[path] }, 'attempt');
			taken(t.calls[0]);
		});
	}

	it('Errors › Retry of an image result that was not taken: the processor sends it, this app applies it', async () => {
		const logger = { info() {}, warn() {}, error() {}, debug() {} } as never;
		const subjects = [['post', 'ch1/p1'], ['avatar', 'ch1'], ['banner', 'ch1'], ['profile_picture', 'usr_owner'], ['profile_banner', 'usr_owner'], ['channel_design', 'ch1']] as const;
		for (const route of ['approve', 'hold'] as const) {
			for (const how of ['Retry', 'hourly'] as const) {
				const t = await setup();
				const pending = (reviewId: string) => ({ url: `https://images.alummahnow.net/${reviewId}.jpg`, reviewId, since: NOW, status: 'checking' });
				t.shared.community_posts.store.set('posts/ch1/p1.json', JSON.stringify({ ...t.shared.community_posts.read('posts/ch1/p1.json'), review: { status: 'checking', reviewId: 'rev_post', timing: 'pre', since: NOW } }));
				t.shared.channels.store.set('ch1', JSON.stringify({ ...t.shared.channels.read('ch1'), pendingImages: { avatarUrl: pending('rev_avatar'), coverUrl: pending('rev_banner') } }));
				t.shared.profiles.store.set('usr_owner', JSON.stringify({ ...t.shared.profiles.read('usr_owner'), pendingImages: { avatarUrl: pending('rev_profile_picture'), coverUrl: pending('rev_profile_banner') } }));
				t.sections.store.set('design/ch1/images.json', JSON.stringify([{ id: 'img_1', url: 'https://images.alummahnow.net/channel-design/ch1/img_1.jpg', alt: '', contentType: 'image/jpeg', bytes: 1, width: null, height: null, status: 'pending', createdAt: NOW, reviewId: 'rev_channel_design' }]));
				for (const [type, id] of subjects) {
					await t.adminEnv.REPORTS_DB.prepare("INSERT INTO content_reviews (id, subject_type, subject_id, status, route, mode, timing, checked_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'enforce', 'pre', ?, ?, ?)").bind(`rev_${type}`, type, id, route === 'approve' ? 'approved' : 'in_review', route, NOW, NOW, NOW).run();
				}
				const processorEnv = { REPORTS_DB: t.adminEnv.REPORTS_DB, VIDEOS: t.adminEnv.VIDEOS, INTERNAL_API_KEY: 'k' } as never;
				if (how === 'hourly') assert.deepEqual(await resendImageResults(processorEnv, undefined, logger), { applied: 6, failed: 0 });
				else {
					const PROCESSOR = { fetch: (url: string, init: RequestInit) => handleImageResend(new Request(url, init), processorEnv, logger) };
					for (const [type] of subjects) {
						const r = await runRetry({ ...t.adminEnv, PROCESSOR } as never, { kind: 'service', service: 'processor', path: '/internal/review/images/resend', body: { reviewId: `rev_${type}` } }, 'attempt');
						assert.deepEqual([r.ok, r.status], [true, 'resolved'], `${type}: ${r.result}`);
					}
				}
				assert.equal(t.calls.length, 6);
				for (const call of t.calls) assert.equal(call.status, 200, `${call.path}: ${call.answer}`);
				const post = t.shared.community_posts.read('posts/ch1/p1.json');
				const channel = t.shared.channels.read('ch1');
				const profile = t.shared.profiles.read('usr_owner');
				const [design] = t.sections.read('design/ch1/images.json');
				if (route === 'approve') {
					assert.deepEqual([post.review.status, channel.avatarUrl, channel.coverUrl, profile.avatarUrl, profile.coverUrl, design.status], ['approved', ...['avatar', 'banner', 'profile_picture', 'profile_banner'].map((n) => `https://images.alummahnow.net/rev_${n}.jpg`), 'approved']);
				} else {
					assert.deepEqual([post.review.status, channel.pendingImages.avatarUrl.status, channel.pendingImages.coverUrl.status, profile.pendingImages.avatarUrl.status, profile.pendingImages.coverUrl.status, design.status], [...Array(5).fill('in_review'), 'pending']);
				}
			}
		}
	});

	it('Review › Approve and Reject, on a video and on an image post', async () => {
		for (const [decision, status] of [['approve', 'approved'], ['reject', 'rejected']] as const) {
			const t = await setup();
			const add = (id: string, type: string, subject: string) =>
				t.adminEnv.REPORTS_DB.prepare("INSERT INTO content_reviews (id, subject_type, subject_id, channel_id, owner_id, status, mode, timing, created_at, updated_at, sla_due_at, nsfw, escalate) VALUES (?, ?, ?, 'ch1', 'usr_owner', 'in_review', 'enforce', 'pre', ?, ?, ?, 0, 0)").bind(id, type, subject, NOW, NOW, NOW).run();
			await add('rev_video', 'video', VIDEO);
			await add('rev_post', 'post', 'ch1/p1');
			for (const id of ['rev_video', 'rev_post']) {
				const r = await t.press('POST', `review/${id}/decision`, { decision, ...(decision === 'reject' ? { reasonCode: 'sexual' } : {}) });
				assert.equal(r.status, 200, `${id}: ${JSON.stringify(r.body)} ${JSON.stringify(t.calls)}`);
			}
			assert.equal(t.shared.videos.read(VIDEO).review.status, status);
			assert.equal(t.shared.community_posts.read('posts/ch1/p1.json').review.status, status);
		}
	});

	it('Reports › Remove for good, with notes longer than a reason may be', async () => {
		const notes = 'n'.repeat(2000);
		for (const [type, id, path] of [['video', VIDEO, `/internal/admin/videos/${VIDEO}/revoke-downloads`], ['post', 'p1', '/internal/admin/posts/ch1/p1']] as const) {
			const t = await setup();
			await t.adminEnv.REPORTS_DB.prepare("INSERT INTO reports (id, entity_type, entity_id, reporter_id, reason, status, created_at) VALUES ('r1', ?, ?, 'usr_reporter', 'spam', 'pending', ?)").bind(type, id, NOW).run();
			const r = await t.press('POST', `reports/items/${type}/${id}/action`, { action: 'deleted', notes });
			assert.equal(r.status, 200, `${type}: ${JSON.stringify(r.body)} ${JSON.stringify(t.calls)}`);
			taken(t.calls.find((c) => c.path === path));
			const row = await t.adminEnv.REPORTS_DB.prepare("SELECT moderator_notes FROM reports WHERE id = 'r1'").first<{ moderator_notes: string }>();
			assert.equal(row?.moderator_notes, notes, 'kept whole on the report');
		}
	});

	it("Sites: the hourly step of a revoked site is recorded as its own, not as an admin's", async () => {
		const t = await setup();
		assert.equal((await t.press('POST', 'sites/ch1', { slug: 'channel-one', tier: 'white-label' })).status, 201);
		assert.equal((await t.press('DELETE', 'sites/ch1')).status, 200);
		const key = siteSettingsKey('ch1');
		assert.equal(t.sections.read(key).updatedBy, 'usr_admin');
		const longAgo = new Date(Date.now() - 100 * 86_400_000).toISOString();
		await t.sections.put(key, JSON.stringify({ ...t.sections.read(key), revokedAt: longAgo }));
		await t.adminEnv.REPORTS_DB.prepare('UPDATE entitlement_overrides SET created_at = ?').bind(longAgo).run();
		assert.deepEqual(await advanceRevokedSites(t.adminEnv as never), { purged: 0, failed: 0 });
		assert.equal(t.sections.read(key).updatedBy, 'system:site-lifecycle');
	});

	it('Kids checks: signed pictures, and the lists dropped after a decision', async () => {
		const t = await setup();
		const post = (path: string, json?: unknown) => callVideos(t.adminEnv as never, path, { method: 'POST', base: '/internal/kids-check', actorId: 'usr_admin', ...(json ? { json } : {}) });
		await post('/thumbnails', { items: [{ id: VIDEO, thumbnailUrl: 'https://x.b-cdn.net/a/thumbnail.jpg' }] });
		await post('/changed');
		for (const call of t.calls) taken(call);
		assert.equal(t.calls.length, 2);
	});
});
