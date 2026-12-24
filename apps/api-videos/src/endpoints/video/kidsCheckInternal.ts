/**
 * The kids check's internal endpoints (X-API-Key = INTERNAL_API_KEY):
 * - GET  /internal/kids-check/:id/pictures   signed URLs of the thumbnail and the stills, for the processor's check
 * - POST /internal/kids-check/:id/transcript what is said, for the check alone: starts a caption job or says what to wait for
 * - POST /internal/kids-check/thumbnails     the pictures of the admin's list, as URLs that load now
 * - POST /internal/kids-check/changed        admin-api after a person's decision: the cached lists of this colo are dropped
 */
import { Hono } from 'hono';
import type { VideoObject } from '@al-ummah/shared-types';
import { apiError } from '../../lib/api-error';
import { kidsPictures } from '../../lib/kidsPictures';
import { kidsTranscript } from '../../lib/kidsTranscripts';
import type { CaptionJobsEnv } from '../../lib/captions/jobs';
import R2Repository from '../../lib/r2Repo';
import { bumpVideoListGenerationNow } from '../../lib/videoListCache';
import { bunnySigningMiddleware } from '../../middleware/bunny-signing';

/** A page of the admin's list, with room. */
const MAX_THUMBNAILS = 200;

type ThumbnailItem = { id: string; thumbnailUrl: string };
const isThumbnailItem = (value: unknown): value is ThumbnailItem => typeof (value as ThumbnailItem | null)?.id === 'string' && typeof (value as ThumbnailItem).thumbnailUrl === 'string';

/** Tests call the routes without one. */
const executionContext = (c: { executionCtx: unknown }) => {
	try {
		return c.executionCtx as { waitUntil(p: Promise<unknown>): void };
	} catch {
		return undefined;
	}
};

export function createKidsCheckInternalRouter() {
	const app = new Hono<{ Bindings: Parameters<typeof kidsPictures>[0] & CaptionJobsEnv }>();
	app.get('/:id/pictures', async (c) => {
		const pictures = await kidsPictures(c.env, c.req.param('id'));
		return pictures ? c.json({ success: true, result: pictures }) : apiError(c, 404, 'not_found');
	});
	app.post('/:id/transcript', async (c) => {
		const video = await new R2Repository<VideoObject>(c.env.videos).getObject(c.req.param('id'));
		return video ? c.json({ success: true, result: await kidsTranscript(c.env, { ...video, id: c.req.param('id') }, executionContext(c)) }) : apiError(c, 404, 'not_found');
	});
	// Answers the stored URLs; the middleware makes them loadable as it does for viewers. It signs a URL only for the video whose picture it is
	app.post('/thumbnails', bunnySigningMiddleware, async (c) => {
		const items = ((await c.req.json().catch(() => null)) as { items?: unknown } | null)?.items;
		if (!Array.isArray(items) || items.length > MAX_THUMBNAILS || !items.every(isThumbnailItem)) return apiError(c, 400, 'invalid_request');
		return c.json({ success: true, result: items.map(({ id, thumbnailUrl }) => ({ id, thumbnailUrl })) });
	});
	app.post('/changed', async (c) => {
		await bumpVideoListGenerationNow(c.env);
		return c.json({ success: true });
	});
	return app;
}
