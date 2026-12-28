/** The Studio left navigation, its tabs, and which role can open what (spec §4.1, §5.1). */

import { can, type StudioCapability, type StudioRole } from './permissions';

/** Empty means any role. Otherwise holding one of these is enough. */
type Requires = readonly StudioCapability[];

/**
 * Features the Studio layout passes in: `site` (the channel has a white-label site) and the keys
 * of GET /api/me/features for this channel. An item or tab with a feature that is not true is not
 * shown, and its path is unknown (404), never "no access" (wiki "Hidden when off").
 */
export interface StudioFeatures {
  site?: boolean;
  /** Live streams or premieres: the Live tab */
  live?: boolean;
  /** What the Live tab offers on this channel (wiki E17) */
  liveStreams?: boolean;
  liveChat?: boolean;
  livePremieres?: boolean;
  liveEvents?: boolean;
  liveReminders?: boolean;
  /** Social auto-post: on and at least one network set up (socialAutopost) */
  social?: boolean;
  upload?: boolean;
  bulkSchedule?: boolean;
  siteDomains?: boolean;
  /** Move from YouTube (wiki AUN-YT-IMPORT): on, configured, and this account may import here */
  youtubeImport?: boolean;
  /** Make a Short from part of a video (wiki AUN-SHORTS-EXTRACT): the extractor page and its links */
  shortsExtract?: boolean;
  /** Suggested Shorts on a video (wiki AUN-SHORTS-SUGGEST) */
  shortsSuggest?: boolean;
  /** Suggested Shorts made for new videos without a press (wiki AUN-SHORTS-SUGGEST) */
  shortsSuggestAuto?: boolean;
  studioDuplicates?: boolean;
  /** Channels named on each other's videos (AUN-958) */
  collaborations?: boolean;
}
export type StudioFeature = keyof StudioFeatures;

/** What the Live tab offers: streams, premieres, and what can be set on them. */
export interface LiveOffers {
  streams: boolean;
  premieres: boolean;
  chat: boolean;
  events: boolean;
  /** A start time brings reminders and the upcoming list */
  schedule: boolean;
  /** Other channels named on a recording (AUN-958) */
  collaborations?: boolean;
}

export const liveOffers = (f: StudioFeatures): LiveOffers => ({ streams: f.liveStreams === true, premieres: f.livePremieres === true, chat: f.liveChat === true, events: f.liveEvents === true, schedule: f.liveReminders === true || f.liveEvents === true, collaborations: f.collaborations === true });

export interface StudioTab {
  id: string;
  requires: Requires;
  /** Shown only while this feature is on for the channel */
  feature?: StudioFeature;
  /** Hidden until the work behind it ships */
  available?: boolean;
}

export interface StudioNavItem {
  id: 'dashboard' | 'content' | 'analytics' | 'comments' | 'playlists' | 'customisation' | 'social' | 'site' | 'settings';
  /** Shown only while this feature is on for the channel (StudioFrame `features`) */
  feature?: StudioFeature;
  requires: Requires;
  /** Hidden until the work behind it ships */
  available?: boolean;
  tabs?: readonly StudioTab[];
}

