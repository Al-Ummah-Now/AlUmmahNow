/**
 * A brand's own hosts, for code that must tell "ours" from the rest of the web: link sources, webhook
 * targets, media checks, CORS. Each takes the brand of the request, so no list ever holds another tenant's.
 */
import { brandOfEnv } from './env.ts';
import { tenantForHost } from './hosts.ts';
import type { Brand, TenantApp, TenantEnvironment } from './types.ts';

const under = (host: string, domain: string | undefined): boolean => !!domain && (host === domain || host.endsWith(`.${domain}`));
const clean = (host: string): string => host.trim().toLowerCase().replace(/\.$/, '');
const ENVIRONMENTS: TenantEnvironment[] = ['production', 'stage', 'qa'];

/** The brand's hosts for these apps in every environment: what its own jobs may fetch from. */
export const brandHostSet = (brand: Brand, ...apps: TenantApp[]): Set<string> =>
  new Set(ENVIRONMENTS.flatMap((env) => apps.flatMap((app) => brand.domains[env][app] ?? [])));

/** A host of the brand's platform: its site's domain and everything under it, or another host it runs an app on. */
export function isBrandSiteHost(brand: Brand, host: string): boolean {
  const h = clean(host);
  return under(h, brand.site) || ENVIRONMENTS.some((env) => Object.entries(brand.domains[env]).some(([app, own]) => app !== 'shortLinks' && own === h));
}

/** A short link host of the brand (`alummahnow.link`, `qa.alummahnow.link`). */
export const isBrandShortLinkHost = (brand: Brand, host: string): boolean => under(clean(host), brand.domains.production.shortLinks) || brandHostSet(brand, 'shortLinks').has(clean(host));

/** Any host of the brand: its platform, its channels' sites, and the domains it only redirects from. */
export const isBrandHost = (brand: Brand, host: string): boolean =>
  isBrandSiteHost(brand, host) || [brand.channelSites?.production, ...(brand.otherDomains ?? [])].some((domain) => under(clean(host), domain));

/** The hosts the brand serves images from. Older links name its channel sites' domain. */
export const isBrandImageHost = (brand: Brand, host: string): boolean =>
  brandHostSet(brand, 'images').has(clean(host)) || (!!brand.channelSites && clean(host) === `images.${brand.channelSites.production}`);

/** The short link site of the same brand and environment as one of its sites, or null (localhost, a preview, no short links). */
export function shortLinkOriginFor(siteHostOrOrigin: string | null | undefined): string | null {
  if (!siteHostOrOrigin) return null;
  let host: string;
  try {
    host = clean(new URL(siteHostOrOrigin.includes('://') ? siteHostOrOrigin : `https://${siteHostOrOrigin}`).hostname);
  } catch {
    return null;
  }
  const brand = tenantForHost(host)?.brand;
  if (!brand) return null;
  if (isBrandShortLinkHost(brand, host)) return `https://${host}`;
  if (!isBrandSiteHost(brand, host)) return null;
  const labels = host.split('.');
  // PR previews and other one-off hosts have no short links
  if (labels.some((label) => /^pr-?\d+$/.test(label) || label === 'preview' || label === 'dev')) return null;
  const env = ENVIRONMENTS.find((e) => Object.values(brand.domains[e]).includes(host) && e !== 'production') ?? (labels.includes('qa') ? 'qa' : labels.includes('stage') ? 'stage' : 'production');
  const short = brand.domains[env].shortLinks;
  return short ? `https://${short}` : null;
}

/** The two tests above for the brand of a Worker's `env`, as link and error reports take them. */
export const ownHostsOf = (brand: Brand): { site(host: string): boolean; shortLink(host: string): boolean } => ({
  site: (host) => isBrandHost(brand, host) && !isBrandShortLinkHost(brand, host),
  shortLink: (host) => isBrandShortLinkHost(brand, host),
});
/** The brand's sign-in hosts by environment, for checks of who issued a token. */
export const authHostsOf = (brand: Brand): Partial<Record<TenantEnvironment, string>> =>
  Object.fromEntries(ENVIRONMENTS.flatMap((env) => (brand.domains[env].auth ? [[env, brand.domains[env].auth]] : [])));

export const ownHostsOfEnv = (env: object) => ownHostsOf(brandOfEnv(env));
