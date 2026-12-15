/**
 * Suggested playlists (wiki AUN-PLAYLIST-SUGGEST D2, D5–D8, D12, D14): groups from a channel's key
 * rows, and the picker's suggested videos. Pure: the scan job and the routes do the reads.
 */
import {
  PLAYLIST_SUGGEST_COVERED_SHARE, PLAYLIST_SUGGEST_MAX_MEMBERS, PLAYLIST_SUGGEST_MIN_MEMBERS,
  type PlaylistSuggestionKind, type SuggestedVideoReason,
} from '@al-ummah/shared-types';
import { segmentText, titleSegments, titleWithoutNumber } from './keys';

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

/**
 * The channel's suggestions: series first, then topics, largest first; a video joins one at most
 * (D6); a group one playlist already covers is left out (D8).
 * `memberships`: video id → the ids of the channel playlists it is in.
 */
export function buildGroups(
  rows: readonly KeyRow[],
  channelVideoCount: number,
  memberships: ReadonlyMap<string, readonly string[]> = new Map(),
): SuggestGroup[] {
  const all = candidatesByKey(rows);
  const brandingLimit = Math.max(PLAYLIST_SUGGEST_MIN_MEMBERS, Math.floor(channelVideoCount * BRANDING_SHARE));
  const series = all.filter((c) => c.key.startsWith('s:'));
  const topics = all.filter((c) => !c.key.startsWith('s:') && c.members.size <= brandingLimit &&
    // The branding limit needs a channel big enough to say what is branding
    !(channelVideoCount >= PLAYLIST_SUGGEST_MIN_MEMBERS * 2 && c.members.size > channelVideoCount * BRANDING_SHARE));
  const bySize = (a: Candidate, b: Candidate) => b.members.size - a.members.size || (a.key < b.key ? -1 : 1);
  series.sort(bySize);
  topics.sort(bySize);

  const assigned = new Set<string>();
  const groups: SuggestGroup[] = [];
  const take = (kind: PlaylistSuggestionKind, list: Candidate[]) => {
    for (const c of list) {
      const free = new Map([...c.members].filter(([id]) => !assigned.has(id)));
      if (!qualifies(kind, free)) continue;
      const ordered = [...free].sort(([idA, a], [idB, b]) =>
        (kind === 'series' ? (a.num ?? 0) - (b.num ?? 0) : 0) || a.createdAt - b.createdAt || (idA < idB ? -1 : 1));
      const ids = ordered.map(([id]) => id);
      // D8: one playlist already holds most of it
      const perPlaylist = new Map<string, number>();
      for (const id of ids) for (const p of memberships.get(id) ?? []) perPlaylist.set(p, (perPlaylist.get(p) ?? 0) + 1);
      if ([...perPlaylist.values()].some((n) => n >= ids.length * PLAYLIST_SUGGEST_COVERED_SHARE)) {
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

/** The draft titles of a group (D12), from its first member. */
export function draftTitles(group: SuggestGroup, first: TitleSource): { title: string; titleEn: string | null; titleAr: string | null } {
  const num = group.members[0]?.num;
  if (group.kind === 'series' && num !== null && num !== undefined) {
    const strip = (t: string | null) => (t ? titleWithoutNumber(t, num) || t : null);
    return { title: strip(first.title) ?? first.title, titleEn: strip(first.titleEn), titleAr: strip(first.titleAr) };
  }
  const text = group.key.slice(2);
  if (group.key.startsWith('g:')) {
    const tag = (first.tags ?? []).find((t) => t.trim() && text === t.trim().toLowerCase().normalize('NFKC')) ?? text;
    return { title: tag, titleEn: null, titleAr: null };
  }
  // A segment: the matching part of the first member's title in each language, else the key's text
  const part = (t: string | null) => {
    if (!t) return null;
    for (const piece of titleSegments(t)) {
      if (segmentText(piece) === text) return piece.replace(/[0-9٠-٩۰-۹]+/g, ' ').replace(/\s+/g, ' ').trim();
    }
    return null;
  };
  return { title: part(first.title) ?? text, titleEn: part(first.titleEn), titleAr: part(first.titleAr) };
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
