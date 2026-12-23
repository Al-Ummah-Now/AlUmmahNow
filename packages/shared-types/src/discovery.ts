/**
 * Discovery ranking, shared by api-videos (the job and the rails), admin-api (curation) and the
 * admin and web apps (wiki E07 "Discovery ranking").
 */
import type { AdminJob } from './admin-content';

/** Home page rails, in their default order; the admin orders and switches them. */
export const DISCOVERY_HOME_RAILS = ['featured', 'trending', 'new', 'popular', 'categories'] as const;
export type DiscoveryHomeRail = (typeof DISCOVERY_HOME_RAILS)[number];

/**
 * Where an admin can pin a video or channel (discovery_pins.rail): the home rails, Explore's list,
 * or one category's lists ('category:<value>').
 */
export const DISCOVERY_PIN_RAILS = ['featured', 'trending', 'popular', 'new', 'explore'] as const;
export type DiscoveryPinRail = (typeof DISCOVERY_PIN_RAILS)[number] | `category:${string}`;

export const DISCOVERY_PIN_KINDS = ['video', 'channel'] as const;
export type DiscoveryPinKind = (typeof DISCOVERY_PIN_KINDS)[number];

/** Highest pin position (a rail page shows 12-24 videos; pins beyond that would not be seen). */
export const DISCOVERY_MAX_PIN_POSITION = 24;
export const DISCOVERY_NOTE_MAX = 200;

/** What a rail shows now: a rail without enough viewer signal says so (Trending → New this week). */
export const DISCOVERY_RAIL_LABELS = [
  'trending_today',
  'trending_this_week',
  'trending_this_month',
  'popular',
  'new_today',
  'new_this_week',
  'new_this_month',
  'latest',
  'featured',
  'top',
] as const;
export type DiscoveryRailLabel = (typeof DISCOVERY_RAIL_LABELS)[number];

export function isDiscoveryPinRail(value: unknown): value is DiscoveryPinRail {
  if (typeof value !== 'string') return false;
  if ((DISCOVERY_PIN_RAILS as readonly string[]).includes(value)) return true;
  return /^category:[a-z0-9_-]{1,64}$/.test(value);
}

export interface DiscoveryPinView {
  id: string;
  rail: DiscoveryPinRail;
  kind: DiscoveryPinKind;
  targetId: string;
  /** Title (video) or name (channel) from the search index; null when it is no longer there */
  title: string | null;
  titleLocalized?: { en?: string; ar?: string } | null;
  thumbnailUrl?: string | null;
  position: number;
  startsAt: string | null;
  endsAt: string | null;
  note: string | null;
  createdBy: string;
  createdAt: string;
  updatedBy: string | null;
  updatedAt: string;
  /** 'active' | 'scheduled' (starts later) | 'ended' */
  state: 'active' | 'scheduled' | 'ended';
}

export interface DiscoveryExclusionView {
  kind: DiscoveryPinKind;
  targetId: string;
  title: string | null;
  titleLocalized?: { en?: string; ar?: string } | null;
  reason: string | null;
  createdBy: string;
  createdAt: string;
}

export interface DiscoveryHomeRailView {
  rail: DiscoveryHomeRail;
  enabled: boolean;
}

export interface DiscoveryRailSummary {
  rail: string;
  scope: string;
  mode: string;
  label: DiscoveryRailLabel | string;
  items: number;
  signalItems: number;
  computedAt: string;
}

/**
 * Why a ranking run could not put a pin in a rail (api-videos lib/ranking/rank.ts pinFit): the video
 * is not published, an admin excluded it, the rail leaves Shorts out, it is outside the rail's
 * category (or not found suitable for a kids category) or Explore's content-language filter, a channel pin's channel has no video the rail can
 * show, or another pin of the rail already holds the video.
 */
export const DISCOVERY_PIN_SKIP_REASONS = ['not_published', 'excluded', 'short', 'category', 'kids_check', 'language', 'no_video', 'duplicate'] as const;
export type DiscoveryPinSkipReason = (typeof DISCOVERY_PIN_SKIP_REASONS)[number];

/** One pin a run could not place, with the rails it missed (`<rail>` or `<rail>@<scope>`). */
export interface DiscoveryPinSkip {
  pinId: string | null;
  /** The pin's place (discovery_pins.rail) */
  pin: string;
  kind: DiscoveryPinKind;
  targetId: string;
  position: number;
  reason: DiscoveryPinSkipReason;
  rails: string[];
}

export interface DiscoveryRunSummary {
  at: string;
  videos: number;
  eligible: number;
  excluded: number;
  engaged: number;
  rails: number;
  written: number;
  unchanged: number;
  removed: number;
  modes: Record<string, string>;
  /** Live pins some rail could not place, and why (a pin is never dropped silently) */
  pinSkips?: DiscoveryPinSkip[];
  /** A pin or exclusion changed during the run, so it ranked again before finishing */
  rebuilt?: boolean;
  ms: number;
}

