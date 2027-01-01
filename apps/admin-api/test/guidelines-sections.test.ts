/** Hiding a section of the community guidelines page: who may, what is written and audited, and what the site reads. */
import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { fromHono } from 'chanfana';
import { COMMUNITY_GUIDELINES_SECTIONS } from '@al-ummah/shared-types';
import { publicGuidelinesSectionsRoute } from '../src/lib/guidelinesSections';
import siteSettingsRouter from '../src/routers/siteSettings.router';
import { sqliteD1 } from './d1-sqlite';

const PATH = '/api/site-settings/community-guidelines';
let db: ReturnType<typeof sqliteD1>;
beforeEach(() => {
  db = sqliteD1();
});

async function call(path: string, roles: string[] | null, body?: unknown, env: unknown = { REPORTS_DB: db }) {
  const app = new Hono();
  app.get('/public/community-guidelines', (c) => publicGuidelinesSectionsRoute(c as never));
  app.use('/api/*', async (c, next) => {
    if (roles) c.set('auth' as never, { userId: 'usr_1', roles } as never);
    await next();
  });
  fromHono(app).route('/api/site-settings', siteSettingsRouter);
  const res = await app.request(path, body === undefined ? {} : { method: 'PUT', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }, env as never);
  return { status: res.status, cache: res.headers.get('cache-control'), body: (await res.json().catch(() => null)) as any };
}
const put = (section: string, hidden: unknown, roles: string[] | null = ['Super Admin']) => call(PATH, roles, { section, hidden });
const shownToSite = async () => (await call('/public/community-guidelines', null)).body;
const audits = async () => (await db.prepare('SELECT key, old_value, new_value, actor_id FROM site_settings_log ORDER BY rowid').all<Record<string, unknown>>()).results.map((r) => ({ ...r }));

describe('community guidelines sections', () => {
  it('shows every section until one is hidden', async () => {
    assert.deepEqual(await shownToSite(), { hidden: [] });
    assert.deepEqual((await call(PATH, ['Moderator'])).body.result, { hidden: [], canEdit: false });
    assert.deepEqual((await call(PATH, ['Super Admin'])).body.result, { hidden: [], canEdit: true });
  });

  it('hides a section and brings it back, each change audited once', async () => {
    assert.deepEqual((await put('reporting', true)).body, { success: true, changed: true, result: { hidden: ['reporting'] } });
    assert.deepEqual((await put('respect', true)).body.result.hidden, ['respect', 'reporting']);
    assert.equal((await put('respect', true)).body.changed, false);
    assert.deepEqual(await shownToSite(), { hidden: ['respect', 'reporting'] });
    assert.deepEqual((await put('reporting', false)).body.result.hidden, ['respect']);
    assert.deepEqual(await shownToSite(), { hidden: ['respect'] });
    assert.deepEqual(await audits(), [
      { key: 'community-guidelines:reporting', old_value: 'shown', new_value: 'hidden', actor_id: 'usr_1' },
      { key: 'community-guidelines:respect', old_value: 'shown', new_value: 'hidden', actor_id: 'usr_1' },
      { key: 'community-guidelines:reporting', old_value: 'hidden', new_value: 'shown', actor_id: 'usr_1' },
    ]);
  });

  it('can hide each section', async () => {
    for (const section of COMMUNITY_GUIDELINES_SECTIONS) assert.equal((await put(section, true)).status, 200);
    assert.deepEqual(await shownToSite(), { hidden: [...COMMUNITY_GUIDELINES_SECTIONS] });
  });

  it('only a super admin changes one', async () => {
    for (const roles of [['Admin'], ['Moderator'], []]) assert.equal((await put('respect', true, roles)).status, 403, roles.join());
    assert.equal((await put('respect', true, null)).status, 401);
    assert.equal((await call(PATH, [])).status, 403);
    assert.deepEqual([await shownToSite(), await audits()], [{ hidden: [] }, []]);
  });

  it('refuses what is not a section or not a yes or no', async () => {
    for (const [section, hidden] of [['title', true], ['__proto__', true], ['respect', 'yes']] as const) assert.equal((await put(section, hidden)).status, 400);
    assert.deepEqual(await audits(), []);
  });

  it('the public read is short-lived, and a failed one is never an answer to keep', async () => {
    assert.equal((await call('/public/community-guidelines', null)).cache, 'public, max-age=30');
    const broken = { prepare: () => { throw new Error('D1_ERROR'); } };
    const res = await call('/public/community-guidelines', null, undefined, { REPORTS_DB: broken });
    assert.deepEqual([res.status, res.cache], [503, 'no-store']);
  });
});
