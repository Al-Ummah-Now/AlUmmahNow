/**
 * Suggested playlists and suggested videos in Studio (wiki AUN-PLAYLIST-SUGGEST).
 * Wire models of `/api/playlist-suggestions` on api-videos, shared by the web, Core and the apps.
 */
import './zod-setup';
import * as z from 'zod';

const identifier = z.string().min(1);
const timestamp = z.iso.datetime({ offset: true });
const count = z.number().int().nonnegative();

/** Videos a group needs before it is suggested (D2). */
export const PLAYLIST_SUGGEST_MIN_MEMBERS = 3;
/** Members a suggestion lists (PLAYLIST_BULK_MAX: what one create may add). */
export const PLAYLIST_SUGGEST_MAX_MEMBERS = 1000;
/** Share of a suggestion one playlist must hold to hide it (D8). */
export const PLAYLIST_SUGGEST_COVERED_SHARE = 0.8;
/** Suggested videos in the picker (D14). */
export const PLAYLIST_SUGGEST_VIDEOS_DEFAULT = 12;
export const PLAYLIST_SUGGEST_VIDEOS_MAX = 24;
/** Seed ids the picker may send (the create form's picked videos). */
export const PLAYLIST_SUGGEST_SEED_MAX = 50;
/** A visit with no scan this long ago queues one. */
export const PLAYLIST_SUGGEST_STALE_DAYS = 7;

export const PLAYLIST_SUGGEST_SCAN = 'playlist-suggest.scan';

export const playlistSuggestionKindSchema = z.enum(['series', 'topic']);
export type PlaylistSuggestionKind = z.infer<typeof playlistSuggestionKindSchema>;

export const playlistSuggestionStatusSchema = z.enum(['open', 'dismissed']);

export const suggestedVideoReasonSchema = z.enum(['next_in_series', 'missing_in_series', 'related']);
export type SuggestedVideoReason = z.infer<typeof suggestedVideoReasonSchema>;

export const playlistSuggestErrorCodeSchema = z.enum([
  'invalid_request', 'invalid_cursor', 'forbidden', 'feature_off', 'not_found', 'stale_revision',
  'rate_limited', 'service_unavailable',
]);

export const playlistSuggestionListQuerySchema = z.object({
  channelId: identifier,
  status: playlistSuggestionStatusSchema.default('open'),
  cursor: identifier.optional(),
  limit: z.coerce.number().int().min(1).max(50).default(25),
});
export const playlistSuggestionChannelQuerySchema = z.object({ channelId: identifier });
export const playlistSuggestionPathSchema = z.object({ id: identifier });
export const playlistSuggestionJobPathSchema = z.object({ jobId: identifier });
export const playlistSuggestionDismissSchema = z.object({ channelId: identifier, revision: identifier });
export const playlistSuggestionRestoreSchema = z.object({ channelId: identifier });
export const playlistSuggestionAcceptSchema = z.object({ channelId: identifier, playlistId: identifier });
export const playlistSuggestionScanSchema = z.object({ channelId: identifier });
export const playlistSuggestionHeadersSchema = z.object({
  'idempotency-key': z.string().min(1).max(128).optional(),
});
export const suggestedVideosQuerySchema = z.object({
  channelId: identifier,
  playlistId: identifier.optional(),
  /** Comma-separated video ids (the create form's picked videos) */
  seed: z.string().max(PLAYLIST_SUGGEST_SEED_MAX * 64).optional(),
  limit: z.coerce.number().int().min(1).max(PLAYLIST_SUGGEST_VIDEOS_MAX).default(PLAYLIST_SUGGEST_VIDEOS_DEFAULT),
});

export const playlistSuggestVideoPreviewSchema = z.object({
  id: identifier,
  title: z.string(),
  titleEn: z.string().nullable(),
  titleAr: z.string().nullable(),
  thumbnailUrl: z.string().nullable(),
  durationSeconds: z.number().nonnegative().nullable(),
});
export type PlaylistSuggestVideoPreview = z.infer<typeof playlistSuggestVideoPreviewSchema>;

