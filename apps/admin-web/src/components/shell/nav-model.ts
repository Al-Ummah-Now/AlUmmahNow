/**
 * The admin's navigation: every section, its group, its icon and who sees it.
 * Kept apart from React so visibility, the active item and breadcrumbs can be
 * tested without a browser (test/nav-model.test.ts).
 */
import type { MessageKey } from '@/i18n/translate';
import type { IconName } from './icons';
import { formatNumber } from '@al-ummah/shared-types';

/** Sidebar width preference: the full sidebar or the icon rail (tablet and wider). */
export const NAV_COOKIE = 'admin_nav';

export type NavGroupId = 'overview' | 'moderation' | 'content' | 'people' | 'media' | 'operations' | 'site';

/** What the signed-in admin may open; computed on the server from the role (src/lib/roles.ts). */
export interface NavAccess {
  /** contact:read, which also gates Video formats (videos:format): admins and super admins */
  contact: boolean;
  /** videos:processing */
  processing: boolean;
  /** errors:read */
  errors: boolean;
  /** users:manage (Legacy profiles) */
  manageUsers: boolean;
  /** Invites list (/users/invites): reads are open to every admin role; false hides the Invites tab */
  invites?: boolean;
  /** videos:uploads */
  staleUploads: boolean;
  /** audit:read (Audit log: admins and super admins) */
  audit?: boolean;
  /** media:manage (Media pipeline: delivery comparison, transcodes, providers, backfill, playback quality) */
  media: boolean;
  /** media:read (Media pipeline › Overview: the live transcoder); moderators too. Absent: no */
  mediaRead?: boolean;
  /** ops:read (Operations: platform analytics per environment) */
  ops: boolean;
  /** billing:read (Payments: providers, prices, tax, subscriptions); admins and super admins */
  billing?: boolean;
  /** ads:read (our own ads): admins and super admins */
  ads?: boolean;
  /** A content or senior reviewer with no admin role (VR7): only the review queue is shown */
  reviewOnly?: boolean;
  /** settings:manage (Remote config for the apps): admins and super admins */
  settings?: boolean;
  /** emails:manage (Settings › Emails: the system emails' wording): admins and super admins */
  emails?: boolean;
  /** imports:manage (Imports: Admin Tools batches and files): admins and super admins */
  imports?: boolean;
  /** Super admin: CSAM cases (docs/specs/CSAM-RESPONSE.md), which no other role may open */
  superAdmin?: boolean;
}

/** Live counts shown on nav items; null hides the badge. */
export interface NavBadges {
  contact?: number | null;
  errors?: number | null;
  /** Pending tier requests (wiki AUN-TIER-REQUESTS) */
  tierRequests?: number | null;
  /** Change requests waiting for the signed-in admin (wiki AUN-WORKFLOWS) */
  approvals?: number | null;
}

export interface NavItem {
  href: string;
  /** Where the link goes when it is not `href`: a split area's first tab this admin may open (visibleItems) */
  to?: string;
  label: MessageKey;
  icon: IconName;
  group: NavGroupId;
  /** Absent: everyone with an admin role */
  requires?: (access: NavAccess) => boolean;
  /** Shown in the review-only shell too (content and senior reviewers) */
  reviewers?: boolean;
  badge?: keyof NavBadges;
  /** Testid of the badge, kept from the old top nav for the E2E suite */
  badgeTestId?: string;
  badgeLabel?: MessageKey;
}

export const NAV_GROUPS: { id: NavGroupId; label: MessageKey }[] = [
  { id: 'overview', label: 'nav.groupOverview' },
  { id: 'moderation', label: 'nav.groupModeration' },
  { id: 'content', label: 'nav.groupContent' },
  { id: 'people', label: 'nav.groupPeople' },
  { id: 'media', label: 'nav.groupMedia' },
  { id: 'operations', label: 'nav.groupOperations' },
  { id: 'site', label: 'nav.groupSite' },
];