export interface DiscoveryAdminState {
  pins: DiscoveryPinView[];
  exclusions: DiscoveryExclusionView[];
  homeRails: DiscoveryHomeRailView[];
  categories: Array<{ value: string; label: { en: string; ar: string } }>;
  status: {
    lastRun: DiscoveryRunSummary | null;
    rails: DiscoveryRailSummary[];
    jobs: AdminJob[];
  } | null;
  canManage: boolean;
  /** The featured video (AUN-FEED-RANKING phase 1); null before search migration 0145 */
  featured: FeaturedAdminState | null;
  /** Each live or scheduled pin's status, as the site serves it; null when it could not be read */
  pinStatus: PinStatusReport | null;
}

export interface DiscoveryPreviewItem {
  position: number;
  reason: string;
  score: number;
  id: string;
  title: string;
  titleLocalized?: Record<string, string>;
  thumbnailUrl?: string;
  channelId?: string;
  channelName?: string;
  channelNameLocalized?: Record<string, string>;
}

/*
 * The featured video (wiki AUN-FEED-RANKING §3, rollout phase 1; owner decisions F1–F12, FR-D).
 * One big video at the top of Home and Explore: an admin's manual pins win while one applies to
 * the viewer, otherwise the automatic pick, otherwise the newest ready landscape video.
 */

/** Where a featured video appears (§3.1; channel pages keep the owner's own spotlight). */
export const FEATURED_SURFACES = ['home', 'explore'] as const;
export type FeaturedSurface = (typeof FEATURED_SURFACES)[number];

/** F1: Automatic by default; adding the first pin switches the surface to Manual. */
export const FEATURED_MODES = ['automatic', 'manual'] as const;
export type FeaturedMode = (typeof FEATURED_MODES)[number];

/** F4: who a pin is shown to. */
export const FEATURED_AUDIENCES = ['everyone', 'guests', 'signed_in', 'subscribers', 'not_subscribed'] as const;
export type FeaturedAudience = (typeof FEATURED_AUDIENCES)[number];

/** F4: the viewer's interface language a pin is for. */
export const FEATURED_LANGUAGES = ['any', 'en', 'ar'] as const;
export type FeaturedLanguage = (typeof FEATURED_LANGUAGES)[number];

export const FEATURED_PRIORITY_MIN = 1;
export const FEATURED_PRIORITY_MAX = 100;
export const FEATURED_PRIORITY_DEFAULT = 50;
/** Expired and removed pins stay listed (and restorable) this long, then are purged (§3.3). */
export const FEATURED_KEEP_DAYS = 30;
/**
 * A signed-in viewer who watched this much of a video has finished it: the automatic pick passes it
 * over (R4). Pins never are (owner, 2026-12-10: a pin is the featured video for everyone it targets).
 */
export const FEATURED_FINISHED_PERCENT = 90;
/** F3: the automatic pick rotates among the top N every this many hours. */
export const FEATURED_ROTATION_HOURS = 6;
export const FEATURED_ROTATION_POOL = 5;
/** F9: the automatic pick's age limit in days, and the wider one when nothing qualifies. */
export const FEATURED_MAX_AGE_DAYS = 7;
export const FEATURED_FALLBACK_AGE_DAYS = 30;
/** §3.4: the automatic pick is at least this long (seconds). */
export const FEATURED_MIN_DURATION_S = 120;
/** F10: a fresh upload from a subscription wins when it scores this share of the best. */
export const FEATURED_SUBSCRIPTION_SHARE = 0.8;
export const FEATURED_SUBSCRIPTION_HOURS = 48;

/** Live · Scheduled · Expired · Unavailable (§4.1; "Fallback showing" is per audience, in the preview). */
export type FeaturedPinState = 'live' | 'scheduled' | 'expired' | 'unavailable';

export interface FeaturedPinView {
  id: string;
  surface: FeaturedSurface;
  videoId: string;
  title: string | null;
  titleLocalized?: { en?: string; ar?: string } | null;
  thumbnailUrl?: string | null;
  channelName?: string | null;
  audience: FeaturedAudience;
  language: FeaturedLanguage;
  priority: number;
  startsAt: string | null;
  endsAt: string | null;
  note: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  state: FeaturedPinState;
}

export interface FeaturedNeverView {
  videoId: string;
  title: string | null;
  titleLocalized?: { en?: string; ar?: string } | null;
  thumbnailUrl?: string | null;
  reason: string | null;
  createdBy: string;
  createdAt: string;
}

export interface FeaturedAdminState {
  modes: Record<FeaturedSurface, FeaturedMode>;
  pins: FeaturedPinView[];
  never: FeaturedNeverView[];
}

