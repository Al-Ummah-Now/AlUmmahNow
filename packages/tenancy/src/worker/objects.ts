/**
 * Durable Objects: the tenant is in the object's name, which the runtime gives the constructor (`ctx.id.name`),
 * alarms included. A copy in its storage covers an object reached without a name. Al Ummah Now's objects
 * store nothing.
 */
import { DEFAULT_TENANT_ID } from '../registry.ts';
import type { TenantId } from '../types.ts';
import { currentTenantId, runWithTenant } from './context.ts';
import { tenantEnv, tenantIdOf } from './env.ts';
import { tenantOfKey } from './keys.ts';

const STORED = '__aun_tenant';

interface ObjectContext {
  id: { name?: string };
  storage: unknown;
}

interface SyncStore {
  get(key: string): unknown;
  put(key: string, value: unknown): void;
}

function tenantOfObject(ctx: ObjectContext): TenantId {
  const store = (ctx.storage as { kv?: SyncStore } | undefined)?.kv;
  const name = ctx.id?.name;
  if (name === undefined) return (store?.get(STORED) as TenantId | undefined) ?? DEFAULT_TENANT_ID;
  const tenantId = tenantOfKey(name);
  if (tenantId !== DEFAULT_TENANT_ID && store && store.get(STORED) !== tenantId) store.put(STORED, tenantId);
  return tenantId;
}

/** The env of a Durable Object's tenant: call it first in the constructor and use nothing else. */
export const tenantObjectEnv = <E>(ctx: ObjectContext, env: E): E => tenantEnv(env, tenantOfObject(ctx));

/** What the runtime calls on an object, even where only the base class (a Container) has it. */
const RUNTIME = ['fetch', 'alarm', 'webSocketMessage', 'webSocketClose', 'webSocketError'];

/**
 * Runs every method of a Durable Object for its tenant, so caches and log lines know it. Call it once, after
 * the class. The object's `env` is the one `tenantObjectEnv` made.
 */
export function objectRunsForTenant(objectClass: { prototype: object }): void {
  const proto = objectClass.prototype as Record<string, unknown>;
  const names = new Set([...Object.getOwnPropertyNames(proto), ...RUNTIME.filter((name) => name in proto)]);
  names.delete('constructor');
  for (const name of names) {
    const own = Object.getOwnPropertyDescriptor(proto, name);
    const method = own ? (own.value as unknown) : proto[name];
    if (typeof method !== 'function') continue;
    Object.defineProperty(proto, name, {
      configurable: true,
      writable: true,
      enumerable: false,
      value(this: { env: unknown }, ...args: unknown[]): unknown {
        const tenantId = tenantIdOf(this.env);
        if (currentTenantId() === tenantId) return method.apply(this, args) as unknown;
        return runWithTenant(tenantId, () => method.apply(this, args) as unknown);
      },
    });
  }
}
