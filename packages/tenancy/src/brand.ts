/** A tenant's brand as the registry has it. Brand settings an admin saved are read over it by the settings code. */
import { DEFAULT_TENANT_ID, getTenant } from './registry.ts';
import type { Brand, TenantApp, TenantEnvironment, TenantId } from './types.ts';

export const brandOf = (id: TenantId = DEFAULT_TENANT_ID): Brand => getTenant(id).brand;

/** The default tenant's brand (Al Ummah Now), its saved settings included: each brand has its own site. */
export const isDefaultBrand = (brand: Brand): boolean => brand.site === brandOf().site;

/** The brand's name in a page's language; a language other than Arabic reads the English name. */
export const brandName = (brand: Brand, locale: string): string => (locale === 'ar' || locale.startsWith('ar-') ? brand.name.ar : brand.name.en);

/** `https://videos.alummahnow.net`, or null when the brand doesn't have that app. */
export function brandOrigin(brand: Brand, app: TenantApp, env: TenantEnvironment = 'production'): string | null {
  const host = brand.domains[env][app];
  return host ? `https://${host}` : null;
}

/** Addresses with `{lang}` where the page's language goes (`en`, `ar`). */
export interface BrandLinks {
  help?: string;
  contact?: string;
  guidelines?: string;
  privacy?: string;
  terms?: string;
}

/** The brand's support and legal pages: help, contact and guidelines on its videos site, the legal pages on www, or those an admin set. */
export function brandLinks(brand: Brand, env: TenantEnvironment = 'production'): BrandLinks {
  const web = brandOrigin(brand, 'web', env);
  const www = brandOrigin(brand, 'www', env);
  return {
    ...(web ? { help: `${web}/{lang}/help`, contact: `${web}/{lang}/contact`, guidelines: `${web}/{lang}/community-guidelines` } : {}),
    ...(www ? { privacy: `${www}/{lang}/privacy/`, terms: `${www}/{lang}/terms/` } : {}),
    ...brand.legal,
  };
}

/** One of the brand's pages in this language, or null when it has none. */
export function brandLink(brand: Brand, page: keyof BrandLinks, locale: string, env: TenantEnvironment = 'production'): string | null {
  const link = brandLinks(brand, env)[page];
  return link ? link.replaceAll('{lang}', locale === 'ar' ? 'ar' : 'en') : null;
}

/** A legal page the admin moved off the brand's own site, or null when it is still the site's own page. */
export const savedLegalLink = (brand: Brand, page: 'terms' | 'privacy' | 'guidelines', locale: string): string | null =>
  brand.legal?.[page]?.replaceAll('{lang}', locale === 'ar' ? 'ar' : 'en') ?? null;
