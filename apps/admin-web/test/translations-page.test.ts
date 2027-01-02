/** The Translations page: admins edit the site texts, everyone else on it reads; a saved text is named in the audit log. */
import { stubModule } from './support/next-navigation-stub';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as React from 'react';
import { auditRefKind } from '@al-ummah/shared-types';
import { renderStatic } from './support/render';
import { resolveServer } from './support/server-page';
import { createTranslator } from '../src/i18n/translate';
import { settingLabel } from '../src/components/audit/audit-model';
import { canManageTranslations } from '../src/lib/roles';

(globalThis as unknown as { React: unknown }).React = React;
const t = { en: createTranslator('en'), ar: createTranslator('ar') };
let role: string | undefined;
let locale: 'en' | 'ar' = 'en';
stubModule('@/lib/auth', { getAdminSession: async () => (role ? { user: { role, id: 'u' } } : null) });
stubModule('@/i18n/server', { getI18n: async () => ({ t: t[locale], locale }) });
stubModule('@/lib/api/i18n', { getI18nMetadata: async () => ({ version: '1', locales: ['en', 'ar'], sections: ['common'] }), getTranslations: async () => ({}) });
stubModule('../../src/app/(protected)/translations/components/TranslationEditor', { TranslationEditor: () => React.createElement('form', { 'data-testid': 'translation-editor' }) });

async function page(as: string | undefined, lang: 'en' | 'ar' = 'en'): Promise<string> {
  role = as;
  locale = lang;
  const { default: TranslationsPage } = await import('../src/app/(protected)/translations/page');
  return renderStatic((await resolveServer(await TranslationsPage())) as React.ReactElement, lang);
}

describe('the Translations page', () => {
  it('shows the editor to admins and super admins only', async () => {
    for (const [as, edits] of [['super_admin', true], ['admin', true], ['moderator', false], [undefined, false]] as const) {
      const html = await page(as);
      assert.equal(html.includes('translation-editor'), edits, String(as));
      assert.equal(html.includes('translations-read-only'), !edits, String(as));
      assert.equal(canManageTranslations(as), edits, String(as));
    }
  });

  it('says why in the language of the page', async () => {
    for (const lang of ['en', 'ar'] as const) assert.ok((await page('moderator', lang)).includes(t[lang]('translations.readOnly')));
    assert.match(t.ar('translations.readOnly'), /[\u0600-\u06ff]/);
  });
});

describe('a site text in the audit log', () => {
  it('has a name for each language of the site', () => {
    for (const lang of ['en', 'ar'] as const) {
      const names = ['site-text:en', 'site-text:ar'].map((key) => settingLabel(key, t[lang]));
      assert.equal(new Set(names).size, 2);
      for (const name of names) assert.doesNotMatch(name, /site.text:/i);
    }
  });

  it('a text key that ends in "id" is shown as its text, never looked up as a person or an item', () => {
    assert.equal(auditRefKind('auth.userId', 'Your id'), null);
    assert.equal(auditRefKind('userId', 'usr_1'), 'user');
  });
});
