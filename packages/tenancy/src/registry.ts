/**
 * The tenant registry: one typed entry per brand. It is code because a new tenant needs new bindings,
 * and so a release, anyway. What an admin may edit is a setting in the tenant's own database, with the
 * values here as Al Ummah Now's own (never another tenant's default).
 */
import { AL_UMMAH_NOW_MARK } from './marks.ts';
import type { Tenant, TenantEnvironment, TenantHosts, TenantId } from './types.ts';

export const DEFAULT_TENANT_ID: TenantId = 'default';

/** Al Ummah Now's hosts: `videos.alummahnow.net`, `videos.qa.alummahnow.net` and so on. */
function alUmmahNowHosts(env: TenantEnvironment): TenantHosts {
  const tier = env === 'production' ? '' : `${env}.`;
  const net = `${tier}alummahnow.net`;
  return {
    web: `videos.${net}`,
    api: `videos.api.${net}`,
    admin: `admin.${net}`,
    adminApi: `admin.api.${net}`,
    realtime: `realtime.${net}`,
    media: `media.${net}`,
    live: `live.${net}`,
    // Every environment stores its images in the one zone
    images: 'images.alummahnow.net',
    shortLinks: `${tier}alummahnow.link`,
    status: `status.${net}`,
    mcp: `mcp.${net}`,
    auth: `auth.${net}`,
    profile: `profile.auth.${net}`,
    authAdmin: `admin.auth.${net}`,
    www: `www.${net}`,
    cms: `cms.${net}`,
  };
}

const AL_UMMAH_NOW: Tenant = {
  id: DEFAULT_TENANT_ID,
  status: 'active',
  bindingSuffix: '',
  zones: ['alummahnow.net', 'alummahnow.link'],
  brand: {
    name: { en: 'Al Ummah Now', ar: 'الأمة الآن' },
    site: 'alummahnow.net',
    domains: {
      production: alUmmahNowHosts('production'),
      stage: alUmmahNowHosts('stage'),
      qa: alUmmahNowHosts('qa'),
    },
    channelSites: { production: 'alummahnow.org', stage: 'stage.alummahnow.org', qa: 'qa.alummahnow.org' },
    otherDomains: ['alummahnow.com', 'alummahnow.app'],
    social: { x: '@alummahnow' },
    logo: {
      mark: '/brand/logo-64.webp',
      markSrcSet: '/brand/logo-64.webp 1x, /brand/logo-96.webp 2x',
      large: '/brand/logo-320.webp',
      full: '/logo.png',
      shareImage: '/brand/og-mosque-night.jpg',
      email: 'https://www.alummahnow.net/brand/alummah-now-logo-email.png',
    },
    icons: {
      favicon: '/favicon.ico',
      appleTouch: '/apple-touch-icon.png',
      icon192: '/icon-192.png',
      icon512: '/icon-512.png',
      // The night sky of the logo (packages/app-icons THEME_COLOR)
      themeColor: '#09273a',
    },
    email: {
      from: 'Al Ummah Now <support@alummahnow.net>',
      support: 'support@alummahnow.net',
    },
    // Kept for good: a changed ID is a new app to the stores, and an update would lose sign-ins and downloads
    apps: {
      apple: {
        viewer: 'net.alummahnow.viewer',
        viewerClip: 'net.alummahnow.viewer.clip',
        viewerTv: 'net.alummahnow.viewer.tv',
        viewerMac: 'net.alummahnow.viewer.mac',
        studio: 'net.alummahnow.studio',
        studioMac: 'net.alummahnow.studio.mac',
      },
      android: { viewer: 'net.alummahnow.app', tv: 'net.alummahnow.tv', studio: 'net.alummahnow.studio' },
      windows: { viewer: 'AlUmmahNow.Viewer', studio: 'AlUmmahNow.Studio' },
      linux: { viewer: 'net.alummahnow.AlUmmahNow', studio: 'net.alummahnow.Studio' },
      samsungTv: { viewer: 'net.alummahnow.tv' },
      urlSchemes: { viewer: 'alummahnow', studio: 'alummahnow-studio' },
    },
    // The Android viewer has been on Google Play since 2026-12-31
    stores: { googlePlay: ['viewer'] },
    // The site's default theme, Fawanees (packages/fanous-tokens/generated/fawanees/web/tokens.css), and its fonts
    look: {
      colors: {
        light: { background: '#f3eee5', text: '#16232b', accent: '#8a4900' },
        dark: { background: '#09151e', text: '#f7f1e8', accent: '#f4ae3a' },
      },
      font: { en: "'Inter', 'Noto Kufi Arabic'", ar: "'Noto Kufi Arabic', 'Inter'" },
      inlineMark: AL_UMMAH_NOW_MARK,
    },
  },
};

const tenants = new Map<TenantId, Tenant>([[AL_UMMAH_NOW.id, AL_UMMAH_NOW]]);

const ID = /^[a-z][a-z0-9-]{1,30}$/;
const SUFFIX = /^[A-Z][A-Z0-9_]{1,30}$/;

const hostsOf = (tenant: Tenant): string[] => Object.values(tenant.brand.domains).flatMap((hosts) => Object.values(hosts));
const under = (host: string, zone: string): boolean => host === zone || host.endsWith(`.${zone}`);

/** Why an entry can't join the registry, or null. Two tenants never share an ID, a suffix or a host. */
export function tenantProblem(tenant: Tenant, others: readonly Tenant[] = listTenants()): string | null {
  if (!ID.test(tenant.id)) return `tenant id "${tenant.id}" must be lower-case letters, digits and dashes`;
  if (tenant.id !== DEFAULT_TENANT_ID && !SUFFIX.test(tenant.bindingSuffix)) return `tenant "${tenant.id}" needs a binding suffix in capitals`;
  for (const other of others) {
    if (other.id === tenant.id) return `tenant "${tenant.id}" is registered twice`;
    if (other.bindingSuffix === tenant.bindingSuffix) return `tenants "${other.id}" and "${tenant.id}" have the same binding suffix`;
    const zone = tenant.zones.find((z) => other.zones.some((o) => under(z, o) || under(o, z)));
    if (zone) return `tenants "${other.id}" and "${tenant.id}" both claim ${zone}`;
    const host =
      hostsOf(tenant).find((h) => hostsOf(other).includes(h) || other.zones.some((z) => under(h, z))) ??
      hostsOf(other).find((h) => tenant.zones.some((z) => under(h, z)));
    if (host) return `tenants "${other.id}" and "${tenant.id}" both claim ${host}`;
  }
  return null;
}

export const listTenants = (): Tenant[] => [...tenants.values()];

export const activeTenants = (): Tenant[] => listTenants().filter((t) => t.status === 'active');

export const findTenant = (id: string): Tenant | null => tenants.get(id) ?? null;

/** The tenant, or an error naming the unknown ID. It never falls back to Al Ummah Now. */
export function getTenant(id: TenantId): Tenant {
  const tenant = tenants.get(id);
  if (!tenant) throw new Error(`Unknown tenant "${id}"`);
  return tenant;
}

/**
 * Adds a made-up tenant (tests and the local stack only) and returns its removal. A real tenant is an
 * entry in this file.
 */
export function registerTestTenant(tenant: Tenant): () => void {
  const problem = tenantProblem(tenant);
  if (problem) throw new Error(problem);
  tenants.set(tenant.id, tenant);
  return () => {
    tenants.delete(tenant.id);
  };
}
