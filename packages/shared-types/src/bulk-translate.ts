/**
 * "Translate from the other language" in Studio's bulk edit: each selected video's title or description
 * machine-translated from its own other language. One queued job per request (api-videos
 * lib/translate/bulk-translate.ts) makes the translations; the creator reviews them and the ordinary
 * bulk edit saves them (PATCH /api/videos/bulk), so nothing changes before Apply.
 *
 * A translation that has to wait for the site's translation allowance is `queued` here, nothing more:
 * people are never told about the site's budgets or limits. The reason is the job's note in the admin.
 */
import type { TitleLanguage } from './bulk-rename';
import { guessTitleLanguage } from './inline-translation';

export const BULK_TRANSLATE_JOB = 'video.translate-metadata' as const;
/** Videos per request (Studio's bulk edit selection) */
export const BULK_TRANSLATE_LIMIT = 500;
/** Videos whose texts one status request returns */
export const BULK_TRANSLATE_ROWS = 25;

export const BULK_TRANSLATE_FIELDS = ['title', 'description'] as const;
export type BulkTranslateField = (typeof BULK_TRANSLATE_FIELDS)[number];

/**
 * - `queued`: not translated yet
 * - `ready`: translated, to review
 * - `quran`: the text is (or has) Quran outside {…}, which is never machine-translated
 * - `no_source`: nothing to translate in the source language
 * - `has_target`: the other language already has text, and it was not asked to be replaced
 * - `failed`: could not be translated (Retry)
 */
export const BULK_TRANSLATE_STATES = ['queued', 'ready', 'quran', 'no_source', 'has_target', 'failed'] as const;
export type BulkTranslateState = (typeof BULK_TRANSLATE_STATES)[number];

export interface BulkTranslateItem {
  videoId: string;
  /** Deleted, moved to another channel, or no longer the caller's to edit */
  unavailable?: true;
  title?: BulkTranslateState;
  description?: BulkTranslateState;
}

export interface BulkTranslateText {
  source: string;
  /** What the target language has now ('' when empty) */
  current: string;
  translation: string;
}

export interface BulkTranslateRow {
  videoId: string;
  /** The video's titles, to show which video it is */
  name: Record<TitleLanguage, string>;
  title?: BulkTranslateText;
  description?: BulkTranslateText;
}

export interface BulkTranslateRun {
  id: string;
  /** `working` also while it waits to continue; `failed`: some texts could not be translated */
  status: 'working' | 'done' | 'failed' | 'cancelled';
  from: TitleLanguage;
  to: TitleLanguage;
  fields: BulkTranslateField[];
  replace: boolean;
  items: BulkTranslateItem[];
}

export type BulkTranslateRequest =
  | { action: 'start'; channelId: string; operationId: string; ids: string[]; from: TitleLanguage; fields: BulkTranslateField[]; replace: boolean }
  | { action: 'status'; channelId: string; jobId: string }
  | { action: 'rows'; channelId: string; jobId: string; ids: string[] }
  | { action: 'retry'; channelId: string; jobId: string }
  | { action: 'cancel'; channelId: string; jobId: string };

export interface BulkTranslateResponse {
  run?: BulkTranslateRun;
  rows?: BulkTranslateRow[];
}

export const otherTitleLanguage = (language: TitleLanguage): TitleLanguage => (language === 'en' ? 'ar' : 'en');

/**
 * A video's text per language. The base field (and the `en` slot older edits copied it to) can hold
 * Arabic: such a text is the Arabic one, and the English side is empty.
 */
export function textByLanguage(base: string | null | undefined, localized: Partial<Record<string, string>> | null | undefined): Record<TitleLanguage, string> {
  const en = (localized?.en ?? '').trim() ? localized!.en! : (base ?? '');
  const ar = localized?.ar ?? '';
  if (!en.trim()) return { en: '', ar };
  if (guessTitleLanguage(en) === 'en') return { en, ar };
  return { en: '', ar: ar.trim() ? ar : en };
}
