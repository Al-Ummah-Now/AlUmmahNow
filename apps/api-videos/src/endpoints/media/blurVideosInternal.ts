/**
 * Internal (X-API-Key): the check of videos for women, for apps/blur-check (lib/media/video-blur-queue.ts).
 *
 *   GET  /internal/blur-videos                 how many wait, were checked and are blurred, for the admin
 *   POST /internal/blur-videos/next            ?max= the longest video in seconds; the next one, or 204
 *   GET  /internal/blur-videos/:job/wanted     ?file=1 asks for its file too; 410 when it is not to be checked any more
 *   GET  /internal/blur-videos/:job/file       its pictures; 410 when it is not wanted any more
 *   POST /internal/blur-videos/:job/result     ?result=none | long | dropped | failed&reason= | women (the places in the body), &used= container seconds
 *   POST /internal/blur-videos/:job/release    given out but never looked at: that was no try
 *   POST /internal/blur-videos/recheck         ?video= one, or without it all that failed or were too long, wait again
 */
import { Hono } from 'hono';
import { z } from 'zod';
import type { WomenPlaces } from '@al-ummah/shared-types';
import { apiError } from '../../lib/api-error';
import type { MediaEnv } from '../../lib/media/r2-delivery';
import { checksOverview, nextVideo, recheckVideos, releaseVideo, saveCheck, stillWanted, videoToCheck } from '../../lib/media/video-blur-queue';

const Job = z.string().uuid();
const Max = z.coerce.number().positive().max(1e6);
const used = z.coerce.number().min(0).max(1e6);
const Result = z.discriminatedUnion('result', [
	z.object({ result: z.enum(['none', 'long', 'dropped', 'women']), used }),
	z.object({ result: z.literal('failed'), reason: z.string().min(1).max(300), used }),
]);

const numbers = (list: unknown): list is number[] => Array.isArray(list) && list.every((n) => typeof n === 'number' && Number.isFinite(n));
/** By hand: an hour with a crowd has millions of numbers */
function placesOf(body: unknown): WomenPlaces | null {
	const tracks = (body as WomenPlaces | null)?.tracks;
	const good = Array.isArray(tracks) && tracks.length > 0 && tracks.every((t) => t && numbers(t.at) && t.at.length > 0 && Array.isArray(t.blur) && t.blur.length === t.at.length
		&& t.blur.every((b) => typeof b === 'boolean') && Array.isArray(t.box) && t.box.length === t.at.length && t.box.every((b) => numbers(b) && b.length === 4));
	return good ? { tracks: tracks.map(({ at, box, blur }) => ({ at, box, blur })) } : null;
}

export function createBlurVideosInternalRouter() {
	const app = new Hono<{ Bindings: MediaEnv }>();
	app.get('/', async (c) => c.json({ success: true, result: await checksOverview(c.env) }));
	app.post('/next', async (c) => {
		const max = Max.safeParse(c.req.query('max'));
		if (!max.success) return apiError(c, 400, 'invalid_request');
		const next = await nextVideo(c.env, max.data);
		return next ? c.json({ success: true, result: next }) : c.body(null, 204);
	});
	app.post('/recheck', async (c) => {
		const video = z.string().min(1).max(80).optional().safeParse(c.req.query('video'));
		return video.success ? c.json({ success: true, result: { waiting: await recheckVideos(c.env, video.data ?? null) } }) : apiError(c, 400, 'invalid_request');
	});
	app.use('/:job/*', async (c, next) => (Job.safeParse(c.req.param('job')).success ? next() : apiError(c, 400, 'invalid_request')));
	app.get('/:job/wanted', async (c) => c.body(null, (await stillWanted(c.env, c.req.param('job'), c.req.query('file') === '1')) ? 204 : 410));
	app.get('/:job/file', async (c) => {
		const file = await videoToCheck(c.env, c.req.param('job'));
		if (!file) return c.body(null, 410);
		return c.body(file.body, 200, { 'content-type': 'application/octet-stream', 'cache-control': 'no-store', ...(file.size ? { 'content-length': String(file.size) } : {}) });
	});
	app.post('/:job/release', async (c) => c.json({ success: true, result: { released: await releaseVideo(c.env, c.req.param('job')) } }));
	app.post('/:job/result', async (c) => {
		const found = Result.safeParse(c.req.query());
		if (!found.success) return apiError(c, 400, 'invalid_request');
		const { used: seconds, ...answer } = found.data;
		const places = answer.result === 'women' ? placesOf(await c.req.json().catch(() => null)) : undefined;
		if (places === null) return apiError(c, 400, 'invalid_request');
		return c.json({ success: true, result: await saveCheck(c.env, c.req.param('job'), (places ? { result: 'women', places } : answer) as never, seconds) });
	});
	return app;
}
