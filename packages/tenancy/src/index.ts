/**
 * Tenants (wiki AUN-TENANTS): who they are, which host belongs to whom, and each one's brand.
 * Safe in browser code.
 */
export type {
  Brand,
  BrandApps,
  BrandEmail,
  BrandIcons,
  BrandLogo,
  BrandStores,
  LocalizedText,
  StoreApp,
  Tenant,
  TenantApp,
  TenantEnvironment,
  TenantHosts,
  TenantId,
  TenantStatus,
} from './types.ts';
export { activeTenants, DEFAULT_TENANT_ID, findTenant, getTenant, listTenants, registerTestTenant, tenantProblem } from './registry.ts';
export { normalizeHost, tenantForHost } from './hosts.ts';
export { brandLink, brandLinks, brandName, brandOf, brandOrigin, isDefaultBrand, savedLegalLink, type BrandLinks } from './brand.ts';
export { brandsFile, BRANDS_FILE_VERSION, type BrandEntry, type BrandsFile } from './brands-file.ts';
export { storeListings, type AppStoreId, type StoreListing } from './stores.ts';
export { arabicPrefixed, brandCopy, brandText, rebrandDocument, rebrandSeedText } from './copy.ts';
export { brandHostsOfEnv, brandOfEnv, brandOriginOfEnv, tenantEnvironment, tenantIdOfEnv } from './env.ts';
export {
  PUBLIC_SETTING_PATHS,
  publicSavedSettings,
  PUBLISHED_SETTINGS_KEY,
  PUBLISHED_SETTINGS_TTL_S,
  publishSavedSettings,
  rememberSavedSettings,
  reloadSavedSettings,
  SAVED_SETTINGS_RELOAD_MS,
  savedBrandOf,
  savedSettingsFromPublic,
  savedSettingsOf,
  setSavedSettingsForTest,
} from './saved.ts';
export { brandScript, PAGE_BRAND_GLOBAL, pageBrand, pageCopy, pageText } from './page.ts';
export { authHostsOf, brandHostSet, isBrandHost, isBrandImageHost, isBrandShortLinkHost, isBrandSiteHost, ownHostsOf, ownHostsOfEnv, shortLinkOriginFor } from './own-hosts.ts';
export {
  brandWithSettings,
  checkTenantSetting,
  defaultTenantSettings,
  effectiveTenantSettings,
  isTenantSettingPath,
  readSavedTenantSettings,
  TENANT_NAME_MAX,
  TENANT_SETTING_PATHS,
  TENANT_URL_MAX,
  writeTenantSettings,
  type SavedTenantSetting,
  type SavedTenantSettings,
  type TenantSettingPath,
  type TenantSettingProblem,
  type TenantSettingSource,
  type TenantSettingsChange,
  type TenantSettingsDb,
  type TenantSettingValues,
} from './settings.ts';
