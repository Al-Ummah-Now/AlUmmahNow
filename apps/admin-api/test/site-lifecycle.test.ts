/**
 * Revoked scholar sites, admin side (wiki AUN-SCHOLAR-SITES §4.4, #1214): which sites the hourly step asks
 * about, own domains removed at Cloudflare, the add-on's rows dropped once a site is gone, one failure never
 * stopping the rest, and the pause of domain checks. api-videos and Cloudflare are faked.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { advanceRevokedSites } from '../src/lib/sites/lifecycle';
import { runDomainChecks } from '../src/lib/sites/domains';
import { writeSiteEntitlements } from '../src/routers/sites.router';
import { sqliteD1 } from './d1-sqlite';

const NOW = new Date('2027-03-01T00:00:00.000Z');
const ago = (days: number) => new Date(NOW.getTime() - days * 86_400_000).toISOString();
const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json' } });
const limits = { customDomainsMax: 1, pagesMax: 5, navigationMax: 6, platformMark: 'required', analytics: false, brandedSignIn: false } as never;

function setup(answers: Record<string, { outcome: string; site?: any; status?: number }>, cfStatus = 200) {
  const db = sqliteD1();
  const calls: string[] = [];
  const cf: string[] = [];
  const VIDEOS = {
    fetch: async (url: string, init: RequestInit = {}) => {
      const path = new URL(url).pathname.replace('/internal/sites/', '');
      calls.push(`${init.method} ${path}`);
      const [id, what, host] = path.split('/');
      const a = answers[id];
      if (!a) return json({ error: 'site_not_found' }, 404);
      if (a.status) return json({ error: 'busy' }, a.status);
      if (what === 'lifecycle') return json({ outcome: a.outcome, site: a.site ?? null });
      if (what === 'domains') {
        a.site.domains = a.site.domains.filter((d: any) => d.host !== decodeURIComponent(host));
        return json({ site: a.site, removed: { host } });
      }
      return json({ site: a.site });
    },
  };
  const cfFetch = (async (url: string, init: RequestInit = {}) => {
    cf.push(`${init.method} ${url.split('/').pop()}`);
    return cfStatus === 200 ? json({ success: true, result: {} }) : json({ success: false, errors: [{ code: 1000, message: 'down' }] }, cfStatus);
  }) as typeof fetch;
  const env = { REPORTS_DB: db, INTERNAL_API_KEY: 'k', SITES_SAAS_TOKEN: 'saas-token', VIDEOS } as never;
  const revoke = (id: string, days: number) => writeSiteEntitlements(db as never, id, false, limits, 'revoked', 'usr_staff', ago(days));
  const rows = async (id: string) => (await db.prepare("SELECT key FROM entitlement_overrides WHERE subject_id = ? AND key LIKE 'site.%'").bind(id).all()).results?.length ?? 0;
  return { db, env, calls, cf, cfFetch, revoke, rows };
}

describe('revoked scholar sites (admin-api)', () => {
  it('asks only about sites revoked at least 90 days ago, never a live one', async () => {
    const t = setup({ ch_old: { outcome: 'none', site: { status: 'revoked' } } });
    await t.revoke('ch_old', 90);
    await t.revoke('ch_new', 89);
    await writeSiteEntitlements(t.db as never, 'ch_live', true, limits, 'white-label' as never, 'usr_staff', ago(200));
    assert.deepEqual(await advanceRevokedSites(t.env, NOW, t.cfFetch), { purged: 0, failed: 0 });
    assert.deepEqual(t.calls, ['POST ch_old/lifecycle']);
    assert.ok((await t.rows('ch_old')) > 0);
  });

  it('removes a trashed site\'s own domains at Cloudflare, also on a later run', async () => {
    const site = () => ({ channelId: 'ch_1', slug: 's', status: 'revoked', trashedAt: ago(1), domains: [{ host: 'www.example.com', cfId: 'cf_1' }] });
    for (const outcome of ['trashed', 'none']) {
      const t = setup({ ch_1: { outcome, site: site() } });
      await t.revoke('ch_1', 91);
      await t.db.prepare("INSERT INTO site_domain_checks (host, channel_id, cf_id, added_at, next_check_at) VALUES ('www.example.com', 'ch_1', 'cf_1', 'x', 0)").run();
      assert.deepEqual(await advanceRevokedSites(t.env, NOW, t.cfFetch), { purged: 0, failed: 0 });
      assert.deepEqual(t.cf, ['DELETE cf_1']);
      assert.ok(t.calls.includes('DELETE ch_1/domains/www.example.com'));
      assert.equal((await t.db.prepare('SELECT * FROM site_domain_checks').all()).results?.length, 0);
    }
  });

  it('Cloudflare down: the domain stays listed, the failure is counted, the next site still moves on', async () => {
    const site = { channelId: 'ch_1', slug: 's', status: 'revoked', trashedAt: ago(1), domains: [{ host: 'www.example.com', cfId: 'cf_1' }] };
    const t = setup({ ch_1: { outcome: 'trashed', site }, ch_2: { outcome: 'purged' }, ch_3: { outcome: 'none', status: 503 } }, 500);
    await t.revoke('ch_1', 130);
    await t.revoke('ch_2', 125);
    await t.revoke('ch_3', 120);
    const result = await advanceRevokedSites(t.env, NOW, t.cfFetch);
    assert.equal(result.purged, 1);
    assert.equal(result.failed, 2);
    assert.match(result.error ?? '', /^ch_1: /);
    assert.equal(site.domains.length, 1);
    assert.equal(await t.rows('ch_2'), 0, 'the add-on is gone with the site');
    assert.ok((await t.rows('ch_1')) > 0);
    assert.ok((await t.rows('ch_3')) > 0);
  });

  it('a site already gone drops its rows, but never a new grant\'s', async () => {
    const t = setup({ ch_1: { outcome: 'gone' } });
    await t.revoke('ch_1', 130);
    assert.equal((await advanceRevokedSites(t.env, NOW, t.cfFetch)).purged, 1);
    assert.equal(await t.rows('ch_1'), 0);
    await writeSiteEntitlements(t.db as never, 'ch_1', true, limits, 'white-label' as never, 'usr_staff', ago(100));
    assert.equal((await advanceRevokedSites(t.env, NOW, t.cfFetch)).purged, 0);
    assert.ok((await t.rows('ch_1')) > 0);
  });

  it('domain checks pause for a revoked site and survive api-videos being down; a missing site ends them', async () => {
    const add = (t: ReturnType<typeof setup>) => t.db.prepare("INSERT INTO site_domain_checks (host, channel_id, cf_id, added_at, next_check_at) VALUES ('www.example.com', 'ch_1', 'cf_1', 'x', 0)").run();
    const left = async (t: ReturnType<typeof setup>) => (await t.db.prepare('SELECT next_check_at FROM site_domain_checks').all()).results as any[];
    const site = { channelId: 'ch_1', status: 'revoked', domains: [{ host: 'www.example.com', cfId: 'cf_1' }] };
    const paused = setup({ ch_1: { outcome: 'none', site } });
    await add(paused);
    assert.deepEqual(await runDomainChecks(paused.env, 1000, 25, paused.cfFetch), { checked: 0, failed: 0 });
    assert.equal(paused.cf.length, 0);
    assert.equal((await left(paused))[0].next_check_at, 1000 + 86_400_000);
    const down = setup({ ch_1: { outcome: 'none', status: 503 } });
    await add(down);
    assert.equal((await runDomainChecks(down.env, 1000, 25, down.cfFetch)).failed, 1);
    assert.equal((await left(down)).length, 1);
    const gone = setup({});
    await add(gone);
    await runDomainChecks(gone.env, 1000, 25, gone.cfFetch);
    assert.equal((await left(gone)).length, 0);
  });
});
