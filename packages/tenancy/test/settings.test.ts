import assert from 'node:assert/strict';
import { test } from 'node:test';
import { brandWithSettings, checkTenantSetting, DEFAULT_TENANT_ID, defaultTenantSettings, getTenant, registerTestTenant, TENANT_SETTING_PATHS, type TenantSettingPath } from '../src/index.ts';
import { testTenant } from './fixture.ts';

const aun = getTenant(DEFAULT_TENANT_ID);
const saved = (value: string) => ({ value, by: 'u1', at: '2026-12-20T00:00:00.000Z' });

test('with nothing saved, Al Ummah Now is its registry entry', () => {
  assert.equal(brandWithSettings(aun.brand, {}), aun.brand);
  assert.deepEqual(defaultTenantSettings(DEFAULT_TENANT_ID, 'production'), {
    'identity.name.en': 'Al Ummah Now',
    'identity.name.ar': 'الأمة الآن',
    'identity.logo': 'https://videos.alummahnow.net/brand/logo-320.webp',
    'identity.icon': 'https://videos.alummahnow.net/icon-512.png',
    'emails.senderName': 'Al Ummah Now',
    'emails.senderAddress': 'support@alummahnow.net',
    'emails.replyTo': null,
    'legal.terms': 'https://www.alummahnow.net/{lang}/terms/',
    'legal.privacy': 'https://www.alummahnow.net/{lang}/privacy/',
    'legal.guidelines': 'https://videos.alummahnow.net/{lang}/community-guidelines',
  });
});

test("another brand's defaults hold nothing of Al Ummah Now, even where it has none", () => {
  const remove = registerTestTenant(testTenant());
  try {
    for (const env of ['production', 'qa'] as const) {
      const defaults = defaultTenantSettings('testbrand', env);
      assert.doesNotMatch(JSON.stringify(defaults), /alummah|Al Ummah|الأمة/i);
      assert.equal(defaults['legal.terms'], null);
    }
  } finally {
    remove();
  }
});

test('every default passes its own check', () => {
  const defaults = defaultTenantSettings(DEFAULT_TENANT_ID, 'production');
  for (const path of TENANT_SETTING_PATHS) {
    const value = defaults[path];
    if (value !== null) assert.deepEqual(checkTenantSetting(aun, path, value), { ok: true, value }, path);
  }
});

test('refuses bad values with the reason', () => {
  const cases: Array<[TenantSettingPath, unknown, string]> = [
    ['identity.name.en', 7, 'not_text'],
    ['identity.name.en', '  ', 'empty'],
    ['identity.name.en', 'x'.repeat(61), 'too_long'],
    ['identity.name.ar', 'Latin only', 'not_arabic'],
    ['emails.senderName', 'Evil <a@b.c>', 'bad_characters'],
    ['emails.senderName', 'Evil\r\nBcc: x@y.z', 'bad_characters'],
    ['emails.senderName', 'Brand, a@b.co', 'bad_characters'],
    ['emails.senderAddress', 'nobody', 'not_an_email'],
    ['emails.senderAddress', 'a..b@alummahnow.net', 'not_an_email'],
    ['emails.senderAddress', 'support@gmail.com', 'not_on_brand_domain'],
    ['emails.senderAddress', 'support@notalummahnow.net', 'not_on_brand_domain'],
    ['identity.logo', 'https://cdn.example.com/l.png', 'not_on_brand_domain'],
    ['identity.logo', 'http://images.alummahnow.net/l.png', 'not_a_url'],
    ['identity.logo', 'https://images.alummahnow.net/{lang}.png', 'not_a_url'],
    ['legal.terms', 'javascript:alert(1)', 'not_a_url'],
    ['legal.terms', 'https://user:pw@example.com/', 'not_a_url'],
    ['legal.terms', 'https://{lang}.example.com/terms', 'not_a_url'],
    ['legal.terms', '/en/terms', 'not_a_url'],
  ];
  for (const [path, value, problem] of cases) assert.deepEqual(checkTenantSetting(aun, path, value), { ok: false, problem }, `${path} ${String(value)}`);
});

test('trims, lower-cases addresses and keeps {lang}', () => {
  assert.deepEqual(checkTenantSetting(aun, 'emails.replyTo', ' Help@Example.org '), { ok: true, value: 'help@example.org' });
  assert.deepEqual(checkTenantSetting(aun, 'legal.privacy', 'https://example.org/{lang}/privacy'), { ok: true, value: 'https://example.org/{lang}/privacy' });
});

test('saved values go over the brand, and the rest stays', () => {
  const brand = brandWithSettings(aun.brand, { 'identity.name.en': saved('New'), 'emails.senderName': saved('New Team'), 'identity.logo': saved('https://images.alummahnow.net/n.png') });
  assert.deepEqual(brand.name, { en: 'New', ar: 'الأمة الآن' });
  assert.equal(brand.email.from, 'New Team <support@alummahnow.net>');
  assert.equal(brand.logo.email, 'https://images.alummahnow.net/n.png');
  assert.equal(brand.logo.shareImage, aun.brand.logo.shareImage);
  assert.equal(brand.icons, aun.brand.icons);
});

test('splits the sender into name and address, and stays quick on long input', () => {
  const senders: [string, string, string][] = [
    ['Test Team <team@testbrand.test>', 'Test Team', 'team@testbrand.test'],
    ['  <team@testbrand.test>  ', '', 'team@testbrand.test'],
    ['team@testbrand.test', '', 'team@testbrand.test'],
    ['A <b> <team@testbrand.test>', 'A <b>', 'team@testbrand.test'],
  ];
  for (const [from, name, address] of senders) {
    const base = testTenant();
    const remove = registerTestTenant({ ...base, brand: { ...base.brand, email: { ...base.brand.email, from } } });
    try {
      const defaults = defaultTenantSettings('testbrand', 'production');
      assert.equal(defaults['emails.senderName'], name || base.brand.name.en);
      assert.equal(defaults['emails.senderAddress'], address);
    } finally {
      remove();
    }
  }
  const base = testTenant();
  const long = `x${'\t'.repeat(100_000)}<`;
  const remove = registerTestTenant({ ...base, brand: { ...base.brand, email: { ...base.brand.email, from: long } } });
  try {
    const started = Date.now();
    assert.equal(defaultTenantSettings('testbrand', 'production')['emails.senderAddress'], long.trim());
    assert.ok(Date.now() - started < 200);
  } finally {
    remove();
  }
});
