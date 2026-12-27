/**
 * Long videos on several machines (shared-types long-videos.ts), stored at global_settings/ops/media-long-videos.json
 * for apps/media, which reads it with its own cache. Written only through admin-api (admins, audited).
 */
import { LONG_VIDEOS_KEY, longVideosProblem, longVideosView, parseLongVideosDoc, type LongVideosDoc, type LongVideosField, type LongVideosProblem, type LongVideosView } from '@al-ummah/shared-types';
import { logger } from '../logger';

export type LongVideosEnv = { global_settings?: R2Bucket };

export class LongVideosError extends Error {
	constructor(readonly problem: LongVideosProblem, readonly field: LongVideosField) {
		super(`Long videos setting refused: ${problem}`);
		this.name = 'LongVideosError';
	}
}

export async function readLongVideosView(env: LongVideosEnv): Promise<LongVideosView> {
	const stored = await env.global_settings?.get(LONG_VIDEOS_KEY);
	return longVideosView(stored ? parseLongVideosDoc(await stored.json().catch(() => null)) : null);
}

export async function saveLongVideos(env: LongVideosEnv, value: { enabled?: unknown; maxMachines?: unknown }, actorId: string, now = Date.now()): Promise<LongVideosView> {
	if (!env.global_settings) throw new Error('global_settings is not bound');
	const problem = longVideosProblem(value.enabled, value.maxMachines);
	if (problem) throw new LongVideosError(problem.problem, problem.field);
	const doc: LongVideosDoc = { enabled: value.enabled as boolean, maxMachines: value.maxMachines as number, updatedAt: new Date(now).toISOString(), updatedBy: actorId };
	await env.global_settings.put(LONG_VIDEOS_KEY, JSON.stringify(doc), { httpMetadata: { contentType: 'application/json' } });
	logger.warn('[Media] Long videos setting changed', { actorId, enabled: doc.enabled, maxMachines: doc.maxMachines });
	return longVideosView(doc);
}
