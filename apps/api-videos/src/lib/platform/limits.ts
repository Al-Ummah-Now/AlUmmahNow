/**
 * Platform limits an admin sets (#1430; shared-types platform-limits.ts): rate limits under the
 * deployed Workers Rate Limiting bindings, and the community image/GIF size limits. Both live in R2
 * global_settings and are read with a 30 s per-isolate cache (no storage read per request).
 * Written only through admin-api (audited), via /internal/platform-limits.
 *
 * A failed storage read is never cached: the request in hand uses the defaults (the bindings' own limits,
 * the default sizes) and the next one reads again. A fresh read (admin-api's GETs and the merge before a
 * save) throws PlatformLimitsReadError instead, so admin-api fails closed rather than saving a change on
 * top of the defaults and wiping the stored values.
 *
 * The comment approval switch has no safe default to fall back to: when it can't be read, comments wait
 * for approval (commentApprovalRequired), so none is lost and none is shown that should have waited.
 */
import {
	COLLABORATOR_LIMIT_KEY,
	collaboratorLimitView,
	COMMENT_APPROVAL_KEY,
	commentApprovalView,
	COMMUNITY_UPLOAD_LIMITS_KEY,
	communityUploadLimitsOf,
	communityUploadLimitsView,
	communityUploadSizesProblem,
	EDGE_RATE_LIMITS_KEY,
	isCollaboratorLimit,
	edgeRateLimitsProblem,
	edgeRateLimitsView,
	normaliseEdgeRateLimits,
	parseCollaboratorLimitDoc,
	parseCommentApprovalDoc,
	parseCommunityUploadLimitsDoc,
	PLATFORM_LIMITS_CACHE_MS,
	type CollaboratorLimitDoc,
	type CollaboratorLimitView,
	type CommentApprovalDoc,
	type CommentApprovalView,
	type CommunityUploadLimits,
	type CommunityUploadLimitsDoc,
	type CommunityUploadLimitsView,
	type EdgeRateLimitsDoc,
	type EdgeRateLimitsView,
	perTenant,
} from '@al-ummah/shared-types';
import { logger } from '../logger';

export type PlatformLimitsEnv = { global_settings?: R2Bucket };

type Cached<T> = { at: number; value: T } | null;
const rateCache = perTenant<Cached<EdgeRateLimitsDoc | null>>(() => null);
const communityCache = perTenant<Cached<CommunityUploadLimitsDoc | null>>(() => null);
const collaboratorCache = perTenant<Cached<CollaboratorLimitDoc | null>>(() => null);
const approvalCache = perTenant<Cached<CommentApprovalDoc | null>>(() => null);

export function clearPlatformLimitsCache(): void {
	rateCache.value = null;
	communityCache.value = null;
	collaboratorCache.value = null;
	approvalCache.value = null;
}

export class PlatformLimitsError extends Error {
	constructor(readonly code: string, readonly field: string) {
		super(`Platform limit refused: ${code} (${field})`);
		this.name = 'PlatformLimitsError';
	}
}

/** Storage could not be read (a fresh read only; cached reads use the defaults for that request). */
export class PlatformLimitsReadError extends Error {
	constructor(readonly key: string, cause: unknown) {
		super(`Platform limits could not be read (${key}): ${cause instanceof Error ? cause.message : String(cause)}`);
		this.name = 'PlatformLimitsReadError';
	}
}

const READ_FAILED = Symbol('read failed');

async function readJson(env: PlatformLimitsEnv, key: string, fresh: boolean): Promise<unknown | null | typeof READ_FAILED> {
	try {
		const obj = await env.global_settings?.get(key);
		return obj ? await obj.json() : null;
	} catch (error) {
		if (fresh) throw new PlatformLimitsReadError(key, error);
		logger.warn('[PlatformLimits] Could not read a setting; using the default for this request', { key, error: error instanceof Error ? error.message : String(error) });
		return READ_FAILED;
	}
}

async function rateDoc(env: PlatformLimitsEnv, fresh: boolean, now: number): Promise<EdgeRateLimitsDoc | null> {
	if (!fresh && rateCache.value && now - rateCache.value.at < PLATFORM_LIMITS_CACHE_MS) return rateCache.value.value;
	const read = await readJson(env, EDGE_RATE_LIMITS_KEY, fresh);
	if (read === READ_FAILED) return null;
	const raw = read as Partial<EdgeRateLimitsDoc> | null;
	const value: EdgeRateLimitsDoc | null = raw && typeof raw === 'object'
		? { limits: normaliseEdgeRateLimits(raw.limits), updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null, updatedBy: typeof raw.updatedBy === 'string' ? raw.updatedBy : null }
		: null;
	rateCache.value = { at: now, value };
	return value;
}

