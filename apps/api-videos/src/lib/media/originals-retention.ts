/**
 * How long R2 keeps upload originals (shared-types originals-retention.ts), stored at
 * global_settings/ops/media-originals-retention.json. Read by the daily sweep (originals.ts) with a
 * 30 s per-isolate cache; written only through admin-api (super admins, audited).
 */
import {
	ORIGINALS_RETENTION_CACHE_MS,
	ORIGINALS_RETENTION_KEY,
	originalsRetentionProblem,
	originalsRetentionView,
	parseOriginalsRetentionDoc,
	type OriginalsRetention,
	type OriginalsRetentionDoc,
	type OriginalsRetentionField,
	type OriginalsRetentionProblem,
	type OriginalsRetentionView,
} from '@al-ummah/shared-types';
import { logger } from '../logger';

export type OriginalsRetentionEnv = { global_settings?: R2Bucket };

let cache: { at: number; doc: OriginalsRetentionDoc | null } | null = null;

export function clearOriginalsRetentionCache(): void {
	cache = null;
}

export class OriginalsRetentionError extends Error {
	constructor(readonly problem: OriginalsRetentionProblem, readonly field: OriginalsRetentionField) {
		super(`Originals retention refused: ${problem}`);
		this.name = 'OriginalsRetentionError';
	}
}

async function readDoc(env: OriginalsRetentionEnv, fresh: boolean, now: number): Promise<OriginalsRetentionDoc | null> {
	if (!fresh && cache && now - cache.at < ORIGINALS_RETENTION_CACHE_MS) return cache.doc;
	let doc: OriginalsRetentionDoc | null = null;
	try {
		const obj = await env.global_settings?.get(ORIGINALS_RETENTION_KEY);
		if (obj) doc = parseOriginalsRetentionDoc(await obj.json());
	} catch (error) {
		logger.warn('[Originals] Could not read the retention setting; using the default', { error: error instanceof Error ? error.message : String(error) });
	}
	cache = { at: now, doc };
	return doc;
}

export async function readOriginalsRetentionView(env: OriginalsRetentionEnv, fresh = false, now = Date.now()): Promise<OriginalsRetentionView> {
	return originalsRetentionView(await readDoc(env, fresh, now));
}

/** The days the sweep uses now (the setting, or the defaults). */
export async function effectiveOriginalsRetention(env: OriginalsRetentionEnv, now = Date.now()): Promise<OriginalsRetention> {
	const view = await readOriginalsRetentionView(env, false, now);
	return { retentionDays: view.retentionDays, maxDays: view.maxDays };
}

/** Save the admin's days; OriginalsRetentionError when they are out of range. */
export async function saveOriginalsRetention(
	env: OriginalsRetentionEnv,
	value: { retentionDays?: unknown; maxDays?: unknown },
	actorId: string,
	now = Date.now(),
): Promise<OriginalsRetentionView> {
	if (!env.global_settings) throw new Error('global_settings is not bound');
	const problem = originalsRetentionProblem(value.retentionDays, value.maxDays);
	if (problem) throw new OriginalsRetentionError(problem.problem, problem.field);
	const doc: OriginalsRetentionDoc = {
		retentionDays: value.retentionDays as number,
		maxDays: value.maxDays as number,
		updatedAt: new Date(now).toISOString(),
		updatedBy: actorId,
	};
	await env.global_settings.put(ORIGINALS_RETENTION_KEY, JSON.stringify(doc), { httpMetadata: { contentType: 'application/json' } });
	cache = { at: now, doc };
	logger.warn('[Originals] Retention changed', { actorId, retentionDays: doc.retentionDays, maxDays: doc.maxDays });
	return originalsRetentionView(doc);
}
