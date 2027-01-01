/**
 * Are women blurred in videos? (Features page switch `blurWomen`, off by default; docs/features/blur-women.md.)
 *
 * Which version of a video then plays is decided in one place, lib/media/playback.ts choosePlayback, from
 * the video's own record (shared-types blur-women.ts). What hands out a file of the clear version by
 * another way asks `clearIsHidden` first.
 */
import { blurPlay, featureGate, type SwitchesEnv } from '@al-ummah/shared-types';
import { perTenant } from '@al-ummah/shared-types/per-tenant';
import { logger } from './logger';

/**
 * The last answer this isolate read, for when the switches cannot be read. A new isolate that cannot read
 * them takes the default (off): the feature off everywhere must not stop videos when the database is away.
 */
const lastKnown = perTenant(() => false);

/** At most 30 s behind the switch (feature-switch-store.ts). Never throws. */
export async function blurWomenOn(env: unknown): Promise<boolean> {
	try {
		lastKnown.value = (await featureGate((env ?? {}) as SwitchesEnv, 'blurWomen')).on;
	} catch (error) {
		logger.warn('[BlurWomen] Switch unreadable; last known value kept', { on: lastKnown.value, error: error instanceof Error ? error.message : String(error) });
	}
	return lastKnown.value;
}

/** The clear version of this video may not be handed out by itself: a viewer must use the switch on the video first. */
export const clearIsHidden = async (env: unknown, video: Parameters<typeof blurPlay>[0]): Promise<boolean> => (await blurWomenOn(env)) && blurPlay(video).play !== 'clear';
