/**
 * A tenant's view of a Worker's `env` (wiki AUN-TENANTS 3.2). Al Ummah Now's is the plain `env`: same
 * bindings, keys, object names and messages. Another tenant's has the same names, each leading to its own
 * data, and reading one it has no binding for throws.
 *
 * Made once per entry point (entry.ts, objects.ts); no other code touches the plain `env`.
 */
import { DEFAULT_TENANT_ID, getTenant } from '../registry.ts';
import type { Tenant, TenantId } from '../types.ts';
import { bindingKinds, isPlatformBinding, isPlatformKey, PLATFORM_KEYS, PLATFORM_PARTS, type BindingKind } from './bindings.ts';
import { tenantPrefix } from './keys.ts';
import { wrapBody, wrapOptions } from './messages.ts';

/** The tenant on a request between Workers. */
export const TENANT_HEADER = 'X-AUN-Tenant';

/** Enumerable on the view, so a copy (`{ ...env }`) still knows its tenant. */
const TENANT = Symbol.for('aun.tenant');

/** Reads the plain binding, for platformStore alone. */
const PLATFORM = Symbol('aun.platform');

/** The plain env the view was made from, for otherTenantEnv alone. */
const PLAIN = Symbol('aun.plain');

type Env = Record<string | symbol, unknown>;
type Fn = (...args: never[]) => unknown;
type Overrides = Record<string, Fn>;

/** The binding with some methods replaced. Its class stays readable: request timing tells bindings apart by it. */
function override(binding: object, methods: Overrides, name: string, others: 'pass' | 'refuse' = 'pass'): object {
  return new Proxy(binding, {
    get(target, prop) {
      if (typeof prop === 'string' && Object.hasOwn(methods, prop)) return methods[prop];
      const value = Reflect.get(target, prop, target) as unknown;
      if (typeof value !== 'function' || typeof prop !== 'string' || prop === 'constructor') return value;
      // A method this file doesn't know could skip the tenant
      if (others === 'refuse') return prop === 'then' ? undefined : () => { throw new Error(`${name}.${prop} has no tenant support`); };
      return value.bind(target) as unknown;
    },
  });
}

/* eslint-disable @typescript-eslint/no-explicit-any -- bindings are read by shape: the package has no Workers types */

const refuseWrite = (name: string, key: string): never => {
  throw new Error(`${name} "${key}" is one for all tenants; only the platform may change it`);
};

/** Keys in PLATFORM_KEYS lead to the platform's value (unprefixed), to read only. */
function kvView(kv: any, prefix: string, name: string): object {
  const keyed = (key: string) => (isPlatformKey(name, key) ? key : prefix + key);
  const own = (key: string) => (isPlatformKey(name, key) ? refuseWrite(name, key) : prefix + key);
  const read = (method: 'get' | 'getWithMetadata') => async (key: string | string[], options?: unknown) => {
    const real = Array.isArray(key) ? key.map(keyed) : keyed(key);
    const found = await (options === undefined ? kv[method](real) : kv[method](real, options));
    return Array.isArray(key) ? new Map(key.map((k) => [k, (found as Map<string, unknown>).get(keyed(k))])) : found;
  };
  return override(kv, {
    get: read('get'),
    getWithMetadata: read('getWithMetadata'),
    put: async (key: string, value: unknown, options?: unknown) => (options === undefined ? kv.put(own(key), value) : kv.put(own(key), value, options)),
    delete: async (key: string) => kv.delete(own(key)),
    list: async (options: { prefix?: string | null } = {}) => {
      const page = await kv.list({ ...options, prefix: prefix + (options.prefix ?? '') });
      return { ...page, keys: page.keys.map((k: { name: string }) => ({ ...k, name: k.name.slice(prefix.length) })) };
    },
  } as Overrides, name, 'refuse');
}

/** The tenant's own bucket, where keys in PLATFORM_KEYS are read from the platform's. */
function bucketView(own: any, plain: any, name: string): object {
  const from = (key: string) => (isPlatformKey(name, key) ? plain : own);
  const mine = (key: string) => (isPlatformKey(name, key) ? refuseWrite(name, key) : own);
  return override(own, {
    get: (key: string, ...rest: unknown[]) => from(key).get(key, ...rest),
    head: (key: string) => from(key).head(key),
    put: async (key: string, ...rest: unknown[]) => mine(key).put(key, ...rest),
    delete: async (keys: string | string[]) => {
      for (const key of [keys].flat()) mine(key);
      return own.delete(keys);
    },
    createMultipartUpload: async (key: string, ...rest: unknown[]) => mine(key).createMultipartUpload(key, ...rest),
  } as Overrides, name);
}

function objectView(namespace: any, prefix: string, name: string): object {
  return override(namespace, {
    idFromName: (objectName: string) => namespace.idFromName(prefix + objectName),
    getByName: (objectName: string, options?: unknown) => namespace.get(namespace.idFromName(prefix + objectName), options),
    // An ID made before, by name: the object it leads to knows its own tenant
    idFromString: (id: string) => namespace.idFromString(id),
    get: (id: unknown, options?: unknown) => (options === undefined ? namespace.get(id) : namespace.get(id, options)),
    newUniqueId: () => {
      throw new Error(`${name}: an object without a name can't know its tenant`);
    },
    jurisdiction: (where: string) => objectView(namespace.jurisdiction(where), prefix, name),
  } as Overrides, name, 'refuse');
}

