/**
 * The next video of a numbered series (the owner, 2026-11-11: "when you have a video with a number, it
 * should suggest the next one to be the same title with increase of 1 in number, not 1 leading to 11 and 2
 * leading to 11"; docs/specs/PLAYLIST-PLAYBACK.md phase 1b). It reads titles exactly as the suggested
 * playlists do (group.ts settledSeries), so the video that plays next is the one after it in the
 * suggested list: the next episode of the same season, whatever the episodes' names (wiki
 * AUN-PLAYLIST-SUGGEST D22, owner 2026-12-31).
 */
import { numberWordsToDigits, videoKeys, type SuggestKey } from './keys';
import { settledSeries, type KeyRow, type OrderedMember } from './group';
import { normalizeTitle } from '../series';

export interface SeriesVideo {
  id: string;
  /** Every title of the video: the default and each translation */
  titles: string[];
}

/** Whether a title has a number, in digits or words: without one no series continues. */
export function hasSeriesNumber(titles: readonly string[]): boolean {
  return titles.some((t) => /\d/.test(numberWordsToDigits(normalizeTitle(t))));
}

/** Titles whose keys are remembered: a viewer goes through one channel, and its titles rarely change. */
const REMEMBERED = 5000;
// tenant-safe: titles and the keys read from them alone, the same for everyone
const remembered = new Map<string, SuggestKey[]>();
function keysOfTitles(titles: string[]): SuggestKey[] {
  const id = JSON.stringify(titles);
  let keys = remembered.get(id);
  if (!keys) {
    if (remembered.size >= REMEMBERED) remembered.clear();
    remembered.set(id, keys = videoKeys({ titles }));
  }
  return keys;
}

/** Position in a series: numbered videos by number, then those without one by the number they do have. */
const position = (m: OrderedMember): [number, number] => (m.after === undefined ? [0, m.num ?? 0] : [1, m.after]);
const compare = (a: OrderedMember, b: OrderedMember) => {
  const [x, y] = [position(a), position(b)];
  return x[0] - y[0] || x[1] - y[1];
};

/**
 * The video that continues `current`'s series among `siblings` (the same channel's videos, oldest first),
 * or null when it is in no series or the series ends there. After a season's last episode comes episode 1
 * of the next season, when the channel has it. A gap is skipped (2 → 4 when 3 is missing).
 */
export function findSeriesNext(current: SeriesVideo, siblings: readonly SeriesVideo[]): string | null {
  const rows: KeyRow[] = [current, ...siblings.filter((s) => s.id !== current.id)].flatMap((video, i) =>
    keysOfTitles(video.titles).map((k) => ({ key: k.key, num: k.num, videoId: video.id, createdAt: i })));
  const all = settledSeries(rows);
  for (const series of all) {
    const own = series.members.get(current.id);
    if (!own) continue;
    const later = [...series.members].filter(([, m]) => !m.unplaced && compare(m, own) > 0)
      .sort(([, a], [, b]) => compare(a, b) || a.createdAt - b.createdAt);
    // A video with no number at all (a trailer) has no place in the order
    if (own.unplaced) continue;
    if (later.length > 0) return later[0][0];
    // The series ended: only its next season follows it
    if (!series.season) return null;
    const { name, season } = series.season;
    const next = all.find((s) => s.season?.name === name && s.season.season === (season ?? 1) + 1);
    return [...next?.members ?? []].filter(([, m]) => m.num === 1).sort(([, a], [, b]) => a.createdAt - b.createdAt)[0]?.[0] ?? null;
  }
  return null;
}
