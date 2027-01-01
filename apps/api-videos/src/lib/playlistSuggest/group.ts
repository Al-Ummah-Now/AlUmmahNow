/**
 * Suggested playlists (wiki AUN-PLAYLIST-SUGGEST D2, D5–D8, D12, D14): groups from a channel's key
 * rows, and the picker's suggested videos. Pure: the scan job and the routes do the reads.
 */
import {
  PLAYLIST_SUGGEST_COVERED_SHARE, PLAYLIST_SUGGEST_MAX_MEMBERS, PLAYLIST_SUGGEST_MIN_MEMBERS, formatInteger, suggestionTitlesByScript,
  type PlaylistSuggestionKind, type SuggestedVideoReason,
} from '@al-ummah/shared-types';
import {
  CLOSING, numberedPartPattern, patternText, playlistNameText, SEASON_JOIN, segmentText, seriesParts, titlePartsWithSeparators, titleWithoutNumber,
} from './keys';
import { normalizeTitle } from '../series';
import {
  episodeDraft, headCounts, headKey, mostlyDistinct, namesSeries, PART_JOIN, playlistEpisodeName, readEpisodeKey, SEASON_MARK, unnumberedSeasonKey, unspaced, type EpisodeKey,
} from './seasons';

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

/**
 * A name as it is compared with a topic or tag (D22): normalized, without spaces, the article, or the
 * difference between ة and ه («ألش خانة», «الشخانه»); with and without its digits, which topics leave out.
 */
function nameForms(name: string): string[] {
  const fold = (t: string) => t.replace(/ /g, '').replace(/ة/g, 'ه').replace(/^ال/, '');
  const text = normalizeTitle(name);
  return [text, patternText(text), patternText(text.replace(/\d+/g, ' ').trim())].map(fold).filter(Boolean);
}

/** Share of a channel's videos above which a segment or tag is the channel's branding (D5). */
export const BRANDING_SHARE = 0.5;

interface Member {
  num: number | null;
  createdAt: number;
  /** Goes after the numbered members, in this order: an episode of the series without its number (D21) */
  after?: number;
}

