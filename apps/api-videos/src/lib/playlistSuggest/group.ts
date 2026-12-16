/**
 * Suggested playlists (wiki AUN-PLAYLIST-SUGGEST D2, D5–D8, D12, D14): groups from a channel's key
 * rows, and the picker's suggested videos. Pure: the scan job and the routes do the reads.
 */
import {
  PLAYLIST_SUGGEST_COVERED_SHARE, PLAYLIST_SUGGEST_MAX_MEMBERS, PLAYLIST_SUGGEST_MIN_MEMBERS, suggestionTitlesByScript,
  type PlaylistSuggestionKind, type SuggestedVideoReason,
} from '@al-ummah/shared-types';
import {
  numberedPartPattern, playlistNameText, SEASON_JOIN, segmentText, seriesParts, titlePartsWithSeparators, titleWithoutNumber,
} from './keys';

export interface KeyRow {
  key: string;
  videoId: string;
  num: number | null;
  /** Upload time (ms), for order and ties */
  createdAt: number;
}

export interface SuggestGroup {
  key: string;
  kind: PlaylistSuggestionKind;
  /** Ordered (D7) */
  members: { videoId: string; num: number | null }[];
}

/** Share of a channel's videos above which a segment or tag is the channel's branding (D5). */
export const BRANDING_SHARE = 0.5;

interface Candidate {
  key: string;
  members: Map<string, { num: number | null; createdAt: number }>;
}

function candidatesByKey(rows: readonly KeyRow[]): Candidate[] {
  const byKey = new Map<string, Candidate>();
  for (const row of rows) {
    let c = byKey.get(row.key);
    if (!c) byKey.set(row.key, c = { key: row.key, members: new Map() });
    const prev = c.members.get(row.videoId);
    if (!prev || (row.num !== null && (prev.num === null || row.num < prev.num))) {
      c.members.set(row.videoId, { num: row.num, createdAt: row.createdAt });
    }
  }
  return [...byKey.values()];
}

function distinctNumbers(members: Map<string, { num: number | null }>): number {
  return new Set([...members.values()].map((m) => m.num).filter((n) => n !== null)).size;
}

function qualifies(kind: PlaylistSuggestionKind, members: Map<string, { num: number | null }>): boolean {
  if (members.size < PLAYLIST_SUGGEST_MIN_MEMBERS) return false;
  return kind === 'topic' || distinctNumbers(members) >= PLAYLIST_SUGGEST_MIN_MEMBERS;
}

/** The season half of a `t:<series> | <subtitle>` key, or null (keys.ts seasonText). */
function seasonOf(key: string): { series: string; subtitle: string } | null {
  if (!key.startsWith('t:')) return null;
  const at = key.indexOf(SEASON_JOIN);
  return at < 0 ? null : { series: key.slice(2, at), subtitle: key.slice(at + SEASON_JOIN.length) };
}

/**
 * The channel's suggestions: series first, then topics, largest first; a video joins one at most
 * (D6); a group one playlist already covers is left out (D8).
 * `memberships`: video id → the ids of the channel playlists it is in.
 * `playlistTitles`: the titles of the channel's playlists (D17).
 *
 * Seasons (D17, owner 2026-12-15): titles «<series> ｜ <subtitle> …» give a season key per video. A
 * series part that two or more seasons share (from the videos or the playlists' titles) is an umbrella:
 * it never gathers the seasons' videos into one suggestion, only videos with no subtitle of their own.
 * A group an existing playlist already names (its season, or its whole title) is that playlist's:
 * its videos are not suggested again; the picker suggests them for that playlist (D14).
 */
