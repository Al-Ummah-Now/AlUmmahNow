/**
 * Provider settings store (docs/media-delivery/PROVIDERS.md): one object per environment at
 * global_settings/ops/media-delivery.json, the key the legacy delivery switch used.
 *
 * - Read: a stored legacy switch ({ mode, r2Percent, assign, transcode }) is migrated in memory,
 *   so day one behaves exactly as before (normaliseMediaSettings → settingsFromLegacy).
 * - Write: provider settings (version 2) plus the legacy fields derived from them, so a Worker
 *   version that still reads the legacy shape (a rollback) plays and transcodes the same way.
 * Cached 30 s per isolate, and in the colo (lib/edge-cache.ts): every cold isolate
 * reads this beside the video record of GET /api/videos/:id and paid about a second for the R2
 * round trip (2026-12-04), so a colo that read it within the TTL answers from its copy instead.
 * A write renews the copy here; other colos see it within the TTL, as before.
 * Fresh reads (editors) skip both caches and fail if storage is unavailable.
 */
import {
	isTransientStorageError,
	legacyFromSettings,
	normaliseMediaSettings,
	settingsFromLegacy,
	settingsProblems,
	withStorageRetry,
	type DeliverySettings,
	type MediaSettings,
	type SettingsProblem,
	perTenant,
} from '@al-ummah/shared-types';
import { edgeCacheUrl, putEdgeCache, readEdgeCache } from '../edge-cache';
import { logger } from '../logger';

export const SETTINGS_KEY = 'ops/media-delivery.json';
const SETTINGS_TTL_MS = 30_000;
export const SETTINGS_TTL_SECONDS = SETTINGS_TTL_MS / 1000;
const SETTINGS_RETRY_TTL_MS = 5_000;

type SettingsEnv = { global_settings?: R2Bucket; VIDEOS_API_URL?: string };

/** The colo's copy, keyed on this API's own origin: qa, stage and production share one zone and differ in settings. None without the origin (local, tests). */
const coloUrl = (env: SettingsEnv) => (env.VIDEOS_API_URL ? edgeCacheUrl(env.VIDEOS_API_URL, `media/${SETTINGS_KEY}`) : null);

const cache = perTenant<{ expiresAt: number; value: MediaSettings } | null>(() => null);

export function clearMediaSettingsCache(): void {
	cache.value = null;
}

export class MediaSettingsError extends Error {
	constructor(readonly problems: { problem: SettingsProblem; detail?: string }[]) {
		super(`Settings refused: ${problems.map((p) => (p.detail ? `${p.problem} (${p.detail})` : p.problem)).join(', ')}`);
		this.name = 'MediaSettingsError';
	}
}

export async function readMediaSettings(env: SettingsEnv, fresh = false): Promise<MediaSettings> {
	if (!fresh && cache.value && Date.now() < cache.value.expiresAt) return cache.value.value;
	const defaults = normaliseMediaSettings(null);
	try {
		// A fresh read (admin, the health pass) asks R2, and shares what it learns
		const colo = coloUrl(env);
		const shared = !fresh && colo ? await readEdgeCache<unknown>(colo) : null;
		const value = shared !== null
			? normaliseMediaSettings(shared)
			: await withStorageRetry('get', async () => {
				const obj = await env.global_settings?.get(SETTINGS_KEY);
				return obj ? normaliseMediaSettings(await obj.json()) : defaults;
			});
		// Only an answer from R2 (or the colo's copy of one) is shared: a failed read's defaults stay this isolate's
		if (shared === null && colo) await putEdgeCache(colo, value, SETTINGS_TTL_SECONDS);
		cache.value = { expiresAt: Date.now() + SETTINGS_TTL_MS, value };
		return value;
	} catch (error) {
		// Editors must never merge a change into fallback settings.
		if (fresh) throw error;
		// Another read or save may have populated the cache during the retries.
		if (cache.value && Date.now() < cache.value.expiresAt) return cache.value.value;
		const details = { error: error instanceof Error ? error.message : String(error) };
		if (isTransientStorageError(error)) {
			const value = cache.value?.value ?? defaults;
			cache.value = { expiresAt: Date.now() + SETTINGS_RETRY_TTL_MS, value };
			logger.warn('[Media] Provider settings temporarily unavailable', details);
			return value;
		}
		cache.value = { expiresAt: Date.now() + SETTINGS_TTL_MS, value: defaults };
		logger.error('[Media] Could not read provider settings', details);
		return defaults;
	}
}

/**
 * Replace the settings with `next` (already merged by the caller), refusing anything that would
 * leave new uploads unplayable or use a provider that is off.
 */
export async function saveMediaSettings(env: SettingsEnv, next: unknown, actorId: string): Promise<MediaSettings> {
	if (!env.global_settings) throw new Error('global_settings is not bound');
	const value = normaliseMediaSettings({ ...(next as object), version: 2, updatedAt: new Date().toISOString(), updatedBy: actorId });
	const problems = settingsProblems(value);
	if (problems.length) throw new MediaSettingsError(problems);
	const legacy = legacyFromSettings(value);
	const stored = { ...value, mode: legacy.mode, r2Percent: legacy.r2Percent, assign: legacy.assign, transcode: legacy.transcode };
	await env.global_settings.put(SETTINGS_KEY, JSON.stringify(stored), { httpMetadata: { contentType: 'application/json' } });
	cache.value = { expiresAt: Date.now() + SETTINGS_TTL_MS, value };
	const colo = coloUrl(env);
	if (colo) await putEdgeCache(colo, value, SETTINGS_TTL_SECONDS);
	logger.warn('[Media] Provider settings changed', {
		actorId,
		ingest: value.ingest,
		strategy: value.playback.strategy,
		order: value.playback.order,
		enabled: Object.entries(value.providers).filter(([, p]) => p.enabled).map(([id]) => id),
	});
	return value;
}

/** Merge a partial change (top-level fields replace) and save. */
export async function updateMediaSettings(env: SettingsEnv, patch: Partial<MediaSettings>, actorId: string): Promise<MediaSettings> {
	const current = await readMediaSettings(env, true);
	return saveMediaSettings(env, { ...current, ...patch }, actorId);
}

/** The legacy switch view of the current settings (code that only knows the old shape). */
export async function readLegacyDeliverySettings(env: SettingsEnv, fresh = false): Promise<DeliverySettings> {
	return legacyFromSettings(await readMediaSettings(env, fresh));
}

/**
 * A change made in the legacy shape: playback and the R2 ingest flag are rebuilt from it; provider
 * switches, health, thumbnails and channel overrides are kept.
 */
export async function writeLegacyDeliverySettings(env: SettingsEnv, input: Partial<DeliverySettings>, actorId: string): Promise<DeliverySettings> {
	const current = await readMediaSettings(env, true);
	const migrated = settingsFromLegacy({ ...legacyFromSettings(current), ...input });
	const ingest = migrated.ingest.includes('r2') ? [...new Set([...current.ingest, 'r2' as const])] : current.ingest.filter((p) => p !== 'r2');
	const saved = await saveMediaSettings(env, { ...current, playback: migrated.playback, ingest: ingest.length ? ingest : ['bunny'] }, actorId);
	return legacyFromSettings(saved);
}
