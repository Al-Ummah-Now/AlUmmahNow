/**
 * /api/brand-settings: the open brand's settings (wiki AUN-TENANTS §4, §5; packages/tenancy settings.ts).
 *
 *   GET  /          settings:manage  each setting's value, default and source; the brand's domains (read-only); canEdit
 *   PUT  /          brand:manage     { set?: { [path]: value }, reset?: [path] }: one page's Save, all or nothing
 *   GET  /history   settings:manage  the latest changes, newest first (?limit=, at most 50)
 *
 * The brand is the request's host. Its values live in its own SEARCH_DB `tenant_settings`, one row per
 * setting. A save stores only what differs from the value in force, so an untouched field keeps showing
 * its default. Feature switches are /api/features, each with its `default` and `source`.
 */
import { Hono, type Context } from 'hono';
import {
  checkTenantSetting,
  defaultTenantSettings,
  isTenantSettingPath,
  publicSavedSettings,
  readSavedTenantSettings,
  rememberSavedSettings,
  savedSettingsOf,
  tenantIdOfEnv,
  TENANT_SETTING_PATHS,
  writeTenantSettings,
  type SavedTenantSettings,
  type Tenant,
  type TenantSettingPath,
  type TenantSettingsChange,
} from '@al-ummah/tenancy';
import { hasPermission, type Permission } from '../lib/roles';
import { logger } from '../lib/logger';
import { apiError } from '../lib/api-error';
import { auditOriginJson } from '../lib/request-origin';
import { resolveNames } from '../lib/queue/names';
import { publishBrandSettings } from '../lib/published-brand';
import { requestTenant, tenantEnvironment, tenantSearchDb } from '../lib/tenant';
import type { AdminBindings, AuthContext } from '../base/types';

type Env = { Bindings: AdminBindings; Variables: { auth?: AuthContext; tenant: Tenant } };
type C = Context<Env>;

export const BRAND_SETTINGS_AUDIT_KEY = 'brand:settings';

const app = new Hono<Env>();
const actorOf = (c: C) => c.get('auth')?.userId ?? 'unknown';
const may = (c: C, permission: Permission) => hasPermission(c.get('auth')?.roles, permission);
const forbidden = (c: C, permission: Permission) => {
  logger.warn('[BrandSettings] Permission denied', { userId: actorOf(c), permission, method: c.req.method });
  return apiError(c, 403, 'forbidden', { error: `The ${permission} permission is required` });
};

app.onError((error, c) => {
  logger.error('[BrandSettings] Request failed', { path: c.req.path, error: error instanceof Error ? error.message : String(error) });
  return apiError(c, 500, 'internal_error', { error: 'Internal error' });
});

app.use('*', async (c, next) => {
  c.header('Cache-Control', 'private, no-store');
  if (!may(c, 'settings:manage')) return forbidden(c, 'settings:manage');
  c.set('tenant', requestTenant(c.env));
  return next();
});

/** Display names of the admins who saved something. The names are the brand's own accounts. */
const namesOf = async (c: C, ids: (string | null)[]) => (await resolveNames(tenantSearchDb(c.env) as never, { profiles: ids })).profiles;

async function view(c: C, saved: SavedTenantSettings) {
  const tenant = c.get('tenant');
  const env = tenantEnvironment(c.env.ENVIRONMENT);
  const defaults = defaultTenantSettings(tenant.id, env);
  const names = await namesOf(c, Object.values(saved).map((s) => s.by));
  const settings = Object.fromEntries(
    TENANT_SETTING_PATHS.map((path) => {
      const row = saved[path];
      return [
        path,
        {
          value: row?.value ?? defaults[path],
          default: defaults[path],
          source: row ? { kind: 'admin', by: row.by ? { id: row.by, name: names.get(row.by) ?? null } : null, at: row.at } : { kind: 'default' },
        },
      ];
    }),
  );
  return { tenant: { id: tenant.id, status: tenant.status, domains: tenant.brand.domains[env] }, settings, canEdit: may(c, 'brand:manage') };
}

app.get('/', async (c) => {
  const tenant = c.get('tenant');
  return c.json({ success: true, result: await view(c, await readSavedTenantSettings(tenantSearchDb(c.env), tenant.id)) });
});

/** The submitted change, or every field's problem at once (the page shows each next to its field). */
function parseChange(tenant: Tenant, body: unknown): { change: TenantSettingsChange } | { fields: Record<string, string> } | null {
  if (!body || typeof body !== 'object') return null;
  const { set = {}, reset = [] } = body as { set?: unknown; reset?: unknown };
  if (!set || typeof set !== 'object' || Array.isArray(set) || !Array.isArray(reset)) return null;
  const change: TenantSettingsChange = { set: {}, reset: [] };
  const fields: Record<string, string> = {};
  for (const [path, raw] of Object.entries(set)) {
    if (!isTenantSettingPath(path)) {
      fields[path] = 'unknown_setting';
      continue;
    }
    const checked = checkTenantSetting(tenant, path, raw);
    if (checked.ok === true) change.set[path] = checked.value;
    else fields[path] = checked.problem;
  }
  for (const path of reset) {
    if (!isTenantSettingPath(path)) fields[String(path)] = 'unknown_setting';
    else if (path in (set as object)) fields[path] = 'set_and_reset';
    else if (!change.reset.includes(path)) change.reset.push(path);
  }
  return Object.keys(fields).length ? { fields } : { change };
}

