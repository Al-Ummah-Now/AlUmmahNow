/**
 * The kids check's internal endpoints (X-API-Key = INTERNAL_API_KEY):
 * - GET  /internal/kids-check/:id/pictures   signed URLs of the thumbnail and the stills, for the processor's check
 * - POST /internal/kids-check/changed        admin-api after a person's decision: the cached lists of this colo are dropped
 */
import { Hono } from 'hono';
import { apiError } from '../../lib/api-error';
import { kidsPictures } from '../../lib/kidsPictures';
import { bumpVideoListGenerationNow } from '../../lib/videoListCache';

export function createKidsCheckInternalRouter() {
	const app = new Hono<{ Bindings: Parameters<typeof kidsPictures>[0] }>();
	app.get('/:id/pictures', async (c) => {
		const pictures = await kidsPictures(c.env, c.req.param('id'));
		return pictures ? c.json({ success: true, result: pictures }) : apiError(c, 404, 'not_found');
	});
	app.post('/changed', async (c) => {
		await bumpVideoListGenerationNow(c.env);
		return c.json({ success: true });
	});
	return app;
}
