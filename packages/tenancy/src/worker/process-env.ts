/**
 * `process.env` is one per isolate, and the Next.js servers read their URLs and client IDs from it. With more
 * than one tenant, a read of a tenant's value during its request gives that tenant's, as `env` does.
 */
import { DEFAULT_TENANT_ID, listTenants } from '../registry.ts';
import { bindingKinds } from './bindings.ts';
import { currentTenantId } from './context.ts';
import { tenantEnv } from './env.ts';

let installed = false;

/** Call it in the entry file before the server starts. With Al Ummah Now alone it does nothing. */
export function installTenantProcessEnv(env: unknown): void {
  if (installed || listTenants().length < 2) return;
  installed = true;
  const base = process.env;
  const foreign = (key: string | symbol): string | null => {
    const tenantId = currentTenantId() ?? DEFAULT_TENANT_ID;
    return tenantId !== DEFAULT_TENANT_ID && typeof key === 'string' && bindingKinds(key).includes('value') ? tenantId : null;
  };
  process.env = new Proxy(base, {
    get(target, key) {
      const tenantId = foreign(key);
      return tenantId ? tenantEnv(env as Record<string, string>, tenantId)[key as string] : Reflect.get(target, key);
    },
    // The server copies its env here on the first request: one tenant's values must not become everyone's
    set(target, key, value) {
      return foreign(key) ? true : Reflect.set(target, key, value);
    },
  });
}
