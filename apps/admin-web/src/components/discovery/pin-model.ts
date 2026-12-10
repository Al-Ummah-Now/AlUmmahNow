/**
 * One list of pins (Discovery › Pins; wiki AUN-FEED-RANKING §4): pure helpers shared by the
 * Discovery page, the "Pin…" dialog on the video pages and their tests.
 *
 * A pin is either a top pin (the big video at the top of Home or Explore: featured_pins) or a slot
 * pin (a slot of a home row, Explore's list or a category: discovery_pins, kind 'video'). Channel
 * pins are "Promote a channel", a section of their own. Both tables stay underneath; this file is
 * the one view of them.
 */
import {
  isDiscoveryPinRail,
  FEATURED_SURFACES,
  type DiscoveryPinRail,
  type DiscoveryPinView,
  type FeaturedPinView,
  type FeaturedSurface,
  type PinLiveStatus,
  type PinSegment,
} from '@al-ummah/shared-types';

/** Where a pin goes: the top of a surface, or a slot of a list. */
export type PinPlace = { kind: 'top'; surface: FeaturedSurface } | { kind: 'slot'; rail: DiscoveryPinRail };

/** The home rows in the order the picker lists them (the rail ids of discovery_pins). */
export const HOME_ROW_PLACES = ['featured', 'trending', 'new', 'popular'] as const;

export const placeValue = (p: PinPlace): string => (p.kind === 'top' ? `top:${p.surface}` : `slot:${p.rail}`);

export function parsePlace(value: string): PinPlace | null {
  if (value.startsWith('top:')) {
    const surface = value.slice(4);
    return (FEATURED_SURFACES as readonly string[]).includes(surface) ? { kind: 'top', surface: surface as FeaturedSurface } : null;
  }
  if (value.startsWith('slot:')) {
    const rail = value.slice(5);
    if (isDiscoveryPinRail(rail)) return { kind: 'slot', rail };
  }
  return null;
}

export type PlaceGroup = 'top' | 'home' | 'explore' | 'categories';

/** The picker's groups: the top of a page, the home rows, Explore's list, each category. */
export function placeGroups(categories: ReadonlyArray<{ value: string }>): Array<{ group: PlaceGroup; places: PinPlace[] }> {
  return [
    { group: 'top', places: FEATURED_SURFACES.map((surface) => ({ kind: 'top' as const, surface })) },
    { group: 'home', places: HOME_ROW_PLACES.map((rail) => ({ kind: 'slot' as const, rail })) },
    { group: 'explore', places: [{ kind: 'slot', rail: 'explore' }] },
    { group: 'categories', places: categories.map((c) => ({ kind: 'slot' as const, rail: `category:${c.value}` as DiscoveryPinRail })) },
  ];
}

/** Which page a pin shows on (the "Updating Home…" words). */
export function pageOf(place: PinPlace): 'home' | 'explore' {
  if (place.kind === 'top') return place.surface;
  if (place.rail === 'explore') return 'explore';
  return 'home';
}

/** One row of the unified list. */
export type UnifiedPin =
  | { source: 'featured'; id: string; place: PinPlace; videoId: string; pin: FeaturedPinView }
  | { source: 'slot'; id: string; place: PinPlace; videoId: string; position: number; pin: DiscoveryPinView };

/** Featured pins and video slot pins as one list, in page order (top first), then by slot, newest first. */
export function unifyPins(featured: readonly FeaturedPinView[], slots: readonly DiscoveryPinView[], categories: ReadonlyArray<{ value: string }>): UnifiedPin[] {
  const order = placeGroups(categories).flatMap((g) => g.places.map(placeValue));
  const rows: UnifiedPin[] = [
    ...featured.map((pin) => ({ source: 'featured' as const, id: pin.id, place: { kind: 'top' as const, surface: pin.surface }, videoId: pin.videoId, pin })),
    ...slots.filter((p) => p.kind === 'video').map((pin) => ({ source: 'slot' as const, id: pin.id, place: { kind: 'slot' as const, rail: pin.rail }, videoId: pin.targetId, position: pin.position, pin })),
  ];
  const rank = (r: UnifiedPin) => {
    const i = order.indexOf(placeValue(r.place));
    return i < 0 ? order.length : i;
  };
  const changed = (r: UnifiedPin) => Date.parse(r.pin.updatedAt) || 0;
  return rows.sort((a, b) => rank(a) - rank(b) || (a.source === 'slot' && b.source === 'slot' ? a.position - b.position : 0) || changed(b) - changed(a));
}

/** Pure: an ended (expired, or past its end) or removed pin has no live status. */
export function isEnded(row: UnifiedPin): boolean {
  return row.source === 'featured' ? row.pin.state === 'expired' : row.pin.state === 'ended';
}

