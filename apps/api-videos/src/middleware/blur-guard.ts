import type { Context, MiddlewareHandler } from 'hono';
import { apiError } from '../lib/api-error';
import { blurWomenOn } from '../lib/blur-women';
import { logger } from '../lib/logger';
import { collectBlurDecisions } from '../lib/media/blur-decisions';
import { guardAnswerText, type BlurGuardEnv, type ClearScope } from '../lib/media/blur-guard';
import { clearPicturesInText, somePrivateKnown } from '../lib/media/picture-blur';
import { storedPicturesInText } from '../lib/media/picture-writes';
import { imagesOrigin } from '../lib/brand';
import { brandOfEnv } from '@al-ummah/tenancy';
import { bunnyRef } from '../lib/media/providers';
import { bunnyOwnerResolver } from './bunny-signing';

const WRITES = new Set(['POST', 'PUT', 'PATCH']);
const MAY_NAME_CLEAR = 'blurMayNameClear';

/**
 * This answer may name the clear version of one video (`ids`: its id, and the id of its copy at Bunny): the viewer used
 * the switch on it, or it is the editor's answer to someone who edits it. Or, without `ids`, of the pictures just
 * uploaded. Of pictures only those that are the video's, or that `ownerId` (its owner, or who uploaded) uploaded. All
 * else in the answer is guarded like in any other. Call it only after the access was checked.
 */
export function answerMayNameClear(c: Context, clear: ClearScope): void {
	c.set(MAY_NAME_CLEAR as never, clear as never);
}

/** That scope of a video */
export const clearOf = (video: { id: string; userId?: string }): ClearScope => ({ ids: [video.id, bunnyRef(video as never)].filter((id): id is string => !!id), ownerId: video.userId });

/**
 * While women are blurred, no JSON answer names a file of the clear version (lib/media/blur-guard.ts).
 * Registered inside bunnySigningMiddleware, so addresses are replaced before they are signed, and answers kept
 * at the edge hold what was stored. Off: the answer is not read, unless an uploaded picture's clear file is private
 * already (lib/media/picture-blur.ts): that one gets a signed address.
 */
export const blurGuardMiddleware: MiddlewareHandler = async (c, next) => {
	// Read once a minute, beside the answers: none waits for it, but an isolate's first ones, for a moment. Never throws
	const pictures = somePrivateKnown(c.env, (work) => {
		try {
			c.executionCtx.waitUntil(work);
		} catch {
			// No execution context (tests): it runs all the same
		}
	});
	// An app that saves sends back the addresses it was shown: the stored ones take their place
	if (WRITES.has(c.req.method) && (c.req.header('content-type') || '').includes('json')) {
		const text = await (c.req.raw.bodyUsed ? c.req : c.req.raw.clone()).text();
		const stored = await storedPicturesInText(text, c.env, imagesOrigin(c.env), {
			userId: (c.get('auth' as never) as { userId?: string } | undefined)?.userId,
			trusted: c.req.path.startsWith('/internal/'),
			method: c.req.method,
			path: c.req.path,
		}).catch((error) => {
			logger.error('[BlurGuard] Sent addresses not read; the save is refused', { error });
			return null;
		});
		if (stored === null) {
			c.res = apiError(c, 409, 'conflict');
			return;
		}
		// The request itself stays when nothing changes: the log keeps its marks on it
		if (stored !== text) {
			const headers = new Headers(c.req.raw.headers);
			headers.delete('content-length');
			c.req.raw = new Request(c.req.raw.url, { method: c.req.method, headers, body: stored, signal: c.req.raw.signal });
			// What Hono read before is the body as it was sent
			c.req.bodyCache = {};
		}
	}
	const decisions = await collectBlurDecisions(next);
	const response = c.res;
	// An error names what was sent, so it is read too
	if (!(response.headers.get('content-type') || '').includes('application/json')) return;
	const headers = new Headers(response.headers);
	headers.delete('content-length');
	if (!(await blurWomenOn(c.env))) {
		try {
			if (!response.ok || !(await pictures)) return;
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
		const text = await guardAnswerText(original, c.env as BlurGuardEnv, { decisions, resolveOwners: bunnyOwnerResolver(c.env), clear: c.get(MAY_NAME_CLEAR as never) as ClearScope | undefined });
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
