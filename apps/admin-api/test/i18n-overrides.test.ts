/**
 * #982: an admin save records which keys an admin edited, so a later deploy
 * (new static translations) updates every other key and keeps the edited ones.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { AR_TRANSLATIONS as AR_COPY, applyTranslationOverrides } from '@al-ummah/shared-types';
import { MemoryR2 } from './r2-fake';
import { sqliteD1 } from './d1-sqlite';
import { saveTranslations } from '../src/endpoints/i18n/translationsUpdate';
import { brandOf, brandCopy } from '@al-ummah/tenancy';
import { Hono } from 'hono';
import i18nRouter from '../src/routers/i18n.router';

// The repo's text as Al Ummah Now says it
const AR_TRANSLATIONS = brandCopy(AR_COPY, brandOf(), 'ar');

const NOW = '2026-11-12T00:00:00Z';
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));

describe('saveTranslations: admin edits survive a deploy (#982)', () => {
  it('lists the edited key; the next build changes the others and keeps it', async () => {
    const bucket = new MemoryR2();
    await saveTranslations(bucket, 'ar', { common: { save: 'احفظ الآن' } } as any, true, NOW, brandOf());
    const stored = bucket.read('translations/ar.json');
    assert.deepEqual(stored.overrides, ['common.save']);

    // A deploy: the repo changes both the edited key and an unedited one
    const nextBuild = clone(AR_TRANSLATIONS) as any;
    nextBuild.common.save = 'حفظ (جديد)';
    nextBuild.a11y.goToHomePage = 'نص جديد من المستودع';
    const served = applyTranslationOverrides(nextBuild, stored.translations, stored.overrides) as any;
    assert.equal(served.common.save, 'احفظ الآن', 'the admin edit survives');
    assert.equal(served.a11y.goToHomePage, 'نص جديد من المستودع', 'the repo change reaches the store');
  });

  it('saving the repo value hands the key back to the repo', async () => {
    const bucket = new MemoryR2();
    await saveTranslations(bucket, 'ar', { common: { save: 'احفظ الآن' } } as any, true, NOW, brandOf());
    await saveTranslations(bucket, 'ar', { common: { save: AR_TRANSLATIONS.common.save } } as any, true, NOW, brandOf());
    assert.deepEqual(bucket.read('translations/ar.json').overrides, []);
  });

  it('a legacy file keeps its differing keys as edits when first saved', async () => {
    const legacy = clone(AR_TRANSLATIONS) as any;
    legacy.a11y.goToHomePage = 'نص قديم';
    const bucket = new MemoryR2();
    bucket.data.set('translations/ar.json', JSON.stringify({ version: '1.0.5', locale: 'ar', updatedAt: NOW, translations: legacy }));
    await saveTranslations(bucket, 'ar', { common: { save: 'احفظ الآن' } } as any, true, NOW, brandOf());
    assert.deepEqual(bucket.read('translations/ar.json').overrides, ['a11y.goToHomePage', 'common.save']);
  });
});

describe('PUT /api/i18n/translations/:locale: a value keeps the kind of the built-in text', () => {
  const put = async (bucket: MemoryR2, body: unknown) => {
    const app = new Hono();
    app.use('*', async (c, next) => {
      c.set('auth' as never, { userId: 'u_admin', email: 'staff@example.com', roles: ['admin'] } as never);
      await next();
    });
    app.route('/api/i18n', i18nRouter);
    return app.request(
      '/api/i18n/translations/ar',
      { method: 'PUT', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } },
      { global_settings: bucket, REPORTS_DB: sqliteD1() } as never,
    );
  };
  const points = (value: unknown) => ({ communityGuidelines: { sections: { respect: { points: value } } } });

  for (const merge of [true, false]) {
    it(`refuses another kind and writes nothing (merge: ${merge})`, async () => {
      for (const [translations, path] of [
        [points('أ,ب'), 'communityGuidelines.sections.respect.points'],
        [points(['أ', 2]), 'communityGuidelines.sections.respect.points'],
        [{ common: { save: ['احفظ'] } }, 'common.save'],
        [{ common: 'احفظ' }, 'common'],
      ] as const) {
        const bucket = new MemoryR2();
        const res = await put(bucket, { translations, merge });
        assert.equal(res.status, 400, JSON.stringify(translations));
        const body = (await res.json()) as { code: string; error: string };
        assert.equal(body.code, 'invalid_request');
        assert.ok(body.error.includes(`${path} must be`), body.error);
        assert.equal(bucket.puts, 0);
      }
    });
  }

  it('saves a whole list, over a list stored as one text too', async () => {
    const bucket = new MemoryR2();
    bucket.set('translations/ar.json', { version: '1.0.1', locale: 'ar', updatedAt: NOW, translations: points('أ,ب'), overrides: ['communityGuidelines.sections.respect.points'] });
    const res = await put(bucket, { translations: points(['أ', 'ب', 'ج']) });
    assert.equal(res.status, 200);
    const stored = bucket.read('translations/ar.json');
    assert.deepEqual(stored.translations.communityGuidelines.sections.respect.points, ['أ', 'ب', 'ج']);
    assert.deepEqual(stored.overrides, ['communityGuidelines.sections.respect.points']);
  });
});
