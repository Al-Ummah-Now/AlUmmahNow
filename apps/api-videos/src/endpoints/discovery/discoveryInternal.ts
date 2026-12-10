/**
 * Discovery ranking, internal side (X-API-Key = INTERNAL_API_KEY; the /internal/* guard in index.ts).
 * admin-api proxies these behind RBAC and audit (videos admin → Discovery); the Errors page's
 * "Run now" on a run that gave up calls /rank (admin-api errors-actions.ts).
 *
 *   GET  /internal/discovery/status            last run summary, recent jobs, the main rails (mode, label, size)
 *   POST /internal/discovery/rank              { actorId? } → 202 { job, existing } a run now (admin-jobs queue)
 *   GET  /internal/discovery/preview?rail=&scope=&limit=   a rail's first items with why they are there
 *   GET  /internal/discovery/featured/preview?surface=     what the featured video is now for guests and
 *                                                          signed-in viewers, in English and Arabic (fresh, no cache)
 *   GET  /internal/discovery/pins/status       every live or scheduled pin's status, computed with the
 *                                              code the site serves from (lib/ranking/pinStatus.ts)
 */
import { z } from 'zod';
import { RecordId } from '../../validation/identifiers';
import { IntegerQuery, optionalJson } from '../../validation/legacy-request';
import { Hono } from 'hono';
import { logger } from '../../lib/logger';
import { apiError } from '../../lib/api-error';
import { DISCOVERY_NEEDS_ACTION_KEY, RAIL_IDS, discoveryJobs, readLastRun, startDiscoveryRank, type DiscoveryEnv } from '../../lib/ranking/job';
import { railPage } from '../../lib/ranking/serve';
import { resolveFeatured } from '../../lib/ranking/featured';
import { pinStatusReport } from '../../lib/ranking/pinStatus';
import { withChannelNames } from '../../lib/channelNames';
import { FEATURED_PREVIEW_VIEWERS, FEATURED_SURFACES, type FeaturedPreviewCell } from '@al-ummah/shared-types';

const SCOPE = /^(|lang:(ar|en)|only:(ar|en)|cat:[a-z0-9_-]{1,64})$/;

const Rank = z.object({ actorId: RecordId.optional() });
const Preview = z.object({ rail: z.enum(RAIL_IDS), scope: z.string().regex(SCOPE).default(''), limit: IntegerQuery.optional() });

export function createDiscoveryInternalRouter() {
	const app = new Hono<{ Bindings: DiscoveryEnv & { videos: R2Bucket; channels?: R2Bucket } }>();

	app.onError((error, c) => {
		logger.error('[Discovery] Internal call failed', { path: c.req.path, error: error.message });
		return apiError(c, 500, 'internal_error', { error: 'internal_error' });
	});

	app.get('/status', async (c) => {
		const db = c.env.SEARCH_DB as unknown as { prepare(sql: string): { all<T>(): Promise<{ results?: T[] }> } } | undefined;
		const [lastRun, jobs, rails] = await Promise.all([
			readLastRun(c.env),
			discoveryJobs(c.env, 10),
			db
				?.prepare("SELECT rail, scope, mode, label, items, signal_items, computed_at FROM discovery_rails WHERE scope IN ('', 'lang:ar', 'lang:en') ORDER BY rail, scope")
				.all<{ rail: string; scope: string; mode: string; label: string; items: number; signal_items: number; computed_at: number }>()
				.then((r) => r.results ?? [])
				.catch(() => []) ?? [],
		]);
		return c.json({
			success: true,
			result: {
				lastRun,
				jobs,
				rails: rails.map((r) => ({ rail: r.rail, scope: r.scope, mode: r.mode, label: r.label, items: Number(r.items), signalItems: Number(r.signal_items), computedAt: new Date(Number(r.computed_at)).toISOString() })),
				needsActionKey: DISCOVERY_NEEDS_ACTION_KEY,
			},
		});
	});

	app.post('/rank', async (c) => {
		const parsed = Rank.safeParse(await optionalJson(c.req));
		if (!parsed.success) return apiError(c, 400, 'invalid_request', { error: 'invalid_request' });
		const actorId = parsed.data.actorId ?? 'admin';
		const { job, existing } = await startDiscoveryRank(c.env, actorId);
		return c.json({ success: true, result: { job, existing } }, 202);
	});

	app.get('/preview', async (c) => {
		const parsed = Preview.safeParse(c.req.query());
		if (!parsed.success) return apiError(c, 400, 'invalid_rail', { error: 'invalid_rail' });
		const { rail, scope } = parsed.data;
		const limit = Math.min(50, Math.max(1, parsed.data.limit || 24));
		const page = await railPage(c.env as never, { rail, scope, limit });
		if (!page) return c.json({ success: true, result: { rail, scope, meta: null, items: [] } });
		return c.json({
			success: true,
			result: {
				rail,
				scope: page.meta.scope,
				meta: page.meta,
				items: page.entries.map((e) => ({
					position: e.position,
					reason: e.reason,
					score: e.score,
					id: e.video.id,
					title: e.video.title,
					titleLocalized: (e.video as { titleLocalized?: Record<string, string> }).titleLocalized,
					thumbnailUrl: e.video.thumbnailUrl,
					channelId: e.video.channelId,
					channelName: e.video.channelName,
					channelNameLocalized: (e.video as { channelNameLocalized?: Record<string, string> }).channelNameLocalized,
				})),
			},
		});
	});

	app.get('/featured/preview', async (c) => {
		const surface = c.req.query('surface') ?? 'home';
		if (!(FEATURED_SURFACES as readonly string[]).includes(surface)) return apiError(c, 400, 'invalid_surface', { error: 'invalid_surface' });
		const now = Date.now();
		const cells: FeaturedPreviewCell[] = [];
		for (const viewer of FEATURED_PREVIEW_VIEWERS) {
			for (const language of ['en', 'ar'] as const) {
				const r = await resolveFeatured(c.env as never, surface as never, { userId: null, language }, { now, fresh: true, anonymousSignedIn: viewer === 'signed_in' });
				const [named] = r.video ? await withChannelNames(c.env.channels, [r.video]) : [null];
				const v = named as (typeof named & { titleLocalized?: Record<string, string>; channelNameLocalized?: Record<string, string> }) | null;
				cells.push({
					viewer,
					language,
					surface: r.surface,
					mode: r.mode,
					source: r.source,
					fallback: r.fallback,
					pinId: r.pinId,
					video: v ? { id: v.id, title: v.title, titleLocalized: v.titleLocalized, thumbnailUrl: v.thumbnailUrl, channelName: v.channelName, channelNameLocalized: v.channelNameLocalized } : null,
				});
			}
		}
		return c.json({ success: true, result: { surface, cells } });
	});

	app.get('/pins/status', async (c) => {
		return c.json({ success: true, result: await pinStatusReport(c.env as never) });
	});

	return app;
}