interface Candidate {
  key: string;
  members: Map<string, Member>;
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

const numsOf = (c: Candidate) => [...c.members.values()].map((m) => m.num);

/**
 * The series whose own number, wherever their part stands, counts their videos (headCounts), by name, each with every video of
 * it: also where another part comes first («ألش خانة ｜ فلسطين في دقيقة (٤) - …»), and, after the numbered
 * ones, its videos with no number on the series part, in the order of the number they do have
 * («فلسطين في دقيقة ｜ name ｜ اليوم ٦٧٥»). The candidates it takes in go to `dropped`.
 */
function countedSeries(read: ReadonlyMap<Candidate, EpisodeKey>, dropped: Set<Candidate>): Map<string, Candidate> {
  const heads = new Map<string, { members: Map<string, Member>; followed: boolean; first: boolean }>();
  // One spelling a series: the one most of its videos have
  const spelling = new Map<string, string>();
  const bySizeFirst = [...read].sort(([a], [b]) => b.members.size - a.members.size);
  for (const [, key] of bySizeFirst) {
    if (key.type === 'head' && !spelling.has(unspaced(key.series))) spelling.set(unspaced(key.series), key.series);
  }
  for (const [c, key] of read) {
    if (key.type !== 'head') continue;
    dropped.add(c);
    key.series = spelling.get(unspaced(key.series)) ?? key.series;
    const head = heads.get(key.series) ?? { members: new Map(), followed: false, first: false };
    heads.set(key.series, head);
    head.followed ||= !key.sure;
    head.first ||= key.first;
    c.members.forEach((m, id) => head.members.set(id, m));
  }
  const counted = new Map<string, Candidate>();
  for (const [series, { members, followed, first }] of heads) {
    if (headCounts(series, [...members.values()].map((m) => m.num), followed, first)) counted.set(series, { key: headKey(series, true, first), members });
  }
  for (const [c, key] of read) {
    const series = key.type === 'season' ? key.series
      : key.type === 'parts' ? [...counted.keys()].find((name) => namesSeries(key.parts[0], name)) : undefined;
    const own = series === undefined ? undefined : counted.get(series);
    if (!own) continue;
    dropped.add(c);
    for (const [id, m] of c.members) {
      if (own.members.has(id)) continue;
      own.members.set(id, key.type === 'season' ? { ...m, num: key.season } : { ...m, num: null, after: m.num ?? 0 });
    }
  }
  return counted;
}

/** The name in a part pattern that ends in the number (`s:<head> | <name> #`, D18), or null. */
function numberedPartName(key: string): string | null {
  const at = key.startsWith('s:') ? key.indexOf(SEASON_JOIN) : -1;
  return at >= 0 && key.endsWith(' #') ? key.slice(at + SEASON_JOIN.length, -2) : null;
}

const topicMembers = (all: readonly Candidate[]) => new Map(all.filter((c) => c.key.startsWith('t:')).map((c) => [c.key.slice(2), c.members]));

/**
 * Series whose episode number follows their name (`parts` keys), under the name itself (D21). A speaker
 * before it goes: a part that also stands after other names on the channel («محمد إلهامي ｜ مجد أمة ｜ 1. …»
 * and «غزوات النبي ｜ 1. … ｜ محمد إلهامي»), which a series' own first part («أبجديات الثقافة ｜ السيرة
 * النبوية ｜ …») never does. Two sets of speakers before one name whose numbers go on are one series.
 */
function seriesByName(list: readonly { c: Candidate; parts: string[] }[], all: readonly Candidate[]): { c: Candidate; name: string }[] {
  const topics = topicMembers(all);
  const firstPart = new Map<string, string>();
  for (const c of all) {
    const season = seasonOf(c.key);
    if (season) for (const id of c.members.keys()) firstPart.set(id, season.series);
  }
  const roaming = new Map<string, boolean>();
  const roams = (part: string): boolean => {
    const known = roaming.get(part);
    if (known !== undefined) return known;
    const ids = [...topics.get(part)?.keys() ?? []].filter((id) => firstPart.has(id));
    const first = ids.filter((id) => firstPart.get(id) === part).length;
    const result = first > 0 && ids.length - first >= PLAYLIST_SUGGEST_MIN_MEMBERS;
    roaming.set(part, result);
    return result;
  };
  const byLast = new Map<string, { c: Candidate; parts: string[] }[]>();
  for (const { c, parts } of list) {
    const last = parts[parts.length - 1];
    let from = 0;
    if (c.members.size >= PLAYLIST_SUGGEST_MIN_MEMBERS && parts.length > 1 && !roams(last)) while (from < parts.length - 1 && roams(parts[from])) from++;
    byLast.set(last, [...(byLast.get(last) ?? []), { c, parts: parts.slice(from) }]);
  }
  return [...byLast].flatMap(([name, group]) => {
    const together = new Map(group.flatMap(({ c }) => [...c.members]));
    if (group.length > 1 && !roams(name) && mostlyDistinct([...together.values()].map((m) => m.num))) {
      return [{ c: { key: unnumberedSeasonKey(name), members: together }, name }];
    }
    return group.map(({ c, parts }) => ({ c: { key: unnumberedSeasonKey(parts.join(PART_JOIN)), members: c.members }, name }));
  });
}

/** Members added to a series with no number at all go last, in upload order. */
const LAST = Number.MAX_SAFE_INTEGER;

/** The largest part pattern under the series' name (D18) whose numbers go on from the series' own, none twice. */
function continuation(c: Candidate, name: string, all: readonly Candidate[]): Map<string, Member> {
  const own = numsOf(c);
  const [next] = all.filter((o) => o.key.startsWith('s:' + name + SEASON_JOIN) && o.members.size >= PLAYLIST_SUGGEST_MIN_MEMBERS &&
    new Set([...own, ...numsOf(o)]).size === new Set(own).size + o.members.size).sort((a, b) => b.members.size - a.members.size);
  return next?.members ?? new Map();
}

/**
 * Adds to each series the videos that carry its name and no number (a trailer, a special), after the
 * numbered ones. When those are the most, the number is not how the series goes («سلام ما بعده سلام»: 3 of
 * 12): it stays one topic, and its name goes to `loose`. `seasoned` series keep theirs apart.
 */
function withUnnumbered(
  list: readonly { c: Candidate; name: string }[], all: readonly Candidate[], read: ReadonlyMap<Candidate, EpisodeKey>, seasoned: ReadonlySet<string>,
): { kept: Candidate[]; loose: Set<string> } {
  const topics = topicMembers(all);
  const taken = new Set(list.flatMap(({ c }) => (c.members.size >= PLAYLIST_SUGGEST_MIN_MEMBERS ? [...c.members.keys()] : [])));
  for (const [c, key] of read) if (key.type === 'season') c.members.forEach((_, id) => taken.add(id));
  // A subtitle two videos share is a season of its own (D17)
  const shared = new Set(all.filter((c) => seasonOf(c.key) && c.members.size >= 2).flatMap((c) => [...c.members.keys()].map((id) => seasonOf(c.key)!.series + SEASON_JOIN + id)));
  const kept: Candidate[] = [];
  const loose = new Set<string>();
  for (const { c, name } of list) {
    const more = seasoned.has(name) || c.members.size < PLAYLIST_SUGGEST_MIN_MEMBERS ? []
      : [...topics.get(name) ?? []].filter(([id]) => !taken.has(id) && !shared.has(name + SEASON_JOIN + id));
    // The rest of the series may write its number another way («في أروقة رمضان ｜ 4. …», then «… ｜ 5 رمضان ｜ …»)
    const numbers = more.length ? continuation(c, name, all) : new Map<string, Member>();
    if (more.filter(([id]) => !numbers.has(id)).length > c.members.size + numbers.size) { loose.add(name); continue; }
    kept.push({
      key: c.key,
      members: new Map([...c.members, ...more.map(([id, m]) => [id, numbers.get(id) ?? { ...m, num: null, after: LAST }] as const)]),
    });
  }
  return { kept, loose };
}

/**
 * Numbered seasons (D21, owner 2026-12-31): decides, on the whole channel, which series have numbered
 * seasons, and settles their videos in place. A video of such a series keeps only its own season's key
 * (its episodes with no season number are the series' own, unnumbered season), so a season too small to
 * suggest never lands in another season, nor in a group of the series' or the speaker's name.
 * Returns the candidates left, and per video the names its season and episode keys give it.
 */
function settleSeasons(all: Candidate[]): { candidates: Candidate[]; namesOf: Map<string, Set<string>>; seasoned: Set<string> } {
  const read = new Map<Candidate, EpisodeKey>();
  for (const c of all) {
    const key = readEpisodeKey(c.key);
    if (key) read.set(c, key);
  }
  const dropped = new Set<Candidate>();
  const counted = countedSeries(read, dropped);
  // A series has seasons when two videos are episodes of them, or one season number is on enough videos
  const episodes = new Map<string, { videos: Set<string>; nums: Set<number | null> }>();
  const seasoned = new Set<string>();
  for (const [c, key] of read) {
    if (key.type !== 'season') continue;
    if (dropped.has(c)) continue;
    if (!key.episodes) {
      if (c.members.size >= PLAYLIST_SUGGEST_MIN_MEMBERS) seasoned.add(key.series);
      continue;
    }
    const seen = episodes.get(key.series) ?? { videos: new Set(), nums: new Set() };
    episodes.set(key.series, seen);
    c.members.forEach((m, id) => { seen.videos.add(id); seen.nums.add(m.num); });
    if (seen.videos.size >= 2) seasoned.add(key.series);
  }
  // Each season's videos, and the keys they keep
  const kept = new Map<string, Set<Candidate>>();
  const sameEpisode = new Set<string>();
  const keep = (id: string, c: Candidate) => kept.set(id, (kept.get(id) ?? new Set()).add(c));
  const unnumbered = new Map<string, Candidate>();
  for (const [c, key] of read) {
    if (dropped.has(c)) continue;
    if (key.type === 'season' && seasoned.has(key.series)) {
      for (const id of c.members.keys()) {
        keep(id, c);
        // One episode number under every season («السيرة 1 ｜ الجزء 1», «السيرة 2 ｜ الجزء 1»): the title pattern may still be the series
        if (episodes.get(key.series)?.nums.size === 1) sameEpisode.add(id);
      }
    }
    const series = key.type === 'parts' ? key.parts.find((p) => seasoned.has(p)) : key.type === 'first' && seasoned.has(key.part) ? key.part : undefined;
    if (series === undefined) continue;
    let own = unnumbered.get(series);
    if (!own) unnumbered.set(series, own = { key: unnumberedSeasonKey(series), members: new Map() });
    for (const [id, m] of c.members) { own.members.set(id, m); keep(id, own); }
    dropped.add(c);
  }
  const parts = [...read].flatMap(([c, key]) => (key.type === 'parts' && !dropped.has(c) ? [{ c, parts: key.parts }] : []));
  parts.forEach(({ c }) => dropped.add(c));
  const named = seriesByName(parts, all);
  const series = withUnnumbered([...named, ...[...counted].map(([name, c]) => ({ c, name }))], all, read, new Set(unnumbered.keys()));
  const candidates = [...all.filter((c) => !dropped.has(c) && !series.loose.has(numberedPartName(c.key) ?? '')), ...unnumbered.values(), ...series.kept].map((c) => {
    const wholeTitle = c.key.startsWith('s:') && !readEpisodeKey(c.key) && !c.key.includes(SEASON_JOIN);
    const members = new Map([...c.members].filter(([id]) => !kept.has(id) || kept.get(id)!.has(c) || (wholeTitle && sameEpisode.has(id))));
    return { key: c.key, members };
  });

  const namesOf = new Map<string, Set<string>>();
  // The full name before the episode number too, whatever of it the group keeps
  for (const { c, parts: written } of parts) {
    for (const id of c.members.keys()) namesOf.set(id, (namesOf.get(id) ?? new Set()).add(written.join(PART_JOIN)));
  }
  for (const c of candidates) {
    const key = readEpisodeKey(c.key);
    if (!key) continue;
    const names = key.type === 'season' ? [key.series + SEASON_MARK + key.season]
      : key.type === 'parts' ? [key.parts.join(PART_JOIN), key.parts[key.parts.length - 1]]
        : [key.type === 'first' ? key.part : key.series];
    for (const id of c.members.keys()) for (const name of names) namesOf.set(id, (namesOf.get(id) ?? new Set()).add(name));
  }
  return { candidates, namesOf, seasoned };
}

export interface OrderedMember {
  num: number | null;
  createdAt: number;
  after?: number;
  /** In the series by its name only, with no number to place it */
  unplaced: boolean;
}

export interface SettledSeries {
  members: Map<string, OrderedMember>;
  /** Set for a season; `season` null is the series' unnumbered one */
  season: { name: string; season: number | null } | null;
}

/**
 * The series a channel's titles make, however small, best reading first: seasons, then series by name or
 * by title pattern, then by a numbered part. What buildGroups suggests from three videos up, playback
 * follows from two (next.ts).
 */
export function settledSeries(rows: readonly KeyRow[]): SettledSeries[] {
  const { candidates, seasoned } = settleSeasons(candidatesByKey(rows));
  const list = candidates.flatMap((c) => {
    const key = c.key.startsWith('s:') ? readEpisodeKey(c.key) : null;
    if (!c.key.startsWith('s:') || distinctNumbers(c.members) < 2) {
      // One episode of a season is still that season
      if (key?.type !== 'season') return [];
    }
    const partOnly = seriesTier(c) === 2;
    if (partOnly && (c.members.size < PLAYLIST_SUGGEST_MIN_MEMBERS || !mostlyDistinct(numsOf(c)))) return [];
    if (key?.type === 'season' && !seasoned.has(key.series)) return [];
    const name = key?.type === 'season' ? key.series : key?.type === 'parts' && key.parts.length === 1 && seasoned.has(key.parts[0]) ? key.parts[0] : null;
    const members = new Map([...c.members].map(([id, m]) => [id, { ...m, unplaced: m.after === LAST }] as const));
    return [{ c, series: { members, season: name === null ? null : { name, season: key?.type === 'season' ? key.season : null } } }];
  });
  return list.sort((a, b) => Number(!!b.series.season) - Number(!!a.series.season) || bySeries(a.c, b.c)).map(({ series }) => series);
}

/** A key by a numbered part alone, skipping what stands between (D18), or by a part whose place says little. */
function isPartKey(c: Candidate): boolean {
  const key = readEpisodeKey(c.key);
  return c.key.includes(SEASON_JOIN) || key?.type === 'first' || (key?.type === 'head' && !key.first);
}
const isSeason = (c: Candidate) => readEpisodeKey(c.key)?.type === 'season';
const seriesTier = (c: Candidate) => (isSeason(c) ? 0 : isPartKey(c) ? 2 : 1);
const bySize = (a: Candidate, b: Candidate) => b.members.size - a.members.size || (a.key < b.key ? -1 : 1);
/**
 * Whole-title patterns first: a season's own numbering («… ｜ السيرة النبوية ｜ الحلقة #») before a series
 * part's numbering that skips the parts between («… ｜ شخصيات وقدوات #», D18). Numbered seasons (D21)
 * before both; a pattern before an equal group by the parts before its number.
 */
const bySeries = (a: Candidate, b: Candidate) => seriesTier(a) - seriesTier(b) || b.members.size - a.members.size ||
  Number(!!readEpisodeKey(a.key)) - Number(!!readEpisodeKey(b.key)) || bySize(a, b);

/**
 * The channel's suggestions: series first, then topics, largest first; a video joins one at most
 * (D6); a group one playlist already covers is left out (D8).
 * `memberships`: video id → the ids of the channel playlists it is in.
 * `playlistTitles`: the titles of the channel's playlists (D17).
 * `channelNames`: the channel's names in every language and its handle: no topic of its own (D22).
 *
 * Seasons (D17, owner 2026-12-15): titles «<series> ｜ <subtitle> …» give a season key per video. A
 * series part that two or more seasons share (from the videos or the playlists' titles) is an umbrella:
 * it never gathers the seasons' videos into one suggestion, only videos with no subtitle of their own.
 * Seasons numbered on the series name (D21) are settled first (settleSeasons).
 * A group an existing playlist already names (its season, or its whole title) is that playlist's:
 * its videos are not suggested again; the picker suggests them for that playlist (D14).
 */
export function buildGroups(
  rows: readonly KeyRow[],
  channelVideoCount: number,
  memberships: ReadonlyMap<string, readonly string[]> = new Map(),
  playlistTitles: readonly string[] = [],
  channelNames: readonly string[] = [],
): SuggestGroup[] {
  const found = candidatesByKey(rows);
  // Branding is measured before the seasons take their videos: what is left of a speaker's name is still branding
  const sizes = new Map(found.map((c) => [c.key, c.members.size]));
  const { candidates: all, namesOf } = settleSeasons(found);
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
  // The seasons and series the playlists name (D21); «ويبقى الأثر 4» is that season's, not «ويبقى الأثر»'s
  const namedSeasons = new Set<string>();
  for (const title of playlistTitles) {
    const own = typeof title === 'string' ? playlistEpisodeName(title) : null;
    if (own) namedSeasons.add(own.name);
    if (own?.wholeTitle) continue;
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
  // A season is never branding, however much of the channel it is
  const channelOwn = new Set(channelNames.flatMap(nameForms));
  const topics = all.filter((c) => !c.key.startsWith('s:') && !nameForms(c.key.slice(2)).some((form) => channelOwn.has(form)) && (isSeason(c) || ((sizes.get(c.key) ?? 0) <= brandingLimit &&
    // The branding limit needs a channel big enough to say what is branding
    !(channelVideoCount >= PLAYLIST_SUGGEST_MIN_MEMBERS * 2 && (sizes.get(c.key) ?? 0) > channelVideoCount * BRANDING_SHARE))));
  series.sort(bySeries);
  topics.sort((a, b) => Number(isSeason(b)) - Number(isSeason(a)) || bySize(a, b));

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

  /** Whether a playlist names the season or series most of these videos are of, in either language (D21). */
  const seasonNamed = (ids: readonly string[]): boolean => [...namedSeasons].some((name) =>
    ids.filter((id) => namesOf.get(id)?.has(name)).length * 2 > ids.length);

  const assigned = new Set<string>();
  const groups: SuggestGroup[] = [];
  const take = (kind: PlaylistSuggestionKind, list: Candidate[]) => {
    for (const c of list) {
      const free = new Map([...c.members].filter(([id]) => !assigned.has(id)));
      if (!qualifies(kind, free)) continue;
      // A series part's numbering that repeats numbers mixes seasons that each start at 1 (D18); a re-upload
      // or two repeat one as well (D21)
      const mixes = isPartKey(c) || readEpisodeKey(c.key)?.type === 'parts';
      if (kind === 'series' && mixes && !mostlyDistinct([...free.values()].filter((m) => m.after === undefined).map((m) => m.num))) continue;
      const ordered = [...free].sort(([idA, a], [idB, b]) =>
        (kind === 'series' ? (a.after ?? -1) - (b.after ?? -1) || (a.num ?? 0) - (b.num ?? 0) : 0) || a.createdAt - b.createdAt || (idA < idB ? -1 : 1));
      const ids = ordered.map(([id]) => id);
      // D8: one playlist already holds most of it
      const perPlaylist = new Map<string, number>();
      for (const id of ids) for (const p of memberships.get(id) ?? []) perPlaylist.set(p, (perPlaylist.get(p) ?? 0) + 1);
      const covered = [...perPlaylist.values()].some((n) => n >= ids.length * PLAYLIST_SUGGEST_COVERED_SHARE);
      // D17: a playlist of this name exists (a season's playlist with some of its videos still out of it)
      const name = nameOf(c.key, ids);
      if (covered || (name !== null && named.has(name)) || ((kind === 'series' || isSeason(c)) && seasonNamed(ids))) {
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
  const episodeKey = readEpisodeKey(group.key);
  if (episodeKey) {
    const draft = (t: string | null) => (t ? episodeDraft(t, episodeKey, num ?? null) : null);
    const [title, titleEn, titleAr] = [draft(first.title), draft(first.titleEn), draft(first.titleAr)];
    return { title: title ?? titleEn ?? titleAr ?? first.title, titleEn, titleAr };
  }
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

type DraftTitles = ReturnType<typeof draftTitles>;
export interface NamedGroup { group: SuggestGroup; titles: DraftTitles }

/** A drafted name as a reader compares it: spaces, the article and ة/ه don't tell two apart. Its numbers do. */
const shownName = (name: string) => patternText(normalizeTitle(name)).replace(/ /g, '').replace(/ة/g, 'ه');
const shownIn = (t: DraftTitles) => ({ en: shownName(t.titleEn ?? t.title), ar: shownName(t.titleAr ?? t.title) });

/** In how many of the two languages they show one name. */
const sameIn = (a: ReturnType<typeof shownIn>, b: ReturnType<typeof shownIn>) => Number(a.en === b.en) + Number(a.ar === b.ar);

/**
 * No two suggestions of one name (D23). Groups come series first, largest first. A later one of the same
 * name is the same series written another way («غزوات النبي ｜ 8. …» and «غزوات النبي ١٥»), or its videos
 * with no number, and joins the first. When their numbers clash they are two series: the later one's name
 * gets a number no other suggestion has, «غزوات النبي (٢)».
 */
export function oneNameEach(list: readonly NamedGroup[], uploadedAt: ReadonlyMap<string, number> = new Map()): NamedGroup[] {
  const out: (NamedGroup & { name: ReturnType<typeof shownIn> })[] = [];
  const names = list.map((item) => shownIn(item.titles));
  list.forEach((item, i) => {
    const name = names[i];
    const same = out.find((o) => sameIn(o.name, name) === 2 && o.group.members.length + item.group.members.length <= PLAYLIST_SUGGEST_MAX_MEMBERS &&
      mostlyDistinct([...o.group.members, ...item.group.members].map((m) => m.num).filter((n) => n !== null)));
    if (same) {
      const members = [...same.group.members, ...item.group.members].sort((a, b) => (a.num === null || b.num === null
        ? Number(a.num === null) - Number(b.num === null) : a.num - b.num) || (uploadedAt.get(a.videoId) ?? 0) - (uploadedAt.get(b.videoId) ?? 0));
      same.group = { ...same.group, members };
      return;
    }
    let titles = item.titles;
    for (let n = 2; out.some((o) => sameIn(shownIn(o.titles), shownIn(titles))) || (n > 2 && names.some((other) => sameIn(other, shownIn(titles)))); n++) {
      const nth = (text: string, arabic: boolean) => `${text} (${formatInteger(arabic ? 'ar' : 'en', n)})`;
      const { title, titleEn, titleAr } = item.titles;
      titles = { title: nth(title, title === titleAr), titleEn: titleEn && nth(titleEn, false), titleAr: titleAr && nth(titleAr, true) };
    }
    out.push({ group: item.group, titles, name });
  });
  return out.map(({ group, titles }) => ({ group, titles }));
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
  // A video of a numbered season continues in that season only (D21): its other numbers are the season's
  // or a wider group's. A first-part number that counts the channel's videos is no season (headCounts).
  const channelNums = new Map<string, (number | null)[]>();
  for (const r of channel) channelNums.set(r.key, [...(channelNums.get(r.key) ?? []), r.num]);
  const heads = new Map<string, { nums: (number | null)[]; followed: boolean; first: boolean }>();
  for (const [key, nums] of channelNums) {
    const head = readEpisodeKey(key);
    if (head?.type !== 'head') continue;
    const seen = heads.get(head.series);
    heads.set(head.series, { nums: [...(seen?.nums ?? []), ...nums], followed: !!seen?.followed || !head.sure, first: !!seen?.first || head.first });
  }
  const counted = new Set([...heads].filter(([series, h]) => headCounts(series, h.nums, h.followed, h.first)).map(([series]) => series));
  // Its own numbering: a season's episodes, or a counted series' number
  const inSeason = (key: EpisodeKey | null) => (key?.type === 'season' && !counted.has(key.series)) || (key?.type === 'head' && counted.has(key.series));
  const seasonVideos = new Set(own.filter((r) => inSeason(readEpisodeKey(r.key))).map((r) => r.videoId));
  const continues = (r: KeyRow): boolean => {
    const key = readEpisodeKey(r.key);
    if (seasonVideos.has(r.videoId)) return inSeason(key);
    if (key?.type === 'season' || key?.type === 'head') return false;
    return key?.type !== 'first' || new Set(channelNums.get(r.key)).size === channelNums.get(r.key)?.length;
  };
  // A series' number is one numbering, whether or not another number follows it
  const numbering = (key: string) => {
    const head = readEpisodeKey(key);
    return head?.type === 'head' ? headKey(head.series, true, true) : key;
  };
  const ownSeries = new Map<string, number[]>();
  for (const r of own) {
    if (r.key.startsWith('s:') && r.num !== null && continues(r)) ownSeries.set(numbering(r.key), [...(ownSeries.get(numbering(r.key)) ?? []), r.num]);
  }
  // The series most of the playlist is in comes first
  const seriesKeys = [...ownSeries].sort((a, b) => b[1].length - a[1].length || (a[0] < b[0] ? -1 : 1));
  const gaps: Suggested[] = [];
  for (const [key, nums] of seriesKeys) {
    const max = Math.max(...nums);
    const have = new Set(nums);
    const members = channel.filter((r) => r.num !== null && numbering(r.key) === key)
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
