/** A tenant's brand as the registry has it. Brand settings an admin saved are read over it by the settings code. */
import { DEFAULT_TENANT_ID, getTenant } from './registry.ts';
import type { Brand, TenantApp, TenantEnvironment, TenantId } from './types.ts';

export const brandOf = (id: TenantId = DEFAULT_TENANT_ID): Brand => getTenant(id).brand;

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

/** The brand's support and legal pages: help, contact and guidelines on its videos site, the legal pages on www. */
export function brandLinks(brand: Brand, env: TenantEnvironment = 'production'): BrandLinks {
  const web = brandOrigin(brand, 'web', env);
  const www = brandOrigin(brand, 'www', env);
  return {
    ...(web ? { help: `${web}/{lang}/help`, contact: `${web}/{lang}/contact`, guidelines: `${web}/{lang}/community-guidelines` } : {}),
    ...(www ? { privacy: `${www}/{lang}/privacy/`, terms: `${www}/{lang}/terms/` } : {}),
  };
}

/** The brand's hosts for these apps in every environment: what its own jobs may fetch from. */
export const brandHostSet = (brand: Brand, ...apps: TenantApp[]): Set<string> =>
  new Set(Object.values(brand.domains).flatMap((hosts) => apps.flatMap((app) => hosts[app] ?? [])));