export const NAV_ITEMS: NavItem[] = [
  { href: '/dashboard', label: 'nav.dashboard', icon: 'home', group: 'overview' },
  // Analytics (owner 2026-12-01: one place for the analytics): site visits, web vitals, playback quality. Shown when
  // the admin may open any of its tabs (SUB_PAGES), like every split area
  { href: '/analytics', label: 'nav.analytics', icon: 'activity', group: 'overview' },

  { href: '/moderation', label: 'nav.moderation', icon: 'flag', group: 'moderation' },
  { href: '/moderation/review', label: 'nav.videoReview', icon: 'flag', group: 'moderation', reviewers: true },
  { href: '/moderation/ai', label: 'nav.aiModeration', icon: 'spark', group: 'moderation' },
  // CSAM cases: takedown, evidence, NCMEC report (docs/specs/CSAM-RESPONSE.md); super admins only
  { href: '/moderation/csam', label: 'nav.csam', icon: 'flag', group: 'moderation', requires: (a) => a.superAdmin === true },
  // Native Admin app alerts (wiki AUN-ADMIN-NATIVE): on-call rota, escalation, staff devices, timings
  { href: '/review-alerts', label: 'nav.reviewAlerts', icon: 'clock', group: 'moderation' },
  { href: '/comments', label: 'nav.comments', icon: 'chat', group: 'moderation' },
  { href: '/community', label: 'nav.community', icon: 'people', group: 'moderation' },
  {
    href: '/contact', label: 'nav.contact', icon: 'inbox', group: 'moderation',
    requires: (a) => a.contact, badge: 'contact', badgeTestId: 'contact-nav-badge', badgeLabel: 'contact.navBadge',
  },

  { href: '/videos', label: 'nav.videos', icon: 'film', group: 'content' },
  { href: '/channels', label: 'nav.channels', icon: 'tv', group: 'content' },
  { href: '/playlists', label: 'nav.playlists', icon: 'list', group: 'content' },
  // Video categories (admin-managed): every admin reads, videos:categories changes
  // Imports (wiki TOOLS-ADMIN TA-8): Admin Tools batches, their files and what became of each; imports:manage
  { href: '/imports', label: 'nav.imports', icon: 'archive', group: 'content', requires: (a) => a.imports === true },
  { href: '/categories', label: 'nav.categories', icon: 'tag', group: 'content' },
  { href: '/category-suggestions', label: 'nav.categorySuggestions', icon: 'tag', group: 'content' },
  // Discovery (wiki E07): ranked lists, home rail order, pins and exclusions; every admin reads, discovery:manage changes
  { href: '/discovery', label: 'nav.discovery', icon: 'spark', group: 'content' },
  // Our own ads (wiki AUN-ADS): campaigns, sponsors, where ads show, what we refuse; ads:read
  { href: '/ads', label: 'nav.ads', icon: 'flag', group: 'content', requires: (a) => a.ads === true },
  { href: '/translations', label: 'nav.translations', icon: 'globe', group: 'content' },
  // Captions & translation (AUN-CAPTIONS): budgets, models, DeepL, inline fair use, viewer titles, Quran editions; creators:manage changes
  { href: '/captions-settings', label: 'nav.captionSettings', icon: 'sliders', group: 'content' },

  { href: '/users', label: 'nav.users', icon: 'user', group: 'people' },
  // Creator tier limits (a user's tier is set on the Users list and the user page); every admin reads, creators:manage changes
  { href: '/tiers', label: 'nav.tiers', icon: 'crown', group: 'people' },
  { href: '/tier-requests', label: 'nav.tierRequests', icon: 'request', group: 'people', badge: 'tierRequests', badgeTestId: 'tier-requests-nav-badge', badgeLabel: 'tierRequests.navBadge' },
  // Payments (wiki AUN-SUBS): providers, prices, tax, subscriptions; billing:read, changes per billing permission
  { href: '/payments', label: 'nav.payments', icon: 'card', group: 'people', requires: (a) => a.billing === true },
  { href: '/auth-requests', label: 'nav.authRequests', icon: 'key', group: 'people' },
  // Profile emails compared with the sign-in accounts; super admins only
  { href: '/profile-emails', label: 'nav.profileEmails', icon: 'key', group: 'people', requires: (a) => a.superAdmin === true },
  { href: '/legacy-profiles', label: 'nav.legacyProfiles', icon: 'archive', group: 'people', requires: (a) => a.manageUsers },

  // Media pipeline (owner 2026-12-01: "why processing is not made into 2 tab or even better why its video list not
  // with delivery"): processing, transcodes, delivery, providers and the repairs of video files, one area
  { href: '/media', label: 'nav.media', icon: 'cpu', group: 'media' },
  // Live providers (D3): routing, providers, overrides, sessions, comparison; every admin reads, live:manage changes
  { href: '/live-streaming', label: 'nav.liveStreaming', icon: 'activity', group: 'media' },

  // Operations: the platform's resources, bot protection, background jobs and indices; shown when any tab is open to the admin
  { href: '/operations', label: 'nav.operations', icon: 'activity', group: 'operations' },
  // Costs (COST-1): budget, forecast, alert emails; super admins also set the collector's keys and alert settings; ops:read
  { href: '/costs', label: 'nav.costs', icon: 'tag', group: 'operations', requires: (a) => a.ops },
  // Audit log (issue #711): every admin action, filtered by person, item, area, action and date; audit:read
  { href: '/audit', label: 'nav.audit', icon: 'list', group: 'operations', requires: (a) => a.audit === true },
  {
    href: '/errors', label: 'nav.errors', icon: 'alert', group: 'operations',
    requires: (a) => a.errors || a.processing, badge: 'errors', badgeTestId: 'errors-nav-badge', badgeLabel: 'errorsPage.navBadge',
  },
  // Public status page: incidents and maintenance (docs/status-page/README.md); admins (status:manage)
  { href: '/status', label: 'nav.status', icon: 'alert', group: 'operations', requires: (a) => a.ops },

  // Approval workflows (wiki AUN-WORKFLOWS §10): every admin role sees requests; admin-api decides who may act
  { href: '/approvals', label: 'nav.approvals', icon: 'check', group: 'site', badge: 'approvals', badgeTestId: 'approvals-nav-badge', badgeLabel: 'workflows.navBadge' },
  { href: '/site-theme', label: 'nav.siteTheme', icon: 'palette', group: 'site' },
  // Features (wiki AUN-FEATURES, O39): every switchable feature on one page; every admin reads (features:read), admins change (features:manage)
  { href: '/features', label: 'nav.features', icon: 'toggle', group: 'site' },
  { href: '/platform-settings', label: 'nav.platformSettings', icon: 'sliders', group: 'site' },
  // Settings › Emails: the system emails' wording in en + ar, versions, preview, test send (emails:manage)
  { href: '/settings/emails', label: 'nav.emails', icon: 'inbox', group: 'site', requires: (a) => a.emails === true },
  // Universal links / App Links files and app attestation (NAT-REL): every admin reads, admins change
  { href: '/mobile-apps', label: 'nav.mobileApps', icon: 'phone', group: 'site' },
  { href: '/release-notes', label: 'nav.releaseNotes', icon: 'list', group: 'site' },
  { href: '/app-config', label: 'nav.appConfig', icon: 'sliders', group: 'site', requires: (a) => a.settings === true },
  // Age rules (wiki E20 §5.2): the age for each thing and what the switch still needs; super admins save
  { href: '/age-rules', label: 'nav.ageRules', icon: 'sliders', group: 'site', requires: (a) => a.settings === true },
  // Social auto-post (wiki AUN-SOCIAL): kill switches, X spend cap, network setup; every admin reads, settings:manage changes
  { href: '/social', label: 'nav.socialPosting', icon: 'globe', group: 'site' },
  // White-label scholar sites (wiki AUN-SCHOLAR-SITES §8): every admin reads, creators:manage changes
  { href: '/sites', label: 'nav.scholarSites', icon: 'globe', group: 'site' },
  // Newsletter (AlUmmahNowUI#6): www sign-ups, issues in en + ar; newsletter:manage = admins and super admins, as contact:read
  { href: '/newsletter', label: 'nav.newsletter', icon: 'inbox', group: 'site', requires: (a) => a.contact },
  { href: '/deleted', label: 'nav.deleted', icon: 'trash', group: 'site' },
  // Admin help guide (wiki AUN-ADMIN-HELP): every setting explained, en + ar; every admin role reads it
  { href: '/help', label: 'nav.adminHelp', icon: 'help', group: 'site' },
];

