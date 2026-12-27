/** The admin's setting for long videos on several containers (shared-types long-videos.ts), cached per isolate. */
import { LONG_VIDEOS_CACHE_MS, LONG_VIDEOS_KEY, longVideosView, parseLongVideosDoc, perTenant, type LongVideos } from '@al-ummah/shared-types';
import { errorText, log, type Env } from './env';

const cache = perTenant<{ at: number; value: LongVideos } | null>(() => null);

export function clearLongVideosCache(): void {
	cache.value = null;
}

/** Off when the setting is there and cannot be read: one container always works. */
export async function readLongVideos(env: Pick<Env, 'GLOBAL_SETTINGS'>, now = Date.now()): Promise<LongVideos> {
	if (cache.value && now - cache.value.at < LONG_VIDEOS_CACHE_MS) return cache.value.value;
	let value: LongVideos;
	try {
		const stored = await env.GLOBAL_SETTINGS?.get(LONG_VIDEOS_KEY);
		const { enabled, maxMachines } = longVideosView(stored ? parseLongVideosDoc(await stored.json()) : null);
		value = { enabled, maxMachines };
	} catch (error) {
		log.warn('[Split] Could not read the long videos setting; one container per video for now', { error: errorText(error) });
		value = { enabled: false, maxMachines: 1 };
	}
	cache.value = { at: now, value };
	return value;
}
