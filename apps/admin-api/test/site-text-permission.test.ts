/** PUT /api/i18n/translations/:locale: who may change the site's text, and what the audit log keeps of it. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { EN_TRANSLATIONS } from '@al-ummah/shared-types';
import { brandCopy, brandOf } from '@al-ummah/tenancy';
import i18nRouter from '../src/routers/i18n.router';
import { saveTranslationsAudited } from '../src/endpoints/i18n/translationsUpdate';
import { describeKey, readAuditFeed } from '../src/lib/audit/feed';
import { permissionsFor } from '../src/lib/roles';
import { sqliteD1 } from './d1-sqlite';
import { MemoryR2 } from './r2-fake';
import { assertKeptAsFailed } from './audit-failed';

const BUILT_IN = brandCopy(EN_TRANSLATIONS, brandOf(), 'en');
const NOW = '2026-12-01T00:00:00Z';

function setup(bucket = new MemoryR2(), db = sqliteD1()) {
  const put = (roles: string[], translations: unknown, extra: Record<string, unknown> = {}) => {
    const app = new Hono();
    app.use('*', async (c, next) => {
      c.set('auth' as never, { userId: 'staff-1', roles } as never);
      await next();
    });
    app.route('/api/i18n', i18nRouter);
    return app.request('/api/i18n/translations/en', { method: 'PUT', body: JSON.stringify({ translations, ...extra }), headers: { 'Content-Type': 'application/json' } }, { global_settings: bucket, REPORTS_DB: db } as never);
  };
  const rows = async () => (await db.prepare('SELECT key, old_value, new_value, actor_id FROM site_settings_log ORDER BY rowid').all<{ key: string; old_value: string; new_value: string; actor_id: string }>()).results;
  return { bucket, db, put, rows };
}

describe('the site text', () => {
  for (const role of ['super_admin', 'admin']) {
    it(`${role} changes it; the audit log shows the key, the language, the old and the new text`, async () => {
      const { db, put } = setup();
      assert.equal((await put([role], { common: { save: 'Keep' } })).status, 200);
      assert.equal((await put([role], { common: { save: 'Store', close: BUILT_IN.common.close } })).status, 200);
      const { items } = await readAuditFeed(db as never, { area: 'settings' });
      assert.deepEqual(
        items.map((i) => [i.setting, i.previous, i.details, i.actorId]).sort((a, b) => JSON.stringify(a[2]).localeCompare(JSON.stringify(b[2]))),
        [
          ['site-text:en', { 'common.save': BUILT_IN.common.save }, { 'common.save': 'Keep' }, 'staff-1'],
          ['site-text:en', { 'common.save': 'Keep' }, { 'common.save': 'Store' }, 'staff-1'],
        ],
      );
      assert.equal(describeKey('site-text:en').setting, 'site-text:en');
    });
  }

  for (const role of ['moderator', 'content_reviewer', 'senior_reviewer']) {
    it(`${role} cannot change it: nothing is stored and nothing is logged`, async () => {
      const { bucket, put, rows } = setup();
      const res = await put([role], { common: { save: 'Keep' } });
      assert.equal(res.status, 403);
      assert.equal(bucket.puts, 0);
      assert.deepEqual(await rows(), []);
    });
  }

  it('moderators read it, admins change it', () => {
    assert.deepEqual(permissionsFor(['moderator']).filter((p) => p.startsWith('translations:')), ['translations:read']);
    assert.deepEqual(permissionsFor(['admin']).filter((p) => p.startsWith('translations:')), ['translations:manage', 'translations:read']);
    assert.deepEqual(permissionsFor(['senior_reviewer']).filter((p) => p.startsWith('translations:')), []);
  });

  it('a save that changes no text writes no row; replacing everything shows each text that goes back', async () => {
    const { put, rows } = setup();
    await put(['admin'], { common: { save: BUILT_IN.common.save } });
    assert.deepEqual(await rows(), []);
    await put(['admin'], { common: { save: 'Keep' } });
    await put(['admin'], { common: { close: 'Shut' } }, { merge: false });
    const last = (await rows()).at(-1)!;
    assert.deepEqual(JSON.parse(last.old_value), { 'common.close': BUILT_IN.common.close, 'common.save': 'Keep' });
    assert.deepEqual(JSON.parse(last.new_value), { 'common.close': 'Shut', 'common.save': BUILT_IN.common.save });
  });

  it('a save that fails keeps its row, marked failed', async () => {
    const { bucket, put, rows } = setup();
    bucket.put = async () => {
      throw new Error('storage is down');
    };
    assert.equal((await put(['admin'], { common: { save: 'Keep' } })).status, 500);
    assertKeptAsFailed(await rows());
  });

  it('without its audit row nothing is saved', async () => {
    const { bucket, put } = setup(new MemoryR2(), { prepare: () => ({ bind: () => ({ run: async () => { throw new Error('log is down'); } }) }) } as never);
    assert.equal((await put(['admin'], { common: { save: 'Keep' } })).status, 500);
    assert.equal(bucket.puts, 0);
  });

  it('shows the text it really replaced when another admin saved in between', async () => {
    const { bucket, db, rows } = setup();
    const get = bucket.get.bind(bucket);
    let reads = 0;
    bucket.get = (async (key: string) => {
      // After the first read (the plan), someone else saves
      if (key === 'translations/en.json' && ++reads === 2) bucket.set(key, { version: '1.0.1', locale: 'en', updatedAt: NOW, translations: { common: { save: 'Theirs' } }, overrides: ['common.save'] });
      return get(key);
    }) as never;
    await saveTranslationsAudited(db as never, 'staff-1', bucket as never, 'en', { common: { save: 'Mine' } }, true, NOW, brandOf());
    assert.deepEqual((await rows()).map((r) => [JSON.parse(r.old_value), JSON.parse(r.new_value)]), [[{ 'common.save': 'Theirs' }, { 'common.save': 'Mine' }]]);
  });
});