app.put('/', async (c) => {
  if (!may(c, 'brand:manage')) return forbidden(c, 'brand:manage');
  const tenant = c.get('tenant');
  const parsed = parseChange(tenant, await c.req.json().catch(() => null));
  if (!parsed) return apiError(c, 400, 'invalid_request', { error: 'Send { set: { [setting]: value }, reset: [setting] }' });
  if ('fields' in parsed) return apiError(c, 400, 'invalid_setting', { fields: parsed.fields });

  const db = tenantSearchDb(c.env);
  const saved = await readSavedTenantSettings(db, tenant.id);
  const defaults = defaultTenantSettings(tenant.id, tenantEnvironment(c.env.ENVIRONMENT));
  const inForce = (path: TenantSettingPath) => saved[path]?.value ?? defaults[path];
  const set = Object.fromEntries(Object.entries(parsed.change.set).filter(([path, value]) => value !== inForce(path as TenantSettingPath)));
  const reset = parsed.change.reset.filter((path) => saved[path]);
  const changes = [
    ...Object.entries(set).map(([path, to]) => ({ path, from: inForce(path as TenantSettingPath), to })),
    ...reset.map((path) => ({ path, from: inForce(path), to: defaults[path], reset: true })),
  ];
  if (!changes.length) return c.json({ success: true, changed: false, result: await view(c, saved) });

  // Audited first; a failed save drops the row again
  const auditId = crypto.randomUUID();
  const now = new Date();
  const reports = c.env.REPORTS_DB;
  await reports
    .prepare('INSERT INTO site_settings_log (id, key, old_value, new_value, actor_id, created_at, origin) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .bind(
      auditId,
      BRAND_SETTINGS_AUDIT_KEY,
      JSON.stringify(Object.fromEntries(changes.map((ch) => [ch.path, ch.from]))),
      JSON.stringify({ action: 'brand.settings', details: { tenant: tenant.id, changes } }),
      actorOf(c),
      now.toISOString(),
      auditOriginJson(),
    )
    .run();
  try {
    await writeTenantSettings(db, { set, reset }, actorOf(c), now);
  } catch (error) {
    await reports.prepare('DELETE FROM site_settings_log WHERE id = ?').bind(auditId).run().catch((e: unknown) =>
      logger.error('[BrandSettings] Could not drop the audit row of a failed save', { auditId, error: String(e) }));
    throw error;
  }
  logger.info('[BrandSettings] Settings changed', { tenant: tenant.id, set: Object.keys(set), reset, actorId: actorOf(c) });
  const after = await readSavedTenantSettings(db, tenant.id);
  // In force at once for this isolate's mail and pages; the others read it within a minute (tenancy saved.ts)
  rememberSavedSettings(tenant.id, after);
  await publishBrandSettings(c.env, after);
  return c.json({ success: true, changed: true, result: await view(c, after) });
});

app.get('/history', async (c) => {
  const limit = Math.min(Math.max(parseInt(c.req.query('limit') || '10', 10) || 10, 1), 50);
  const { results } = await c.env.REPORTS_DB
    .prepare('SELECT id, new_value, actor_id, created_at FROM site_settings_log WHERE key = ? ORDER BY created_at DESC, rowid DESC LIMIT ?')
    .bind(BRAND_SETTINGS_AUDIT_KEY, limit)
    .all<{ id: string; new_value: string; actor_id: string; created_at: string }>();
  const rows = results ?? [];
  const names = await namesOf(c, rows.map((r) => r.actor_id));
  const entries = rows.map((r) => ({
    id: r.id,
    changes: (JSON.parse(r.new_value) as { details: { changes: unknown[] } }).details.changes,
    actor: { id: r.actor_id, name: names.get(r.actor_id) ?? null },
    createdAt: r.created_at,
  }));
  return c.json({ success: true, result: { entries } });
});

export default app;

/**
 * GET /public/brand (src/index.ts): the host's brand's saved name, pictures and legal pages, for the
 * Next.js sites while they find no published copy (tenancy savedSettingsFromAdminApi). What this isolate last read; never the mail settings.
 */
export function publicBrandSettingsRoute(c: Context<{ Bindings: object }>): Response {
  const saved = savedSettingsOf(tenantIdOfEnv(c.env));
  if (!saved) return apiError(c as never, 503, 'service_unavailable', undefined, { 'Retry-After': '5', 'Cache-Control': 'no-store' });
  return c.json(publicSavedSettings(saved), 200, { 'Cache-Control': 'public, max-age=60' });
}
