/**
 * Women blurred in videos, with a switch on the video (wiki AUN-BLUR-WOMEN; docs/features/blur-women.md).
 *
 * A video is checked once. When it shows a woman, a second version is made with her blurred, and that
 * is what every viewer gets; the clear version is given out only after the viewer uses the switch on
 * the video. Until the check ends the whole picture is blurred (`veil`). This module is the one rule
 * for which version may play; it reads only the video's own record, so no playback waits on a second read.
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
  /** The clear rendition it was made from */
  of?: string;
  /**
   * The separate sound tracks it was made with: `of` names the clear version's master that had them (audioPackage.master).
   * Without `trackIds` they could not be added. Its own master with them is BLUR_AUDIO_MASTER
   */
  audio?: { of: string; trackIds?: string[] };
  /** It is being copied to the other folder (api-videos r2-delivery.ts moveMedia), as R2Rendition.moving */
  moving?: { to: MediaAccess; jobId: string; at: string };
}

/** The master of a blurred version that names its separate sound tracks; `master.m3u8` beside it has the video's own sound alone. */
export const BLUR_AUDIO_MASTER = 'master_a1.m3u8';

/** `womenBlur` on the stored video. Never in an answer: viewers get BlurView. */
export interface WomenBlur {
  /** The clear rendition (rev) all of this belongs to. After another file or encode only its blurred versions count. */
  of: string;
  /** The whole picture blurred: what plays until the check ends, and when it fails */
  veil?: BlurRendition;
  /** The check's answer; missing while it runs, waits or has failed */
  result?: 'women' | 'none';
  /** Only the women blurred (result 'women') */
  blurred?: BlurRendition;
  /** Which decision of a person the answer knows of: one that knows less never replaces it (api-videos video-blur-answer.ts) */
  decided?: number;
}

/** The blurred versions on the record. Like `r2`, they lie in the folder that fits the video's visibility (api-videos r2-delivery.ts moves them). */
export function blurRenditions(video: { womenBlur?: unknown }): BlurRendition[] {
  const blur = video.womenBlur as Partial<WomenBlur> | null | undefined;
  return [blur?.veil, blur?.blurred].filter((r): r is BlurRendition => !!r && typeof r === 'object' && typeof r.rev === 'string' && isMediaRev(r.rev));
}

/**
 * What a viewer gets:
 *   clear    the check found no woman: as if the feature did not exist, no switch
 *   blurred  only women blurred; the switch on the video asks for the clear version
 *   veil     the whole picture blurred, the check has not ended; no switch
 *   wait     not even the veil is there: nothing may play yet
 */
export type BlurPlay = { play: 'clear' } | { play: 'blurred' | 'veil'; rendition: BlurRendition } | { play: 'wait' };

/** The `blur` field of a video answer. Missing: nothing is blurred, and the player has no switch. */
export interface BlurView {
  /** `women`: show the switch. `all`: the whole picture is blurred until the check ends, no switch. */
  state: 'women' | 'all';
}

type BlurVideo = Parameters<typeof shownR2>[0] & { id?: unknown; womenBlur?: unknown };

/** A version that may be served: a real folder name, never the clear version's own, and never a public one for a video that is not public. */
function usable(value: unknown, clearRev: string, isPublic: boolean): BlurRendition | null {
  const r = value as Partial<BlurRendition> | null | undefined;
  if (!r || typeof r !== 'object' || typeof r.rev !== 'string' || !isMediaRev(r.rev) || r.rev === clearRev) return null;
  if (r.access !== 'priv' && !(r.access === 'pub' && isPublic)) return null;
  return { rev: r.rev, access: r.access };
}

/**
 * Which version plays by default. Every doubt is answered with more blur, never with less: a missing
 * version or a damaged record never plays the clear one. After a new encode of the same file, the blurred
 * version of the one before goes on playing until the new one has its own (after another file or an edit api-videos takes it
 * off the record, and nothing plays until then); "no woman" said about the one
 * before does not count, as nobody has looked at the new one: such a video plays only the whole-picture blur, and
 * nothing without one.
 */
export function blurPlay(video: BlurVideo): BlurPlay {
  const shown = shownR2(video);
  if (!shown) return { play: 'wait' };
  const blur = video.womenBlur as Partial<WomenBlur> | null | undefined;
  if (!blur || typeof blur !== 'object' || typeof blur.of !== 'string' || !isMediaRev(blur.of)) return { play: 'wait' };
  if (blur.result === 'none' && blur.of === shown.rev) return { play: 'clear' };
  const isPublic = isVideoMediaPublic(video);
  const blurred = blur.result === 'women' ? usable(blur.blurred, shown.rev, isPublic) : null;
  if (blurred) return { play: 'blurred', rendition: blurred };
  const veil = usable(blur.veil, shown.rev, isPublic);
  return veil ? { play: 'veil', rendition: veil } : { play: 'wait' };
}

/**
 * May the files of this clear version lie in the public folder, where an address never ends? Once a video has a
 * record of a check, only the version in which the check found no woman. A new encode nobody has looked at yet is
 * not that one. It goes by the record alone, not by the switch: the files have to be private before the switch is
 * turned on, and a video without a record is as it always was.
 */
export function clearMayBePublic(video: { womenBlur?: unknown }, rev: string): boolean {
  if (video.womenBlur === undefined || video.womenBlur === null) return true;
  const blur = video.womenBlur as Partial<WomenBlur>;
  return blur.result === 'none' && blur.of === rev;
}

/** The switch is offered, and its request answered, only where a version with the women blurred exists. */
export const mayShowClear = (play: BlurPlay): boolean => play.play === 'blurred';

/** What the player is told; undefined where nothing is blurred. */
export function blurView(play: BlurPlay): BlurView | undefined {
  if (play.play === 'clear') return undefined;
  return { state: play.play === 'blurred' ? 'women' : 'all' };
}

/**
 * The decision of `blurPlay` beside the clear version it is about, small enough for the search index (payload
 * `womenBlur`): a list shows many videos and must not read each one's record. Missing in the index: the
 * video has no record of a check yet, which is read as `wait`.
 */
export interface BlurSummary {
  /** The clear rendition, and the folder it is in */
  of: string;
  access: MediaAccess;
  play: BlurPlay;
}

export function blurSummary(video: BlurVideo): BlurSummary | undefined {
  const shown = video.womenBlur ? shownR2(video) : undefined;
  return shown ? { of: shown.rev, access: shown.access, play: blurPlay(video) } : undefined;
}