export function buildGroups(
  rows: readonly KeyRow[],
  channelVideoCount: number,
  memberships: ReadonlyMap<string, readonly string[]> = new Map(),
  playlistTitles: readonly string[] = [],
): SuggestGroup[] {
  const all = candidatesByKey(rows);
  const brandingLimit = Math.max(PLAYLIST_SUGGEST_MIN_MEMBERS, Math.floor(channelVideoCount * BRANDING_SHARE));

  // Seasons: per video, its season keys; per series part, the subtitles seen
  const seasonsOfVideo = new Map<string, string[]>();
  const subtitles = new Map<string, Set<string>>();
  const addSubtitle = (series: string, subtitle: string) => {
    let set = subtitles.get(series);
    if (!set) subtitles.set(series, set = new Set());
    set.add(subtitle);
  };
  for (const c of all) {
    const season = seasonOf(c.key);
    if (!season) continue;
    addSubtitle(season.series, season.subtitle);
    for (const id of c.members.keys()) seasonsOfVideo.set(id, [...(seasonsOfVideo.get(id) ?? []), c.key]);
  }
  const named = new Set<string>();
  for (const title of playlistTitles) {
    const name = typeof title === 'string' ? playlistNameText(title) : null;
    if (!name) continue;
    named.add(name);
    const at = name.indexOf(SEASON_JOIN);
    if (at >= 0) addSubtitle(name.slice(0, at), name.slice(at + SEASON_JOIN.length));
  }
  const umbrella = (key: string) => key.startsWith('t:') && !seasonOf(key) && (subtitles.get(key.slice(2))?.size ?? 0) >= 2;
  for (const c of all) {
    if (!umbrella(c.key)) continue;
    // Only the videos with no season under this series stay
    const prefix = c.key + SEASON_JOIN;
    for (const id of [...c.members.keys()]) {
      if ((seasonsOfVideo.get(id) ?? []).some((k) => k.startsWith(prefix))) c.members.delete(id);
    }
  }

  const series = all.filter((c) => c.key.startsWith('s:'));
  const topics = all.filter((c) => !c.key.startsWith('s:') && c.members.size <= brandingLimit &&
    // The branding limit needs a channel big enough to say what is branding
    !(channelVideoCount >= PLAYLIST_SUGGEST_MIN_MEMBERS * 2 && c.members.size > channelVideoCount * BRANDING_SHARE));
  const bySize = (a: Candidate, b: Candidate) => b.members.size - a.members.size || (a.key < b.key ? -1 : 1);
  // Whole-title patterns first: a season's own numbering («… ｜ السيرة النبوية ｜ الحلقة #») before a
  // series part's numbering that skips the parts between («… ｜ شخصيات وقدوات #», D18)
  const partKey = (c: Candidate) => c.key.includes(SEASON_JOIN);
  series.sort((a, b) => Number(partKey(a)) - Number(partKey(b)) || bySize(a, b));
  topics.sort(bySize);

  /** What a group would be called, to match a playlist's title: its topic text, or its members' season. */
  const nameOf = (key: string, ids: readonly string[]): string | null => {
    if (key.startsWith('t:')) return key.slice(2);
    if (!key.startsWith('s:')) return null;
    // A series part's numbering: the series part and the numbered part without its number
    if (key.includes(SEASON_JOIN)) {
      const name = key.slice(2).replace(/#/g, ' ').replace(/\s+/g, ' ').trim();
      if (named.has(name)) return name;
    }
    const counts = new Map<string, number>();
    for (const id of ids) for (const k of seasonsOfVideo.get(id) ?? []) counts.set(k, (counts.get(k) ?? 0) + 1);
    const top = [...counts].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0];
    return top && top[1] * 2 > ids.length ? top[0].slice(2) : null;
  };

  const assigned = new Set<string>();
  const groups: SuggestGroup[] = [];
  const take = (kind: PlaylistSuggestionKind, list: Candidate[]) => {
    for (const c of list) {
      const free = new Map([...c.members].filter(([id]) => !assigned.has(id)));
      if (!qualifies(kind, free)) continue;
      // A series part's numbering that repeats a number mixes seasons that each start at 1 (D18)
      if (kind === 'series' && c.key.includes(SEASON_JOIN) && distinctNumbers(free) < free.size) continue;
      const ordered = [...free].sort(([idA, a], [idB, b]) =>
        (kind === 'series' ? (a.num ?? 0) - (b.num ?? 0) : 0) || a.createdAt - b.createdAt || (idA < idB ? -1 : 1));
      const ids = ordered.map(([id]) => id);
      // D8: one playlist already holds most of it
      const perPlaylist = new Map<string, number>();
      for (const id of ids) for (const p of memberships.get(id) ?? []) perPlaylist.set(p, (perPlaylist.get(p) ?? 0) + 1);
      const covered = [...perPlaylist.values()].some((n) => n >= ids.length * PLAYLIST_SUGGEST_COVERED_SHARE);
      // D17: a playlist of this name exists (a season's playlist with some of its videos still out of it)
      const name = nameOf(c.key, ids);
      if (covered || (name !== null && named.has(name))) {
        // Covered videos still leave the pool: they shouldn't seed a weaker copy of the same group
        ids.forEach((id) => assigned.add(id));
        continue;
      }
      ids.forEach((id) => assigned.add(id));
      groups.push({ key: c.key, kind, members: ordered.slice(0, PLAYLIST_SUGGEST_MAX_MEMBERS).map(([videoId, m]) => ({ videoId, num: m.num })) });
    }
  };
  take('series', series);
  take('topic', topics);
  return groups;
}