export const STUDIO_NAV: readonly StudioNavItem[] = [
  // Its sections: videos (recent uploads, drafts and scheduled, latest) or comments awaiting review.
  // A role with neither has no Dashboard, and Studio opens its first section instead (studioHomePath).
  { id: 'dashboard', requires: ['video.view_private', 'comment.moderate'] },
  {
    id: 'content',
    requires: [],
    tabs: [
      { id: 'videos', requires: ['video.view_private'] },
      { id: 'duplicates', requires: ['video.view_private'], feature: 'studioDuplicates' },
      // Live streams (either provider, D3); a stream's Go live page needs live.manage
      { id: 'live', requires: ['live.manage', 'live.moderate'], feature: 'live' },
      // Move from YouTube (wiki AUN-YT-IMPORT): whoever can upload to the channel
      { id: 'youtube', requires: ['video.upload'], feature: 'youtubeImport' },
      // Short suggestions across the channel's videos (wiki AUN-SHORTS-SUGGEST §9.3): whoever edits videos
      { id: 'shorts-suggestions', requires: ['video.edit'], feature: 'shortsSuggest' },
      { id: 'collaborations', requires: ['video.view_private'], feature: 'collaborations' },
      { id: 'posts', requires: ['post.manage'] },
    ],
  },
  { id: 'analytics', requires: ['analytics.view'] },
  { id: 'comments', requires: ['comment.moderate'] },
  { id: 'playlists', requires: ['playlist.manage'] },
  {
    id: 'customisation',
    requires: ['channel.edit'],
    tabs: [
      { id: 'profile', requires: ['channel.edit'] },
      { id: 'layout', requires: ['channel.edit'] },
      // Channel design (wiki AUN-CHANNEL-DESIGN §9): owner and channel admins; without the tier it shows the upgrade state
      { id: 'design', requires: ['channel.design'] },
    ],
  },
  // Social auto-post, feeds and webhooks for scheduler tools (wiki AUN-SOCIAL): owner and channel admins
  { id: 'social', requires: ['channel.edit'], feature: 'social' },
  // White-label scholar site (wiki AUN-SCHOLAR-SITES §7.1): owner and channel admins, only when the channel has a site
  { id: 'site', requires: ['channel.edit'], feature: 'site' },
  {
    id: 'settings',
    requires: [],
    tabs: [
      { id: 'general', requires: ['channel.view_private'] },
      { id: 'permissions', requires: ['members.view'] },
      { id: 'brand', requires: [] },
      { id: 'collaborations', requires: ['channel.edit'], feature: 'collaborations' },
    ],
  },
];

function meets(role: StudioRole, requires: Requires): boolean {
  return requires.length === 0 || requires.some((capability) => can(role, capability));
}

const featureOn = (features: StudioFeatures, feature: StudioFeature | undefined) => !feature || features[feature] === true;

export function visibleTabs(role: StudioRole, item: StudioNavItem, features: StudioFeatures = {}): StudioTab[] {
  return (item.tabs ?? []).filter((tab) => tab.available !== false && featureOn(features, tab.feature) && meets(role, tab.requires));
}

/** The items this role sees. An item with tabs needs at least one tab it can open. */
export function visibleNav(role: StudioRole, features: StudioFeatures = {}): StudioNavItem[] {
  return STUDIO_NAV.filter(
    (item) => item.available !== false && featureOn(features, item.feature) && meets(role, item.requires) && (!item.tabs || visibleTabs(role, item, features).length > 0),
  );
}

/** Path below the channel that opens this item: its first tab the role can use. */
export function itemPath(role: StudioRole, item: StudioNavItem, features: StudioFeatures = {}): string {
  const [tab] = visibleTabs(role, item, features);
  return tab ? `${item.id}/${tab.id}` : item.id;
}

export type PathAccess =
  | { status: 'ok' }
  | { status: 'redirect'; path: string }
  | { status: 'forbidden' }
  | { status: 'unknown' };

/**
 * Whether this role can open a Studio path, given as segments below the channel. A path behind a
 * feature that is off is unknown (404), so a hidden feature leaves no trace.
 */
