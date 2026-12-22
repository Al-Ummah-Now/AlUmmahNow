/**
 * Each tenant's saved brand settings (settings.ts) as this isolate last read them, so `brandOfEnv` is the
 * brand an admin set, over the registry's entry for that same tenant. Read by the Worker's entry
 * (withTenancy's `brandSettings`) about once a minute; a read that fails keeps the last values, and
 * before the first one the registry's entry applies. Never another tenant's.
 *
 * The values sit on globalThis: a Next.js server and its worker.ts are bundled apart, each with its own
 * copy of this package, and both must see the same read.
 */
import { getTenant } from './registry.ts';
import { brandWithSettings, checkTenantSetting, isTenantSettingPath, TENANT_SETTING_PATHS, type SavedTenantSettings, type TenantSettingPath } from './settings.ts';
import type { Brand, TenantId } from './types.ts';

export const SAVED_SETTINGS_RELOAD_MS = 60_000;
const RETRY_MS = 10_000;
const REFRESH_LEASE_MS = 10_000;

interface Entry {
  saved?: SavedTenantSettings;
  key?: string;
  due: number;
  refreshUntil: number;
}

const STORE = Symbol.for('aun.savedBrandSettings');
const entries = (): Map<TenantId, Entry> => ((globalThis as { [STORE]?: Map<TenantId, Entry> })[STORE] ??= new Map());

/** The tenant's saved settings as last read, or undefined before the first read answered. */
export const savedSettingsOf = (tenantId: TenantId): SavedTenantSettings | undefined => entries().get(tenantId)?.saved;

/** One brand object per read that changed something, so copy filled for it stays cached (copy.ts). */
const built = new WeakMap<SavedTenantSettings, Brand>();

/** The tenant's brand with its saved settings, or undefined before the first read. With nothing saved, the registry's own object. */
export function savedBrandOf(tenantId: TenantId): Brand | undefined {
  const saved = savedSettingsOf(tenantId);
  if (!saved) return undefined;
  let brand = built.get(saved);
  if (!brand) built.set(saved, (brand = brandWithSettings(getTenant(tenantId).brand, saved)));
  return brand;
}

/**
 * Starts a read of the tenant's saved settings when one is due, and returns it; null when the last read is
 * recent or a warm refresh is already running in another request. Never stores or shares an in-flight I/O
 * Promise across requests: Cloudflare Workers throws Error 1101 when one request awaits or waitUntils
 * another request's I/O.
 */
export function reloadSavedSettings(tenantId: TenantId, load: () => Promise<SavedTenantSettings>, now = Date.now()): Promise<void> | null {
  const map = entries();
  let entry = map.get(tenantId);
  if (!entry) map.set(tenantId, (entry = { due: 0, refreshUntil: 0 }));
  if (entry.due > now) return null;
  if (entry.saved !== undefined && entry.refreshUntil > now) return null;
  const e = entry;
  const claimed = e.saved !== undefined;
  if (claimed) e.refreshUntil = now + REFRESH_LEASE_MS;
  return (async () => {
    try {
      const saved = await load();
      const key = JSON.stringify(saved);
      // Unchanged values keep their object, and with it the brand built from them
      if (key !== e.key) Object.assign(e, { saved, key });
      e.due = Date.now() + SAVED_SETTINGS_RELOAD_MS;
    } catch (error) {
      console.error(JSON.stringify({ level: 'error', app: 'tenancy', msg: '[Tenancy] Brand settings unread; keeping the last ones', tenant: tenantId, error: String(error) }));
      // Never read: the registry's entry until a read answers, without making each request wait for one
      if (!e.saved) Object.assign(e, { saved: {}, key: '{}' });
      e.due = Date.now() + RETRY_MS;
    } finally {
      if (claimed) e.refreshUntil = 0;
    }
  })();
}

/** Settings this isolate has just saved: in force here at once, and read again in a minute. */
export function rememberSavedSettings(tenantId: TenantId, saved: SavedTenantSettings): void {
  const key = JSON.stringify(saved);
  const entry = entries().get(tenantId);
  if (entry?.key === key) return;
  entries().set(tenantId, { saved, key, due: Date.now() + SAVED_SETTINGS_RELOAD_MS, refreshUntil: 0 });
}

/** Tests: forget every read, or set one tenant's settings as if read. */
export function setSavedSettingsForTest(tenantId?: TenantId, saved?: SavedTenantSettings): void {
  if (tenantId === undefined) entries().clear();
  else if (saved === undefined) entries().delete(tenantId);
  else entries().set(tenantId, { saved, key: JSON.stringify(saved), due: Number.MAX_SAFE_INTEGER, refreshUntil: 0 });
}

/** The settings pages show, which admin-api gives the Next.js sites (publishSavedSettings, GET /public/brand). Mail settings stay in the Workers that send it. */
export const PUBLIC_SETTING_PATHS: readonly TenantSettingPath[] = TENANT_SETTING_PATHS.filter((path) => !path.startsWith('emails.'));

/** What the sites get: the saved values of PUBLIC_SETTING_PATHS. */
export function publicSavedSettings(saved: SavedTenantSettings): Partial<Record<TenantSettingPath, string>> {
  return Object.fromEntries(PUBLIC_SETTING_PATHS.flatMap((path) => (saved[path] ? [[path, saved[path].value]] : [])));
}

/** The copy's key in the tenant's APP_CONFIG (KV). */
export const PUBLISHED_SETTINGS_KEY = 'brand-settings:public';
/** Six of admin-api's 5-minute runs. A copy nobody renews (admin-api rolled back, its schedule stopped) ends, and the sites ask GET /public/brand again. */
export const PUBLISHED_SETTINGS_TTL_S = 30 * 60;

/**
 * admin-api: leaves the settings pages show in the tenant's APP_CONFIG, after each save and every 5 minutes. A site's
 * first request in an isolate waits for them, and asking admin-api then meant waiting for its cold start and its
 * own database, KV and bucket reads too. "Nothing saved" is published as well: a missing copy means ask.
 */
export async function publishSavedSettings(kv: { put(key: string, value: string, options: { expirationTtl: number }): Promise<unknown> }, saved: SavedTenantSettings): Promise<void> {
  await kv.put(PUBLISHED_SETTINGS_KEY, JSON.stringify(publicSavedSettings(saved)), { expirationTtl: PUBLISHED_SETTINGS_TTL_S });
}

/** That answer read back, each value checked again: one that fails is left out, so the default applies. */
export function savedSettingsFromPublic(tenantId: TenantId, answer: unknown): SavedTenantSettings {
  if (!answer || typeof answer !== 'object') throw new Error('Not a brand settings answer');
  const tenant = getTenant(tenantId);
  const out: SavedTenantSettings = {};
  for (const [path, value] of Object.entries(answer)) {
    if (!isTenantSettingPath(path) || !PUBLIC_SETTING_PATHS.includes(path)) continue;
    const checked = checkTenantSetting(tenant, path, value);
    if (checked.ok) out[path] = { value: checked.value, by: null, at: '' };
  }
  return out;
}