function queueView(queue: any, tenantId: TenantId, name: string): object {
  return override(queue, {
    send: (body: unknown, options?: { contentType?: string }) => queue.send(wrapBody(tenantId, body), wrapOptions(options)),
    sendBatch: (messages: Iterable<{ body: unknown; contentType?: string }>, options?: unknown) =>
      queue.sendBatch([...messages].map((m) => ({ ...wrapOptions(m), body: wrapBody(tenantId, m.body) })), options),
  } as Overrides, name, 'refuse');
}

function serviceView(service: any, tenantId: TenantId, name: string): object {
  return override(service, {
    fetch: (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      headers.set(TENANT_HEADER, tenantId);
      return service.fetch(input, { ...init, headers });
    },
  } as Overrides, name, 'refuse');
}

const limiterView = (limiter: any, prefix: string, name: string): object =>
  override(limiter, { limit: (options: { key: string }) => limiter.limit({ ...options, key: prefix + options.key }) } as Overrides, name, 'refuse');

/* eslint-enable @typescript-eslint/no-explicit-any */

/** The same binding for every tenant, with the tenant in each key, name, message or request. */
function sharedView(binding: object, kind: BindingKind, tenantId: TenantId, name: string): object {
  const prefix = tenantPrefix(tenantId);
  if (kind === 'kv') return kvView(binding, prefix, name);
  if (kind === 'object') return objectView(binding, prefix, name);
  if (kind === 'queue') return queueView(binding, tenantId, name);
  if (kind === 'limiter') return limiterView(binding, prefix, name);
  return serviceView(binding, tenantId, name);
}

const SHARED: readonly BindingKind[] = ['kv', 'object', 'queue', 'limiter', 'service'];

/** The kind of this Worker's binding, where a name has two: only a service has `fetch`. */
function kindOf(name: string, binding: unknown): BindingKind | undefined {
  const all = bindingKinds(name);
  if (all.length < 2) return all[0];
  const service = typeof (binding as { fetch?: unknown } | null)?.fetch === 'function';
  return all.find((kind) => (kind === 'service') === service);
}

/** `SEARCH_DB__VIDEOHAT`: no tenant, Al Ummah Now included, has a base name with two underscores before a capital. */
const SUFFIXED = /^(.+?)__([A-Z][A-Z0-9_]*)$/;

function makeView(raw: Env, tenant: Tenant): Env {
  const view: Env = { [TENANT]: tenant.id, [PLATFORM]: (name: string) => raw[name], [PLAIN]: raw };
  const bases = new Set<string>();
  for (const name of Object.keys(raw)) {
    const suffixed = SUFFIXED.exec(name);
    if (!suffixed) bases.add(name);
    else if (suffixed[2] === tenant.bindingSuffix) bases.add(suffixed[1]);
  }
  const made = new Map<string, object>();
  for (const name of bases) {
    Object.defineProperty(view, name, {
      enumerable: true,
      configurable: true,
      get() {
        const binding = raw[name];
        if (isPlatformBinding(name)) return binding;
        const kind = kindOf(name, binding);
        if (kind && SHARED.includes(kind)) {
          // Its name is the same for every tenant; a local run may leave one out
          if (!binding || typeof binding !== 'object') return binding;
          if (!made.has(name)) made.set(name, sharedView(binding, kind, tenant.id, name));
          return made.get(name);
        }
        // Its own binding. An unclassified name counts as the tenant's own, so it can't lead to another's data
        const own = `${name}__${tenant.bindingSuffix}`;
        const mine = raw[own];
        if (mine === undefined) throw new Error(`Tenant "${tenant.id}" has no binding ${own}`);
        if (kind !== 'r2' || !PLATFORM_KEYS[name] || !binding) return mine;
        if (!made.has(name)) made.set(name, bucketView(mine as object, binding, name));
        return made.get(name);
      },
    });
  }
  return view;
}

/** The tenant an env (the plain one, a view, or a copy of either) belongs to. */
export const tenantIdOf = (env: unknown): TenantId => ((env as Env | null | undefined)?.[TENANT] as TenantId | undefined) ?? DEFAULT_TENANT_ID;

/**
 * The plain binding, for the platform-wide values that live in a store of the tenant's (PLATFORM_PARTS names them
 * all; scripts/ci/check-tenancy.ts names the files that may ask). For Al Ummah Now it is the binding itself.
 */
export function platformStore<E, K extends keyof E & string>(env: E, name: K): E[K] {
  if (!Object.hasOwn(PLATFORM_PARTS, name)) throw new Error(`${name} holds nothing platform-wide (PLATFORM_PARTS)`);
  const read = (env as Env | null | undefined)?.[PLATFORM] as ((name: string) => E[K]) | undefined;
  return read ? read(name) : env[name];
}

/**
 * Another tenant's env, from any tenant's: for the platform's own pages that cover every brand (the Brands list
 * of a platform admin). scripts/ci/check-tenancy.ts names the files that may ask, and the caller checks the role.
 */
export function otherTenantEnv<E>(env: E, tenantId: TenantId): E {
  const plain = ((env as Env | null | undefined)?.[PLAIN] as E | undefined) ?? env;
  return tenantEnv(plain, tenantId);
}

const views = new WeakMap<object, Map<TenantId, object>>();

export function tenantEnv<E>(env: E, tenantId: TenantId): E {
  const tenant = getTenant(tenantId);
  const current = tenantIdOf(env);
  if (current === tenantId) return env;
  if (current !== DEFAULT_TENANT_ID) throw new Error(`An env of tenant "${current}" can't become tenant "${tenantId}"`);
  let byTenant = views.get(env as object);
  if (!byTenant) views.set(env as object, (byTenant = new Map()));
  let view = byTenant.get(tenantId);
  if (!view) byTenant.set(tenantId, (view = makeView(env as Env, tenant)));
  return view as E;
}
