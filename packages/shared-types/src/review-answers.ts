/**
 * What people answer about the findings of a video review (docs/specs/VIDEO-REVIEW.md §12): the contract of admin-api
 * (writes and shows the answers) and the processor (does not raise the same finding twice). Pure.
 */
import { normalizeArabic } from './search/normalize.ts';

export type ReviewFlagAnswer = 'right' | 'wrong';

/** What a person may say the check missed. A child-safety concern has its own way to the senior reviewers. */
export const REVIEW_MISSED_CATEGORIES = [
  'sexual', 'gore', 'disturbing', 'sexual_explicit_language', 'hate', 'sectarian_hate', 'violent_extremism', 'harassment',
  'charity_scam', 'spam', 'impersonation', 'misinfo_health', 'self_harm', 'other',
] as const;
export type ReviewMissedCategory = (typeof REVIEW_MISSED_CATEGORIES)[number];

export const isReviewMissedCategory = (value: unknown): value is ReviewMissedCategory => (REVIEW_MISSED_CATEGORIES as readonly unknown[]).includes(value);

/** Answers alone never make the check quieter about these: only a limit an admin accepts, after the fixed test set. */
export const REVIEW_SEVERE_CATEGORIES = [
  'sexual', 'sexual_explicit_language', 'S12', 'gore', 'violent_extremism', 'S1', 'child_safety', 'S3', 'S4', 'minor_present',
] as const;
/** About a child: no answer, and no limit, ever makes the check quieter. */
export const REVIEW_CHILD_CATEGORIES = ['child_safety', 'minor_present', 'S3', 'S4'] as const;
export const aboutChildren = (category: string): boolean => (REVIEW_CHILD_CATEGORIES as readonly string[]).includes(category);
export const isSevereReviewCategory = (category: string): boolean => (REVIEW_SEVERE_CATEGORIES as readonly string[]).includes(category);

interface PersonFields {
  answered_at: string;
  answered_by_me: boolean;
  answered_by_name: string | null;
  answered_by_name_en: string | null;
  answered_by_name_ar: string | null;
}

/** A person's answer about one finding. */
export interface ReviewAnswerView extends PersonFields {
  answer: ReviewFlagAnswer;
  reason: string | null;
}

/** Something a person saw or heard that the check did not find. */
export interface ReviewMissedView extends PersonFields {
  id: string;
  category: ReviewMissedCategory;
  at_ms: number | null;
  note: string | null;
}

export interface ReviewAnswerCounts {
  right: number;
  wrong: number;
  /** Findings nobody has answered */
  open: number;
}

/** What identifies a finding from one check to the next. */
export interface ReviewFlagIdentity {
  source: string;
  category: string;
  at_ms: number | null;
  end_ms: number | null;
  text: string | null;
  media_key: string | null;
  content_hash?: string | null;
}

const hex = (buffer: ArrayBuffer): string => [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, '0')).join('');

export async function sha256Hex(data: string | ArrayBuffer | Uint8Array): Promise<string> {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
  return hex(await crypto.subtle.digest('SHA-256', bytes as BufferSource));
}

/** Text without what differs between two transcripts of the same words: vowel marks, letter forms, punctuation and spaces. */
export const reviewTextKey = (text: string): string =>
  normalizeArabic(text).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/**
 * Hash of the words a finding is about and of what stands around them: one short word is said many times in a video, and
 * an answer about it speaks for that place only.
 */
export const reviewTextHash = (quote: string, around: string): Promise<string> => sha256Hex(JSON.stringify(['text', reviewTextKey(quote), reviewTextKey(around)]));

/** The key an answer is kept under: the hash of the content, or for rows written before there was one, of what they hold. */
export async function reviewFlagKey(f: ReviewFlagIdentity): Promise<string> {
  if (f.content_hash) return f.content_hash;
  if (f.text) return sha256Hex(JSON.stringify(['passage', f.source, reviewTextKey(f.text)]));
  if (f.media_key) return sha256Hex(JSON.stringify(['media', f.media_key]));
  return sha256Hex(JSON.stringify(['place', f.source, f.at_ms, f.end_ms]));
}

/** How far apart two pictures of the same moment may be. */
const SAME_MOMENT_MS = 2_000;
const isTimed = (f: Pick<ReviewFlagIdentity, 'source' | 'at_ms'>) => f.at_ms !== null && (f.source === 'transcript' || f.source === 'frame');

/** Whether two findings of one video are about the same category at the same time. It does not say that they are the same finding. */
export function sameReviewMoment(a: Pick<ReviewFlagIdentity, 'source' | 'category' | 'at_ms' | 'end_ms'>, b: Pick<ReviewFlagIdentity, 'source' | 'category' | 'at_ms' | 'end_ms'>): boolean {
  if (a.category !== b.category || a.source !== b.source || !isTimed(a) || !isTimed(b)) return false;
  const slack = a.source === 'frame' ? SAME_MOMENT_MS : 0;
  return a.at_ms! <= (b.end_ms ?? b.at_ms!) + slack && b.at_ms! <= (a.end_ms ?? a.at_ms!) + slack;
}
