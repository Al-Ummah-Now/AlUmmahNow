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
  LocalizedText,
  Tenant,
  TenantApp,
  TenantEnvironment,
  TenantHosts,
  TenantId,
  TenantStatus,
} from './types.ts';
export { activeTenants, DEFAULT_TENANT_ID, findTenant, getTenant, listTenants, registerTestTenant, tenantProblem } from './registry.ts';
export { normalizeHost, tenantForHost } from './hosts.ts';
export { brandLinks, brandName, brandOf, brandOrigin, type BrandLinks } from './brand.ts';
export { brandsFile, BRANDS_FILE_VERSION, type BrandEntry, type BrandsFile } from './brands-file.ts';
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
