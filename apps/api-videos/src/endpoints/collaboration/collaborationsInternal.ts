/**
 * Internal collaboration endpoints (X-API-Key = INTERNAL_API_KEY; the `/internal/*` guard in index.ts).
 *
 *   POST /internal/collaborations/notices/retry   the admin Errors page's Retry (lib/collaborationNotices.ts):
 *     { eventId }                                 one notice that could not be sent
 *     { changeId }                                a change to a video whose collaborators could not be told
 *
 * 404 not_found when the change is not kept any more. 404 feature_off while the feature is off: nothing is written or sent, and the item stays on the page.
 */
import { Hono } from 'hono';
import { z } from 'zod';
import { featureGate } from '@al-ummah/shared-types';
import { apiError } from '../../lib/api-error';
import { retryCollaborationNotice, type CollaborationNoticesEnv } from '../../lib/collaborationNotices';
import { RecordId } from '../../validation/identifiers';

const Retry = z.union([z.object({ eventId: RecordId }), z.object({ changeId: RecordId })]);

export function createCollaborationsInternalRouter() {
	const app = new Hono<{ Bindings: CollaborationNoticesEnv }>();
	app.post('/notices/retry', async (c) => {
		const parsed = Retry.safeParse(await c.req.json().catch(() => null));
		if (!parsed.success) return apiError(c, 400, 'invalid_request');
		if (!(await featureGate(c.env as never, 'collaborations')).on) return apiError(c, 404, 'feature_off', { feature: 'collaborations' });
		const result = await retryCollaborationNotice(c.env, parsed.data);
		if (result === 'missing') return apiError(c, 404, 'not_found');
		return result === 'sent' ? c.json({ success: true, result: { sent: true } }) : apiError(c, 503, 'service_unavailable');
	});
	return app;
}
