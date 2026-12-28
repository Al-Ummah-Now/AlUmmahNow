/**
 * Platform limits (internal; admin-api proxies with the permission check and the audit row; #1430).
 *
 *   GET /internal/platform-limits/rate-limits         EdgeRateLimitsView
 *   PUT /internal/platform-limits/rate-limits         { limits: { BINDING: perMinute }, actorId }
 *   GET /internal/platform-limits/community-uploads   CommunityUploadLimitsView
 *   PUT /internal/platform-limits/community-uploads   { imageMb, gifMb, actorId }
 *   GET /internal/platform-limits/collaborators       CollaboratorLimitView
 *   PUT /internal/platform-limits/collaborators       { max, actorId }
 *   GET /internal/platform-limits/comment-approval    CommentApprovalView
 *   PUT /internal/platform-limits/comment-approval    { required, actorId }
 */
import { z } from 'zod';
import { Hono, type Context } from 'hono';
import { RecordId } from '../../validation/identifiers';
import { apiError } from '../../lib/api-error';
import {
	PlatformLimitsError,
	PlatformLimitsReadError,
	readCollaboratorLimitView,
	readCommentApprovalView,
	readCommunityUploadLimitsView,
	readEdgeRateLimitsView,
	saveCollaboratorLimit,
	saveCommentApproval,
	saveCommunityUploadLimits,
	saveEdgeRateLimits,
	type PlatformLimitsEnv,
} from '../../lib/platform/limits';

export function createPlatformLimitsInternalRouter() {
	const app = new Hono<{ Bindings: PlatformLimitsEnv }>();
	// Storage could not be read: 503, never the defaults (admin-api merges a partial change onto what it reads)
	const freshRead = async <T,>(c: Context, read: () => Promise<T>) => {
		try {
			return c.json({ success: true, result: await read() });
		} catch (error) {
			if (error instanceof PlatformLimitsReadError) return apiError(c, 503, 'storage_unavailable');
			throw error;
		}
	};

	app.get('/rate-limits', (c) => freshRead(c, () => readEdgeRateLimitsView(c.env, true)));
	app.put('/rate-limits', async (c) => {
		const parsed = z.object({ limits: z.unknown(), actorId: RecordId.default('unknown') }).safeParse(await c.req.json().catch(() => null));
		if (!parsed.success) return apiError(c, 400, 'bad_request');
		try {
			return c.json({ success: true, result: await saveEdgeRateLimits(c.env, parsed.data.limits, parsed.data.actorId) });
		} catch (error) {
			if (error instanceof PlatformLimitsError) return apiError(c, 400, 'invalid_request', { reason: error.code, field: error.field, error: error.message });
			throw error;
		}
	});

	app.get('/community-uploads', (c) => freshRead(c, () => readCommunityUploadLimitsView(c.env, true)));
	app.put('/community-uploads', async (c) => {
		const parsed = z.object({ imageMb: z.unknown(), gifMb: z.unknown(), actorId: RecordId.default('unknown') }).safeParse(await c.req.json().catch(() => null));
		if (!parsed.success) return apiError(c, 400, 'bad_request');
		try {
			return c.json({ success: true, result: await saveCommunityUploadLimits(c.env, parsed.data, parsed.data.actorId) });
		} catch (error) {
			if (error instanceof PlatformLimitsError) return apiError(c, 400, 'invalid_request', { reason: error.code, field: error.field, error: error.message });
			throw error;
		}
	});

	app.get('/collaborators', (c) => freshRead(c, () => readCollaboratorLimitView(c.env, true)));
	app.put('/collaborators', async (c) => {
		const parsed = z.object({ max: z.unknown(), actorId: RecordId.default('unknown') }).safeParse(await c.req.json().catch(() => null));
		if (!parsed.success) return apiError(c, 400, 'bad_request');
		try {
			return c.json({ success: true, result: await saveCollaboratorLimit(c.env, parsed.data.max, parsed.data.actorId) });
		} catch (error) {
			if (error instanceof PlatformLimitsError) return apiError(c, 400, 'invalid_request', { reason: error.code, field: error.field, error: error.message });
			throw error;
		}
	});

	app.get('/comment-approval', (c) => freshRead(c, () => readCommentApprovalView(c.env)));
	app.put('/comment-approval', async (c) => {
		const parsed = z.object({ required: z.boolean(), actorId: RecordId.default('unknown') }).safeParse(await c.req.json().catch(() => null));
		if (!parsed.success) return apiError(c, 400, 'bad_request');
		return c.json({ success: true, result: await saveCommentApproval(c.env, parsed.data.required, parsed.data.actorId) });
	});

	return app;
}
