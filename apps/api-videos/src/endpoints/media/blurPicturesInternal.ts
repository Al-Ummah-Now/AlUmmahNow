/**
 * Internal (X-API-Key): the check of uploaded pictures for women, for apps/blur-check (lib/media/picture-check.ts).
 *
 *   GET  /internal/blur-pictures/waiting      how many wait and since when, so that no container starts for nothing
 *   POST /internal/blur-pictures/next         one picture, its name in `X-Picture`; 204 when none waits
 *   POST /internal/blur-pictures/:rev/result  ?result=none | women&ext=jpg (the blurred copy in the body) | failed&reason=
 *   POST /internal/blur-pictures/:rev/release given out but never looked at: that was no try
 *   POST /internal/blur-pictures/sweep        ?stop=1 stops the daily clean-up of picture files, ?stop=0 starts it again
 *   POST /internal/blur-pictures/recheck      ?rev= one whose check failed, or without it all of them, wait again
 */
import { Hono } from 'hono';
import { z } from 'zod';
import { PICTURE_EXTS } from '@al-ummah/shared-types';
import { apiError } from '../../lib/api-error';
import { nextPicture, picturesWaiting, recheckFailed, releasePicture, savePictureResult, type PictureCheckEnv } from '../../lib/media/picture-check';
import { stopPictureSweep } from '../../lib/media/picture-files';

const Rev = z.string().regex(/^[a-z0-9]{8,64}$/);
const model = z.string().max(60).optional();
const Result = z.discriminatedUnion('result', [
	z.object({ result: z.literal('none'), model }),
	z.object({ result: z.literal('women'), ext: z.enum(PICTURE_EXTS), model }),
	z.object({ result: z.literal('failed'), reason: z.string().min(1).max(200) }),
]);

export function createBlurPicturesInternalRouter() {
	const app = new Hono<{ Bindings: PictureCheckEnv }>();
	app.get('/waiting', async (c) => c.json({ success: true, result: await picturesWaiting(c.env) }));
	app.post('/next', async (c) => {
		const next = await nextPicture(c.env);
		return next ? c.body(next.bytes, 200, { 'content-type': 'application/octet-stream', 'x-picture': next.rev, 'cache-control': 'no-store' }) : c.body(null, 204);
	});
	app.post('/sweep', async (c) => {
		const stop = z.enum(['0', '1']).safeParse(c.req.query('stop'));
		if (!stop.success) return apiError(c, 400, 'invalid_request');
		await stopPictureSweep(c.env, stop.data === '1');
		return c.json({ success: true, result: { stopped: stop.data === '1' } });
	});
	app.post('/recheck', async (c) => {
		const rev = Rev.optional().safeParse(c.req.query('rev'));
		return rev.success ? c.json({ success: true, result: { waiting: await recheckFailed(c.env, rev.data) } }) : apiError(c, 400, 'invalid_request');
	});
	app.post('/:rev/release', async (c) => {
		const rev = Rev.safeParse(c.req.param('rev'));
		return rev.success ? c.json({ success: true, result: { released: await releasePicture(c.env, rev.data) } }) : apiError(c, 400, 'invalid_request');
	});
	app.post('/:rev/result', async (c) => {
		const rev = Rev.safeParse(c.req.param('rev'));
		const found = Result.safeParse(c.req.query());
		if (!rev.success || !found.success) return apiError(c, 400, 'invalid_request');
		const bytes = found.data.result === 'women' ? await c.req.arrayBuffer() : null;
		if (bytes && !bytes.byteLength) return apiError(c, 400, 'invalid_request');
		const saved = await savePictureResult(c.env, rev.data, bytes ? { ...(found.data as Extract<typeof found.data, { result: 'women' }>), bytes } : (found.data as never));
		return c.json({ success: true, result: { saved } });
	});
	return app;
}
