/**
 * Content flags in api-videos (wiki E20 §5.4, §5.5). They act only while the `ageRules` switch is on.
 */
import { applyContentFlags, effectiveCommentSetting, featureGate, hasContentFlagInput, isMadeForKids, isMarkedForKids, loadVideoCategories, setKidsRulesOn, type ContentFlagFields, type ContentFlagInput, type ContentFlagProblem, type SearchDb } from '@al-ummah/shared-types';
import type { Context } from 'hono';
import { apiError } from './api-error';
import { getCommentSettings, type CommentSettings } from './comments';
import { featureOff } from './features/off';
import { logger } from './logger';
import { commentApprovalRequired } from './platform/limits';
import R2Repository from './r2Repo';

/**
 * Whether `ageRestricted` may be set. Off until E20-B4 keeps an age-restricted video's media from everyone but
 * signed-in 18+ accounts on every read path: until then asking for it is 404 feature_off, whatever the switch says.
 */
export const AGE_RESTRICTION_ENFORCED: boolean = false;

/** Which categories are for kids is in the list there; a request has loaded it already, a cron has not. */
const searchDb = (env: unknown) => (env as { SEARCH_DB?: SearchDb } | null)?.SEARCH_DB;

/** Whether the age rules are on. Throws when the switches can't be read. */
export async function ageRulesOn(env: unknown): Promise<boolean> {
	return (await featureGate(env as never, 'ageRules')).on;
}

/**
 * Whether this video's made-for-kids rules apply. Only a flagged video reads the switch, and an unreadable
 * switch means yes: the rules only take things away (comments, history, notifications).
 */
export async function kidsRulesApply(env: unknown, video: ContentFlagFields | null | undefined): Promise<boolean> {
	await loadVideoCategories(searchDb(env));
	if (!isMadeForKids(video)) return false;
	try {
		return await ageRulesOn(env);
	} catch (error) {
		logger.warn('[ContentFlags] Switch unreadable; made-for-kids rules kept on', { error: error instanceof Error ? error.message : String(error) });
		return true;
	}
}

/**
 * Keeps this isolate's copy of the switch current, for the views that are built without waiting (hasKidsProtections).
 * The switches are read at most once every 30 s; unreadable means on, as everywhere here.
 */
export async function loadKidsRules(env: unknown): Promise<boolean> {
	const on = await ageRulesOn(env).catch(() => true);
	setKidsRulesOn(on);
	return on;
}

/** Whether something that is stored or sent for this video has the made-for-kids protections: see hasKidsProtections. */
export async function kidsProtectionsApply(env: unknown, video: ContentFlagFields | null | undefined): Promise<boolean> {
	return isMarkedForKids(video) || (await kidsRulesApply(env, video));
}

/** The same by id, for a write that doesn't read the video otherwise: it is read only while the rules are on. */
export async function kidsVideo(env: { videos: R2Bucket } & object, videoId: string): Promise<boolean> {
	if (!(await ageRulesOn(env).catch(() => true))) return false;
	await loadVideoCategories(searchDb(env));
	return isMadeForKids(await new R2Repository<ContentFlagFields>(env.videos).getObject(videoId));
}

/** The video's comment setting as it applies: off on a video made for kids, held while the site has every comment wait. */
export async function commentSettingsOf(env: unknown, video: (ContentFlagFields & { commentSettings?: unknown }) | null | undefined): Promise<CommentSettings> {
	if (await kidsRulesApply(env, video)) return 'off';
	const own = getCommentSettings(video);
	return own === 'on' ? effectiveCommentSetting(own, await commentApprovalRequired(env)) : own;
}

/**
 * Video views as a viewer gets them: `commentSettings` is what applies while every comment waits for approval.
 * Answers a creator edits from keep the channel's own setting and don't come through here.
 */
export async function withEffectiveComments<T extends { commentSettings?: string }>(env: unknown, views: T[]): Promise<T[]> {
	if (!views.some((view) => view.commentSettings === 'on') || !(await commentApprovalRequired(env))) return views;
	return views.map((view) => (view.commentSettings ? { ...view, commentSettings: effectiveCommentSetting(view.commentSettings, true) } : view));
}

/**
 * The refusal of a request that sets flags: the switch is off (404 feature_off; unreadable: 503), or the
 * flags are not allowed on this video. Null when it may go on; `video` is not changed.
 */
export async function contentFlagRefusal(c: Context, input: ContentFlagInput, video: ContentFlagFields = {}): Promise<Response | null> {
	if (!hasContentFlagInput(input)) return null;
	let on: boolean;
	try {
		on = await ageRulesOn(c.env);
	} catch {
		return apiError(c, 503, 'service_unavailable');
	}
	if (!on || (input.ageRestricted !== undefined && !AGE_RESTRICTION_ENFORCED)) return featureOff(c, 'ageRules');
	const problem = applyContentFlags({ ...video }, input);
	return problem ? contentFlagProblem(c, problem) : null;
}

export const contentFlagProblem = (c: Context, problem: ContentFlagProblem): Response => apiError(c, problem === 'age_restricted_locked' ? 403 : 400, problem);
