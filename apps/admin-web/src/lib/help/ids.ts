/**
 * The help-id registry (owner rule 2026-12-09: every card has a "!" linking to the admin help, every
 * tag, icon, colour, bar and chart has a tooltip). One stable, readable id per card or sign,
 * `<area>.<name>` (lower case, words joined by hyphens): `costs.budget`, `costs.provenance`. The id is
 * what the page names (HelpCard `help`, Tip `help`, a chart's `help`); this file says where its help
 * lives, so the admin help can move (to the wiki-sourced guide, where these ids become frontmatter
 * keys) by changing `helpHref` alone, never the pages.
 *
 * Today "Learn more" opens `/help/<area>#<name>`, the area's section of the admin guide, and the
 * texts are admin i18n (`help.items.<area>.<name>.{label,tip,body}`, en and ar):
 *  - label: the card's or sign's name;
 *  - tip: one or two plain sentences, the short version of the guide's section (the tooltip);
 *  - body: the guide's section: what it shows, how to read it, what its colours mean.
 * test/card-help.test.ts checks every id has all three in both languages and is used on a page.
 */
import type { MessageKey } from '@/i18n/translate';

/** What the id is on the page: the guide groups them. */
export type HelpKind = 'card' | 'badge' | 'icon' | 'colour' | 'bar' | 'chart';

/** Areas of the guide that hold card and sign help, in guide order. */
export const HELP_ITEM_AREAS = ['costs', 'operations', 'moderation', 'errors', 'review-alerts', 'comments', 'community', 'contact', 'approvals', 'audit', 'auth-requests', 'category-suggestions', 'content', 'videos', 'channels', 'playlists', 'imports', 'deleted', 'media', 'live-streaming', 'captions', 'categories', 'translations', 'users', 'invites', 'tiers', 'tier-requests', 'emails', 'platform-settings', 'site-theme', 'app-config', 'features', 'payments', 'age-rules', 'notifications', 'profile-emails'] as const;
export type HelpItemArea = (typeof HELP_ITEM_AREAS)[number];

const card = 'card' as const;
const badge = 'badge' as const;
const icon = 'icon' as const;
const colour = 'colour' as const;
const bar = 'bar' as const;
const chart = 'chart' as const;