export function checkPath(role: StudioRole, segments: readonly string[], features: StudioFeatures = {}): PathAccess {
  const [itemId, tabId, , action] = segments;
  const item = STUDIO_NAV.find((candidate) => candidate.id === itemId);
  if (!item || item.available === false) return { status: 'unknown' };

  // A role without access still gets "no access"; for a role with access, a feature that is off is unknown
  if (!item.tabs) {
    // Playlists has its own pages: playlists/new and playlists/{playlistId}
    const depth = item.id === 'playlists' ? 2 : 1;
    if (segments.length > depth) return { status: 'unknown' };
    if (!meets(role, item.requires)) return { status: 'forbidden' };
    return featureOn(features, item.feature) ? { status: 'ok' } : { status: 'unknown' };
  }
  if (!featureOn(features, item.feature)) return { status: 'unknown' };

  if (!tabId) {
    return visibleTabs(role, item, features).length > 0 ? { status: 'redirect', path: itemPath(role, item, features) } : { status: 'forbidden' };
  }
  const tab = item.tabs.find((candidate) => candidate.id === tabId);
  if (!tab || tab.available === false) return { status: 'unknown' };
  // Make a Short (wiki AUN-SHORTS-EXTRACT): unknown (404) for every role while the switch is off
  if (item.id === 'content' && tab.id === 'videos' && action === 'extract-short') {
    if (segments.length !== 4 || features.shortsExtract !== true) return { status: 'unknown' };
    if (!meets(role, tab.requires) || !can(role, 'video.edit') || !can(role, 'video.upload')) return { status: 'forbidden' };
    return { status: 'ok' };
  }
  // Short suggestions (wiki AUN-SHORTS-SUGGEST): unknown (404) for every role while the switch is off
  if (item.id === 'content' && tab.id === 'shorts-suggestions') {
    if (segments.length !== 2 || !featureOn(features, tab.feature)) return { status: 'unknown' };
    return meets(role, tab.requires) ? { status: 'ok' } : { status: 'forbidden' };
  }
  if (!meets(role, tab.requires)) return { status: 'forbidden' };
  if (!featureOn(features, tab.feature)) return { status: 'unknown' };

  // A stream's Go live page (content/live/{streamId}) shows encoder settings
  if (item.id === 'content' && tab.id === 'live' && segments.length > 2) {
    if (segments.length !== 3) return { status: 'unknown' };
    if (!can(role, 'live.manage')) return { status: 'forbidden' };
  }

  // A post's pages: content/posts/new and content/posts/{postId}/edit
  if (item.id === 'content' && tab.id === 'posts' && segments.length > 2) {
    const ok = (segments.length === 3 && segments[2] === 'new') || (segments.length === 4 && segments[3] === 'edit');
    if (!ok) return { status: 'unknown' };
  }

  // Shared numbers of a video this channel is credited on: content/collaborations/{id}/analytics
  if (item.id === 'content' && tab.id === 'collaborations' && segments.length > 2) {
    if (segments.length !== 4 || action !== 'analytics') return { status: 'unknown' };
    if (!can(role, 'analytics.view')) return { status: 'forbidden' };
  }

  // Other tabs have no pages below them (Videos and Live are handled here and below)
  if (item.id !== 'content' && segments.length > 2) return { status: 'unknown' };

  // Per-video pages under the Videos tab have their own capability
  if (item.id === 'content' && tab.id === 'videos' && action) {
    const needed: StudioCapability | undefined = (action === 'edit' || action === 'titles') ? 'video.edit' : action === 'analytics' ? 'analytics.view' : undefined;
    if (!needed || segments.length !== 4) return { status: 'unknown' };
    if (!can(role, needed)) return { status: 'forbidden' };
  }
  return { status: 'ok' };
}

/**
 * Where Studio opens for this role: Dashboard, or when none of its sections is left for the role,
 * the first section it can open (Content first). Owner review 2026-11-16: no hollow pages.
 */
export function studioHomePath(role: StudioRole, features: StudioFeatures = {}): string {
  const items = visibleNav(role, features);
  if (items.some((item) => item.id === 'dashboard')) return 'dashboard';
  const [first] = items;
  return first ? itemPath(role, first, features) : 'dashboard';
}

/** The same page on another channel, without any nested id. Falls back to where Studio opens. */
export function switchedPath(segments: readonly string[], role: StudioRole, features: StudioFeatures = {}): string {
  const top = segments.slice(0, 2);
  const access = checkPath(role, top, features);
  if (access.status === 'ok') return top.join('/');
  if (access.status === 'redirect') return access.path;
  return studioHomePath(role, features);
}
