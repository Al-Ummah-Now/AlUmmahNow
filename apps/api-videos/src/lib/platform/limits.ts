/**
 * Platform limits an admin sets (#1430; shared-types platform-limits.ts): rate limits under the
 * deployed Workers Rate Limiting bindings, and the community image/GIF size limits. Both live in R2
 * global_settings and are read with a 30 s per-isolate cache (no storage read per request).
 * Written only through admin-api (audited), via /internal/platform-limits.
 */
import {
	COMMUNITY_UPLOAD_LIMITS_KEY,
	communityUploadLimitsOf,
	communityUploadLimitsView,
	communityUploadSizesProblem,
	EDGE_RATE_LIMITS_KEY,
	edgeRateLimitsProblem,
	edgeRateLimitsView,
	normaliseEdgeRateLimits,
	parseCommunityUploadLimitsDoc,
	PLATFORM_LIMITS_CACHE_MS,
	type CommunityUploadLimits,
	type CommunityUploadLimitsDoc,
	type CommunityUploadLimitsView,
	type EdgeRateLimitsDoc,
	type EdgeRateLimitsView,
} from '@al-ummah/shared-types';
import { logger } from '../logger';

export type PlatformLimitsEnv = { global_settings?: R2Bucket };

type Cached<T> = { at: number; value: T } | null;
let rateCache: Cached<EdgeRateLimitsDoc | null> = null;
let communityCache: Cached<CommunityUploadLimitsDoc | null> = null;

export function clearPlatformLimitsCache(): void {
	rateCache = null;
	communityCache = null;
}

export class PlatformLimitsError extends Error {
	constructor(readonly code: string, readonly field: string) {
		super(`Platform limit refused: ${code} (${field})`);
		this.name = 'PlatformLimitsError';
	}
}

async function readJson(env: PlatformLimitsEnv, key: string): Promise<unknown | null> {
	try {
		const obj = await env.global_settings?.get(key);
		return obj ? await obj.json() : null;
	} catch (error) {
		logger.warn('[PlatformLimits] Could not read a setting; using the default', { key, error: error instanceof Error ? error.message : String(error) });
		return null;
	}
}

async function rateDoc(env: PlatformLimitsEnv, fresh: boolean, now: number): Promise<EdgeRateLimitsDoc | null> {
	if (!fresh && rateCache && now - rateCache.at < PLATFORM_LIMITS_CACHE_MS) return rateCache.value;
	const raw = (await readJson(env, EDGE_RATE_LIMITS_KEY)) as Partial<EdgeRateLimitsDoc> | null;
	const value: EdgeRateLimitsDoc | null = raw && typeof raw === 'object'
		? { limits: normaliseEdgeRateLimits(raw.limits), updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null, updatedBy: typeof raw.updatedBy === 'string' ? raw.updatedBy : null }
		: null;
	rateCache = { at: now, value };
	return value;
}

async function communityDoc(env: PlatformLimitsEnv, fresh: boolean, now: number): Promise<CommunityUploadLimitsDoc | null> {
	if (!fresh && communityCache && now - communityCache.at < PLATFORM_LIMITS_CACHE_MS) return communityCache.value;
	const value = parseCommunityUploadLimitsDoc(await readJson(env, COMMUNITY_UPLOAD_LIMITS_KEY));
	communityCache = { at: now, value };
	return value;
}

export async function readEdgeRateLimitsView(env: PlatformLimitsEnv, fresh = false, now = Date.now()): Promise<EdgeRateLimitsView> {
	return edgeRateLimitsView(await rateDoc(env, fresh, now));
}

/** The admin's per-minute value for one binding, or undefined (the binding's own limit applies). */
export async function edgeRateLimitSetting(env: PlatformLimitsEnv, name: string, now = Date.now()): Promise<number | undefined> {
	const doc = await rateDoc(env, false, now);
	return (doc?.limits as Record<string, number> | undefined)?.[name];
}

export async function saveEdgeRateLimits(env: PlatformLimitsEnv, limits: unknown, actorId: string, now = Date.now()): Promise<EdgeRateLimitsView> {
	if (!env.global_settings) throw new Error('global_settings is not bound');
	const problem = edgeRateLimitsProblem(limits);
	if (problem) throw new PlatformLimitsError(problem.problem, problem.name);
	const doc: EdgeRateLimitsDoc = { limits: normaliseEdgeRateLimits(limits), updatedAt: new Date(now).toISOString(), updatedBy: actorId };
	await env.global_settings.put(EDGE_RATE_LIMITS_KEY, JSON.stringify(doc), { httpMetadata: { contentType: 'application/json' } });
	rateCache = { at: now, value: doc };
	logger.warn('[PlatformLimits] Rate limits changed', { actorId, limits: doc.limits });
	return edgeRateLimitsView(doc);
}

export async function readCommunityUploadLimitsView(env: PlatformLimitsEnv, fresh = false, now = Date.now()): Promise<CommunityUploadLimitsView> {
	return communityUploadLimitsView(await communityDoc(env, fresh, now));
}

/** The byte limits the community upload endpoints enforce now. */
export async function communityUploadLimitsNow(env: PlatformLimitsEnv, now = Date.now()): Promise<CommunityUploadLimits> {
	return communityUploadLimitsOf(await communityDoc(env, false, now));
}

export async function saveCommunityUploadLimits(env: PlatformLimitsEnv, value: { imageMb?: unknown; gifMb?: unknown }, actorId: string, now = Date.now()): Promise<CommunityUploadLimitsView> {
	if (!env.global_settings) throw new Error('global_settings is not bound');
	const problem = communityUploadSizesProblem(value);
	if (problem) throw new PlatformLimitsError('out_of_range', problem.field);
	const doc: CommunityUploadLimitsDoc = { imageMb: value.imageMb as number, gifMb: value.gifMb as number, updatedAt: new Date(now).toISOString(), updatedBy: actorId };
	await env.global_settings.put(COMMUNITY_UPLOAD_LIMITS_KEY, JSON.stringify(doc), { httpMetadata: { contentType: 'application/json' } });
	communityCache = { at: now, value: doc };
	logger.warn('[PlatformLimits] Community upload limits changed', { actorId, imageMb: doc.imageMb, gifMb: doc.gifMb });
	return communityUploadLimitsView(doc);
}
