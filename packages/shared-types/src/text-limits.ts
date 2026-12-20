/**
 * The length caps of the other texts people write, next to the video title's (video-title.ts): one
 * constant each, for the API, the website, the agent tools and the CLI. The same rule holds for all:
 * longer text is refused with the code below and a clear message, never cut without saying so. An
 * import, whose text nobody typed here, keeps it whole.
 */
import { VIDEO_TITLE_MAX, VIDEO_TITLE_TOO_LONG } from './video-title.ts';

/** Longest playlist title per language: the video title's safety cap. */
export const PLAYLIST_TITLE_MAX = VIDEO_TITLE_MAX;
/** Longest playlist description per language. */
export const PLAYLIST_DESCRIPTION_MAX = 5000;
/** Longest chapter title per language: the video title's safety cap. */
export const CHAPTER_TITLE_MAX = VIDEO_TITLE_MAX;
/** Longest title of a channel page section per language: the video title's safety cap. */
export const CHANNEL_SECTION_TITLE_MAX = VIDEO_TITLE_MAX;
/** Longest title of a community post (an article, cards or a shared link): the video title's safety cap. */
export const POST_TITLE_MAX = VIDEO_TITLE_MAX;
/** Links in a channel's About. */
export const MAX_CHANNEL_LINKS = 10;
/** Longest title of an About link. */
export const CHANNEL_LINK_TITLE_MAX = 60;

/** Playlist, chapter, section, post and site page titles share the video title's cap, and so its code and message. */
export const TITLE_TOO_LONG = VIDEO_TITLE_TOO_LONG;
export const DESCRIPTION_TOO_LONG = 'description_too_long';
export const LINK_TITLE_TOO_LONG = 'link_title_too_long';

/** The codes an endpoint's schema can fail with that have their own message (api-error.ts). */
export const TEXT_TOO_LONG_CODES: readonly string[] = [TITLE_TOO_LONG, DESCRIPTION_TOO_LONG, LINK_TITLE_TOO_LONG];

/** Whether a text is over `max` characters (code points, so an emoji is one character). */
export function longerThan(text: string | null | undefined, max: number): boolean {
  return !!text && text.length > max && [...text].length > max;
}

/** The code of the first playlist text over its cap (any language), else null. */
export function playlistTextTooLong(texts: {
  titles?: readonly (string | null | undefined)[];
  descriptions?: readonly (string | null | undefined)[];
}): typeof TITLE_TOO_LONG | typeof DESCRIPTION_TOO_LONG | null {
  if (texts.titles?.some((text) => longerThan(text?.trim(), PLAYLIST_TITLE_MAX))) return TITLE_TOO_LONG;
  if (texts.descriptions?.some((text) => longerThan(text?.trim(), PLAYLIST_DESCRIPTION_MAX))) return DESCRIPTION_TOO_LONG;
  return null;
}
