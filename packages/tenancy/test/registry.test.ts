import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { activeTenants, brandName, brandOf, brandOrigin, DEFAULT_TENANT_ID, getTenant, listTenants, registerTestTenant, tenantForHost, tenantProblem } from '../src/index.ts';
import { testTenant } from './fixture.ts';

describe('registry', () => {
  it('has only Al Ummah Now, as default', () => {
    assert.deepEqual(listTenants().map((t) => t.id), [DEFAULT_TENANT_ID]);
    assert.equal(getTenant('default').bindingSuffix, '');
  });

  it('throws for an unknown tenant instead of falling back', () => {
    assert.throws(() => getTenant('nobody'), /Unknown tenant "nobody"/);
  });

  it('refuses a second tenant that shares an id, a suffix or a host', () => {
    const t = testTenant();
    assert.equal(tenantProblem(t), null);
    assert.match(tenantProblem({ ...t, id: 'default' })!, /registered twice/);
    assert.match(tenantProblem({ ...t, bindingSuffix: '' })!, /suffix/);
    assert.match(tenantProblem({ ...t, zones: ['brand.alummahnow.net'] })!, /both claim/);
    assert.match(tenantProblem({ ...t, brand: { ...t.brand, domains: { ...t.brand.domains, qa: { web: 'x.alummahnow.net' } } } })!, /both claim x\.alummahnow\.net/);
  });

  it('gives every App Clip an id that starts with its app\'s id, as Apple requires', () => {
    for (const { id, brand } of listTenants()) {
      const { viewer, viewerClip } = brand.apps.apple ?? {};
      if (viewerClip) assert.ok(viewer && viewerClip.startsWith(`${viewer}.`), id);
    }
  });

  it('leaves a paused tenant out of the active ones', () => {
    const remove = registerTestTenant(testTenant('paused'));
    assert.deepEqual(activeTenants().map((t) => t.id), ['default']);
    remove();
    assert.equal(listTenants().length, 1);
  });
});

describe('host lookup', () => {
  it('finds Al Ummah Now on every host in use', () => {
    for (const host of [
      'videos.alummahnow.net', 'videos.qa.alummahnow.net', 'videos.stage.alummahnow.net', 'videos.api.alummahnow.net',
      'admin.alummahnow.net', 'admin.api.qa.alummahnow.net', 'realtime.alummahnow.net', 'media.alummahnow.net', 'live.stage.alummahnow.net',
      'mcp.alummahnow.net', 'status.qa.alummahnow.net', 'alummahnow.link', 'qa.alummahnow.link',
      // Attached in the dashboard under older names
      'videos.qa.api.alummahnow.net', 'alummahnow.net',
      'VIDEOS.alummahnow.net:443', 'localhost:3086', '127.0.0.1:8787', '[::1]:3001', 'al-ummah-web-pr-12.al-ummah-now.workers.dev',
    ]) assert.equal(tenantForHost(host)?.id, 'default', host);
  });

  it('refuses a host nobody registered', () => {
    for (const host of ['evil.com', 'evilalummahnow.net', 'alummahnow.net.evil.com', 'testbrand.com', 'latest', 'workers.dev', '', null]) assert.equal(tenantForHost(host), null, String(host));
  });

  it('finds a second tenant by its hosts and zone', () => {
    const remove = registerTestTenant(testTenant());
    try {
      assert.equal(tenantForHost('testbrand.test')?.id, 'testbrand');
      assert.equal(tenantForHost('old.testbrand.test')?.id, 'testbrand');
      assert.equal(tenantForHost('videos.alummahnow.net')?.id, 'default');
    } finally {
      remove();
    }
  });
});

describe('brand', () => {
  it("gives Al Ummah Now's name, domains, logo and sender", () => {
    const brand = brandOf();
    assert.equal(brandName(brand, 'en'), 'Al Ummah Now');
    assert.equal(brandName(brand, 'ar'), 'الأمة الآن');
    assert.equal(brandOrigin(brand, 'web'), 'https://videos.alummahnow.net');
    assert.equal(brandOrigin(brand, 'adminApi', 'qa'), 'https://admin.api.qa.alummahnow.net');
    assert.equal(brandOrigin(brand, 'shortLinks', 'stage'), 'https://stage.alummahnow.link');
    assert.equal(brand.email.from, 'Al Ummah Now <support@alummahnow.net>');
    assert.equal(brand.logo.mark, '/brand/logo-64.webp');
  });

  it('has no origin for an app the brand leaves out', () => {
    assert.equal(brandOrigin(testTenant().brand, 'cms'), null);
  });
});
