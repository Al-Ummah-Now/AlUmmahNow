/**
 * A Worker's handlers, each run for the right tenant with that tenant's env (wiki AUN-TENANTS 3.3):
 * requests by host, queue batches split by tenant, schedules once per active tenant.
 */
import { normalizeHost, tenantForHost } from '../hosts.ts';
import { activeTenants, DEFAULT_TENANT_ID, findTenant } from '../registry.ts';
import { PUBLISHED_SETTINGS_KEY, reloadSavedSettings, savedSettingsFromPublic, savedSettingsOf } from '../saved.ts';
import { readSavedTenantSettings, type SavedTenantSettings, type TenantSettingsDb } from '../settings.ts';
import type { Tenant, TenantId } from '../types.ts';
import { runWithTenant } from './context.ts';
import { TENANT_HEADER, tenantEnv } from './env.ts';
import { splitBatch, type QueueBatchLike } from './messages.ts';
import { pausedResponse } from './paused-page.ts';

/** Hosts Workers use to call each other over a service binding. Nobody outside can reach them, so only here is X-AUN-Tenant believed. */
export const INTERNAL_HOSTS: readonly string[] = ['videos.internal', 'processor.internal', 'media.internal', 'scheduler.internal'];

/** A message of a tenant this version doesn't know (after a rollback) waits for one that does. */
const UNKNOWN_TENANT_RETRY_S = 3600;

export interface TenancyOptions {
  /** The Worker serves the platform, not a brand (costs, status): always the plain env, schedules once. */
  platform?: boolean;
  /**
   * Runs before the host is read, with the plain env: the request to serve, or null when it must be refused.
   * The Next.js servers use it to put back the public host of a version's preview URL.
   */
  incoming?(request: Request, env: never): Promise<Request | null>;
  /**
   * Whether this request may still use a paused brand's admin (its `admin` and `adminApi` hosts): true for a
   * platform admin. Runs for the brand, with its env. Without it a paused brand's admin answers 503 like the rest.
   */
  pausedAccess?(request: Request, env: never): Promise<boolean>;
  /**
   * Reads the tenant's saved brand settings with its env (settings.ts), so `brandOfEnv` has them (saved.ts).
   * The first read in an isolate is waited for; later ones, about once a minute, run behind the work.
   */
  brandSettings?(env: never, tenantId: TenantId): Promise<SavedTenantSettings>;
  /**
   * What else a request waits for before it can start, read beside the first read of the brand settings instead of
   * after it. Runs only for that first request of an isolate, for its tenant and with its env. A failure is left to
   * the handler, which reads again.
   */
  besideFirstRead?(request: Request, env: never): Promise<unknown>;
}

/** The hosts of a tenant's admin, in every environment. */
const adminHosts = (tenant: Tenant): string[] =>
  Object.values(tenant.brand.domains).flatMap((hosts) => [hosts.admin, hosts.adminApi]).filter((host): host is string => !!host);

/** A platform admin may still open a paused brand's admin (wiki AUN-TENANTS 4); a CORS preflight carries no sign-in, so it passes. */
async function mayOpenPaused(request: Request, tenant: Tenant, env: unknown, options: TenancyOptions): Promise<boolean> {
  if (!options.pausedAccess || !adminHosts(tenant).includes(normalizeHost(new URL(request.url).hostname))) return false;
  if (request.method === 'OPTIONS') return true;
  try {
    return await runWithTenant(tenant.id, () => options.pausedAccess!(request, tenantEnv(env, tenant.id) as never));
  } catch (error) {
    log('[Tenancy] Could not tell whether a paused brand\'s admin may open', { tenant: tenant.id, error: String(error) });
    return false;
  }
}

const HANDLERS = ['fetch', 'queue', 'scheduled'];

type Handler = (first: never, env: never, ctx: never) => unknown;

const misdirected = (): Response => new Response('Misdirected Request', { status: 421 });

function log(msg: string, fields: Record<string, unknown>): void {
  console.error(JSON.stringify({ level: 'error', app: 'tenancy', msg, ...fields }));
}