/** Every id, by area, in the order the guide lists them. */
export const HELP_REGISTRY = {
  costs: {
    'collector-jobs': card,
    'collector-progress': bar,
    'unread-days': badge,
    'data-age': badge,
    'banner-icon': icon,
    budget: card,
    'budget-meter': bar,
    spent: card,
    forecast: card,
    idle: card,
    left: card,
    parts: colour,
    'alert-colour': colour,
    ledger: card,
    'ledger-mtd': card,
    'ledger-today': card,
    'ledger-projected': card,
    provenance: badge,
    'ledger-daily': chart,
    'quota-bar': bar,
    plans: card,
    'plan-state': card,
    products: card,
    'share-bar': bar,
    change: icon,
    envs: card,
    'env-total': card,
    'env-colours': colour,
    'type-colours': colour,
    'ai-spend': card,
    billing: card,
    cloudflare: card,
    'cf-billed': card,
    'cf-list': card,
    'cf-projected': card,
    'cf-account': card,
    'allowance-bar': bar,
    containers: card,
    'containers-env': card,
    'trend-views': card,
    trend: chart,
    drivers: card,
    jump: badge,
    spark: chart,
    movers: card,
    fixed: card,
    'fixed-mtd': card,
    'fixed-projected': card,
    'my-alerts': card,
    'alerts-email': badge,
    thresholds: card,
    rates: card,
    'rate-changed': badge,
    connection: card,
    'connection-need': badge,
    'connection-status': badge,
    'connection-account': badge,
    'connection-test': card,
  },
  operations: {
    'data-age': colour,
    capacity: card,
    'capacity-fullest': card,
    'capacity-account': card,
    'capacity-forecast': card,
    requests: card,
    'error-rate': card,
    cpu: card,
    'd1-latency': card,
    'worst-queue': card,
    dlq: card,
    alerts: card,
    'metric-chart': chart,
    resources: card,
    spark: chart,
    databases: card,
    'databases-account': card,
    'database-size': bar,
    'd1-limits': card,
    'capacity-rules': card,
    'indices-total': card,
    'index-state': badge,
    'abuse-totals': card,
    'abuse-total': card,
    'job-status': badge,
    'caption-spend': card,
    'caption-cap': card,
    'caption-reset': card,
    'caption-waiting': card,
    'caption-duplicates': card,
    'caption-status': badge,
    'agent-usage': card,
    'agent-pulls': card,
    'agent-blocks': card,
    'agent-status': badge,
  },
  moderation: {
    'child-safety-banner': card,
    'child-safety-badge': badge,
    'report-status': badge,
    'report-details': card,
    'child-safety': card,
    'report-review': card,
    'report-actions': card,
    'report-closed': card,
    'ai-usage': card,
    'ai-neurons': bar,
    'ai-signal': card,
    'ai-audit': card,
    'ai-review': card,
    'ai-caps': card,
    'ai-policies': card,
    'review-queue': card,
    'review-escalated': badge,
    'review-appeal': badge,
    'review-nsfw': badge,
    'review-partial': badge,
    'review-not-here': card,
    'review-settings': card,
    'review-alerts': icon,
    'review-player': card,
    'review-audio-track': badge,
    'review-live-recording': badge,
    'review-frames': card,
    'review-transcript': card,
    'review-metadata': card,
    'review-reasons': card,
    'review-decision': card,
    'csam-intake': card,
    'csam-cases': card,
    'csam-status': badge,
    'csam-hold': badge,
    'csam-settings': card,
    'csam-settings-log': card,
    'csam-takedown': card,
    'csam-evidence': card,
    'csam-checklist': card,
    'csam-reported': card,
    'csam-legal-hold': card,
    'csam-map': card,
    'csam-access-log': card,
  },
  errors: {
    status: badge,
    test: badge,
    quiet: badge,
    sparkline: chart,
    facts: card,
    'needs-action': card,
    'item-status': badge,
    'retry-result': badge,
    occurrences: card,
    timeline: chart,
    releases: card,
    stack: card,
    samples: card,
    activity: card,
    origins: card,
    'origin-share': bar,
    manage: card,
    'admin-lists': card,
  },
  'review-alerts': {
    settings: card,
    timings: card,
    devices: card,
  },
  comments: {
    reply: badge,
    hidden: badge,
  },
  community: {
    'post-type': badge,
  },
  contact: {
    status: badge,
    'send-failed': badge,
    message: card,
    thread: card,
    manage: card,
    reply: card,
    note: card,
    details: card,
  },
  approvals: {
    status: badge,
    reason: card,
    changes: card,
    actions: card,
    steps: card,
    rules: card,
    'rule-scope': badge,
    'rule-history': card,
  },
  audit: {
    filters: card,
    undone: badge,
  },
  'auth-requests': {
    list: card,
    status: badge,
    delivery: badge,
    'needs-attention': icon,
    'user-requests': card,
  },
  'category-suggestions': {
    explore: card,
    usage: card,
    'usage-bar': bar,
    settings: card,
    backfill: card,
    confidence: bar,
    'other-option': badge,
  },
  content: {
    reports: card,
    'open-reports': badge,
    jobs: card,
    audit: card,
    deleted: badge,
    resolution: badge,
    'encode-progress': bar,
    'r2-status': badge,
    'missing-language': badge,
    'translate-missing': card,
  },
  videos: {
    status: badge,
    visibility: badge,
    hidden: badge,
    tag: badge,
    'copy-status': badge,
    preview: card,
    processing: card,
    providers: card,
    details: card,
    edit: card,
    publish: card,
    reprocess: icon,
    move: card,
    delete: card,
  },
  channels: {
    suspended: badge,
    verified: badge,
    main: badge,
    private: badge,
    stats: card,
    design: card,
    'design-colour': colour,
    'design-job': badge,
    'design-live': badge,
    edit: card,
    images: card,
    moderation: card,
    delete: card,
    handles: card,
    'move-offers': card,
    transfer: card,
  },
  playlists: {
    visibility: badge,
    personal: badge,
  },
  imports: {
    'item-state': badge,
    'video-status': badge,
    part: badge,
    'caption-state': badge,
    'channel-filter': badge,
  },
  deleted: {
    kind: badge,
    status: badge,
  },
  media: {
    'background-check': card,
    'transcoder-now': card,
    speed: card,
    playback: card,
    'startup-chart': chart,
    'rebuffer-chart': chart,
    'qoe-live': card,
    'qoe-chart': chart,
    sources: colour,
    cost: card,
    fits: badge,
    'transcode-status': badge,
    'processing-state': badge,
    'retry-results': card,
    'sync-preview': card,
    troubleshooting: card,
    'hdr-check': card,
    'hdr-now': badge,
    providers: card,
    'provider-health': badge,
    'r2-limit': card,
    'backfill-overview': card,
    'backfill-new': card,
    'backfill-runs': card,
    'backfill-run': card,
    'run-status': badge,
    'run-progress': bar,
    'run-budget': bar,
    'item-state': badge,
    'backfill-settings': card,
    'backfill-flip': card,
    'backfill-library': card,
    'backfill-retire': card,
    library: badge,
    'removal-status': badge,
    formats: card,
    reaper: card,
    'reaper-mode': badge,
    'thumbnail-shapes': card,
  },
  'live-streaming': {
    failover: card,
    routing: card,
    provider: card,
    available: badge,
    selfhosted: card,
    overrides: card,
    sessions: card,
    test: badge,
    compare: card,
    'compare-chart': chart,
    'providers-colours': colour,
    history: card,
  },
  captions: {
    budget: card,
    transcription: card,
    translation: card,
    inline: card,
    usage: card,
    history: card,
    quran: card,
  },
  categories: {
    list: card,
    add: card,
    history: card,
  },
  translations: {
    version: card,
    languages: card,
    sections: card,
  },
  users: {
    profile: card,
    access: card,
    counts: card,
    channels: card,
    banned: badge,
    'profile-deleted': badge,
    'agent-access': card,
    'agent-allowed': badge,
  },
  invites: {
    new: card,
    channels: card,
    status: badge,
  },
  tiers: {
    default: card,
    rank: card,
    editor: card,
    audit: card,
    hidden: badge,
    'arabic-missing': badge,
    users: badge,
    'default-chip': badge,
    'user-tier': card,
    'tier-chip': badge,
    'needs-tier': badge,
    'caption-minutes': card,
    'caption-warning': badge,
    grant: card,
  },
  'tier-requests': {
    mode: card,
    status: badge,
    email: badge,
  },
  emails: {
    wording: card,
    videos: card,
    preview: card,
    history: card,
    current: badge,
  },
  'platform-settings': {
    retention: card,
    notifications: card,
    'download-limit': card,
    credentials: card,
    'credential-state': badge,
    qaf: card,
    'qaf-status': badge,
    'youtube-import': card,
    'youtube-state': badge,
    'youtube-secret': badge,
  },
  'site-theme': {
    theme: card,
    history: card,
    library: card,
    duplicate: card,
    builder: card,
  },
  'app-config': {
    preview: card,
    'dry-run': card,
    'downloads-visibility': card,
  },
  features: {
    undo: badge,
  },
  payments: {
    active: card,
    'past-due': card,
    'failed-events': card,
    provider: card,
    'provider-state': badge,
    'provider-mode': badge,
    'credential-state': badge,
    sync: card,
    'add-price': card,
    'tier-prices': card,
    'price-link': badge,
    subscriptions: card,
    'subscription-status': badge,
    details: card,
    'payment-status': badge,
    'event-status': badge,
    comp: card,
    refund: card,
    cancel: card,
    tax: card,
    'user-billing': card,
  },
  'age-rules': {
    checks: card,
    ages: card,
  },
  notifications: {
    list: card,
  },
  'profile-emails': {
    run: card,
  },
} as const satisfies Record<HelpItemArea, Record<string, HelpKind>>;

