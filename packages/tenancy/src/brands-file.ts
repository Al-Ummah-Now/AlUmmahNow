/**
 * `brands.json`: the one brand file every app repository copies and checks (wiki AUN-TENANTS 3.5). Public
 * values only. `pnpm --filter @al-ummah/tenancy generate` writes it; its shape is `brands.schema.json`.
 */
import { brandLinks, type BrandLinks } from './brand.ts';
import { listTenants } from './registry.ts';
import type { BrandApps, LocalizedText, Tenant, TenantEnvironment, TenantHosts, TenantId } from './types.ts';

/** The file's shape. Raise it when a field is removed, renamed or means something else; an added field keeps it. */
export const BRANDS_FILE_VERSION = 1;

/** The apps that serve every brand: staff pick the brand inside them, so they belong to none. */
const SHARED_APPS = {
  apple: { admin: 'net.alummahnow.admin', adminMac: 'net.alummahnow.admin.mac' },
  android: { admin: 'net.alummahnow.admin' },
  windows: { admin: 'AlUmmahNow.Admin', tools: 'AlUmmahNow.Tools' },
  linux: { tools: 'net.alummahnow.tools' },
  urlSchemes: { admin: 'alummahnow-admin' },
} as const;

/**
 * QA builds install beside the released app: every Apple and Android ID, shared apps included, gets this suffix.
 * An App Clip's ID starts with its app's ID, so its suffix goes after that part (`net.example.viewer.qa.clip`).
 */
const QA_APP_ID_SUFFIX = '.qa';

export interface BrandEntry {
  id: TenantId;
  name: LocalizedText;
  supportEmail: string;
  environments: Record<TenantEnvironment, {
    /** Host names, no scheme. */
    hosts: TenantHosts;
    /** Hosts whose https links open the apps. */
    linkDomains: string[];
    links: BrandLinks;
  }>;
  apps: BrandApps;
}

export interface BrandsFile {
  $schema: string;
  version: number;
  qaAppIdSuffix: string;
  sharedApps: typeof SHARED_APPS;
  brands: BrandEntry[];
}

function entry({ id, brand }: Tenant): BrandEntry {
  const environment = (env: TenantEnvironment) => {
    const hosts = brand.domains[env];
    return { hosts, linkDomains: [hosts.web, hosts.shortLinks].filter((h): h is string => !!h), links: brandLinks(brand, env) };
  };
  return {
    id,
    name: brand.name,
    supportEmail: brand.email.support,
    environments: { production: environment('production'), stage: environment('stage'), qa: environment('qa') },
    apps: brand.apps,
  };
}

export const brandsFile = (tenants: readonly Tenant[] = listTenants()): BrandsFile => ({
  $schema: './brands.schema.json',
  version: BRANDS_FILE_VERSION,
  qaAppIdSuffix: QA_APP_ID_SUFFIX,
  sharedApps: SHARED_APPS,
  brands: tenants.map(entry),
});
