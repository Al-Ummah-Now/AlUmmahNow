/**
 * Text preparation for AI moderation: normalisation and language detection.
 * Pure functions (unit tested without the Workers runtime).
 */
import { hasLink, normalizeModerationText } from '@al-ummah/shared-types';

// eslint-disable-next-line no-irregular-whitespace -- \uFEFF is the end of the Arabic Presentation Forms-B block
const ARABIC_LETTER = /[؀-ۿݐ-ݿࢠ-ࣿﭐ-﷿ﹰ-﻿]/g;
const LATIN_LETTER = /[A-Za-zÀ-ɏ]/g;

/** The shared normalizer (shared-types live-apps.ts), so the chat filter and the AI scan read the same text. */
export const normalizeText = normalizeModerationText;

export type DetectedLanguage = 'ar' | 'en' | 'other';

/** Arabic when Arabic-script letters make up at least 30% of the letters. */
export function detectLanguage(text: string): DetectedLanguage {
  const arabic = text.match(ARABIC_LETTER)?.length ?? 0;
  const latin = text.match(LATIN_LETTER)?.length ?? 0;
  const letters = arabic + latin;
  if (letters === 0) return 'other';
  if (arabic / letters >= 0.3) return 'ar';
  return 'en';
}

/** Number of Arabic-script letters (mixed text with a meaningful Arabic part is translated too). */
export function arabicLetterCount(text: string): number {
  return text.match(ARABIC_LETTER)?.length ?? 0;
}

/** Number of Latin letters. */
export function latinLetterCount(text: string): number {
  return text.match(LATIN_LETTER)?.length ?? 0;
}

/** Fewest words in a text without a link for a spam score to hide it. */
export const SPAM_HIDE_MIN_WORDS = 8;

/** Or this many letters, so writing without spaces is not "short". */
export const SPAM_HIDE_MIN_LETTERS = 60;

/** A phone number (8 to 12 digits, however spaced) or an @handle: contact spam, like a link. */
function hasContact(text: string): boolean {
  if (/(?:^|[^\p{L}\p{N}])@[\p{L}\p{N}_.]{3,}/u.test(text)) return true;
  return (text.match(/\p{Nd}[\p{Nd} ().-]*\p{Nd}/gu) ?? []).some((run) => {
    const digits = run.match(/\p{Nd}/gu)!.length;
    return digits >= 8 && digits <= 12;
  });
}

/**
 * Too little to hide as spam: no link or contact, few words and few letters. The classifier gives very
 * short text ("please like") the maximum spam score, so a person decides on it (#407).
 */
export function isThinText(text: string): boolean {
  if (hasLink(text) || hasContact(text)) return false;
  const words = text.match(/[\p{L}\p{M}]+/gu) ?? [];
  return words.length < SPAM_HIDE_MIN_WORDS && (text.match(/\p{L}/gu)?.length ?? 0) < SPAM_HIDE_MIN_LETTERS;
}

/** Rough token count when a model reports no usage: ~4 chars/token Latin, ~2 Arabic. */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  const arabic = text.match(ARABIC_LETTER)?.length ?? 0;
  const rest = text.length - arabic;
  return Math.ceil(arabic / 2 + rest / 4);
}