/** The tenant of a request, or null: an unknown host or tenant never falls back to Al Ummah Now. */
function tenantOfRequest(request: Request): { tenant: Tenant | null; internal: boolean } {
  const host = new URL(request.url).hostname;
  if (!INTERNAL_HOSTS.includes(host)) return { tenant: tenantForHost(host), internal: false };
  return { tenant: findTenant(request.headers.get(TENANT_HEADER) ?? DEFAULT_TENANT_ID), internal: true };
}

/** A visitor's X-AUN-Tenant is dropped, so it can't travel on to another Worker with copied headers. */
function withoutTenantHeader(request: Request): Request {
  if (!request.headers.has(TENANT_HEADER)) return request;
  const headers = new Headers(request.headers);
  headers.delete(TENANT_HEADER);
  return new Request(request, { headers });
}

/** The native apps' association files: admin-api builds them, and they show no brand setting. */
const ASSOCIATION_FILES = ['/.well-known/apple-app-site-association', '/.well-known/assetlinks.json', '/apple-app-site-association'];

/** Requests whose answer has no brand setting (those files, content-hashed Next.js chunks) don't read them. */
function needsNoBrandSettings(name: string, first: unknown): boolean {
  if (name !== 'fetch' || !(first instanceof Request)) return false;
  try {
    const { pathname } = new URL(first.url);
    return pathname.startsWith('/_next/static/') || ASSOCIATION_FILES.includes(pathname);
  } catch {
    return false;
  }
}

export function withTenancy<T extends object>(handlers: T, options: TenancyOptions = {}): T {
  const all = handlers as { [name: string]: Handler | undefined };
  const out: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(handlers)) {
    if (typeof value !== 'function') out[name] = value;
    else if (!HANDLERS.includes(name)) throw new Error(`withTenancy has no rule for a "${name}" handler`);
  }
  const run = (name: string, tenantId: TenantId, first: unknown, env: unknown, ctx: unknown): unknown =>
    runWithTenant(tenantId, () => {
      const view = tenantEnv(env, tenantId);
      const call = () => all[name]!.call(handlers, first as never, view as never, ctx as never);
      const reading =
        options.brandSettings && !options.platform && !needsNoBrandSettings(name, first)
          ? reloadSavedSettings(tenantId, () => options.brandSettings!(view as never, tenantId))
          : null;
      if (!reading) return call();
      if (savedSettingsOf(tenantId) === undefined) {
        const beside = name === 'fetch' && options.besideFirstRead && (first as Request).method !== 'OPTIONS'
          ? options.besideFirstRead(first as Request, view as never).catch(() => undefined)
          : undefined;
        return Promise.all([reading, beside]).then(call);
      }
      (ctx as { waitUntil?(p: Promise<unknown>): void } | null)?.waitUntil?.(reading);
      return call();
    });

  if (all.fetch) {
    out.fetch = async (incoming: Request, env: unknown, ctx: unknown) => {
      const request = options.incoming ? await options.incoming(incoming, env as never) : incoming;
      if (!request) return misdirected();
      const { tenant, internal } = tenantOfRequest(request);
      if (!tenant) {
        log('[Tenancy] Request refused: no tenant has this host', { host: new URL(request.url).hostname });
        return misdirected();
      }
      if (options.platform) return run('fetch', DEFAULT_TENANT_ID, internal ? request : withoutTenantHeader(request), env, ctx);
      if (internal) return run('fetch', tenant.id, request, env, ctx);
      if (tenant.status === 'paused' && !(await mayOpenPaused(request, tenant, env, options))) return pausedResponse(request, tenant);
      return run('fetch', tenant.id, withoutTenantHeader(request), env, ctx);
    };
  }

  if (all.queue) {
    out.queue = async (batch: QueueBatchLike, env: unknown, ctx: unknown): Promise<unknown> => {
      if (options.platform) return run('queue', DEFAULT_TENANT_ID, batch, env, ctx);
      const parts = splitBatch(batch);
      const [only] = parts;
      // One tenant: a throw retries the batch, as without this wrapper
      if (parts.length === 1 && findTenant(only.tenantId)) return run('queue', only.tenantId, only.batch, env, ctx);
      for (const part of parts) {
        if (!findTenant(part.tenantId)) {
          log('[Tenancy] Messages of an unknown tenant; retrying', { tenant: part.tenantId, queue: batch.queue, messages: part.batch.messages.length });
          part.batch.retryAll?.({ delaySeconds: UNKNOWN_TENANT_RETRY_S });
          continue;
        }
        try {
          await run('queue', part.tenantId, part.batch, env, ctx);
          part.settle(false);
        } catch (error) {
          log('[Tenancy] A tenant\'s part of a batch failed; retrying it', { tenant: part.tenantId, queue: batch.queue, error: String(error) });
          part.settle(true);
        }
      }
      return undefined;
    };
  }

  if (all.scheduled) {
    out.scheduled = async (controller: unknown, env: unknown, ctx: unknown): Promise<unknown> => {
      const ids = options.platform ? [DEFAULT_TENANT_ID] : activeTenants().map((t) => t.id);
      if (ids.length === 1) return run('scheduled', ids[0], controller, env, ctx);
      const failed: unknown[] = [];
      for (const id of ids) {
        try {
          await run('scheduled', id, controller, env, ctx);
        } catch (error) {
          log('[Tenancy] A tenant\'s schedule failed; the others still run', { tenant: id, error: String(error) });
          failed.push(error);
        }
      }
      // The run is marked failed once every tenant had its turn
      if (failed.length) throw failed.length === 1 ? failed[0] : new AggregateError(failed, 'Schedules failed for several tenants');
      return undefined;
    };
  }
  return out as T;
}