export interface TitleSource {
  title: string;
  titleEn: string | null;
  titleAr: string | null;
  tags?: string[];
}

/** An opening bracket between two parts gets its closing one after the second. */
const CLOSING: Record<string, string> = { '«': '»', '(': ')', '[': ']', '【': '】' };

/** A title part as a draft shows it: as written, its numbers left out. */
function partDraft(text: string): string {
  return text.replace(/[0-9٠-٩۰-۹]+/g, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * The part of `title` a topic key names, as written: one part, or for a season the series part and the
 * subtitle part joined by the separator the creator used («أبجديات الثقافة ｜ السيرة النبوية»).
 */
export function topicPart(title: string | null, text: string): string | null {
  if (!title) return null;
  const parts = titlePartsWithSeparators(title);
  const at = text.indexOf(SEASON_JOIN);
  if (at < 0) {
    const hit = parts.find((p) => segmentText(p.text) === text);
    return hit ? partDraft(hit.text) : null;
  }
  const [series, subtitle] = [text.slice(0, at), text.slice(at + SEASON_JOIN.length)];
  const i = parts.findIndex((p) => segmentText(p.text) === series);
  if (i < 0) return null;
  for (let j = i + 1; j < parts.length; j++) {
    if (segmentText(parts[j].text) !== subtitle) continue;
    // The separator right after the series part, with its spaces, as the creator wrote it
    const join = parts[i].after || ' ';
    const open = [...join].reverse().find((ch) => ch in CLOSING);
    return partDraft(parts[i].text) + join + partDraft(parts[j].text) + (open ? CLOSING[open] : '');
  }
  return null;
}

/**
 * The draft of a series part's numbering (D18): the series part and the numbered part without its number,
 * joined as the creator wrote them («أبجديات الثقافة للجيل ｜ شخصيات وقدوات»). Null when `title` has no such parts.
 */
export function seriesPartDraft(title: string, keyText: string, num: number): string | null {
  const at = keyText.indexOf(SEASON_JOIN);
  if (at < 0) return null;
  const [head, pattern] = [keyText.slice(0, at), keyText.slice(at + SEASON_JOIN.length)];
  const parts = seriesParts(title);
  if (!parts.length || segmentText(parts[0].text) !== head) return null;
  const hit = parts.slice(1).find((p) => numberedPartPattern(p.text)?.text === pattern);
  if (!hit) return null;
  const numbered = titleWithoutNumber(hit.text, num).replace(/[\s(\[«【]+$/u, '').trim();
  return numbered ? parts[0].text + (parts[0].after || ' ') + numbered : parts[0].text;
}

/**
 * The draft titles of a group (D12), from its first member: each language's name in its own field, by
 * script (D19, owner 2026-12-15: an Arabic name never goes in the English field; suggestionTitlesByScript).
 */
export function draftTitles(group: SuggestGroup, first: TitleSource): { title: string; titleEn: string | null; titleAr: string | null } {
  const raw = rawDraftTitles(group, first);
  const { en, ar } = suggestionTitlesByScript(raw);
  return { title: raw.title, titleEn: en || null, titleAr: ar || null };
}

function rawDraftTitles(group: SuggestGroup, first: TitleSource): { title: string; titleEn: string | null; titleAr: string | null } {
  const num = group.members[0]?.num;
  if (group.kind === 'series' && num !== null && num !== undefined && group.key.includes(SEASON_JOIN)) {
    const draft = (t: string | null) => (t ? seriesPartDraft(t, group.key.slice(2), num) : null);
    return { title: draft(first.title) ?? first.title, titleEn: draft(first.titleEn), titleAr: draft(first.titleAr) };
  }
  if (group.kind === 'series' && num !== null && num !== undefined) {
    const strip = (t: string | null) => (t ? titleWithoutNumber(t, num) || t : null);
    return { title: strip(first.title) ?? first.title, titleEn: strip(first.titleEn), titleAr: strip(first.titleAr) };
  }
  const text = group.key.slice(2);
  if (group.key.startsWith('g:')) {
    const tag = (first.tags ?? []).find((t) => t.trim() && text === t.trim().toLowerCase().normalize('NFKC')) ?? text;
    return { title: tag, titleEn: null, titleAr: null };
  }
  // A segment or a season: the matching part of the first member's title in each language, else the key's text
  return { title: topicPart(first.title, text) ?? text, titleEn: topicPart(first.titleEn, text), titleAr: topicPart(first.titleAr, text) };
}

export interface Suggested {
  videoId: string;
  reason: SuggestedVideoReason;
  num: number | null;
}

/**
 * The picker's suggested videos (D14). `own`: key rows of the playlist's (or seed's) videos;
 * `channel`: rows of the same keys across the channel. Next numbers first, then gaps, then
 * related videos (most shared keys first, then newest).
 */
export function rankSuggestedVideos(own: readonly KeyRow[], channel: readonly KeyRow[], exclude: ReadonlySet<string>, limit: number): Suggested[] {
  const out: Suggested[] = [];
  const seen = new Set<string>();
  const push = (s: Suggested) => {
    if (out.length >= limit || seen.has(s.videoId) || exclude.has(s.videoId)) return;
    seen.add(s.videoId);
    out.push(s);
  };
  const ownSeries = new Map<string, number[]>();
  for (const r of own) if (r.key.startsWith('s:') && r.num !== null) ownSeries.set(r.key, [...(ownSeries.get(r.key) ?? []), r.num]);
  // The series most of the playlist is in comes first
  const seriesKeys = [...ownSeries].sort((a, b) => b[1].length - a[1].length || (a[0] < b[0] ? -1 : 1));
  const gaps: Suggested[] = [];
  for (const [key, nums] of seriesKeys) {
    const max = Math.max(...nums);
    const have = new Set(nums);
    const members = channel.filter((r) => r.key === key && r.num !== null)
      .sort((a, b) => (a.num as number) - (b.num as number) || a.createdAt - b.createdAt);
    for (const m of members) {
      if ((m.num as number) > max) push({ videoId: m.videoId, reason: 'next_in_series', num: m.num });
      else if (!have.has(m.num as number)) gaps.push({ videoId: m.videoId, reason: 'missing_in_series', num: m.num });
    }
  }
  gaps.forEach(push);
  const ownTopics = new Set(own.filter((r) => !r.key.startsWith('s:')).map((r) => r.key));
  const ownSeriesKeys = new Set(ownSeries.keys());
  const score = new Map<string, { shared: number; createdAt: number }>();
  for (const r of channel) {
    if (!ownTopics.has(r.key) && !(ownSeriesKeys.has(r.key) && r.num === null)) continue;
    const s = score.get(r.videoId) ?? { shared: 0, createdAt: r.createdAt };
    s.shared++;
    score.set(r.videoId, s);
  }
  [...score].sort((a, b) => b[1].shared - a[1].shared || b[1].createdAt - a[1].createdAt || (a[0] < b[0] ? -1 : 1))
    .forEach(([videoId]) => push({ videoId, reason: 'related', num: null }));
  return out;
}