/**
 * One tab of an area split into sub-pages (owner, 2026-11-30: "pages like delivery should be split to tabs if not
 * more pages"). Each tab is its own route, so links, back/forward and refresh keep it and each loads only its own
 * data. The sidebar keeps one entry per area; the tab bar (components/PageTabs.tsx), the breadcrumb and ⌘K read
 * the tabs from here.
 */
export interface SubPage {
  /** Stable id: the tab's test id is `<area>-tab-<id>` */
  id: string;
  href: string;
  label: MessageKey;
  /** Absent: whoever sees the area */
  requires?: (access: NavAccess) => boolean;
}

/** The areas split into sub-pages; the first tab of each is the area's own page (its sidebar link). */
export const SUB_PAGES: Record<string, SubPage[]> = {
  // Media pipeline: moderators (media:read) see the Overview (the live transcoder) only; the rest by its own permission
  '/media': [
    { id: 'overview', href: '/media', label: 'subPages.media.overview', requires: (a) => a.mediaRead === true },
    { id: 'processing', href: '/media/processing', label: 'subPages.media.processing', requires: (a) => a.processing },
    { id: 'troubleshooting', href: '/media/troubleshooting', label: 'subPages.media.troubleshooting', requires: (a) => a.media },
    { id: 'delivery', href: '/media/delivery', label: 'subPages.media.delivery', requires: (a) => a.media },
    { id: 'providers', href: '/media/providers', label: 'subPages.media.providers', requires: (a) => a.media },
    // Playback failures (owner 2026-12-20): videos players could not play, real viewers against bots, request and response
    { id: 'playback-failures', href: '/media/playback-failures', label: 'subPages.media.playbackFailures', requires: (a) => a.media },
    { id: 'thumbnails', href: '/media/thumbnails', label: 'subPages.media.thumbnails', requires: (a) => a.processing },
    { id: 'hdr', href: '/media/hdr', label: 'subPages.media.hdr', requires: (a) => a.media },
    // "Make missing MP4s (most viewed first)": super admins only (admin-api /api/media/mp4-missing)
    { id: 'mp4', href: '/media/mp4', label: 'subPages.media.mp4', requires: (a) => a.superAdmin === true },
    { id: 'formats', href: '/media/formats', label: 'subPages.media.formats', requires: (a) => a.contact },
    { id: 'uploads', href: '/media/uploads', label: 'subPages.media.uploads', requires: (a) => a.staleUploads },
    { id: 'stale-uploads', href: '/media/stale-uploads', label: 'subPages.media.staleUploads', requires: (a) => a.staleUploads },
    { id: 'backfill', href: '/media/backfill', label: 'subPages.media.backfill', requires: (a) => a.media },
  ],
  '/analytics': [
    { id: 'visits', href: '/analytics', label: 'subPages.analytics.visits' },
    { id: 'web-vitals', href: '/analytics/web-vitals', label: 'subPages.analytics.vitals', requires: (a) => a.ops },
    { id: 'playback', href: '/analytics/playback', label: 'subPages.analytics.playback', requires: (a) => a.media },
  ],
  '/operations': [
    { id: 'overview', href: '/operations', label: 'subPages.operations.overview', requires: (a) => a.ops },
    { id: 'worker', href: '/operations/worker', label: 'operations.tabs.worker', requires: (a) => a.ops },
    { id: 'd1', href: '/operations/d1', label: 'operations.tabs.d1', requires: (a) => a.ops },
    { id: 'r2', href: '/operations/r2', label: 'operations.tabs.r2', requires: (a) => a.ops },
    { id: 'queue', href: '/operations/queue', label: 'operations.tabs.queue', requires: (a) => a.ops },
    { id: 'kv', href: '/operations/kv', label: 'operations.tabs.kv', requires: (a) => a.ops },
    { id: 'do', href: '/operations/do', label: 'operations.tabs.do', requires: (a) => a.ops },
    { id: 'abuse', href: '/operations/abuse', label: 'subPages.operations.abuse', requires: (a) => a.ops },
    { id: 'jobs', href: '/operations/jobs', label: 'subPages.operations.jobs' },
    // Captions jobs: transcription and translation jobs and today's caption budget; read by every admin, creators:manage acts
    { id: 'caption-jobs', href: '/operations/caption-jobs', label: 'subPages.operations.captionJobs' },
    // Shorts jobs (wiki AUN-SHORTS-SUGGEST, AUN-SHORTS-EXTRACT): suggestion runs and exports with their numbers; read by every admin, creators:manage acts
    { id: 'shorts-jobs', href: '/operations/shorts-jobs', label: 'subPages.operations.shortsJobs' },
    // Agents (wiki AUN-AGENTS §8.3): the block list, requests per app and URL pulls; ops:read reads (like Abuse), creators:manage blocks
    { id: 'agents', href: '/operations/agents', label: 'subPages.operations.agents', requires: (a) => a.ops },
    { id: 'indices', href: '/operations/indices', label: 'subPages.operations.indices' },
  ],
  '/costs': [
    { id: 'overview', href: '/costs', label: 'subPages.costs.overview' },
    { id: 'cloudflare', href: '/costs/cloudflare', label: 'subPages.costs.cloudflare' },
    { id: 'trend', href: '/costs/trend', label: 'subPages.costs.trend' },
    { id: 'fixed', href: '/costs/fixed', label: 'subPages.costs.fixed' },
    { id: 'alerts', href: '/costs/alerts', label: 'subPages.costs.alerts' },
    // The collector's keys, and the plans and rates every estimate uses: super admins only (ops:manage), so nobody else sees the tabs
    { id: 'connections', href: '/costs/connections', label: 'subPages.costs.connections', requires: (a) => a.superAdmin === true },
    { id: 'rates', href: '/costs/rates', label: 'subPages.costs.rates', requires: (a) => a.superAdmin === true },
  ],
  '/newsletter': [
    { id: 'issues', href: '/newsletter', label: 'newsletter.tabs.issues' },
    { id: 'subscribers', href: '/newsletter/subscribers', label: 'newsletter.tabs.subscribers' },
  ],
  // Captions & translation (owner 2026-12-20: "why is this page not split into tabs?"): every admin reads it; the draft
  // of the settings form lives in the area's layout, so moving between tabs keeps every edit
  '/captions-settings': [
    { id: 'budget', href: '/captions-settings', label: 'subPages.captions.budget' },
    { id: 'transcription', href: '/captions-settings/transcription', label: 'subPages.captions.transcription' },
    { id: 'translation', href: '/captions-settings/translation', label: 'subPages.captions.translation' },
    { id: 'deepl-key', href: '/captions-settings/deepl-key', label: 'subPages.captions.deeplKey' },
    { id: 'titles', href: '/captions-settings/titles', label: 'subPages.captions.titles' },
    { id: 'quran', href: '/captions-settings/quran', label: 'subPages.captions.quran' },
    { id: 'history', href: '/captions-settings/history', label: 'subPages.captions.history' },
  ],
  // Platform settings (owner 2026-12-20: a Save is the end of its page): one Save per tab
  '/platform-settings': [
    { id: 'limits', href: '/platform-settings', label: 'subPages.platform.limits' },
    { id: 'retention', href: '/platform-settings/retention', label: 'subPages.platform.retention' },
    { id: 'notifications', href: '/platform-settings/notifications', label: 'subPages.platform.notifications' },
    // Moving from YouTube (admin-api needs media:manage to read it) and Qaf (super admins)
    { id: 'integrations', href: '/platform-settings/integrations', label: 'subPages.platform.integrations', requires: (a) => a.media },
    { id: 'credentials', href: '/platform-settings/credentials', label: 'subPages.platform.credentials', requires: (a) => a.superAdmin === true },
  ],
  // Discovery (owner 2026-12-20): each tab's add form is its last thing
  '/discovery': [
    { id: 'pins', href: '/discovery', label: 'subPages.discovery.pins' },
    { id: 'featured', href: '/discovery/featured', label: 'subPages.discovery.featured' },
    { id: 'home', href: '/discovery/home', label: 'subPages.discovery.home' },
    { id: 'channels', href: '/discovery/channels', label: 'subPages.discovery.channels' },
    { id: 'exclusions', href: '/discovery/exclusions', label: 'subPages.discovery.exclusions' },
    { id: 'history', href: '/discovery/history', label: 'subPages.discovery.history' },
  ],
  '/ads': [
    { id: 'campaigns', href: '/ads', label: 'ads.tabs.campaigns', requires: (a) => a.ads === true },
    { id: 'sponsors', href: '/ads/sponsors', label: 'ads.tabs.sponsors', requires: (a) => a.ads === true },
    { id: 'places', href: '/ads/places', label: 'ads.tabs.places', requires: (a) => a.ads === true },
    { id: 'refused', href: '/ads/refused', label: 'ads.tabs.refused', requires: (a) => a.ads === true },
    { id: 'history', href: '/ads/history', label: 'ads.tabs.history', requires: (a) => a.ads === true },
  ],
  // Live streaming: the settings on one tab, the lists on their own
  '/live-streaming': [
    { id: 'settings', href: '/live-streaming', label: 'subPages.live.settings' },
    { id: 'overrides', href: '/live-streaming/overrides', label: 'subPages.live.overrides' },
    { id: 'sessions', href: '/live-streaming/sessions', label: 'subPages.live.sessions' },
    { id: 'comparison', href: '/live-streaming/comparison', label: 'subPages.live.comparison' },
    { id: 'history', href: '/live-streaming/history', label: 'subPages.live.history' },
  ],
  '/social': [
    { id: 'settings', href: '/social', label: 'subPages.social.settings' },
    { id: 'credentials', href: '/social/credentials', label: 'subPages.social.credentials' },
    { id: 'accounts', href: '/social/accounts', label: 'subPages.social.accounts' },
    { id: 'activity', href: '/social/activity', label: 'subPages.social.activity' },
    { id: 'history', href: '/social/history', label: 'subPages.social.history' },
  ],
  '/status': [
    { id: 'incidents', href: '/status', label: 'subPages.status.incidents', requires: (a) => a.ops },
    { id: 'new', href: '/status/new', label: 'subPages.status.new', requires: (a) => a.ops },
    { id: 'checks', href: '/status/checks', label: 'subPages.status.checks', requires: (a) => a.ops },
    { id: 'subscriptions', href: '/status/subscriptions', label: 'subPages.status.subscriptions', requires: (a) => a.ops },
    { id: 'webhooks', href: '/status/webhooks', label: 'subPages.status.webhooks', requires: (a) => a.ops },
  ],
  // Videos in review, the kids check (owner 2026-12-23) and women blurred: each a person's decision, for the same people
  '/moderation/review': [
    { id: 'videos', href: '/moderation/review', label: 'nav.videoReview' },
    { id: 'kids', href: '/moderation/review/kids', label: 'subPages.review.kids' },
    { id: 'women', href: '/moderation/review/women', label: 'subPages.review.women' },
  ],
  // Comments: the list, and whether every new comment waits for its channel (one Save per tab)
  '/comments': [
    { id: 'list', href: '/comments', label: 'nav.comments' },
    { id: 'settings', href: '/comments/settings', label: 'subPages.comments.settings' },
  ],
  '/users': [
    { id: 'users', href: '/users', label: 'nav.users' },
    { id: 'invites', href: '/users/invites', label: 'subPages.users.invites', requires: (a) => a.invites !== false },
  ],
};

