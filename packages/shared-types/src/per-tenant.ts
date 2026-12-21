/**
 * What a Worker remembers between requests, kept apart for each tenant (wiki AUN-TENANTS 3.3). A module-level
 * variable is shared by every brand an isolate serves, so it is one of these, or carries a `tenant-safe:`
 * comment with the reason. scripts/ci/check-tenancy.ts checks it.
 */

/** Set by @al-ummah/tenancy/worker, read here without depending on it. Browsers and scripts have no such function. */
const CURRENT = Symbol.for('aun.currentTenant');

/** The tenant at work: `default` (Al Ummah Now) where no entry point has set one. */
export const cacheTenant = (): string => (globalThis as { [CURRENT]?: () => string | null })[CURRENT]?.() ?? 'default';

/** A module-level variable with a value for each tenant: `const cache = perTenant<Doc | null>(() => null)`, then `cache.value`. */
export function perTenant<T>(initial: () => T): { value: T } {
  const values = new Map<string, T>();
  return {
    get value(): T {
      const tenant = cacheTenant();
      if (!values.has(tenant)) values.set(tenant, initial());
      return values.get(tenant) as T;
    },
    set value(next: T) {
      values.set(cacheTenant(), next);
    },
  };
}

/** A module-level Map with entries for each tenant. Size limits and `clear()` act on the tenant at work. */
export function tenantMap<K, V>(): Map<K, V> {
  const own = perTenant(() => new Map<K, V>());
  const map: Map<K, V> = {
    get size() {
      return own.value.size;
    },
    get: (key) => own.value.get(key),
    has: (key) => own.value.has(key),
    set: (key, value) => {
      own.value.set(key, value);
      return map;
    },
    delete: (key) => own.value.delete(key),
    clear: () => own.value.clear(),
    forEach: (fn, self) => own.value.forEach((value, key) => fn.call(self, value, key, map)),
    keys: () => own.value.keys(),
    values: () => own.value.values(),
    entries: () => own.value.entries(),
    [Symbol.iterator]: () => own.value[Symbol.iterator](),
    [Symbol.toStringTag]: 'TenantMap',
  };
  return map;
}

/** A Cache API key this code makes up, kept apart by tenant. Keys made from the public URL already are, by host. */
export function tenantCacheKey(url: string): string {
  const tenant = cacheTenant();
  if (tenant === 'default') return url;
  const key = new URL(url);
  key.searchParams.set('__tenant', tenant);
  return key.href;
}