/** withTenancy's `brandSettings` for a Worker with the tenant's SEARCH_DB, where they are kept. */
export const savedSettingsFromSearchDb = (env: { SEARCH_DB: TenantSettingsDb }, tenantId: TenantId): Promise<SavedTenantSettings> => readSavedTenantSettings(env.SEARCH_DB, tenantId);

/** The most a page waits for its first read of the settings, the copy and admin-api together. */
const SITE_SETTINGS_TIMEOUT_MS = 1000;

interface SiteSettingsEnv {
  ADMIN_API_URL?: string;
  /** The tenant's view of it: another tenant's copy has another key */
  APP_CONFIG?: { get(key: string, type: 'json'): Promise<unknown> };
}

/** The copy admin-api published, or null when there is none (or KV failed, which is logged). Throws when time is up. */
async function publishedSettings(env: SiteSettingsEnv, tenantId: TenantId, signal: AbortSignal): Promise<unknown> {
  if (!env.APP_CONFIG) return null;
  // KV takes no signal
  const timeUp = new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  try {
    return await Promise.race([env.APP_CONFIG.get(PUBLISHED_SETTINGS_KEY, 'json'), timeUp]);
  } catch (error) {
    if (signal.aborted) throw error;
    log('[Tenancy] Published brand settings unread; asking admin-api', { tenant: tenantId, error: String(error) });
    return null;
  }
}

/**
 * The same for the Next.js sites, which have no SEARCH_DB: the copy admin-api publishes (saved.ts publishSavedSettings),
 * or its GET /public/brand while there is none. Without ADMIN_API_URL (a local page build), nothing is saved.
 */
export async function savedSettingsFromAdminApi(env: SiteSettingsEnv, tenantId: TenantId): Promise<SavedTenantSettings> {
  if (!env.ADMIN_API_URL) return {};
  const signal = AbortSignal.timeout(SITE_SETTINGS_TIMEOUT_MS);
  const published = await publishedSettings(env, tenantId, signal);
  if (published !== null) return savedSettingsFromPublic(tenantId, published);
  const response = await fetch(`${env.ADMIN_API_URL.replace(/\/$/, '')}/public/brand`, { signal });
  if (!response.ok) throw new Error(`GET /public/brand answered ${response.status}`);
  return savedSettingsFromPublic(tenantId, await response.json());
}
