/** The brand of the admin site's Auth issuer (wiki AUN-TENANTS 3.4). No openauth here: tests load it alone. */
import { tenantForHost } from '@al-ummah/tenancy';

/** The brand an issuer belongs to, or '' (no token matches) when no brand has its host. */
export function issuerTenant(issuer: string): string {
  try {
    return tenantForHost(new URL(issuer).hostname)?.id ?? '';
  } catch {
    return '';
  }
}
