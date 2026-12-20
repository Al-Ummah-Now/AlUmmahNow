/** Which tenant a public host belongs to. An unknown host has none: it never falls back to Al Ummah Now. */
import { DEFAULT_TENANT_ID, findTenant, listTenants } from './registry.ts';
import type { Tenant } from './types.ts';

/** `Videos.AlUmmahNow.net.:443` → `videos.alummahnow.net` */
export function normalizeHost(host: string): string {
  return host.trim().toLowerCase().replace(/:\d+$/, '').replace(/\.$/, '');
}

/** Local development, unit tests and the local E2E stack. Cloudflare never routes these. */
function isLocalHost(host: string): boolean {
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '0.0.0.0' || host.endsWith('.localhost') || host === 'local-stack.test' || host.endsWith('.local-stack.test');
}

/** The account's own preview addresses (PR previews, version URLs): only this platform's Workers answer on them. */
const isPreviewHost = (host: string): boolean => host.endsWith('.workers.dev');

export function tenantForHost(rawHost: string | null | undefined): Tenant | null {
  const host = normalizeHost(rawHost ?? '');
  if (!host) return null;
  for (const tenant of listTenants()) {
    if (Object.values(tenant.brand.domains).some((hosts) => Object.values(hosts).includes(host))) return tenant;
    if (tenant.zones.some((zone) => host === zone || host.endsWith(`.${zone}`))) return tenant;
  }
  return isLocalHost(host) || isPreviewHost(host) ? findTenant(DEFAULT_TENANT_ID) : null;
}
