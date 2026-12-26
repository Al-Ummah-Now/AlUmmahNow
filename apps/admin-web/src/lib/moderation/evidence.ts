/**
 * What a flag about written text rests on: the words, the part of a video's text they are in, and whether that text
 * was changed since. For the review page and the AI moderation pages. No React, so it is tested on its own.
 */
import type { AiQueueItem } from '@al-ummah/shared-types';

export type WrittenField = 'title' | 'description' | 'tags';
const FIELDS: readonly string[] = ['title', 'description', 'tags'];
export const writtenField = (value: unknown): WrittenField | null => (typeof value === 'string' && FIELDS.includes(value) ? (value as WrittenField) : null);

/** What a checked item has beside its row; each absent from an older admin-api, and null when it was not kept. */
export interface AiEvidence {
  /** The exact words the flag is about */
  quote?: string | null;
  /** The AI's own sentence */
  rationale?: string | null;
  field?: string | null;
  /** The text the flag was made on */
  checkedText?: string | null;
  /** `subjectLabel` is only the start of the text */
  subjectLabelClipped?: boolean;
}
export type AiRow = AiQueueItem & AiEvidence;

/** This admin-api can change an answer, take it back, and answer several at once. */
export const answersChange = (item: AiEvidence | null | undefined): boolean => item?.quote !== undefined;

/** What a person answered about a flag, in the review page's words; null while nobody did, and for what the AI did not flag. */
export function answerOf(item: Pick<AiQueueItem, 'reviewStatus' | 'handled' | 'state'>, viewerId: string | null) {
  if (item.state === 'not_checked' || item.state === 'passed') return null;
  const answer = item.reviewStatus === 'agreed' ? ('right' as const) : item.reviewStatus === 'disagreed' ? ('wrong' as const) : null;
  if (!answer) return null;
  const { handled } = item;
  // The newest step may be hiding it or showing it again: then who answered is not known here
  const by = handled && handled.outcome === (answer === 'right' ? 'agree' : 'disagree') ? handled.by : null;
  const name = by?.name ?? null;
  return { answer, reason: null, answered_at: handled?.at ?? '', answered_by_me: !!by?.id && by.id === viewerId, answered_by_name: name, answered_by_name_en: name, answered_by_name_ar: name };
}

const bare = (text: string) => text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

/** The flag was made on another text than the one there now. Either may be only a part of the other. */
export function madeOnEarlier(madeOn: string | null | undefined, now: string | null | undefined): boolean {
  const a = bare(madeOn ?? '');
  const b = bare(now ?? '');
  return !!a && !!b && !a.includes(b) && !b.includes(a);
}

export interface Quoted {
  before: string;
  quote: string;
  after: string;
  /** Text was left out before or after */
  cutStart: boolean;
  cutEnd: boolean;
}

/** `text` around `quote`; with `around`, only so many characters on each side, never cutting a word. Null when the words are not in it. */
export function quoted(text: string, quote: string | null | undefined, around?: { before: number; after: number }): Quoted | null {
  const at = quote ? text.indexOf(quote) : -1;
  if (!quote || at < 0) return null;
  let before = text.slice(0, at);
  let after = text.slice(at + quote.length);
  const cutStart = !!around && before.length > around.before;
  const cutEnd = !!around && after.length > around.after;
  if (cutStart) before = before.slice(-around.before).replace(/^\S*\s/, '');
  if (cutEnd) after = after.slice(0, around.after).replace(/\s\S*$/, '');
  return { before, quote, after, cutStart, cutEnd };
}

const ROW = { before: 60, after: 100 };

/** A row's text: around the flagged words, or the start of the text when they are not known. */
export function rowText(item: Pick<AiQueueItem, 'subjectLabel'> & AiEvidence): { text: string | null; words: Quoted | null; /** Words that are not in the part of the text we have */ apart: string | null; earlier: boolean; more: boolean } {
  const earlier = madeOnEarlier(item.checkedText, item.subjectLabel);
  const label = item.subjectLabel;
  const source = earlier ? item.checkedText! : [label, item.checkedText].find((s) => !!s && !!item.quote && s.includes(item.quote)) ?? label ?? item.checkedText ?? null;
  const words = source ? quoted(source, item.quote, ROW) : null;
  return { text: source, words, apart: item.quote && !words ? item.quote : null, earlier, more: !!words?.cutStart || !!words?.cutEnd || (!!item.subjectLabelClipped && source === label) };
}

/** The checks write their sentence in English only: an Arabic page says so instead of passing it off as its own. */
export const inEnglish = (sentence: string): boolean => /[a-z]/i.test(sentence) && !/\p{Script=Arabic}/u.test(sentence);