/** Where the featured video came from for a viewer. */
export type FeaturedSource = 'pin' | 'automatic' | 'newest';

/** What one audience sees now (admin "Showing now"; the public endpoint's metadata). */
export interface FeaturedResolution {
  surface: FeaturedSurface;
  mode: FeaturedMode;
  source: FeaturedSource;
  /** The surface has live pins, but none applies to this viewer: the automatic pick is showing (§3.2). */
  fallback: boolean;
  pinId: string | null;
  video: {
    id: string;
    title: string;
    titleLocalized?: Record<string, string>;
    thumbnailUrl?: string;
    channelName?: string;
    channelNameLocalized?: Record<string, string>;
  } | null;
}

/** Admin preview cells: guests and signed-in viewers (no subscription, no history) × en/ar. */
export const FEATURED_PREVIEW_VIEWERS = ['guests', 'signed_in'] as const;
export type FeaturedPreviewViewer = (typeof FEATURED_PREVIEW_VIEWERS)[number];

export interface FeaturedPreviewCell extends FeaturedResolution {
  viewer: FeaturedPreviewViewer;
  language: 'en' | 'ar';
}

/*
 * One list of pins (admin › Discovery › Pins): featured pins (the top video of Home or Explore,
 * featured_pins) and slot pins (a slot of a home row, Explore's list or a category, discovery_pins)
 * in one place. Each pin carries a live status the api-videos worker computes with the same code
 * the site serves from (lib/ranking/pinStatus.ts): no silent states.
 */

/** The viewers the status models: guests, signed-in viewers, and subscribers of the pinned video's channel. */
export const PIN_STATUS_VIEWERS = ['guests', 'signed_in', 'subscribers'] as const;
export type PinStatusViewer = (typeof PIN_STATUS_VIEWERS)[number];

/** One kind of viewer in one interface language. */
export interface PinSegment {
  viewer: PinStatusViewer;
  language: 'en' | 'ar';
}

/**
 * Why a pin is not showing (to some or all of the viewers it targets):
 *   video_not_public   the video is private, in review, removed or still processing
 *   outranked          another pin wins the same place for these viewers (see `beatenBy`)
 *   no_viewer          its audience and language match no viewer (e.g. subscribers of a video with no channel)
 *   rail_off_home      the home row it is pinned to is switched off
 *   rail_hidden        the home row is not shown (too few videos, or a repeat of an earlier row)
 *   past_rail_end      its slot is past the end of what the page shows
 *   not_ranked         the last ranking run did not place it (run ranking again)
 *   …and the ranking run's skip reasons (DISCOVERY_PIN_SKIP_REASONS).
 */
export const PIN_NOT_SHOWING_REASONS = ['video_not_public', 'outranked', 'no_viewer', 'rail_off_home', 'rail_hidden', 'past_rail_end', 'not_ranked', ...DISCOVERY_PIN_SKIP_REASONS] as const;
export type PinNotShowingReason = (typeof PIN_NOT_SHOWING_REASONS)[number];

/** Why the winning pin wins: an admin made it win ("Make this one win"), or it is the newest. */
export type PinWinReason = 'chosen' | 'newest';

/**
 *   showing      every viewer it targets sees it now
 *   partial      some of the viewers it targets see it; the others see another pin (`beatenBy`)
 *   updating     just changed: the site's caches and ranking catch up (`updatingUntil`)
 *   not_showing  nobody sees it (`reason`)
 *   scheduled    starts later (`startsAt` on the pin)
 */
export type PinStatusKind = 'showing' | 'partial' | 'updating' | 'not_showing' | 'scheduled';

export interface PinLiveStatus {
  /** featured_pins.id or discovery_pins.id */
  pinId: string;
  source: 'featured' | 'slot';
  kind: PinStatusKind;
  /** Who sees it now (viewer kind × language) */
  showingTo: PinSegment[];
  /** Who it targets but sees another pin instead, which one, and why that one wins */
  beatenBy: Array<PinSegment & { pinId: string; why: PinWinReason }>;
  reason: PinNotShowingReason | null;
  /** A slot pin on Home: the slot it shows in, per language (1-based); null where it does not show */
  exploreSlots?: { all: number | null; en: number | null; ar: number | null };
  slots?: { en: number | null; ar: number | null };
  /** While updating: when the change is live everywhere */
  updatingUntil: string | null;
  /** When it went live (best known: the change, or the ranking run that placed it, plus the cache time) */
  liveSince: string | null;
}

export interface PinStatusReport {
  at: string;
  /** Featured pins and slot pins, live or scheduled (ended and removed pins have none) */
  pins: PinLiveStatus[];
  /** A ranking run is queued or running */
  ranking: boolean;
}