type Registry = typeof HELP_REGISTRY;
/** A registered help id, `<area>.<name>`: an unknown id does not type-check. */
export type HelpId = { [A in keyof Registry]: `${A & string}.${keyof Registry[A] & string}` }[keyof Registry];

export interface HelpIdInfo {
  id: HelpId;
  area: HelpItemArea;
  name: string;
  kind: HelpKind;
}

export function parseHelpId(id: string): HelpIdInfo | null {
  const dot = id.indexOf('.');
  if (dot < 1) return null;
  const area = id.slice(0, dot) as HelpItemArea;
  const name = id.slice(dot + 1);
  const kinds = (HELP_REGISTRY as Record<string, Record<string, HelpKind>>)[area];
  const kind = kinds?.[name];
  return kind ? { id: id as HelpId, area, name, kind } : null;
}

/** Every registered id, in guide order. */
export function allHelpIds(): HelpIdInfo[] {
  return HELP_ITEM_AREAS.flatMap((area) => Object.entries(HELP_REGISTRY[area]).map(([name, kind]) => ({ id: `${area}.${name}` as HelpId, area, name, kind: kind as HelpKind })));
}

/** The anchor of an id's section on its area's guide page. */
export function helpAnchor(id: HelpId): string {
  return id.slice(id.indexOf('.') + 1);
}

/** Where "Learn more" goes for an id: today the area's guide page at the id's section. */
export function helpHref(id: HelpId): string {
  const dot = id.indexOf('.');
  return `/help/${id.slice(0, dot)}#${id.slice(dot + 1)}`;
}

/** The i18n key of an id's label, tooltip text or guide section. */
export function helpText(id: HelpId, field: 'label' | 'tip' | 'body'): MessageKey {
  const dot = id.indexOf('.');
  return `help.items.${id.slice(0, dot)}.${id.slice(dot + 1)}.${field}` as MessageKey;
}