/** The tabs of an area this admin may open, in order. */
export function visibleSubPages(area: string, access: NavAccess): SubPage[] {
  return (SUB_PAGES[area] ?? []).filter((p) => !p.requires || p.requires(access));
}

/** The tab a path is on: the most specific match; the area's own page only on its exact path. */
export function currentSubPage(area: string, pathname: string): SubPage | undefined {
  const pages = SUB_PAGES[area] ?? [];
  const below = pages
    .filter((p) => p.href !== area && (pathname === p.href || pathname.startsWith(`${p.href}/`)))
    .sort((a, b) => b.href.length - a.href.length)[0];
  return below ?? (pathname === area ? pages.find((p) => p.href === area) : undefined);
}

/**
 * The palette's pages: the sidebar's items, then the tabs of the split areas (all but each area's own page, which
 * is the item itself), each carrying its area's label so the palette shows "Delivery › Jobs".
 */
export function pageEntries(items: NavItem[], access: NavAccess): (NavItem & { parent?: MessageKey })[] {
  const tabs = items.flatMap((item) =>
    visibleSubPages(item.href, access)
      // The item itself already goes to the area's own page, or to its first open tab (`to`)
      .filter((p) => p.href !== (item.to ?? item.href))
      .map((p) => ({ ...item, href: p.href, to: undefined, label: p.label, parent: item.label, badge: undefined })),
  );
  return [...items, ...tabs];
}

