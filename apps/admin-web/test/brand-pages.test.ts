/**
 * The admin site in the request's brand (wiki AUN-TENANTS step 3): Al Ummah Now's admin reads as before, and a
 * made-up brand's shows nothing of Al Ummah Now.
 */
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { brandOf } from '@al-ummah/tenancy';
import { MADE_UP_TENANT, alUmmahNowIn, madeUpEnv, registerMadeUpTenant } from '@al-ummah/tenancy/testing';
import { createTranslator, getMessages } from '../src/i18n/translate';
import { webManifest } from '../src/lib/web-manifest';
import { appIcons } from '../src/lib/favicon';
import { errorScreenStrings, apiErrorMessage } from '../src/lib/brand';

const CONTEXT = Symbol.for('__cloudflare-context__');
const g = globalThis as Record<symbol, unknown>;

afterEach(() => {
  delete g[CONTEXT];
});

function texts(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') out.push(value);
  else if (value && typeof value === 'object') for (const item of Object.values(value)) texts(item, out);
  return out;
}

test("Al Ummah Now's admin reads as it did", () => {
  assert.equal(createTranslator('en')('meta.title'), 'Al Ummah Now - Admin');
  assert.equal(createTranslator('ar')('meta.title'), 'الأمة الآن - الإدارة');
  assert.equal(createTranslator('en')('mobileApps.bundleIdInvalid', { example: brandOf().apps.apple!.viewer! }), 'This is not a bundle id (for example net.alummahnow.viewer).');
  assert.deepEqual(JSON.parse(webManifest(brandOf())), {
    name: 'Al Ummah Now Videos Admin',
    short_name: 'Videos Admin',
    start_url: '/',
    display: 'standalone',
    background_color: '#09273a',
    theme_color: '#09273a',
    icons: [
      { src: '/icon-192.png', sizes: '192x192', type: 'image/png' },
      { src: '/icon-512.png', sizes: '512x512', type: 'image/png' },
    ],
  });
  assert.equal(texts(getMessages('en')).filter((t) => /\{brand/.test(t)).length, 0);
});

test("a made-up brand's admin shows nothing of Al Ummah Now", () => {
  const remove = registerMadeUpTenant();
  try {
    g[CONTEXT] = { env: madeUpEnv() };
    for (const locale of ['en', 'ar'] as const) {
      const all = [...texts(getMessages(locale)), ...texts(errorScreenStrings(locale)), apiErrorMessage('channel_suspended', 403, locale), ...texts(appIcons('production'))].join('\n');
      assert.deepEqual(alUmmahNowIn(all), [], locale);
      assert.ok(all.includes(MADE_UP_TENANT.brand.name[locale]));
    }
    assert.deepEqual(alUmmahNowIn(webManifest(MADE_UP_TENANT.brand)), []);
  } finally {
    remove();
  }
});
