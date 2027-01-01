/**
 * Channel design v2 API: the design image library (upload, list, delete; type, size and the 24-image
 * limit; the image check), image references in drafts, and publishing a palette, page look, backdrop
 * and image blocks (clamped colours, the media snapshot, moderation results on the live design).
 */
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { fromHono } from 'chanfana';
import {
	CHANNEL_DESIGN_MAX_IMAGES, VIDEO_REVIEW_SETTINGS_KEY, channelDesignKeys, clearVideoReviewSettingsCache, type ChannelDesignImage, type PublishedChannelDesign,
} from '@al-ummah/shared-types';
import { assignTier, saveTier } from '../src/lib/creatorTiers';
import {
	ChannelDesignDraftSave, ChannelDesignImageDelete, ChannelDesignImageUpload, ChannelDesignImagesFetch, ChannelDesignPublish, ChannelDesignStudioFetch,
} from '../src/endpoints/channel/channelDesign';
import { contrastRatio } from '@al-ummah/theme-packages';
import { applyImageResult } from '../src/lib/review/images';
import { applyDesignImageResult, rejectDesignImageByPath } from '../src/lib/channel-design/images';
import { createReviewInternalRouter } from '../src/endpoints/review/reviewInternal';
import { runChannelDesignPublish, setChannelDesign } from '../src/lib/channel-design/service';
import { hideNow } from '../src/lib/csam/contain';
import { memberMayActAs } from '../src/lib/channelAccess';
import { channelIdMiddleware } from '../src/middleware/auth';
import { MemoryBucket, JobsQueue, buildApp, drainJobs } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';

const realFetch = globalThis.fetch;

const register = (r: any) => {
	r.get('/api/channels/:id/design/draft', ChannelDesignStudioFetch);
	r.put('/api/channels/:id/design/draft', ChannelDesignDraftSave);
	r.post('/api/channels/:id/design/publish', ChannelDesignPublish);
	r.get('/api/channels/:id/design/images', ChannelDesignImagesFetch);
	r.post('/api/channels/:id/design/images', ChannelDesignImageUpload);
	r.delete('/api/channels/:id/design/images/:imageId', ChannelDesignImageDelete);
};
const as = (userId: string) => buildApp(register, { userId });

function asMember(userId: string) {
	const app = new Hono();
	app.use('*', async (c, next) => {
		c.set('auth' as never, { userId, email: `${userId}@test.local`, payload: {} } as never);
		c.set('userId' as never, userId as never);
		await next();
	});
	app.use('/api/*', channelIdMiddleware);
	register(fromHono(app));
	return app;
}

async function setup(opts: { review?: 'enforce'; tier?: string } = {}) {
	const db = new SqliteD1() as unknown as D1Database;
	if (opts.tier === 'small') await saveTier(db, 'small', { name: 'Small', perHour: 5, perDay: 10, maxConcurrent: 2, maxChannels: 1 }, 'admin-1', { create: true });
	await assignTier(db, 'owner', opts.tier ?? 'unlimited', 'admin-1');
	const scans: any[] = [];
	return {
		scans,
		env: {
			SEARCH_DB: db,
			ADMIN_JOBS_QUEUE: new JobsQueue(),
			channels: new MemoryBucket({
				ch1: {
					id: 'ch1', userId: 'owner', name: 'Noor', handle: 'noor', dateCreated: '2026-01-01T00:00:00.000Z', dateModified: '2026-01-01T00:00:00.000Z',
					members: [{ userId: 'admin-member', role: 'admin' }, { userId: 'editor-member', role: 'editor' }],
				},
			}),
			channel_sections: new MemoryBucket({ 'ch1/sec-videos': { id: 'sec-videos', channelId: 'ch1', type: 'videos' } }),
			global_settings: new MemoryBucket(opts.review ? { [VIDEO_REVIEW_SETTINGS_KEY]: { mode: opts.review } } : {}),
			...(opts.review ? { VIDEO_REVIEW_ALLOWED: 'true' } : {}),
			MODERATION_QUEUE: { send: async (m: unknown) => void scans.push(m) },
			ENVIRONMENT: 'production',
			image_storage_key: { get: async () => 'key' },
			ZONE: 'zone',
		},
	};
}