/**
 * The sidebar items this admin may open. A split area (SUB_PAGES) is shown when any of its tabs is open to the
 * admin, and its link goes to the first such tab (`to`), so nobody lands on a tab they may not open.
 */
export function visibleItems(access: NavAccess): NavItem[] {
  if (access.reviewOnly) return NAV_ITEMS.filter((item) => item.reviewers);
  return NAV_ITEMS.flatMap((item) => {
    if (item.requires && !item.requires(access)) return [];
    if (!SUB_PAGES[item.href]) return [item];
    const first = visibleSubPages(item.href, access)[0];
    if (!first) return [];
    return [first.href === item.href ? item : { ...item, to: first.href }];
  });
}

/** Where an area's own path sends this admin: null when they may open it, else their first open tab (or none). */
export function areaLanding(area: string, access: NavAccess): { allowed: boolean; first: SubPage | undefined } {
  const pages = visibleSubPages(area, access);
  return { allowed: pages.some((p) => p.href === area), first: pages[0] };
}

/** The groups that have at least one visible item, each with its items, in order. */
export function groupedItems(access: NavAccess): { id: NavGroupId; label: MessageKey; items: NavItem[] }[] {
  const items = visibleItems(access);
  return NAV_GROUPS.map((g) => ({ ...g, items: items.filter((i) => i.group === g.id) })).filter((g) => g.items.length > 0);
}

