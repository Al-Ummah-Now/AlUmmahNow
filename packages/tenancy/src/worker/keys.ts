/** Keys and names of a tenant inside a shared binding: `aun-t/<tenant>/<key>`. Al Ummah Now's have no prefix. */
import { DEFAULT_TENANT_ID } from '../registry.ts';
import type { TenantId } from '../types.ts';

const ROOT = 'aun-t/';

export const tenantPrefix = (tenantId: TenantId): string => (tenantId === DEFAULT_TENANT_ID ? '' : `${ROOT}${tenantId}/`);

export const tenantKey = (tenantId: TenantId, key: string): string => tenantPrefix(tenantId) + key;

/** The tenant of a key or a Durable Object name. */
export function tenantOfKey(key: string): TenantId {
  if (!key.startsWith(ROOT)) return DEFAULT_TENANT_ID;
  const end = key.indexOf('/', ROOT.length);
  return end > ROOT.length ? key.slice(ROOT.length, end) : DEFAULT_TENANT_ID;
}
