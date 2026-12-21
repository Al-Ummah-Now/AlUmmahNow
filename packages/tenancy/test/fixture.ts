import type { Tenant, TenantStatus } from '../src/types.ts';

/** A made-up brand: it exists in tests only. */
export const testTenant = (status: TenantStatus = 'active'): Tenant => ({
  id: 'testbrand',
  status,
  bindingSuffix: 'TESTBRAND',
  zones: ['testbrand.test'],
  brand: {
    name: { en: 'Test Brand', ar: 'علامة اختبار' },
    site: 'testbrand.test',
    domains: { production: { web: 'testbrand.test', api: 'api.testbrand.test' }, stage: {}, qa: {} },
    logo: { mark: '/t/m.webp', markSrcSet: '/t/m.webp 1x', large: '/t/l.webp', full: '/t/f.png', shareImage: '/t/s.jpg', email: 'https://testbrand.test/e.png' },
    icons: { favicon: '/t/f.ico', appleTouch: '/t/a.png', icon192: '/t/192.png', icon512: '/t/512.png' },
    email: { from: 'Test Brand <hello@testbrand.test>', support: 'hello@testbrand.test' },
    apps: { apple: { viewer: 'test.testbrand.viewer' } },
  },
});