export type StatusTone = 'live' | 'partial' | 'updating' | 'off' | 'scheduled' | 'ended' | 'unknown';

/** How a status reads: its tone, the message and its parameters, and the fix to offer. */
export interface StatusView {
  tone: StatusTone;
  key:
    | 'everyone'
    | 'language'
    | 'viewer'
    | 'viewerLanguage'
    | 'partialSubscribers'
    | 'filteredExplore'
    | 'some'
    | 'updating'
    | 'updatingRanking'
    | 'notShowing'
    | 'scheduled'
    | 'ended'
    | 'unknown';
  language?: 'en' | 'ar';
  viewer?: PinSegment['viewer'];
  segments?: PinSegment[];
  reason?: PinLiveStatus['reason'];
  fix?: 'win' | 'openVideo' | 'turnOnRow' | 'rankNow' | 'changePlace' | 'allow' | 'changeSlot' | 'changeAudience';
}

const ALL = 6;

/** Pure: who a list of segments is, in the fewest words (everyone; Arabic viewers only; guests only; …). */
export function audienceOf(segments: readonly PinSegment[]): Pick<StatusView, 'key' | 'language' | 'viewer' | 'segments'> {
  const set = new Set(segments.map((s) => `${s.viewer}:${s.language}`));
  if (set.size >= ALL) return { key: 'everyone' };
  const languages = [...new Set(segments.map((s) => s.language))];
  const viewers = [...new Set(segments.map((s) => s.viewer))];
  if (languages.length === 1 && viewers.length === 3) return { key: 'language', language: languages[0] };
  if (viewers.length === 1 && languages.length === 2) return { key: 'viewer', viewer: viewers[0] };
  if (viewers.length === 1 && languages.length === 1) return { key: 'viewerLanguage', viewer: viewers[0], language: languages[0] };
  return { key: 'some', segments: [...segments] };
}

const FIX: Partial<Record<NonNullable<PinLiveStatus['reason']>, StatusView['fix']>> = {
  video_not_public: 'openVideo',
  outranked: 'win',
  rail_off_home: 'turnOnRow',
  not_ranked: 'rankNow',
  past_rail_end: 'changeSlot',
  short: 'changePlace',
  category: 'changePlace',
  language: 'changePlace',
  excluded: 'allow',
  duplicate: 'changeSlot',
  no_viewer: 'changeAudience',
};

/** Pure: what the list says about one pin (never nothing: unknown says the status could not be read). */
export function statusView(row: UnifiedPin, status: PinLiveStatus | undefined, at?: string): StatusView {
  if (isEnded(row) || (at && row.pin.endsAt && Date.parse(row.pin.endsAt) <= Date.parse(at))) return { tone: 'ended', key: 'ended' };
  if (!status) return { tone: 'unknown', key: 'unknown' };
  switch (status.kind) {
    case 'scheduled':
      return { tone: 'scheduled', key: 'scheduled' };
    case 'updating':
      return { tone: 'updating', key: status.showingTo.length > 0 || row.source === 'featured' ? 'updating' : 'updatingRanking' };
    case 'not_showing':
      return { tone: 'off', key: 'notShowing', reason: status.reason, ...(status.reason && FIX[status.reason] ? { fix: FIX[status.reason] } : {}) };
    case 'partial':
    case 'showing': {
      const mixedSubscriptions = row.source === 'featured' && status.showingTo.some(s => status.beatenBy.some(b => b.language === s.language && b.viewer === s.viewer));
      const who = mixedSubscriptions ? { key: 'partialSubscribers' as const }
        : status.exploreSlots && status.kind === 'partial' ? { key: 'filteredExplore' as const }
        : audienceOf(status.showingTo);
      const beaten = status.beatenBy.length > 0;
      return { tone: status.kind === 'showing' ? 'live' : 'partial', ...who, ...(beaten && row.source === 'featured' ? { fix: 'win' as const } : {}) };
    }
    default:
      return { tone: 'unknown', key: 'unknown' };
  }
}

/** Pure: the pins this one competes with, and who wins: the pins that beat it, and the pins it beats. */
export function competition(row: UnifiedPin, statuses: ReadonlyMap<string, PinLiveStatus>): { beatenBy: Array<{ pinId: string; why: 'chosen' | 'newest' }>; beats: string[] } {
  const own = statuses.get(row.id);
  const beatenBy = [...new Map((own?.beatenBy ?? []).map((b) => [b.pinId, { pinId: b.pinId, why: b.why }])).values()];
  const beats: string[] = [];
  for (const s of statuses.values()) if (s.pinId !== row.id && s.beatenBy.some((b) => b.pinId === row.id)) beats.push(s.pinId);
  return { beatenBy, beats };
}
