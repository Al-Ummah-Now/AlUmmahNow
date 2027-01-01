/**
 * The one place that writes what is known about women in a video: the check's answer and a person's decision
 * (blur-corrections.ts saveVideoCheck and applyCase). `decided` in the record is the version of the case an answer comes
 * from, and an older one never takes the place of a newer one, however late its write lands.
 */
import type { WomenBlur } from '@al-ummah/shared-types';
import R2Repository from '../r2Repo';

export interface AnsweredVideo {
	isDeleted?: boolean;
	csamTakedown?: unknown;
	r2?: { rev?: string; previous?: { rev?: string } };
	womenBlur?: Partial<WomenBlur>;
}
export type Result = WomenBlur['result'] | null;
/** In the trash, or under a takedown: nothing may be changed now */
export const isHeld = (video: AnsweredVideo): boolean => !!video.isDeleted || !!video.csamTakedown;

/**
 * `versions`: from a check, which brings its own; without them only the answer is changed. `other`: the video is gone, or
 * the answer is about another encode. `decided`: a person decided about this content, and a check that brings no version leaves
 * the one they decided about. `older`: a newer one is there already.
 */
export async function writeAnswer(
	videos: R2Bucket,
	videoId: string,
	{ of, result, version, versions, decided }: { of: string; result: Result; version: number; versions?: Pick<WomenBlur, 'blurred'>; decided?: boolean },
): Promise<'written' | 'other' | 'held' | 'older'> {
	let end = 'other' as 'written' | 'other' | 'held' | 'older';
	await new R2Repository<AnsweredVideo>(videos).updateObject(videoId, (video) => {
		const before = video.womenBlur;
		const rev = video.r2?.rev;
		// A late check of the encode before is worth nothing once the record is about this one
		const known = versions ? of === rev || (of === video.r2?.previous?.rev && before?.of !== rev) : before?.of === of;
		end = isHeld(video) ? 'held' : !known ? 'other' : (before?.decided ?? 0) > version ? 'older' : 'written';
		if (end !== 'written') return false;
		const { result: _result, decided: _decided, ...kept } = before ?? {};
		const next = { ...(versions ? { of, ...(decided && before?.blurred ? { blurred: before.blurred } : {}), ...versions } : kept), ...(result ? { result } : {}), ...(version ? { decided: version } : {}) };
		if (JSON.stringify(next) === JSON.stringify(before)) return false;
		video.womenBlur = next;
		return undefined;
	});
	return end;
}
