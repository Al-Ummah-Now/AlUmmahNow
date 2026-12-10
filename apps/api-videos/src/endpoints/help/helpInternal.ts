/**
 * Help sync, internal side (X-API-Key = INTERNAL_API_KEY; the /internal/* guard in index.ts). admin-api
 * proxies these behind RBAC and audit (videos admin → Help status); the Errors page's "Sync now" on a run
 * that gave up calls /sync (wiki AUN-ADMIN-HELP, AH-22).
 *
 *   GET  /internal/help/status   the copy shown (current.json), the last scheduled check, recent sync runs
 *   POST /internal/help/sync     { actorId? } → 202 { job, existing } a run now (admin-jobs queue)
 */
import { z } from 'zod';
import { Hono } from 'hono';
import { RecordId } from '../../validation/identifiers';
import { optionalJson } from '../../validation/legacy-request';
import { logger } from '../../lib/logger';
import { apiError } from '../../lib/api-error';
import { HELP_SYNC_NEEDS_ACTION_KEY, helpSyncJobs, readHelpCheckStatus, readHelpPointer, startHelpSync, type HelpSyncEnv } from '../../lib/help/sync';

const Sync = z.object({ actorId: RecordId.optional() });

export function createHelpInternalRouter() {
	const app = new Hono<{ Bindings: HelpSyncEnv }>();

	app.onError((error, c) => {
		logger.error('[HelpSync] Internal call failed', { path: c.req.path, error: error.message });
		return apiError(c, 500, 'internal_error', { error: 'internal_error' });
	});

	app.get('/status', async (c) => {
		const [current, check, jobs] = await Promise.all([readHelpPointer(c.env), readHelpCheckStatus(c.env), helpSyncJobs(c.env, 10)]);
		return c.json({ success: true, result: { current, check, jobs, needsActionKey: HELP_SYNC_NEEDS_ACTION_KEY } });
	});

	app.post('/sync', async (c) => {
		const parsed = Sync.safeParse(await optionalJson(c.req));
		if (!parsed.success) return apiError(c, 400, 'invalid_request', { error: 'invalid_request' });
		const { job, existing } = await startHelpSync(c.env, parsed.data.actorId ?? 'admin');
		return c.json({ success: true, result: { job, existing } }, 202);
	});

	return app;
}