async function communityDoc(env: PlatformLimitsEnv, fresh: boolean, now: number): Promise<CommunityUploadLimitsDoc | null> {
	if (!fresh && communityCache.value && now - communityCache.value.at < PLATFORM_LIMITS_CACHE_MS) return communityCache.value.value;
	const read = await readJson(env, COMMUNITY_UPLOAD_LIMITS_KEY, fresh);
	if (read === READ_FAILED) return null;
	const value = parseCommunityUploadLimitsDoc(read);
	communityCache.value = { at: now, value };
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
	rateCache.value = { at: now, value: doc };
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
	communityCache.value = { at: now, value: doc };
	logger.warn('[PlatformLimits] Community upload limits changed', { actorId, imageMb: doc.imageMb, gifMb: doc.gifMb });
	return communityUploadLimitsView(doc);
}

async function collaboratorDoc(env: PlatformLimitsEnv, fresh: boolean, now: number): Promise<CollaboratorLimitDoc | null> {
	if (!fresh && collaboratorCache.value && now - collaboratorCache.value.at < PLATFORM_LIMITS_CACHE_MS) return collaboratorCache.value.value;
	const read = await readJson(env, COLLABORATOR_LIMIT_KEY, fresh);
	if (read === READ_FAILED) return null;
	const value = parseCollaboratorLimitDoc(read);
	collaboratorCache.value = { at: now, value };
	return value;
}

export async function readCollaboratorLimitView(env: PlatformLimitsEnv, fresh = false, now = Date.now()): Promise<CollaboratorLimitView> {
	return collaboratorLimitView(await collaboratorDoc(env, fresh, now));
}

/** Collaborators one video can have now, waiting invitations included. */
export async function maxCollaborators(env: object, now = Date.now()): Promise<number> {
	return (await readCollaboratorLimitView(env as PlatformLimitsEnv, false, now)).max;
}

export async function saveCollaboratorLimit(env: PlatformLimitsEnv, max: unknown, actorId: string, now = Date.now()): Promise<CollaboratorLimitView> {
	if (!env.global_settings) throw new Error('global_settings is not bound');
	if (!isCollaboratorLimit(max)) throw new PlatformLimitsError('out_of_range', 'max');
	const doc: CollaboratorLimitDoc = { max, updatedAt: new Date(now).toISOString(), updatedBy: actorId };
	await env.global_settings.put(COLLABORATOR_LIMIT_KEY, JSON.stringify(doc), { httpMetadata: { contentType: 'application/json' } });
	collaboratorCache.value = { at: now, value: doc };
	logger.warn('[PlatformLimits] Collaborator limit changed', { actorId, max });
	return collaboratorLimitView(doc);
}

/** The stored switch (null: never set). Throws when it can't be read or isn't one. */
async function readApprovalDoc(env: PlatformLimitsEnv): Promise<CommentApprovalDoc | null> {
	if (!env.global_settings) throw new Error('global_settings is not bound');
	const object = await env.global_settings.get(COMMENT_APPROVAL_KEY);
	if (!object) return null;
	const doc = parseCommentApprovalDoc(await object.json());
	if (!doc) throw new Error('The stored value is not a comment approval setting');
	return doc;
}

/** For the admin page: always read again; throws PlatformLimitsReadError when it can't be. */
export async function readCommentApprovalView(env: PlatformLimitsEnv, now = Date.now()): Promise<CommentApprovalView> {
	try {
		const doc = await readApprovalDoc(env);
		approvalCache.value = { at: now, value: doc };
		return commentApprovalView(doc);
	} catch (error) {
		throw new PlatformLimitsReadError(COMMENT_APPROVAL_KEY, error);
	}
}

/**
 * Whether every new comment waits for its channel's approval now. Never throws: a switch that can't be read
 * counts as on (nothing is cached, so the next comment reads it again).
 */
export async function commentApprovalRequired(env: unknown, now = Date.now()): Promise<boolean> {
	if (approvalCache.value && now - approvalCache.value.at < PLATFORM_LIMITS_CACHE_MS) return approvalCache.value.value?.required ?? false;
	try {
		const doc = await readApprovalDoc((env ?? {}) as PlatformLimitsEnv);
		approvalCache.value = { at: now, value: doc };
		return doc?.required ?? false;
	} catch (error) {
		logger.warn('[PlatformLimits] Could not read the comment approval switch; new comments wait for approval', { error: error instanceof Error ? error.message : String(error) });
		return true;
	}
}

export async function saveCommentApproval(env: PlatformLimitsEnv, required: unknown, actorId: string, now = Date.now()): Promise<CommentApprovalView> {
	if (!env.global_settings) throw new Error('global_settings is not bound');
	if (typeof required !== 'boolean') throw new PlatformLimitsError('not_a_boolean', 'required');
	const doc: CommentApprovalDoc = { required, updatedAt: new Date(now).toISOString(), updatedBy: actorId };
	await env.global_settings.put(COMMENT_APPROVAL_KEY, JSON.stringify(doc), { httpMetadata: { contentType: 'application/json' } });
	approvalCache.value = { at: now, value: doc };
	logger.warn('[PlatformLimits] Comment approval changed', { actorId, required });
	return commentApprovalView(doc);
}