export const playlistSuggestionMemberSchema = playlistSuggestVideoPreviewSchema.extend({
  number: z.number().int().nonnegative().nullable(),
  isShort: z.boolean(),
  visibility: z.enum(['public', 'unlisted', 'private']),
  isDraft: z.boolean(),
  scheduledPublishAt: timestamp.nullable(),
  /** Playlists the video is in; `titleLocalized` ('en', 'ar') only when the playlist has names per language */
  playlists: z.array(z.object({ id: identifier, title: z.string(), titleLocalized: z.record(z.string(), z.string()).optional() })),
});
export type PlaylistSuggestionMember = z.infer<typeof playlistSuggestionMemberSchema>;

export const playlistSuggestionSummarySchema = z.object({
  id: identifier,
  revision: identifier,
  kind: playlistSuggestionKindSchema,
  title: z.string(),
  titleEn: z.string().nullable(),
  titleAr: z.string().nullable(),
  memberCount: count,
  numbers: z.object({ first: count, last: count }).nullable(),
  previews: z.array(playlistSuggestVideoPreviewSchema),
  dismissed: z.boolean(),
});
export type PlaylistSuggestionSummary = z.infer<typeof playlistSuggestionSummarySchema>;

export const playlistSuggestionSchema = playlistSuggestionSummarySchema.extend({
  members: z.array(playlistSuggestionMemberSchema),
  moreCount: count,
});
export type PlaylistSuggestion = z.infer<typeof playlistSuggestionSchema>;

export const playlistSuggestJobSchema = z.object({
  id: identifier,
  status: z.enum(['queued', 'running', 'retrying', 'succeeded', 'failed', 'cancelled']),
  createdAt: timestamp,
  finishedAt: timestamp.nullable(),
  processed: count,
  error: z.object({ code: z.string(), message: z.string() }).nullable(),
});
export type PlaylistSuggestJob = z.infer<typeof playlistSuggestJobSchema>;

export const playlistSuggestionsPageSchema = z.object({
  items: z.array(playlistSuggestionSummarySchema),
  nextCursor: identifier.nullable(),
  lastScannedAt: timestamp.nullable(),
  activeJob: playlistSuggestJobSchema.nullable(),
});
export type PlaylistSuggestionsPage = z.infer<typeof playlistSuggestionsPageSchema>;

export const suggestedVideoSchema = z.object({
  video: playlistSuggestionMemberSchema,
  reason: suggestedVideoReasonSchema,
  number: z.number().int().nonnegative().nullable(),
});
export type SuggestedVideo = z.infer<typeof suggestedVideoSchema>;

export const suggestedVideosSchema = z.object({ items: z.array(suggestedVideoSchema) });
export type SuggestedVideos = z.infer<typeof suggestedVideosSchema>;

/** An Arabic-script letter (Arabic, its supplements and presentation forms, ﷺ included). */
const ARABIC_SCRIPT_LETTER = /[؀-ۿݐ-ݿࢠ-ࣿﭐ-﷿ﹰ-﻿]/u;
const LATIN_LETTER = /[A-Za-zÀ-ɏ]/u;

/** True when the text is written in Arabic script: it has Arabic letters and more of them than Latin ones. */
export function isArabicScriptText(text: string | null | undefined): boolean {
  if (!text) return false;
  const arabic = [...text].filter((c) => ARABIC_SCRIPT_LETTER.test(c)).length;
  const latin = [...text].filter((c) => LATIN_LETTER.test(c)).length;
  return arabic > 0 && arabic >= latin;
}

/**
 * The English and Arabic names of a drafted title (AUN-PLAYLIST-SUGGEST D12, D19; owner 2026-12-15:
 * "the suggestion puts the arabic title in the english name"): each language's own title stays where it
 * is; a name in the wrong script moves to the empty field of its script; the main title fills the empty
 * field of its script. Arabic text never ends up in the English field. Text is kept as written.
 */
export function suggestionTitlesByScript(input: { title?: string | null; titleEn?: string | null; titleAr?: string | null }): { en: string; ar: string } {
  let en = input.titleEn?.trim() ?? '';
  let ar = input.titleAr?.trim() ?? '';
  if (en && isArabicScriptText(en)) {
    if (!ar) ar = en;
    en = '';
  }
  const title = input.title?.trim() ?? '';
  if (title) {
    if (isArabicScriptText(title)) { if (!ar) ar = title; }
    else if (!en && title !== ar) en = title;
  }
  return { en, ar };
}
