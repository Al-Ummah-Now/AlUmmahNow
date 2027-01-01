/**
 * May an ad be beside this video (wiki AUN-ADS §2 "Where ads never appear")? One answer, computed on the server and
 * sent as `adsAllowed`. A page or app asks for an ad only when it is true, and a fact that is missing means no.
 */
import { isAgeRestricted, isMadeForKids, type ContentFlagFields } from './content-flags';
import { mayBeKidsCategory } from './kids-categories';
import { VIDEO_CATEGORIES } from './upload-defaults';
import { isVideoPubliclyVisible, type VideoVisibilityFields } from './video-visibility';

/**
 * Never an ad beside these (owner: none with the Quran or worship): recitation, tafsir (the Quran is recited in it) and the
 * khutbah (a part of the prayer); nor beside children's videos and news. Ramadan and Hajj may have ads: a recorded prayer
 * there is turned off by itself (`ad_exclusions`).
 */
export const AD_NEVER_CATEGORIES: readonly string[] = Object.freeze(['quran_recitation', 'quran_tafsir', 'khutbah', 'islamic_kids', 'islamic_news']);

/**
 * The categories that may have an ad. A list of what is allowed, so a category an admin adds later (another one for
 * recitation, for example) has none until it is added here.
 */
export const AD_CATEGORIES: readonly string[] = Object.freeze(VIDEO_CATEGORIES.map((c) => c.value).filter((value) => !AD_NEVER_CATEGORIES.includes(value)));

export interface AdVideoFields extends VideoVisibilityFields, ContentFlagFields {
  isLive?: boolean;
  isShort?: boolean;
}

/** What the video's record does not say. Null: it could not be read. */
export interface AdVideoFacts {
  /** An admin turned ads off for this video or its channel (`ad_exclusions`) */
  excluded: boolean | null;
  /** Someone reported it and nobody has decided yet */
  underReview: boolean | null;
}

/** Callers load the category list first (loadVideoCategories). Unlisted videos have no ads: only what is listed for everyone may. */
export function adsAllowed(video: AdVideoFields | null | undefined, facts: AdVideoFacts): boolean {
  if (!video || facts.excluded !== false || facts.underReview !== false) return false;
  if (!isVideoPubliclyVisible(video) || video.isLive === true || video.isShort === true) return false;
  if (isAgeRestricted(video) || isMadeForKids(video) || mayBeKidsCategory(video.category)) return false;
  return typeof video.category === 'string' && AD_CATEGORIES.includes(video.category);
}