/** The item for a path: the most specific match wins, so /moderation/ai does not also mark /moderation. */
export function activeItem(pathname: string, items: NavItem[]): NavItem | undefined {
  return items
    .filter((i) => pathname === i.href || pathname.startsWith(`${i.href}/`))
    .sort((a, b) => b.href.length - a.href.length)[0];
}

export interface Crumb {
  label: MessageKey;
  /** Absent for the current page */
  href?: string;
}

/**
 * Group, then section, then the tab of a split area (SUB_PAGES). On a page below a
 * section (a detail page, a sub-page), the section links back to its list.
 */
export function breadcrumbs(pathname: string, items: NavItem[]): Crumb[] {
  const item = activeItem(pathname, items);
  if (!item) return [];
  const group = NAV_GROUPS.find((g) => g.id === item.group)!;
  const crumbs: Crumb[] = [];
  // Not over an area named like its group ("Operations › Operations › Jobs")
  if (group.id !== 'overview' && !(group.id === 'operations' && item.href === '/operations')) crumbs.push({ label: group.label });
  crumbs.push(pathname === item.href ? { label: item.label } : { label: item.label, href: item.href });
  // A split area: its tab comes last (on the area's own page too, so the crumb always names the tab,
  // unless the tab carries the area's own label like People › Users)
  const tab = currentSubPage(item.href, pathname);
  if (tab && tab.label !== item.label) crumbs.push({ label: tab.label });
  return crumbs;
}

/** Badge text: 99+ above 99, nothing for zero or unknown. */
export function badgeText(count: number | null | undefined, locale = 'en'): string | null {
  if (!count || count < 1) return null;
  return count > 99 ? `${formatNumber(locale, 99)}+` : formatNumber(locale, count);
}