/** A file starting with the bytes of a real image of that type (the upload sniffs them) */
const HEADERS: Record<string, number[]> = {
	'image/png': [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
	'image/jpeg': [0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46],
	'image/webp': [0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50],
	'image/gif': [0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0, 0],
};

function imageBytes(type: string, size: number, header = HEADERS[type] ?? []) {
	const bytes = new Uint8Array(size);
	bytes.set(header.slice(0, size));
	return bytes;
}

function upload(opts: { type?: string; size?: number; alt?: string; width?: string; bytes?: Uint8Array } = {}) {
	const form = new FormData();
	const type = opts.type ?? 'image/png';
	form.append('photo', new File([opts.bytes ?? imageBytes(type, opts.size ?? 64)], 'bg.png', { type }));
	if (opts.alt !== undefined) form.append('alt', opts.alt);
	if (opts.width !== undefined) form.append('width', opts.width);
	return { method: 'POST', body: form };
}
const json = (body: unknown) => ({ method: 'PUT', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
const post = (body: unknown) => ({ ...json(body), method: 'POST' });
const body = async (res: Response) => (await res.json()) as any;

describe('channel design images', () => {
	const storage: { method: string; url: string }[] = [];
	beforeEach(() => {
		clearVideoReviewSettingsCache();
		storage.length = 0;
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			storage.push({ method: init?.method ?? 'GET', url: String(input instanceof Request ? input.url : input) });
			return new Response('{}', { status: 201 });
		}) as typeof fetch;
	});
	afterEach(() => {
		globalThis.fetch = realFetch;
	});

	it('uploads, lists and deletes images; no review id leaves the API', async () => {
		const { env } = await setup();
		const owner = as('owner');
		const res = await owner.request('/api/channels/ch1/design/images', upload({ alt: '  The old city at dusk  ', width: '1600' }), env);
		assert.equal(res.status, 201, await res.clone().text());
		assert.equal(res.headers.get('cache-control'), 'private, no-store');
		const { image } = (await body(res)).result;
		assert.match(image.id, /^[a-zA-Z0-9_-]{8,64}$/);
		assert.match(image.url, /^https:\/\/images\.alummahnow\.net\/channel-design\/ch1\/img_[a-z0-9]+\.png$/);
		assert.equal(image.alt, 'The old city at dusk');
		assert.equal(image.width, 1600);
		assert.equal(image.status, 'approved', 'no review: shown at once');
		assert.equal('reviewId' in image, false);
		assert.ok(storage.some((s) => s.method === 'PUT' && s.url.includes(`/channel-design/ch1/${image.id}.png`)), JSON.stringify(storage));

		const listed = (await body(await owner.request('/api/channels/ch1/design/images', {}, env))).result.images;
		assert.deepEqual(listed.map((i: ChannelDesignImage) => i.id), [image.id]);
		const studio = (await body(await owner.request('/api/channels/ch1/design/draft', {}, env))).result;
		assert.deepEqual(studio.images.map((i: ChannelDesignImage) => i.id), [image.id]);

		const deleted = await owner.request(`/api/channels/ch1/design/images/${image.id}`, { method: 'DELETE' }, env);
		assert.equal(deleted.status, 200);
		assert.deepEqual((await body(deleted)).result, { deleted: image.id });
		assert.ok(storage.some((s) => s.method === 'DELETE' && s.url.includes(`/channel-design/ch1/${image.id}.png`)));
		const again = await owner.request(`/api/channels/ch1/design/images/${image.id}`, { method: 'DELETE' }, env);
		assert.equal(again.status, 404);
		assert.equal((await body(again)).error, 'channel_design_image_not_found');
	});

	it('takes a WebP by its bytes (RIFF…WEBP), stored as .webp; a WAVE or a cut-off RIFF called image/webp is refused', async () => {
		const { env } = await setup();
		const owner = as('owner');
		const res = await owner.request('/api/channels/ch1/design/images', upload({ type: 'image/webp' }), env);
		assert.equal(res.status, 201, await res.clone().text());
		const { image } = (await body(res)).result;
		assert.equal(image.contentType, 'image/webp');
		assert.match(image.url, /\/channel-design\/ch1\/img_[a-z0-9]+\.webp$/);
		const wave = imageBytes('image/webp', 64, [0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x41, 0x56, 0x45]);
		const cutOff = imageBytes('image/webp', 10, [0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45]);
		for (const bytes of [wave, cutOff]) {
			const bad = await owner.request('/api/channels/ch1/design/images', upload({ type: 'image/webp', bytes }), env);
			assert.equal(bad.status, 400);
			const b = await body(bad);
			assert.equal(b.error, 'invalid_channel_design_image');
			assert.equal(b.detail, 'type');
		}
	});

	it('refuses other types, files over 5 MB, a missing file and a 25th image', async () => {
		const { env } = await setup();
		const owner = as('owner');
		for (const [init, detail] of [[upload({ type: 'image/gif' }), 'type'], [upload({ type: 'image/svg+xml' }), 'type'], [upload({ size: 5 * 1024 * 1024 + 1 }), 'size'], [upload({ size: 0 }), 'size'], [{ method: 'POST', body: new FormData() }, 'photo'],
			// The bytes decide, not the name: an HTML page called image/png, a GIF called image/png
			[upload({ bytes: new TextEncoder().encode('<!doctype html><script>alert(1)</script>') }), 'type'], [upload({ bytes: imageBytes('image/gif', 64) }), 'type']] as const) {
			const res = await owner.request('/api/channels/ch1/design/images', init, env);
			assert.equal(res.status, 400);
			const b = await body(res);
			assert.equal(b.error, 'invalid_channel_design_image');
			assert.equal(b.detail, detail);
		}
		const full = Array.from({ length: CHANNEL_DESIGN_MAX_IMAGES }, (_, i) => ({ id: `img_full${String(i).padStart(4, '0')}`, url: `https://images.alummahnow.net/channel-design/ch1/${i}.png`, alt: '', contentType: 'image/png', bytes: 1, status: 'approved', createdAt: '' }));
		await env.channel_sections.put(channelDesignKeys.images('ch1'), JSON.stringify(full));
		const res = await owner.request('/api/channels/ch1/design/images', upload(), env);
		assert.equal(res.status, 400);
		assert.equal((await body(res)).error, 'channel_design_image_limit');
	});

	it('two uploads at once both land', async () => {
		const { env } = await setup();
		const owner = as('owner');
		const results = await Promise.all([1, 2, 3].map(() => owner.request('/api/channels/ch1/design/images', upload(), env)));
		assert.deepEqual(results.map((r) => r.status), [201, 201, 201]);
		assert.equal(JSON.parse(env.channel_sections.store.get(channelDesignKeys.images('ch1'))!).length, 3);
	});

	it('owner and channel admins only, and only with the entitlement', async () => {
		const { env } = await setup();
		assert.equal((await as('admin-member').request('/api/channels/ch1/design/images', upload(), env)).status, 201);
		for (const who of ['editor-member', 'stranger']) {
			assert.equal((await as(who).request('/api/channels/ch1/design/images', upload(), env)).status, 403, who);
			assert.equal((await as(who).request('/api/channels/ch1/design/images', {}, env)).status, 403, who);
		}
		// Acting as the channel (channelId header): the member route list lets an admin through, not an editor
		const headers = { channelId: 'ch1' };
		const admin = await asMember('admin-member').request('/api/channels/ch1/design/images', { ...upload(), headers }, env);
		assert.equal(admin.status, 201, await admin.clone().text());
		const editor = await asMember('editor-member').request('/api/channels/ch1/design/images', { ...upload(), headers }, env);
		assert.equal(editor.status, 403);
		assert.equal(memberMayActAs('admin', 'DELETE', '/api/channels/ch1/design/images/img_aaaaaaaa'), true);
		assert.equal(memberMayActAs('editor', 'DELETE', '/api/channels/ch1/design/images/img_aaaaaaaa'), false);
		assert.equal(memberMayActAs('admin', 'POST', '/api/channels/ch1/design/images'), true);

		const small = await setup({ tier: 'small' });
		const refused = await as('owner').request('/api/channels/ch1/design/images', upload(), small.env);
		assert.equal(refused.status, 403);
		assert.equal((await body(refused)).error, 'channel_design_not_in_tier');
		assert.deepEqual((await body(await as('owner').request('/api/channels/ch1/design/draft', {}, small.env))).result.images, []);
	});

	it('with review on: pending until clean, the check queued, and the live design follows the result', async () => {
		const { env, scans } = await setup({ review: 'enforce' });
		const owner = as('owner');
		const image = (await body(await owner.request('/api/channels/ch1/design/images', upload(), env))).result.image;
		assert.equal(image.status, 'pending');
		assert.equal(scans.length, 1);
		const scan = scans[0].payload;
		assert.deepEqual([scan.subject, scan.subjectId, scan.images], ['channel_design', 'ch1', [image.url]]);

		// Publish a design naming it while it is still pending: visitors don't see it yet
		const draft = { modes: 'both', backdrop: { light: { imageId: image.id, fit: 'tile', opacity: 0.3 } } };
		const etag = (await body(await owner.request('/api/channels/ch1/design/draft', json({ draft, etag: null }), env))).result.etag;
		await owner.request('/api/channels/ch1/design/publish', post({ etag, idempotencyKey: 'publish-pending-1' }), env);
		await drainJobs(env as never);
		let design = (env.channels.read('ch1') as { design: PublishedChannelDesign }).design;
		// Published as asked, at no more than the strength every text colour can read over
		assert.deepEqual({ ...design.backdrop?.light, opacity: undefined }, { imageId: image.id, fit: 'tile', opacity: undefined });
		assert.ok(design.backdrop!.light!.opacity > 0 && design.backdrop!.light!.opacity <= 0.3);
		assert.deepEqual(design.media, {});

		// Clean (the processor's outcome, through the internal route): shown, and added to the published design
		const internal = createReviewInternalRouter();
		const outcome = await internal.request('/images/outcome', post({ subject: 'channel_design', subjectId: 'ch1', reviewId: scan.reviewId, result: 'approve' }), env as never);
		assert.equal(outcome.status, 200, await outcome.clone().text());
		// The generic image path doesn't apply design images (no import cycle; review/images.ts stays generic)
		assert.equal((await applyImageResult(env as never, { subject: 'channel_design', subjectId: 'ch1', reviewId: scan.reviewId, result: 'approve' })).applied, false);
		design = (env.channels.read('ch1') as { design: PublishedChannelDesign }).design;
		assert.equal(design.media?.[image.id]?.url, image.url);
		const listed = (await body(await owner.request('/api/channels/ch1/design/images', {}, env))).result.images;
		assert.equal(listed[0].status, 'approved');

		// A reviewer rejects it later: hidden everywhere, and a new draft can't name it
		const decision = await internal.request('/images/decision', post({ subject: 'channel_design', subjectId: 'ch1', reviewId: scan.reviewId, result: 'reject', reviewerId: 'rev-1' }), env as never);
		assert.equal(decision.status, 200, await decision.clone().text());
		design = (env.channels.read('ch1') as { design: PublishedChannelDesign }).design;
		assert.equal(design.media?.[image.id], undefined);
		const bad = await owner.request('/api/channels/ch1/design/draft', json({ draft, etag }), env);
		assert.equal(bad.status, 400);
		assert.equal((await body(bad)).field, 'backdrop');
		// A review whose image was deleted meanwhile is closed (applied), changing nothing
		assert.deepEqual(await applyDesignImageResult(env as never, 'ch1', 'gone-review', 'approve'), { applied: true, unchanged: true });
	});

	it('a draft may name only images of the channel\'s own library', async () => {
		const { env } = await setup();
		const owner = as('owner');
		const bad = async (draft: unknown) => body(await owner.request('/api/channels/ch1/design/draft', json({ draft, etag: null }), env));
		assert.equal((await bad({ backdrop: { dark: { imageId: 'img_notmine1' } } })).field, 'backdrop');
		assert.equal((await bad({ layout: [{ kind: 'block', block: { id: 'i', type: 'image', media_id: 'img_notmine1' } }] })).field, 'layout');
		assert.equal((await bad({ layout: [{ kind: 'block', block: { id: 'i', type: 'image', media_id: 'https://evil.example/x.png' } }] })).field, 'layout');
		assert.equal((await bad({ palette: { light: { background: 'beige' } } })).field, 'palette');
		assert.equal((await bad({ style: { corners: 'round' } })).field, 'style');
	});
});

describe('publishing a v2 design', () => {
	beforeEach(() => {
		clearVideoReviewSettingsCache();
		globalThis.fetch = (async () => new Response('{}', { status: 201 })) as typeof fetch;
	});
	afterEach(() => {
		globalThis.fetch = realFetch;
	});

	it('derives the palette and page look, snapshots the images, and keeps every check readable', async () => {
		const { env } = await setup();
		const owner = as('owner');
		const a = (await body(await owner.request('/api/channels/ch1/design/images', upload({ alt: 'Courtyard' }), env))).result.image;
		const b = (await body(await owner.request('/api/channels/ch1/design/images', upload(), env))).result.image;
		const draft = {
			themeRef: 'nahas@1.0.0', modes: 'both', accent: '#1f8a70',
			palette: { light: { background: '#F4EFE6', surface: '#ffffff', text: '#1d2a33' }, dark: { background: '#0e1a22', primary: '#4fd1a5', secondary: '#c9a227' } },
			style: { corners: 'pill', surfaces: 'tinted' },
			backdrop: { dark: { imageId: a.id, fit: 'cover', opacity: 0.2, position: 'top' } },
			layout: [
				{ kind: 'block', block: { id: 'hero', type: 'hero', title: 'Welcome', background: 'image', media_id: b.id } },
				{ kind: 'block', block: { id: 'gal', type: 'gallery', columns: 2, items: [{ media_id: a.id }, { media_id: b.id }] } },
				{ kind: 'section', id: 's-1', sectionId: 'sec-videos' },
			],
		};
		const saved = await owner.request('/api/channels/ch1/design/draft', json({ draft, etag: null }), env);
		assert.equal(saved.status, 200, await saved.clone().text());
		const { etag, draft: stored } = (await body(saved)).result;
		assert.equal(stored.palette.light.background, '#f4efe6');
		await owner.request('/api/channels/ch1/design/publish', post({ etag, idempotencyKey: 'publish-v2-0001' }), env);
		await drainJobs(env as never);

		const design = (env.channels.read('ch1') as { design: PublishedChannelDesign }).design;
		assert.equal(design.version, 1);
		assert.deepEqual(design.style, { corners: 'pill', surfaces: 'tinted' });
		assert.equal(design.tokens.light?.background, '#f4efe6');
		assert.equal(design.tokens.light?.textPrimary, '#1d2a33');
		assert.equal(design.tokens.dark?.secondary !== undefined, true);
		assert.equal(design.vars.light?.['--fanous-color-background'], '#f4efe6');
		assert.equal(design.vars.dark?.['--aun-radius-button'], '999px');
		assert.ok(design.varsMore.dark?.['--aun-radius-button']);
		for (const mode of ['light', 'dark'] as const) {
			for (const c of design.checks[mode]!) assert.ok(c.ratio >= c.min - 0.01, `${mode} ${c.fg} on ${c.bg}: ${c.ratio}`);
			const t = design.tokens[mode]!;
			assert.ok(contrastRatio(t.textPrimary!, t.background!) >= 4.5);
		}
		assert.deepEqual(Object.keys(design.media ?? {}).sort(), [a.id, b.id].sort());
		assert.equal(design.media?.[a.id]?.alt, 'Courtyard');
		const block = design.layout?.[1];
		assert.equal(block?.kind === 'block' && (block.block as any).items[1].media_id, b.id);

		// The public summary flags it; Studio's view carries the published v2 design back
		const studio = (await body(await owner.request('/api/channels/ch1/design/draft', {}, env))).result;
		assert.equal(studio.published.backdrop.dark.imageId, a.id);
	});

	it('a v1 draft publishes exactly as before: no media, no page-look variables', async () => {
		const { env } = await setup();
		const owner = as('owner');
		const etag = (await body(await owner.request('/api/channels/ch1/design/draft', json({ draft: { themeRef: 'nahas@1.0.0', modes: 'dark', accent: '#2e7d32' }, etag: null }), env))).result.etag;
		await owner.request('/api/channels/ch1/design/publish', post({ etag, idempotencyKey: 'publish-v1-0001' }), env);
		await drainJobs(env as never);
		const design = (env.channels.read('ch1') as { design: PublishedChannelDesign }).design;
		assert.equal(design.media, undefined);
		assert.equal(design.palette, null);
		assert.equal(design.style, null);
		assert.equal(Object.keys(design.vars.dark ?? {}).some((k) => k.startsWith('--aun-') || k.startsWith('--r-')), false);
		assert.deepEqual(Object.keys(design.tokens), ['dark']);
	});

	it('S5: a replayed publish rebuilds media from the library, so a rejected image never comes back', async () => {
		const { env } = await setup();
		const owner = as('owner');
		const image = (await body(await owner.request('/api/channels/ch1/design/images', upload(), env))).result.image;
		const draft = { backdrop: { light: { imageId: image.id } } };
		const etag = (await body(await owner.request('/api/channels/ch1/design/draft', json({ draft, etag: null }), env))).result.etag;
		await owner.request('/api/channels/ch1/design/publish', post({ etag, idempotencyKey: 'publish-replay-1' }), env);
		await drainJobs(env as never);
		const published = (env.channels.read('ch1') as { design: PublishedChannelDesign }).design;
		assert.ok(published.media?.[image.id]);

		// Rejected after the publish; then the job (or a stale write) replays the old snapshot
		await rejectDesignImageByPath(env as never, 'ch1', new URL(image.url).pathname);
		assert.equal((env.channels.read('ch1') as { design: PublishedChannelDesign }).design.media?.[image.id], undefined);
		await setChannelDesign(env as never, 'ch1', published);
		assert.equal((env.channels.read('ch1') as { design: PublishedChannelDesign }).design.media?.[image.id], undefined, 'the stale snapshot is rebuilt');
		const job = { id: 'job-replay', kind: 'channel.design-publish', targetKind: 'channel', targetId: 'ch1', actorId: 'owner', params: { input: draft }, result: { version: published.version }, createdAt: new Date().toISOString(), updatedAt: '', status: 'running', attempts: 2, lastError: null };
		await runChannelDesignPublish(env as never, job as never);
		assert.equal((env.channels.read('ch1') as { design: PublishedChannelDesign }).design.media?.[image.id], undefined, 'a replayed job neither');
	});

	it('N10: deleting a named image drops it from the live design at once', async () => {
		const { env } = await setup();
		const owner = as('owner');
		const image = (await body(await owner.request('/api/channels/ch1/design/images', upload(), env))).result.image;
		const etag = (await body(await owner.request('/api/channels/ch1/design/draft', json({ draft: { layout: [{ kind: 'block', block: { id: 'i', type: 'image', media_id: image.id } }] }, etag: null }), env))).result.etag;
		await owner.request('/api/channels/ch1/design/publish', post({ etag, idempotencyKey: 'publish-delete-1' }), env);
		await drainJobs(env as never);
		assert.ok((env.channels.read('ch1') as { design: PublishedChannelDesign }).design.media?.[image.id]);
		assert.equal((await owner.request(`/api/channels/ch1/design/images/${image.id}`, { method: 'DELETE' }, env)).status, 200);
		assert.deepEqual((env.channels.read('ch1') as { design: PublishedChannelDesign }).design.media, {});
	});

	it('S4: CSAM containment of a design image rejects it and drops it from the live design', async () => {
		const { env } = await setup();
		const owner = as('owner');
		const image = (await body(await owner.request('/api/channels/ch1/design/images', upload(), env))).result.image;
		const etag = (await body(await owner.request('/api/channels/ch1/design/draft', json({ draft: { backdrop: { dark: { imageId: image.id } } }, etag: null }), env))).result.etag;
		await owner.request('/api/channels/ch1/design/publish', post({ etag, idempotencyKey: 'publish-csam-1' }), env);
		await drainJobs(env as never);
		const path = new URL(image.url).pathname;
		const result = await hideNow({ ...env, queue: { send: async () => undefined } } as never, 'case-1', image.url, { kind: 'channel_image', channelId: 'ch1', imagePath: path, imageField: 'coverUrl', uploaderId: 'owner' } as never);
		assert.equal(result.hidden, true);
		const listed = (await body(await owner.request('/api/channels/ch1/design/images', {}, env))).result.images;
		assert.equal(listed[0].status, 'rejected');
		assert.equal((env.channels.read('ch1') as { design: PublishedChannelDesign }).design.media?.[image.id], undefined);
	});

	it('S3: a background image is published only as strong as its text allows', async () => {
		const { env } = await setup();
		const owner = as('owner');
		const image = (await body(await owner.request('/api/channels/ch1/design/images', upload(), env))).result.image;
		const draft = { modes: 'light', palette: { light: { background: '#f4efe6', surface: '#ffffff', text: '#1d2a33' } }, backdrop: { light: { imageId: image.id, opacity: 0.6 } } };
		const etag = (await body(await owner.request('/api/channels/ch1/design/draft', json({ draft, etag: null }), env))).result.etag;
		await owner.request('/api/channels/ch1/design/publish', post({ etag, idempotencyKey: 'publish-opacity-1' }), env);
		await drainJobs(env as never);
		const design = (env.channels.read('ch1') as { design: PublishedChannelDesign }).design;
		const o = design.backdrop?.light?.opacity ?? 0;
		assert.ok(o < 0.6, `clamped: ${o}`);
		assert.equal(design.vars.light?.['--aun-channel-backdrop-opacity'], String(o));
		assert.ok(design.clamped.includes('light'));
	});
});
