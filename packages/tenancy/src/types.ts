/** Types of the tenant registry (wiki AUN-TENANTS). A tenant is one brand: its own site, data, admins and settings. */

/** `default` is Al Ummah Now, the ID sign-in already stores for it. */
export type TenantId = string;

/** `paused`: no scheduled work runs for it and its public hosts answer 503. */
export type TenantStatus = 'active' | 'paused';

export type TenantEnvironment = 'production' | 'stage' | 'qa';

/** The parts of the platform that have a public host. */
export type TenantApp =
  | 'web'
  | 'api'
  | 'admin'
  | 'adminApi'
  | 'realtime'
  | 'media'
  | 'live'
  | 'images'
  | 'shortLinks'
  | 'status'
  | 'mcp'
  | 'auth'
  | 'profile'
  | 'authAdmin'
  | 'www'
  | 'cms';

/** Host names only, no scheme. A brand without an app (no www, no CMS) leaves it out. */
export type TenantHosts = Partial<Record<TenantApp, string>>;

export interface LocalizedText {
  en: string;
  ar: string;
}

export interface BrandLogo {
  /** The mark in headers: paths under each web app's own origin. */
  mark: string;
  markSrcSet: string;
  large: string;
  /** Full-size logo (structured data, share cards). */
  full: string;
  /** Default share image, 1200x630. */
  shareImage: string;
  /** Absolute: a mail client has no origin. */
  email: string;
}

export interface BrandIcons {
  favicon: string;
  appleTouch: string;
  icon192: string;
  icon512: string;
  /** Browser chrome and web app manifest colour; none: the manifest names no colour. */
  themeColor?: string;
}

export interface BrandEmail {
  /** Display name and address, as the From header takes it. */
  from: string;
  /** The team's inbox: support, contact and alert mail by default. */
  support: string;
  /** Where replies to the brand's mail go, when an admin set one (settings.ts). Unset: to the sender. */
  replyTo?: string;
}

/** Store and install IDs of the apps built per brand (Viewer and Studio). A brand leaves out what it doesn't ship. */
export interface BrandApps {
  /** Bundle IDs. One ID covers iPhone and iPad. */
  apple?: { viewer?: string; viewerClip?: string; viewerTv?: string; viewerMac?: string; studio?: string; studioMac?: string };
  /** Application IDs. */
  android?: { viewer?: string; tv?: string; studio?: string };
  /** Velopack package IDs. */
  windows?: { viewer?: string; studio?: string };
  /** Flatpak and desktop-entry IDs. */
  linux?: { viewer?: string; studio?: string };
  /** Tizen package ID. */
  samsungTv?: { viewer?: string };
  /** Custom URL schemes the apps answer (sign-in callbacks). */
  urlSchemes?: { viewer?: string; studio?: string };
}

/** The apps a store page can be offered for. */
export type StoreApp = 'viewer' | 'studio';

/**
 * The released apps people can get from a public store today (stores.ts). An app goes here the day its store page
 * is public, not before: every page that offers apps follows it.
 */
export interface BrandStores {
  /** The page follows from the app's ID in `apps.android`. */
  googlePlay?: readonly StoreApp[];
  /** Apple's number for the app, from its page's address (`apps.apple.com/app/id…`). */
  appStore?: Partial<Record<StoreApp, string>>;
}

/** Colours of the brand's site theme in one mode, as CSS colours. */
export interface BrandColors {
  background: string;
  text: string;
  /** Links and highlights; it reads on the background (WCAG AA) */
  accent: string;
}

/** The brand's look, for the pages served outside its site (a paused brand's page). */
export interface BrandLook {
  colors: { light: BrandColors; dark: BrandColors };
  /** CSS font families. Only fonts the visitor has installed are used: these pages load nothing. */
  font?: LocalizedText;
  /** The mark as a data: URI (marks.ts). Without one the page shows the brand's name. */
  inlineMark?: string;
}

export interface Brand {
  name: LocalizedText;
  /** The brand's domain as people say it: `alummahnow.net`. */
  site: string;
  domains: Record<TenantEnvironment, TenantHosts>;
  /** Domain of the channels' own sites (`<slug>.alummahnow.org`), when the brand offers them. */
  channelSites?: Record<TenantEnvironment, string>;
  /** Domains the brand also owns and only redirects from. */
  otherDomains?: string[];
  /** Accounts on other networks. */
  social?: { x?: string };
  logo: BrandLogo;
  icons: BrandIcons;
  email: BrandEmail;
  apps: BrandApps;
  /** Unset: its apps are in no store yet */
  stores?: BrandStores;
  /** Without one, those pages are plain black and white */
  look?: BrandLook;
  /** Legal pages an admin set elsewhere (settings.ts), with `{lang}` for the page's language. Unset: brandLinks' own. */
  legal?: { terms?: string; privacy?: string; guidelines?: string };
}

export interface Tenant {
  id: TenantId;
  status: TenantStatus;
  /** Its bindings are `<NAME>__<SUFFIX>` (SEARCH_DB__VIDEOHAT). `default` has none: its bindings are the plain names. */
  bindingSuffix: string;
  /**
   * Domains that are this tenant's alone: every host under one is its own. So a host attached in the
   * Cloudflare dashboard and not listed in `brand.domains` still finds its tenant.
   */
  zones: string[];
  brand: Brand;
}
