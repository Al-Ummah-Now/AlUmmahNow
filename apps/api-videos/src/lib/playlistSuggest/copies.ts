/**
 * One video uploaded twice (wiki AUN-PLAYLIST-SUGGEST D23, owner 2026-12-31: one episode stood twice in the
 * picker's Suggested row). Suggestions offer one copy; the others stay on the channel and in the picker's
 * list. Pure: titles and lengths the index already holds, no media evidence (that is the duplicates scan's).
 *
 * Two videos are copies only when their titles say the same in every language both have, numbers included,
 * and they are about the same length where both lengths are known. A clip, a Short or a re-edit of an
 * episode has another length: it is another video.
 */
import { suggestionTitlesByScript } from '@al-ummah/shared-types';
import { matchDuplicateEvidence } from '../duplicates/evidence';
import { normalizeTitle } from '../series';
import { letterCount, numberWordsToDigits, titleSegments } from './keys';

export interface CopySource {
  id: string;
  title: string;
  titleEn: string | null;
  titleAr: string | null;
  durationSeconds: number | null;
  isShort: boolean;
  /** Public and not a draft */
  listed: boolean;
  createdAt: number;
}

/** Lengths of one video encoded twice, or with its intro trimmed. */
const LENGTH_SLACK_SECONDS = 10;
const LENGTH_SLACK_SHARE = 0.05;

const plain = (text: string) => numberWordsToDigits(normalizeTitle(text)).replace(/ة/g, 'ه');

interface Title {
  raw: string;
  /** The words in order, and the parts in any order (the speaker first or last); separators don't count */
  forms: string[];
  numbers: string;
}

function readTitle(raw: string): Title | null {
  const whole = plain(raw);
  if (letterCount(whole) < 2) return null;
  const parts = titleSegments(raw).map(plain).filter(Boolean).sort();
  return { raw, forms: [whole, parts.join(' | ')], numbers: (whole.match(/\d+/g) ?? []).map(Number).join(' ') };
}

interface Read { source: CopySource; titles: { en: Title | null; ar: Title | null } }

function sameLength(a: number | null, b: number | null): boolean {
  if (!a || !b) return true;
  return Math.abs(a - b) <= Math.max(LENGTH_SLACK_SECONDS, Math.max(a, b) * LENGTH_SLACK_SHARE);
}

/** The same words; or, at the same length to the second, a small difference in spelling but none in the numbers. */
function sameTitle(a: Title, b: Title, left: CopySource, right: CopySource): boolean {
  if (a.forms.some((form) => b.forms.includes(form))) return true;
  return a.numbers !== '' && a.numbers === b.numbers && !!left.durationSeconds && !!right.durationSeconds && !!matchDuplicateEvidence(
    { titles: [a.raw], durationSeconds: left.durationSeconds }, { titles: [b.raw], durationSeconds: right.durationSeconds },
  );
}

function areCopies(a: Read, b: Read): boolean {
  if (a.source.isShort !== b.source.isShort || !sameLength(a.source.durationSeconds, b.source.durationSeconds)) return false;
  const both = (['en', 'ar'] as const).flatMap((lang) => (a.titles[lang] && b.titles[lang] ? [[a.titles[lang], b.titles[lang]] as const] : []));
  return both.length > 0 && both.every(([x, y]) => sameTitle(x, y, a.source, b.source));
}

/**
 * The copies among `videos`: each one's id → the id of the copy to offer. That is one in `held` (already in
 * the playlist or picked) if there is one, else a public one, else the first uploaded, else the lower id.
 */
export function findCopies(videos: Iterable<CopySource>, held: ReadonlySet<string> = new Set()): Map<string, string> {
  const ordered = [...videos].sort((a, b) => Number(held.has(b.id)) - Number(held.has(a.id)) || Number(b.listed) - Number(a.listed) ||
    a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
  const copyOf = new Map<string, string>();
  // The videos offered so far, by what a copy of them shares: a form of the title, or its numbers and length
  const offered = new Map<string, Read[]>();
  for (const source of ordered) {
    const { en, ar } = suggestionTitlesByScript(source);
    const read: Read = { source, titles: { en: readTitle(en), ar: readTitle(ar) } };
    const titles = [read.titles.en, read.titles.ar].filter((t): t is Title => !!t);
    const second = source.durationSeconds ? Math.round(source.durationSeconds) : null;
    const places = (offset: number) => titles.flatMap((t) => (second !== null && t.numbers ? [`${second + offset}#${t.numbers}`] : []));
    const forms = titles.flatMap((t) => t.forms.map((form) => 'title:' + form));
    const match = [...new Set([...forms, ...places(0), ...places(-1), ...places(1)])]
      .flatMap((place) => offered.get(place) ?? []).find((other) => areCopies(other, read));
    if (match) { copyOf.set(source.id, match.source.id); continue; }
    for (const place of new Set([...forms, ...places(0)])) offered.set(place, [...(offered.get(place) ?? []), read]);
  }
  return copyOf;
}

/** `ranked` with one copy of each video, in the place of its first, and none of a video in `held`. */
export function withoutCopies<T extends { videoId: string }>(ranked: readonly T[], copyOf: ReadonlyMap<string, string>, held: ReadonlySet<string>): T[] {
  const seen = new Set(held);
  return ranked.flatMap((item) => {
    const videoId = copyOf.get(item.videoId) ?? item.videoId;
    if (seen.has(videoId)) return [];
    seen.add(videoId);
    return [{ ...item, videoId }];
  });
}
