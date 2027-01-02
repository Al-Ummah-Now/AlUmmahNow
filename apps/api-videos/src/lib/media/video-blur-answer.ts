/**
 * The one place that writes what is known about women in a video: the check's answer and a person's decision
 * (blur-corrections.ts saveVideoCheck and applyCase). `decided` in the record is the version of the case an answer comes
 * from, and an older one never takes the place of a newer one, however late its write lands.
 */
import { editedMediaOf, type RetiredR2Rendition, type WomenBlur } from '@al-ummah/shared-types';
import R2Repository from '../r2Repo';
import { retireBlurred } from './r2-delivery';

export interface AnsweredVideo {
	isDeleted?: boolean;
	csamTakedown?: unknown;
	uploadRound?: number;
	/** Counts files that came again without an upload round of their own (r2-delivery.ts otherFile) */
	blurFile?: number;
	studioMedia?: NonNullable<Parameters<typeof editedMediaOf>[0]>['studioMedia'];
	r2?: { rev?: string; previous?: { rev?: string }; retired?: RetiredR2Rendition[] };
	womenBlur?: Partial<WomenBlur>;
}
export type Result = WomenBlur['result'] | null;
/** In the trash, or under a takedown: nothing may be changed now */
export const isHeld = (video: AnsweredVideo): boolean => !!video.isDeleted || !!video.csamTakedown;

/** The content: the uploaded file (a new encode of it keeps its round, uploads/placeholder.ts; one that came again has a count), and the Studio edit that is played instead */
export const contentOf = (video: AnsweredVideo): string => [`${video.uploadRound ?? 0}${video.blurFile ? `.${video.blurFile}` : ''}`, editedMediaOf(video)].filter(Boolean).join(':');
const FIRST_FILE = contentOf({});

/**
 * `versions`: from a check, which brings its own; without them only the answer is changed. `other`: the video is gone, or
 * the answer is about another encode. `older`: a newer one is there already.
 *
 * A check that brings no version, or that failed, leaves the one that the same content has: its women stay blurred. It goes
 * when the check says that there are none, unless a person decided otherwise (`decided`), and with another file or Studio edit.
 * `drop`: the version that goes, as the marks it was made of were taken back.
 */
export async function writeAnswer(
	videos: R2Bucket,
	videoId: string,
	{ of, result: answered, version, versions, decided, drop }: { of: string; result: Result | 'as it is'; version: number; versions?: Pick<WomenBlur, 'blurred'>; decided?: boolean; drop?: string | null },
): Promise<'written' | 'other' | 'held' | 'older'> {
	let end = 'other' as 'written' | 'other' | 'held' | 'older';
	await new R2Repository<AnsweredVideo>(videos).updateObject(videoId, (video) => {
		const before = video.womenBlur;
		const rev = video.r2?.rev;
		const result = answered === 'as it is' ? (before?.result ?? null) : answered;
		// Without versions it is a person's: of a video that no check answered too
		// A late check of the encode before is worth nothing once the record is about this one
		const known = versions ? of === rev || (of === video.r2?.previous?.rev && before?.of !== rev) : before ? before.of === of : of === rev;
		end = isHeld(video) ? 'held' : !known ? 'other' : (before?.decided ?? 0) > version ? 'older' : 'written';
		if (end !== 'written') return false;
		// No answer never takes a blurred version away, nor the answer of a check that knew of this decision
		const dropped = !!drop && before?.blurred?.rev === drop;
		if (!versions && !result && !dropped && (!before || (before.result === 'women' && before.blurred) || before.decided === version)) return false;
		const { result: _result, decided: _decided, ...rest } = before ?? {};
		const { blurred: _blurred, ...bare } = rest;
		const kept = dropped ? bare : rest;
		const content = contentOf(video);
		const stays = before?.blurred && (before.source ?? FIRST_FILE) === content && (decided || result !== 'none') ? before : undefined;
		// Told once more: the record knows where its files are by now
		const brought = versions?.blurred && versions.blurred.rev === stays?.blurred?.rev ? undefined : versions?.blurred;
		const blurred = brought ?? stays?.blurred;
		const answer = result ?? (versions && stays?.result === 'women' ? 'women' : null);
		const next = {
			...(versions || !before ? { of, ...(content === FIRST_FILE ? {} : { source: content }), ...(blurred ? { blurred } : {}) } : kept),
			...(answer ? { result: answer } : {}), ...(version ? { decided: version } : {}),
		};
		if (JSON.stringify(next) === JSON.stringify(before)) return false;
		video.womenBlur = next;
		if (before?.blurred?.rev !== video.womenBlur.blurred?.rev) retireBlurred(video, before?.blurred);
		return undefined;
	});
	return end;
}
