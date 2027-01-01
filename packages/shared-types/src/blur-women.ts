/**
 * Women blurred in videos, with a switch on the video (wiki AUN-BLUR-WOMEN; docs/features/blur-women.md).
 *
 * A video plays as it was uploaded until it was checked (owner, 2027-01-01). When the check finds a woman, a second version
 * is made with her blurred. From then on every viewer gets that one, and the clear version is given out only after the
 * viewer uses the switch on the video. This module is the one rule for which version may play; it reads only the video's
 * own record, so no playback waits on a second read.
 *
 * Nothing here applies while the `blurWomen` switch is off (feature-registry.ts).
 */
import { isMediaRev, shownR2, type MediaAccess } from './media-delivery';
import { isVideoMediaPublic } from './video-visibility';

/**
 * The switch cannot be turned on: the admin API refuses it (apps/admin-api/src/lib/feature-preconditions.ts). The
 * pull request that lifts that refusal sets this to false in the same change (a test there compares the two): a
 * server that can read neither the switch nor its kept answer must then blur (api-videos lib/blur-women.ts).
 */
export const BLUR_WOMEN_LOCKED: boolean = true;

/** A version made for the blur, in the video's own media folder beside the clear one (`<pub|priv>/<videoId>/<rev>/`). */
export interface BlurRendition {
  rev: string;
  access: MediaAccess;
}

/** `womenBlur` on the stored video, from its check on. Never in an answer: viewers get BlurView. */
export interface WomenBlur {
  /** The clear rendition (rev) that was checked */
  of: string;
  /** The content the answer is about (api-videos video-blur-answer.ts contentOf). Missing: the first file, without a Studio edit */
  source?: string;
  /** The check's answer, or what a person decided */
  result?: 'women' | 'none';
  /** The version with the women blurred. It stays when a person decides that there are none, for the way back */
  blurred?: BlurRendition;
  /** Which decision of a person the answer knows of: one that knows less never replaces it (api-videos video-blur-answer.ts) */
  decided?: number;
}

/**
 * What a viewer gets:
 *   clear    the video as it was uploaded: not checked, no woman found, or her blurred version is not made yet. No switch
 *   blurred  the women blurred; the switch on the video asks for the clear version
 *   wait     it has a blurred version that can't be given out now, as while its files are moved: nothing plays
 */
export type BlurPlay = { play: 'clear' } | { play: 'blurred'; rendition: BlurRendition } | { play: 'wait' };

/** The `blur` field of a video answer. Missing: nothing is blurred, and the player has no switch. */
export interface BlurView {
  /** `women`: show the switch */
  state: 'women';
}

type BlurVideo = Parameters<typeof shownR2>[0] & { id?: unknown; womenBlur?: unknown };

const hasBlurred = (video: { womenBlur?: unknown }): boolean => {
  const blur = video.womenBlur as Partial<WomenBlur> | null | undefined;
  return blur?.result === 'women' && !!blur.blurred;
};

/**
 * Which version plays by default. Only a blurred version that exists changes anything; then the clear one is never given out by
 * itself, whatever is wrong with the blurred one. After a new encode of the same file the blurred version goes on playing.
 */
export function blurPlay(video: BlurVideo): BlurPlay {
  if (!hasBlurred(video)) return { play: 'clear' };
  const r = (video.womenBlur as WomenBlur).blurred as Partial<BlurRendition>;
  // A real folder name, never the clear version's own, and never a public one of a video that is not public
  const usable = typeof r.rev === 'string' && isMediaRev(r.rev) && r.rev !== shownR2(video)?.rev && (r.access === 'priv' || (r.access === 'pub' && isVideoMediaPublic(video)));
  return usable ? { play: 'blurred', rendition: { rev: r.rev!, access: r.access! } } : { play: 'wait' };
}

/**
 * May the video's clear files lie in the public folder, where an address never ends? Not beside a blurred version. It goes
 * by the record alone, not by the switch: the files have to be private before the switch is turned on.
 */
export const clearMayBePublic = (video: { womenBlur?: unknown }): boolean => !hasBlurred(video);

/** The switch is offered, and its request answered, only where a version with the women blurred exists. */
export const mayShowClear = (play: BlurPlay): boolean => play.play === 'blurred';

/** What the player is told; undefined where there is no switch to show. */
export const blurView = (play: BlurPlay): BlurView | undefined => (play.play === 'blurred' ? { state: 'women' } : undefined);

/**
 * The decision of `blurPlay`, small enough for the search index (payload `womenBlur`): a list shows many videos and must not
 * read each one's record. Missing in the index: the clear version plays.
 */
export interface BlurSummary {
  play: BlurPlay;
}

export function blurSummary(video: BlurVideo): BlurSummary | undefined {
  const play = blurPlay(video);
  return play.play === 'clear' ? undefined : { play };
}
