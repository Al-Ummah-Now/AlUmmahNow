/**
 * How long R2 keeps upload originals (shared-types originals-retention.ts), stored at
 * global_settings/ops/media-originals-retention.json. Read fresh by the daily sweep (originals.ts), which stops when
 * the read fails; the admin view has a 30 s per-isolate cache. Written only through admin-api (super admins, audited).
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
	perTenant,
} from '@al-ummah/shared-types';
import { logger } from '../logger';

export type OriginalsRetentionEnv = { global_settings?: R2Bucket };

const cache = perTenant<{ at: number; doc: OriginalsRetentionDoc | null } | null>(() => null);

export function clearOriginalsRetentionCache(): void {
	cache.value = null;
}

export class OriginalsRetentionError extends Error {
	constructor(readonly problem: OriginalsRetentionProblem, readonly field: OriginalsRetentionField) {
		super(`Originals retention refused: ${problem}`);
		this.name = 'OriginalsRetentionError';
	}
}

/**
 * The stored days. A read that fails is never cached; `strict` (the sweep) throws it, since deleting
 * by the defaults could delete originals an admin chose to keep longer. Otherwise (the admin view) it reads as the defaults.
 */
async function readDoc(env: OriginalsRetentionEnv, fresh: boolean, now: number, strict = false): Promise<OriginalsRetentionDoc | null> {
	if (!fresh && cache.value && now - cache.value.at < ORIGINALS_RETENTION_CACHE_MS) return cache.value.doc;
	let doc: OriginalsRetentionDoc | null = null;
	try {
		const obj = await env.global_settings?.get(ORIGINALS_RETENTION_KEY);
		if (obj) doc = parseOriginalsRetentionDoc(await obj.json());
	} catch (error) {
		if (strict) throw new Error(`Could not read the originals retention setting: ${error instanceof Error ? error.message : String(error)}`);
		logger.warn('[Originals] Could not read the retention setting; showing the default', { error: error instanceof Error ? error.message : String(error) });
		return null;
	}
	cache.value = { at: now, doc };
	return doc;
}

export async function readOriginalsRetentionView(env: OriginalsRetentionEnv, fresh = false, now = Date.now()): Promise<OriginalsRetentionView> {
	return originalsRetentionView(await readDoc(env, fresh, now));
}

/**
 * The days the sweep uses now: the setting (read fresh), or the defaults when none is stored.
 * Throws when the setting can't be read: the sweep then stops instead of deleting by the defaults.
 */
export async function effectiveOriginalsRetention(env: OriginalsRetentionEnv, now = Date.now()): Promise<OriginalsRetention> {
	const view = originalsRetentionView(await readDoc(env, true, now, true));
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
	cache.value = { at: now, doc };
	logger.warn('[Originals] Retention changed', { actorId, retentionDays: doc.retentionDays, maxDays: doc.maxDays });
	return originalsRetentionView(doc);
}
