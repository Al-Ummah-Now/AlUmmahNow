/**
 * The one length rule for a video title, per language. Every path that writes a title uses it:
 * upload, upload from a link, batch upload, single and bulk edit, Shorts, premieres, the admin, the
 * agent tools and imports.
 *
 * It is a safety cap against runaway text, not a product limit: people are never asked to shorten an
 * ordinary title. Longer text is refused with `title_too_long`, never cut. An import, whose title
 * nobody typed here, keeps the whole title and is flagged for an admin to review.
 */

/** Longest video title per language, in characters (code points). */
export const VIDEO_TITLE_MAX = 1000;

/** The stable error code every API answers with for a title over the cap. */
export const VIDEO_TITLE_TOO_LONG = 'title_too_long';

/** Whether one title is over the cap (counted in code points, so an emoji is one character). */
export function videoTitleTooLong(title: string | null | undefined): boolean {
  // Code points never outnumber UTF-16 units: ordinary titles need no counting
  return !!title && title.length > VIDEO_TITLE_MAX && [...title].length > VIDEO_TITLE_MAX;
}

/** Whether a video's title is over the cap in any language. */
export function hasOverlongVideoTitle(video: { title?: string | null; titleLocalized?: Record<string, string | null | undefined> | null }): boolean {
  return [video.title, ...Object.values(video.titleLocalized ?? {})].some(videoTitleTooLong);
}

/** A title quoted inside a clamped sentence (a notification, "On “…”"): the sentence stays within two lines. */
export const INLINE_TITLE_MAX = 60;

/**
 * A title for a place with little room that cannot clamp it in CSS (page titles, link previews, push
 * notifications): one line, cut at a word and ended with an ellipsis. Display only: never store it.
 */
export function shortVideoTitle(title: string, max = 200): string {
  const flat = title.replace(/\s+/g, ' ').trim();
  const points = [...flat];
  if (points.length <= max) return flat;
  const cut = points.slice(0, max - 1).join('');
  const space = cut.lastIndexOf(' ');
  return `${(space > cut.length * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

/**
 * A title quoted in a sentence that clamps: a long one is shortened and isolated, so its ellipsis sits at
 * the end of its own text (the sentence's would be at the end of the sentence's direction).
 */
export function quotedVideoTitle(title: string, max = INLINE_TITLE_MAX): string {
  const short = shortVideoTitle(title, max);
  return short.endsWith('…') ? `\u2068${short}\u2069` : title;
}
