import type { Context, MiddlewareHandler } from 'hono';
import { apiError } from '../lib/api-error';
import { blurWomenOn } from '../lib/blur-women';
import { logger } from '../lib/logger';
import { collectBlurDecisions } from '../lib/media/blur-decisions';
import { guardAnswerText, type BlurGuardEnv } from '../lib/media/blur-guard';
import { bunnyOwnerResolver } from './bunny-signing';

const MAY_NAME_CLEAR = 'blurMayNameClear';

/** This answer is for someone who edits the video: it keeps the stored addresses, which the editor sends back when it saves. */
export function answerMayNameClear(c: Context): void {
	c.set(MAY_NAME_CLEAR as never, true as never);
}

/**
 * While women are blurred, no JSON answer shows a cover of the clear version (lib/media/blur-guard.ts).
 * Registered inside bunnySigningMiddleware, so covers are replaced before they are signed, and answers kept
 * at the edge hold what was stored. Off: the answer is not read.
 */
export const blurGuardMiddleware: MiddlewareHandler = async (c, next) => {
	const decisions = await collectBlurDecisions(next);
	const response = c.res;
	if (!response.ok || !(response.headers.get('content-type') || '').includes('application/json')) return;
	if (c.get(MAY_NAME_CLEAR as never) || !(await blurWomenOn(c.env))) return;
	const headers = new Headers(response.headers);
	headers.delete('content-length');
	try {
		const original = await response.clone().text();
		const text = await guardAnswerText(original, c.env as BlurGuardEnv, { decisions, resolveOwners: bunnyOwnerResolver(c.env) });
		if (text !== original) c.res = new Response(text, { status: response.status, statusText: response.statusText, headers });
	} catch (error) {
		// Never the answer as it was: it may show what must stay blurred
		logger.error('[BlurGuard] Covers not replaced; the answer is withheld', { error });
		const withheld = apiError(c, 503, 'service_unavailable', undefined, { 'Retry-After': '30', 'Cache-Control': 'no-store' });
		withheld.headers.delete('content-length');
		withheld.headers.delete('etag');
		// Emptied first: Hono copies the old answer's headers over the new one's, its caching too
		c.res = undefined;
		c.res = withheld;
	}
};
