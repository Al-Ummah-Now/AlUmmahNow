/**
 * A Worker's handlers, each run for the right tenant with that tenant's env (wiki AUN-TENANTS 3.3):
 * requests by host, queue batches split by tenant, schedules once per active tenant.
 */
import { tenantForHost } from '../hosts.ts';
import { activeTenants, DEFAULT_TENANT_ID, findTenant } from '../registry.ts';
import type { Tenant, TenantId } from '../types.ts';
import { runWithTenant } from './context.ts';
import { TENANT_HEADER, tenantEnv } from './env.ts';
import { splitBatch, type QueueBatchLike } from './messages.ts';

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

export function withTenancy<T extends object>(handlers: T, options: TenancyOptions = {}): T {
  const all = handlers as { [name: string]: Handler | undefined };
  const out: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(handlers)) {
    if (typeof value !== 'function') out[name] = value;
    else if (!HANDLERS.includes(name)) throw new Error(`withTenancy has no rule for a "${name}" handler`);
  }
  const run = (name: string, tenantId: TenantId, first: unknown, env: unknown, ctx: unknown): unknown =>
    runWithTenant(tenantId, () => all[name]!.call(handlers, first as never, tenantEnv(env, tenantId) as never, ctx as never));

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
      if (tenant.status === 'paused') return new Response('Service Unavailable', { status: 503, headers: { 'Cache-Control': 'no-store', 'Retry-After': '3600' } });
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
