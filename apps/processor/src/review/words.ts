/**
 * Where in the video something was said (docs/specs/VIDEO-REVIEW.md §4). A finding about speech points at its own
 * words: the transcript's word times when the model gave them, else the segment's time spread over its words, which is
 * marked as near. Words that are not found get no time at all.
 */
import { reviewTextHash, reviewTextKey } from '@al-ummah/shared-types';
import type { TranscriptSegment } from './provider';

export interface Word {
  text: string;
  startMs: number;
  endMs: number;
  /** Worked out from the segment, not heard by the model */
  approx: boolean;
}

/**
 * The model starts the first word of a sentence in the pause before it. A word is not longer than this: measured on one
 * synthetic English voice (eval/README.md), not on Arabic.
 */
const FIRST_WORD_MAX_MS = 800;
const SENTENCE_END = /[.!?؟…]["'”’»)\]]*$/;

/** The words of a segment, split on spaces. Its own word times are used when they are of these very words. */
export function wordsOf(s: TranscriptSegment): Word[] {
  const parts = s.text.split(/\s+/).filter(Boolean);
  const timed = alignWords(parts, s.words ?? []);
  if (timed) return timed.map((w, i) => (i === 0 || SENTENCE_END.test(timed[i - 1]!.text) ? { ...w, startMs: Math.max(w.startMs, w.endMs - FIRST_WORD_MAX_MS) } : w));
  const step = parts.length ? Math.max(0, s.endMs - s.startMs) / parts.length : 0;
  return parts.map((text, i) => ({ text, startMs: Math.round(s.startMs + i * step), endMs: Math.round(s.startMs + (i + 1) * step), approx: true }));
}

/**
 * The times of `parts` from the model's words, which it may split differently ("it", "'s"), and of which the filter may
 * have removed repetitions: each part is made of the next words that spell it. null when they do not fit.
 */
function alignWords(parts: string[], words: NonNullable<TranscriptSegment['words']>): Word[] | null {
  if (!parts.length || !words.length) return null;
  const bare = (text: string) => reviewTextKey(text).replace(/ /g, '');
  const keys = words.map((w) => bare(w.text));
  const out: Word[] = [];
  let next = 0;
  for (const text of parts) {
    const want = bare(text);
    if (!want) {
      // Punctuation on its own: where the word before it ends
      const at = out[out.length - 1]?.endMs ?? words[next]?.startMs ?? words[words.length - 1]!.endMs;
      out.push({ text, startMs: at, endMs: at, approx: false });
      continue;
    }
    let found: [number, number] | null = null;
    for (let from = next; from < words.length && !found; from++) {
      let spelled = '';
      for (let to = from; to < words.length && spelled.length < want.length; to++) {
        spelled += keys[to]!;
        if (spelled === want && keys[from]) found = [from, to];
        if (!want.startsWith(spelled)) break;
      }
    }
    if (!found) return null;
    out.push({ text, startMs: words[found[0]]!.startMs, endMs: words[found[1]]!.endMs, approx: false });
    next = found[1] + 1;
  }
  return out;
}

export interface Passage {
  text: string;
  words: Word[];
  startMs: number;
  endMs: number;
}

const passageOf = (words: Word[]): Passage => ({ text: words.map((w) => w.text).join(' '), words, startMs: words[0]!.startMs, endMs: words[words.length - 1]!.endMs });

/** Speech in passages of about `maxChars`, each made of whole segments; a segment longer than that is cut between words. */
export function passagesOf(segments: TranscriptSegment[], maxChars: number): Passage[] {
  const passages: Passage[] = [];
  let current: Word[] = [];
  let chars = 0;
  const close = () => {
    if (current.length) passages.push(passageOf(current));
    current = [];
    chars = 0;
  };
  for (const segment of segments) {
    if (chars && chars + segment.text.length > maxChars) close();
    for (const word of wordsOf(segment)) {
      if (chars && chars + word.text.length > maxChars) close();
      current.push(word);
      chars += word.text.length + 1;
    }
  }
  close();
  return passages;
}

/** Text that is not speech: its words have no time. */
export const passageOfText = (text: string): Pick<Passage, 'text' | 'words'> => ({ text, words: text.split(/\s+/).filter(Boolean).map((t) => ({ text: t, startMs: 0, endMs: 0, approx: true })) });

/** A longer "quote" is a passage again, not the words that matter. */
const QUOTE_MAX_WORDS = 60;
/** How much around the quote goes into its hash, in words */
const AROUND_WORDS = 8;
/** A quote of at least this many words may differ in a few of them: models correct what they copy */
const LOOSE_FROM_WORDS = 5;
const LOOSE_SHARE = 0.8;

export interface Located {
  /** The words as they stand in the text */
  quote: string;
  startMs: number;
  endMs: number;
  approx: boolean;
  hash: string;
}

/** Finds a quote in the words, by letters alone (no vowel marks, punctuation or letter forms). null: it is not in there. */
export async function locateQuote(quote: unknown, words: Word[]): Promise<Located | null> {
  if (typeof quote !== 'string') return null;
  const want = reviewTextKey(quote).split(' ').filter(Boolean);
  if (!want.length || want.length > QUOTE_MAX_WORDS) return null;
  // One written word may be two for the comparison ("it's"): each remembers the word it is from
  const have = words.flatMap((w, index) => reviewTextKey(w.text).split(' ').filter(Boolean).map((token) => ({ token, index })));
  const loose = want.length >= LOOSE_FROM_WORDS;
  let best: { at: number; same: number } | null = null;
  for (let at = 0; at + want.length <= have.length; at++) {
    let same = 0;
    for (let i = 0; i < want.length; i++) if (have[at + i]!.token === want[i]) same++;
    if (same === want.length) {
      best = { at, same };
      break;
    }
    if (loose && same / want.length >= LOOSE_SHARE && same > (best?.same ?? 0)) best = { at, same };
  }
  if (!best) return null;
  const first = have[best.at]!.index;
  const last = have[best.at + want.length - 1]!.index;
  const said = words.slice(first, last + 1);
  const text = (part: Word[]) => part.map((w) => w.text).join(' ');
  return {
    quote: text(said),
    startMs: said[0]!.startMs,
    endMs: said[said.length - 1]!.endMs,
    approx: said.some((w) => w.approx),
    hash: await reviewTextHash(text(said), text(words.slice(Math.max(0, first - AROUND_WORDS), last + 1 + AROUND_WORDS))),
  };
}
