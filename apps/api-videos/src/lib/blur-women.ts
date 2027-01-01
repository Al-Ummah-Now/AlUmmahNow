/**
 * Are women blurred in videos? (Features page switch `blurWomen`, off by default; docs/features/blur-women.md.)
 *
 * Which version of a video then plays is decided in one place, lib/media/playback.ts choosePlayback, from
 * the video's own record (shared-types blur-women.ts). What hands out a file of the clear version by
 * another way asks `clearIsHidden` first.
 */
import { blurPlay, featureGate, SWITCHES_TTL_MS, type SwitchesEnv } from '@al-ummah/shared-types';
import { perTenant } from '@al-ummah/shared-types/per-tenant';
import { logger } from './logger';

/**
 * The last answer this isolate read, for when the switches cannot be read. A new isolate that cannot read
 * them takes the default (off): the feature off everywhere must not stop videos when the database is away.
 */
const lastKnown = perTenant(() => ({ on: false, failedAt: 0 }));

/**
 * At most 30 s behind the switch (feature-switch-store.ts). Never throws. A failed read is not repeated for
 * 30 s either: while the database is away, each request would wait for it again. A list asks once and hands
 * the answer to each video (media/playback.ts readPlaybackInputs).
 */
export async function blurWomenOn(env: unknown): Promise<boolean> {
	const kept = lastKnown.value;
	if (kept.failedAt && Date.now() - kept.failedAt < SWITCHES_TTL_MS) return kept.on;
	try {
		lastKnown.value = { on: (await featureGate((env ?? {}) as SwitchesEnv, 'blurWomen')).on, failedAt: 0 };
	} catch (error) {
		lastKnown.value = { on: kept.on, failedAt: Date.now() };
		logger.warn('[BlurWomen] Switch unreadable; last known value kept', { on: kept.on, error: error instanceof Error ? error.message : String(error) });
	}
	return lastKnown.value.on;
}

/** For tests: what a new isolate does */
export function forgetBlurWomen(): void {
	lastKnown.value = { on: false, failedAt: 0 };
}

/** The clear version of this video may not be handed out by itself: a viewer must use the switch on the video first. */
export const clearIsHidden = async (env: unknown, video: Parameters<typeof blurPlay>[0]): Promise<boolean> => hidesClear(await blurWomenOn(env), video);

/** The same for many videos: `on` is read once by the caller. */
export const hidesClear = (on: boolean, video: Parameters<typeof blurPlay>[0]): boolean => on && blurPlay(video).play !== 'clear';
