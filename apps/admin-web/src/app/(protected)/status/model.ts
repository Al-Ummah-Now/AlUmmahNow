import { brandOf, brandOrigin, tenantForHost, type TenantEnvironment } from '@al-ummah/tenancy';

const ENVIRONMENTS: TenantEnvironment[] = ['production', 'stage', 'qa'];

/**
 * The public page for this admin's brand and environment, from its admin-api host (admin.api[.env] →
 * status[.env]); the local stack's on localhost. An unknown host gets the QA page. '' when the brand has none.
 */
export function publicStatusUrl(adminApiUrl = process.env.ADMIN_API_URL ?? ''): string {
  if (/^https?:\/\/(localhost|127\.0\.0\.1)/.test(adminApiUrl)) return 'http://localhost:3095';
  let host = '';
  try {
    host = new URL(adminApiUrl).hostname;
  } catch {
    host = '';
  }
  const brand = tenantForHost(host)?.brand ?? brandOf();
  const env = ENVIRONMENTS.find((e) => brand.domains[e].adminApi === host) ?? 'qa';
  return brandOrigin(brand, 'status', env) ?? '';
}

/**
 * A failed webhook delivery's reason in the admin's language. admin-api stores
 * "webhook answered <status>" for an HTTP answer and the fetch error (timeout, DNS, TLS) otherwise.
 */
export function deliveryErrorKey(error: string): { key: 'statusPage.subs.deliveryHttp'; status: string } | { key: 'statusPage.subs.deliveryUnreachable' } {
  const m = /^webhook answered (\d{3})$/.exec(error.trim());
  return m ? { key: 'statusPage.subs.deliveryHttp', status: m[1]! } : { key: 'statusPage.subs.deliveryUnreachable' };
}
