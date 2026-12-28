/**
 * Video and stream tags: one set of rules for every place tags are typed, pasted, picked, imported
 * or sent (docs/features/25-tag-suggestions.md). The website and api-videos use this file; the
 * Apple, Android and desktop apps follow the same cases (test/fixtures/tag-rules.json).
 *
 * Nothing here cuts text silently: `parseTagText` hands back what cannot be a tag so the field can
 * keep it with a message. Only `cleanTagList`, for requests from older apps, shortens a tag.
 */

/** UTF-16 units, as the server counts them */
export const MAX_TAG_LENGTH = 50;
export const MAX_TAGS = 30;

const SEPARATOR = /[,،;؛\t\n\r\u2028\u2029]/;
const HASH = /[#＃]/;
const SPACE = /[\s\u0085\u0000-\u001f\u007f]/;
/** Zero-width characters, direction marks and the soft hyphen */
const INVISIBLE = '\\u00ad\\u061c\\u180e\\u200b-\\u200f\\u202a-\\u202e\\u2060-\\u2064\\u2066-\\u2069\\ufeff';
const INVISIBLE_CHAR = new RegExp(`[${INVISIBLE}]`);
const INVISIBLES = new RegExp(`[${INVISIBLE}]`, 'g');
const EDGES = new RegExp(`^[ ${INVISIBLE}]+|[ ${INVISIBLE}]+$`, 'g');
const SPACES = /[\s\u0085\u0000-\u001f\u007f]+/g;
/** Tashkeel, Quranic marks and tatweel (٠-style digits and the end-of-ayah sign are not marks) */
const ARABIC_MARKS = /[\u0610-\u061a\u0640\u064b-\u0652\u0656-\u065f\u0670\u06d6-\u06dc\u06df-\u06e8\u06ea-\u06ed]/g;

/** Inner whitespace becomes one space; spaces and invisible characters at both ends go. */
function trimTag(text: string): string {
  return text.replace(SPACES, ' ').replace(EDGES, '');
}

/** What two spellings of one tag share: case, tashkeel, tatweel and invisible characters don't count. */
export function tagKey(tag: string): string {
  return trimTag(tag.normalize('NFC').replace(ARABIC_MARKS, '').replace(INVISIBLES, '')).toLowerCase();
}

interface TagPiece {
  tag: string;
  /** Where the piece starts in the text, its hash included */
  start: number;
}

/** Every piece of the text in order, empty ones included: the last one is what is still being typed. */
function splitTagText(text: string): TagPiece[] {
  const pieces: TagPiece[] = [];
  let current = '';
  let start = 0;
  let hashed = false;
  // A hash starts a tag only here: at the start, or after a space or separator
  let atBreak = true;
  const flush = (nextStart: number) => {
    pieces.push({ tag: trimTag(current), start });
    current = '';
    start = nextStart;
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (SEPARATOR.test(ch)) {
      flush(i + 1);
      hashed = false;
      atBreak = true;
    } else if (atBreak && HASH.test(ch)) {
      flush(i);
      hashed = true;
    } else if (SPACE.test(ch) || (hashed && ch === '_')) {
      current += ' ';
      atBreak = true;
    } else {
      current += ch;
      if (!INVISIBLE_CHAR.test(ch)) atBreak = false;
    }
  }
  flush(text.length);
  return pieces;
}

export interface TagTextResult {
  /** New tags to add, in order, never one that is already there */
  tags: string[];
  /** Longer than a tag may be: they stay in the box */
  tooLong: string[];
  /** Tags that no longer fit: they stay in the box */
  overLimit: string[];
}

export interface TagTextOptions {
  /** Tags already on the item */
  existing?: readonly string[];
  maxTags?: number;
}

function collectTags(candidates: Iterable<string>, { existing = [], maxTags = MAX_TAGS }: TagTextOptions): TagTextResult {
  const seen = new Set(existing.map(tagKey));
  const result: TagTextResult = { tags: [], tooLong: [], overLimit: [] };
  for (const tag of candidates) {
    const key = tagKey(tag);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    if (tag.length > MAX_TAG_LENGTH) result.tooLong.push(tag);
    else if (existing.length + result.tags.length >= maxTags) result.overLimit.push(tag);
    else result.tags.push(tag);
  }
  return result;
}

/** The tags in typed or pasted text, and what can't be added. */
export function parseTagText(text: string, options: TagTextOptions = {}): TagTextResult {
  return collectTags(splitTagText(text).map((piece) => piece.tag), options);
}

/** While typing: the finished part of the text, and the tag still being written. */
export function splitTagDraft(text: string): { finished: string; draft: string } {
  const pieces = splitTagText(text);
  const at = pieces[pieces.length - 1].start;
  // "#" or "##" alone finishes nothing
  if (!pieces.some((piece, i) => piece.tag && i < pieces.length - 1) && !SEPARATOR.test(text)) return { finished: '', draft: text };
  return { finished: text.slice(0, at), draft: text.slice(at).trimStart() };
}

/** Text a field keeps for tags that could not be added; it reads back as the same tags. */
export function joinTagText(tags: readonly string[]): string {
  return tags.join(', ');
}

/** At most 50 characters, cut after the last whole word that fits (a single long word is cut inside). */
export function shortenTag(tag: string): string {
  if (tag.length <= MAX_TAG_LENGTH) return tag;
  const space = tag.lastIndexOf(' ', MAX_TAG_LENGTH);
  if (space > 0) return trimTag(tag.slice(0, space));
  const splitsPair = /[\ud800-\udbff]/.test(tag[MAX_TAG_LENGTH - 1]);
  return trimTag(tag.slice(0, splitsPair ? MAX_TAG_LENGTH - 1 : MAX_TAG_LENGTH));
}

/**
 * Tags as a request sent them (a list, or one comma-separated string), made to follow the rules.
 * A tag that is too long is shortened at its last whole word: a request is never refused for it.
 */
export function cleanTagList(input: string | readonly unknown[] | null | undefined, { maxTags = MAX_TAGS }: { maxTags?: number } = {}): string[] {
  if (!input) return [];
  const texts = typeof input === 'string' ? [input] : input.filter((item): item is string => typeof item === 'string');
  return collectTags(texts.flatMap((text) => splitTagText(text).map((piece) => shortenTag(piece.tag))), { maxTags }).tags;
}

/** The language of a tag by its letters; null when it has neither Arabic nor Latin letters. */
export function tagLanguage(tag: string): 'ar' | 'en' | null {
  const arabic = (tag.match(/\p{Script=Arabic}/gu) ?? []).length;
  const latin = (tag.match(/\p{Script=Latin}/gu) ?? []).length;
  if (!arabic && !latin) return null;
  return arabic >= latin ? 'ar' : 'en';
}

// ---------------------------------------------------------------------------
// The tag endpoints under /api/channels/{channelId}
// ---------------------------------------------------------------------------

export type TagLanguage = 'ar' | 'en';

export interface TagSuggestion {
  tag: string;
  language: TagLanguage;
  source: 'channel' | 'glossary';
}

export interface TagCounterpart {
  tag: string;
  language: TagLanguage;
  counterpart: string | null;
  counterpartLanguage: TagLanguage | null;
  source: 'glossary' | 'machine' | null;
}
