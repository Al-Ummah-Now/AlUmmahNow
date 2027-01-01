/**
 * Are women blurred in videos? (Features page switch `blurWomen`, off by default; docs/features/blur-women.md.)
 *
 * Which version of a video then plays is decided in one place, lib/media/playback.ts choosePlayback, from
 * the video's own record (shared-types blur-women.ts). What hands out a file of the clear version by
 * another way asks `clearIsHidden` first.
 */
import { BLUR_WOMEN_LOCKED, blurPlay, featureGate, SWITCHES_TTL_MS, type SwitchesEnv } from '@al-ummah/shared-types';
import { perTenant } from '@al-ummah/shared-types/per-tenant';
import { logger } from './logger';

/**
 * The last answer any isolate read, outside the database: for a new isolate that cannot read the switch.
 * Once the feature is on, that doubt must blur. While it has never been on there is no such object, and
 * the database being away must not stop videos.
 */
export const BLUR_WOMEN_KEPT_KEY = 'ops/blur-women.json';

type KeptEnv = { global_settings?: R2Bucket };
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

async function keepAnswer(env: KeptEnv, on: boolean): Promise<void> {
	try {
		await env.global_settings?.put(BLUR_WOMEN_KEPT_KEY, JSON.stringify({ on }), { httpMetadata: { contentType: 'application/json' } });
	} catch (error) {
		logger.warn('[BlurWomen] Could not keep the answer for when the database is away', { on, error: message(error) });
	}
}

/** Throws when it cannot be read. No object: the feature was never on. */
async function keptAnswer(env: KeptEnv): Promise<boolean> {
	const kept = await env.global_settings?.get(BLUR_WOMEN_KEPT_KEY);
	return kept ? ((await kept.json()) as { on?: unknown }).on !== false : false;
}

/** The isolate that saw "on" may be gone when the feature is turned off: whoever reads "off" first corrects the object. */
async function correctKept(env: KeptEnv): Promise<void> {
	if (await keptAnswer(env).catch(() => false)) await keepAnswer(env, false);
}

/**
 * The reader of the switch. `locked`: nobody can turn the feature on yet, so when neither the database nor
 * the kept answer can be read it is off, and there is no kept answer to correct. Unlocked, that doubt blurs.
 */
export function blurSwitchReader(locked: boolean) {
	/** `on`: what the database said last, undefined until it has. `away`: the answer while it does not answer, never kept as read. */
	const state = perTenant<{ on?: boolean; away?: { on: boolean; at: number } }>(() => ({}));
	return {
		async on(env: unknown): Promise<boolean> {
			const e = (env ?? {}) as SwitchesEnv & KeptEnv;
			const before = state.value;
			if (before.away && Date.now() - before.away.at < SWITCHES_TTL_MS) return before.away.on;
			try {
				const { on } = await featureGate(e, 'blurWomen');
				state.value = { on };
				// Written when it changes: never while the feature has not been used, once per isolate while it is on
				if (on !== (before.on ?? false)) await keepAnswer(e, on);
				// Waited for, once per isolate: a Worker may stop what the answer did not wait for
				else if (!locked && before.on === undefined) await correctKept(e);
				return on;
			} catch (error) {
				const on = before.on ?? (await keptAnswer(e).catch(() => !locked));
				state.value = { ...before, away: { on, at: Date.now() } };
				logger.warn('[BlurWomen] Switch unreadable; the last known answer applies', { on, read: before.on !== undefined, error: message(error) });
				return on;
			}
		},
		/** For tests: what a new isolate does */
		forget(): void {
			state.value = {};
		},
	};
}

const reader = blurSwitchReader(BLUR_WOMEN_LOCKED);

/**
 * At most 30 s behind the switch (feature-switch-store.ts). Never throws. A failed read is not repeated for
 * 30 s either: while the database is away, each request would wait for it again. A list asks once and hands
 * the answer to each video (media/playback.ts readPlaybackInputs).
 */
export const blurWomenOn = (env: unknown): Promise<boolean> => reader.on(env);
export const forgetBlurWomen = (): void => reader.forget();

/** The clear version of this video may not be handed out by itself: a viewer must use the switch on the video first. */
export const clearIsHidden = async (env: unknown, video: Parameters<typeof blurPlay>[0]): Promise<boolean> => hidesClear(await blurWomenOn(env), video);

/** The same for many videos: `on` is read once by the caller. */
export const hidesClear = (on: boolean, video: Parameters<typeof blurPlay>[0]): boolean => on && blurPlay(video).play !== 'clear';
