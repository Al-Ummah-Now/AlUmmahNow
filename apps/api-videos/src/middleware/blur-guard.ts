import type { Context, MiddlewareHandler } from 'hono';
import { apiError } from '../lib/api-error';
import { blurWomenOn } from '../lib/blur-women';
import { logger } from '../lib/logger';
import { collectBlurDecisions } from '../lib/media/blur-decisions';
import { guardAnswerText, type BlurGuardEnv } from '../lib/media/blur-guard';
import { clearPicturesInText, somePrivate, storedPicturesInText } from '../lib/media/picture-blur';
import { imagesOrigin } from '../lib/brand';
import { brandOfEnv } from '@al-ummah/tenancy';
import { bunnyOwnerResolver } from './bunny-signing';

const WRITES = new Set(['POST', 'PUT', 'PATCH']);
const MAY_NAME_CLEAR = 'blurMayNameClear';

/**
 * This answer may name the clear version: the viewer used the switch on the video, or it is the editor's
 * answer to someone who edits the video (it also sends the stored addresses back when it saves). Call it
 * only after that was checked.
 */
export function answerMayNameClear(c: Context): void {
	c.set(MAY_NAME_CLEAR as never, true as never);
}

/**
 * While women are blurred, no JSON answer names a file of the clear version (lib/media/blur-guard.ts).
 * Registered inside bunnySigningMiddleware, so addresses are replaced before they are signed, and answers kept
 * at the edge hold what was stored. Off: the answer is not read, unless an uploaded picture's clear file is private
 * already (lib/media/picture-blur.ts): that one gets a signed address.
 */
export const blurGuardMiddleware: MiddlewareHandler = async (c, next) => {
	// Once a minute, beside the answer's own reads: nobody waits for it. Never throws
	const pictures = somePrivate(c.env);
	// An app that saves sends back the addresses it was shown: the stored ones take their place
	if (WRITES.has(c.req.method) && (c.req.header('content-type') || '').includes('json') && ((await blurWomenOn(c.env)) || (await pictures))) {
		const sent = await c.req.raw.text();
		const body = await storedPicturesInText(sent, c.env, imagesOrigin(c.env));
		c.req.raw = new Request(c.req.raw.url, { method: c.req.method, headers: c.req.raw.headers, body, signal: c.req.raw.signal });
	}
	const decisions = await collectBlurDecisions(next);
	const response = c.res;
	if (!response.ok || !(response.headers.get('content-type') || '').includes('application/json')) return;
	const headers = new Headers(response.headers);
	headers.delete('content-length');
	if (c.get(MAY_NAME_CLEAR as never) || !(await blurWomenOn(c.env))) {
		try {
			if (!(await pictures)) return;
			const original = await response.clone().text();
			const text = await clearPicturesInText(original, c.env, brandOfEnv(c.env));
			if (text !== original) c.res = new Response(text, { status: response.status, statusText: response.statusText, headers });
		} catch (error) {
			logger.error('[BlurGuard] Private pictures not signed; they do not load in this answer', { error });
		}
		return;
	}
	try {
		const original = await response.clone().text();
		const text = await guardAnswerText(original, c.env as BlurGuardEnv, { decisions, resolveOwners: bunnyOwnerResolver(c.env) });
		if (text !== original) c.res = new Response(text, { status: response.status, statusText: response.statusText, headers });
	} catch (error) {
		// Never the answer as it was: it may show what must stay blurred
		logger.error('[BlurGuard] Addresses not replaced; the answer is withheld', { error });
		const withheld = apiError(c, 503, 'service_unavailable', undefined, { 'Retry-After': '30', 'Cache-Control': 'no-store' });
		withheld.headers.delete('content-length');
		withheld.headers.delete('etag');
		// Emptied first: Hono copies the old answer's headers over the new one's, its caching too
		c.res = undefined;
		c.res = withheld;
	}
};
