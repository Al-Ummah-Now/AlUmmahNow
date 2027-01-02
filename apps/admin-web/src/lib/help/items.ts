/**
 * The guide's card and sign sections (owner rule 2026-12-09): one section per help id, at the anchor
 * "Learn more" opens (lib/help/ids.ts). Framework-free: the guide pages and the tests read it.
 */
import type { MessageKey, Translator } from '@/i18n/translate';
import { HELP_ITEM_AREAS, HELP_REGISTRY, helpAnchor, helpHref, helpText, type HelpId, type HelpItemArea, type HelpKind } from './ids';
import type { HelpSearchItem } from './search';

/** The admin page each area's cards are on ("Open the page"). */
export const HELP_ITEM_ROUTES: Record<HelpItemArea, string> = {
  costs: '/costs',
  operations: '/operations',
  moderation: '/moderation',
  errors: '/errors',
  'review-alerts': '/review-alerts',
  comments: '/comments',
  community: '/community',
  contact: '/contact',
  approvals: '/approvals',
  audit: '/audit',
  'auth-requests': '/auth-requests',
  'category-suggestions': '/category-suggestions',
  content: '/videos',
  videos: '/videos',
  channels: '/channels',
  playlists: '/playlists',
  imports: '/imports',
  deleted: '/deleted',
  media: '/media',
  'live-streaming': '/live-streaming',
  captions: '/captions-settings',
  categories: '/categories',
  translations: '/translations',
  users: '/users',
  invites: '/users/invites',
  tiers: '/tiers',
  'tier-requests': '/tier-requests',
  emails: '/settings/emails',
  'platform-settings': '/platform-settings',
  'site-theme': '/site-theme',
  'app-config': '/app-config',
  'release-notes': '/release-notes',
  features: '/features',
  payments: '/payments',
  'age-rules': '/age-rules',
  notifications: '/notifications',
  'profile-emails': '/profile-emails',
  dashboard: '/dashboard',
  'web-vitals': '/analytics/web-vitals',
  'site-visits': '/analytics',
  discovery: '/discovery',
  ads: '/ads',
  'mobile-apps': '/mobile-apps',
  newsletter: '/newsletter',
  social: '/social',
  status: '/status',
  sites: '/sites',
};

export interface HelpItemSection {
  id: HelpId;
  anchor: string;
  href: string;
  kind: HelpKind;
  label: string;
  tip: string;
  body: string;
}

export function isHelpItemArea(slug: string): slug is HelpItemArea {
  return (HELP_ITEM_AREAS as readonly string[]).includes(slug);
}

export function helpItemSections(t: Translator, area: HelpItemArea): HelpItemSection[] {
  return Object.entries(HELP_REGISTRY[area]).map(([name, kind]) => {
    const id = `${area}.${name}` as HelpId;
    return { id, anchor: helpAnchor(id), href: helpHref(id), kind: kind as HelpKind, label: t(helpText(id, 'label')), tip: t(helpText(id, 'tip')), body: t(helpText(id, 'body')) };
  });
}

export function helpItemAreaText(t: Translator, area: HelpItemArea): { title: string; intro: string } {
  return { title: t(`help.areas.${area}.title` as MessageKey), intro: t(`help.areas.${area}.intro` as MessageKey) };
}

/** The search box's entries for every card and sign. */
export function helpItemSearch(t: Translator): HelpSearchItem[] {
  return HELP_ITEM_AREAS.flatMap((area) => {
    const { title } = helpItemAreaText(t, area);
    return helpItemSections(t, area).map((s) => ({ href: s.href, label: s.label, area: title, summary: s.tip }));
  });
}
