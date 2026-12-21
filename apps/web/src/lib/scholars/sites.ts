/**
 * Scholars (AlUmmahNowCMS docs/SCHOLARS.md): a scholar writes articles in the CMS and has a page on
 * www. The videos site links to both. Their hosts are the issuer's brand's, in the issuer's environment:
 *   https://auth.<site>    → https://cms.<site>, https://www.<site>
 *   https://auth.qa.<site> → https://cms.qa.<site>, https://www.qa.<site>
 * Anything else (localhost) gives '' unless CMS_URL / WWW_URL are set: the links are then hidden.
 */
import { brandOrigin, tenantForHost, type TenantEnvironment } from '@al-ummah/tenancy';

const ENVIRONMENTS: TenantEnvironment[] = ['production', 'stage', 'qa'];

function sibling(issuer: string | undefined, sub: 'cms' | 'www'): string {
  if (!issuer) return '';
  try {
    const url = new URL(issuer);
    // A brand's sign-in host in one of its environments, nothing else
    const brand = tenantForHost(url.hostname)?.brand;
    const env = brand && ENVIRONMENTS.find((e) => brand.domains[e].auth === url.hostname);
    if (url.protocol !== 'https:' || !brand || !env) return '';
    return brandOrigin(brand, sub, env) ?? '';
  } catch {
    return '';
  }
}

const trim = (u: string | undefined) => (u ?? '').replace(/\/+$/, '');

export function deriveCmsUrl(issuer: string | undefined, explicit?: string): string {
  return trim(explicit) || sibling(issuer, 'cms');
}

export function deriveWwwUrl(issuer: string | undefined, explicit?: string): string {
  return trim(explicit) || sibling(issuer, 'www');
}

/** The auth role that writes articles. Token roles are display names ("Scholar"). */
export function isScholar(roles: readonly string[] | undefined): boolean {
  return !!roles?.some((r) => typeof r === 'string' && r.trim().toLowerCase() === 'scholar');
}

/**
 * CMS deep links. The CMS signs the browser in through SSO and comes back to `return`, so a
 * signed-in scholar lands on the editor without a second sign-in.
 */
export function cmsLinks(cmsUrl: string, lang: string): { write: string; articles: string; profile: string } | null {
  if (!cmsUrl) return null;
  const l = lang === 'ar' ? 'ar' : 'en';
  return {
    write: `${cmsUrl}/posts/new?locale=${l}&lang=${l}`,
    articles: `${cmsUrl}/posts?lang=${l}`,
    profile: `${cmsUrl}/scholars/me?lang=${l}`,
  };
}

/** A scholar's page on www. */
export function scholarPageUrl(wwwUrl: string, lang: string, slug: string): string {
  return `${wwwUrl}/${lang === 'ar' ? 'ar' : 'en'}/scholars/${encodeURIComponent(slug)}/`;
}
